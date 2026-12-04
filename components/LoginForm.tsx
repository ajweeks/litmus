"use client";

import { useEffect, useRef, useState } from "react";

const TURNSTILE_SRC = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";

interface Turnstile {
  render: (el: HTMLElement, opts: Record<string, unknown>) => string;
  reset: (id: string) => void;
  remove: (id: string) => void;
}
declare global {
  interface Window {
    turnstile?: Turnstile;
  }
}

/** Load the Turnstile script once, however many times the form mounts. */
let loading: Promise<Turnstile> | null = null;
function loadTurnstile(): Promise<Turnstile> {
  if (window.turnstile) return Promise.resolve(window.turnstile);
  loading ??= new Promise((resolve, reject) => {
    const s = document.createElement("script");
    s.src = TURNSTILE_SRC;
    s.async = true;
    s.onload = () => (window.turnstile ? resolve(window.turnstile) : reject(new Error("Turnstile didn't load")));
    s.onerror = () => {
      loading = null;
      s.remove();
      reject(new Error("Turnstile didn't load"));
    };
    document.head.appendChild(s);
  });
  return loading;
}

/** The sign-in form: a Turnstile challenge and/or the shared password, as the server requires. */
export function LoginForm({ siteKey, password, next }: { siteKey: string | null; password: boolean; next: string }) {
  const [pw, setPw] = useState("");
  const [captcha, setCaptcha] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const widget = useRef<string | null>(null);

  useEffect(() => {
    if (!siteKey || !box.current) return;
    let cancelled = false;
    loadTurnstile()
      .then((t) => {
        if (cancelled || !box.current) return;
        widget.current = t.render(box.current, {
          sitekey: siteKey,
          theme: "auto",
          callback: (token: string) => setCaptcha(token),
          "expired-callback": () => setCaptcha(null),
          "error-callback": () => {
            setCaptcha(null);
            setError("The captcha couldn't load. Check your connection and reload the page.");
          },
        });
      })
      .catch(() => !cancelled && setError("The captcha couldn't load. Check your connection and reload the page."));
    return () => {
      cancelled = true;
      if (widget.current) window.turnstile?.remove(widget.current);
      widget.current = null;
    };
  }, [siteKey]);

  const ready = (!siteKey || !!captcha) && (!password || !!pw) && !busy;

  const submit = async () => {
    setBusy(true);
    setError(null);
    const res = await fetch("/api/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ password: pw, captcha }),
    }).catch(() => null);
    if (res?.ok) {
      // A full navigation, so the app loads fresh with the new cookie.
      window.location.replace(next);
      return;
    }
    setBusy(false);
    setError(res ? ((await res.json().catch(() => ({}))).error ?? "Couldn't sign in.") : "Couldn't reach the server.");
    // A Turnstile token works once, so every attempt needs a new challenge.
    if (siteKey && widget.current) {
      setCaptcha(null);
      window.turnstile?.reset(widget.current);
    }
  };

  // Captcha-only sign-in has nothing else to fill in, so go as soon as it's solved. Only once: after
  // a failure the visitor presses Sign in themselves, so a broken setup can't loop into the lockout.
  const autoSubmitted = useRef(false);
  useEffect(() => {
    if (password || !captcha || autoSubmitted.current) return;
    autoSubmitted.current = true;
    submit();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- submit reads the current captcha
  }, [captcha, password]);

  return (
    <main className="login">
      <form
        className="dialog login__card"
        onSubmit={(e) => {
          e.preventDefault();
          if (ready) submit();
        }}
      >
        <h2>litmus</h2>
        <p className="muted small">
          {password ? "Enter the password to continue." : "Confirm you're a person to continue."}
        </p>
        {password && (
          <label className="field">
            <span>Password</span>
            <input
              type="password"
              value={pw}
              onChange={(e) => setPw(e.target.value)}
              autoComplete="current-password"
              maxLength={500}
              autoFocus
            />
          </label>
        )}
        {siteKey && <div ref={box} className="login__captcha" />}
        {error && (
          <p className="keys__error small" role="alert">
            {error}
          </p>
        )}
        <div className="dialog__actions">
          <button type="submit" className="btn" disabled={!ready}>
            {busy ? "Signing in…" : "Sign in"}
          </button>
        </div>
      </form>
    </main>
  );
}
