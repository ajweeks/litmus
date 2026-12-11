"use client";

import { useEffect, useState } from "react";
import { signInIfExpired } from "@/lib/client";
import { useEscape } from "./useEscape";

const MAX_CHARS = 2000;

const KINDS = {
  bug: { label: "A bug", prompt: "What happened?", placeholder: "What you did, what you expected, and what happened instead." },
  suggestion: { label: "A suggestion", prompt: "What would you like?", placeholder: "What you'd change or add, and what it would help you do." },
} as const;
type Kind = keyof typeof KINDS;
const COOLDOWN_MS = 60_000;
const LAST_SENT = "factcheck.lastBugReport";

function lastSent(): number {
  try {
    return Number(localStorage.getItem(LAST_SENT)) || 0;
  } catch {
    return 0;
  }
}

/** A short form for a bug report or a suggestion, sent to the maintainer (at most one a minute). */
export function FeedbackDialog({ onClose }: { onClose: () => void }) {
  useEscape(onClose);
  const [kind, setKind] = useState<Kind>("bug");
  const [message, setMessage] = useState("");
  const [email, setEmail] = useState("");
  const [state, setState] = useState<"idle" | "sending" | "sent">("idle");
  const [error, setError] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const wait = Math.max(0, COOLDOWN_MS - (now - lastSent()));

  // Count down the cooldown while it's running.
  useEffect(() => {
    if (!wait) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [wait]);

  const send = async () => {
    setState("sending");
    setError(null);
    const res = await fetch("/api/report", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ kind, message, email }),
    }).catch(() => null);
    if (await signInIfExpired(res)) return;
    if (res?.ok) {
      try {
        localStorage.setItem(LAST_SENT, String(Date.now()));
      } catch {
        // The server enforces the limit too.
      }
      setState("sent");
      return;
    }
    setState("idle");
    setError(res ? ((await res.json().catch(() => ({}))).error ?? "Couldn't send it.") : "Couldn't reach the server.");
  };

  return (
    <div className="overlay" onClick={onClose}>
      <form
        className="dialog"
        onClick={(e) => e.stopPropagation()}
        onSubmit={(e) => {
          e.preventDefault();
          if (message.trim() && !wait && state === "idle") send();
        }}
      >
        <h2>Send feedback</h2>
        {state === "sent" ? (
          <p className="muted">Thanks, it was sent.</p>
        ) : (
          <>
            <fieldset className="field">
              <span>This is</span>
              {(Object.keys(KINDS) as Kind[]).map((k) => (
                <label key={k} className="radio">
                  <input type="radio" name="kind" checked={kind === k} onChange={() => setKind(k)} />
                  <span>{KINDS[k].label}</span>
                </label>
              ))}
            </fieldset>
            <label className="field">
              <span>{KINDS[kind].prompt}</span>
              <textarea
                value={message}
                onChange={(e) => setMessage(e.target.value.slice(0, MAX_CHARS))}
                maxLength={MAX_CHARS}
                rows={7}
                placeholder={KINDS[kind].placeholder}
                autoFocus
              />
              <small className={message.length > MAX_CHARS * 0.9 ? "keys__warn" : ""}>
                {message.length} / {MAX_CHARS}
              </small>
            </label>
            <label className="field">
              <span>Your email (optional)</span>
              <input
                type="email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder="If you'd like a reply"
                maxLength={200}
              />
              <small>It includes your browser version, never your chats or API keys.</small>
            </label>
            {error && <p className="keys__error small">{error}</p>}
          </>
        )}
        <div className="dialog__actions">
          <button type="button" className="btn btn--ghost" onClick={onClose}>
            {state === "sent" ? "Close" : "Cancel"}
          </button>
          {state !== "sent" && (
            <button type="submit" className="btn" disabled={!message.trim() || !!wait || state === "sending"}>
              {state === "sending" ? "Sending…" : wait ? `Wait ${Math.ceil(wait / 1000)}s` : "Send"}
            </button>
          )}
        </div>
      </form>
    </div>
  );
}
