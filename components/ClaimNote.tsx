"use client";

import Link from "next/link";
import type { Claim, Feedback } from "@/lib/types";
import { FINAL_STATUSES, restsOnAnswerSources } from "@/lib/types";
import { withTextFragment } from "@/lib/links";
import { Bold } from "./Bold";
import { hostname, isPending, SAME_SOURCE, statusInfo } from "./status";

interface Props {
  claim: Claim;
  /** Below the importance threshold: shown muted, as context rather than a correction. */
  minor: boolean;
  active: boolean;
  /** Opened from a footer tally: list source links even while collapsed. */
  showSources?: boolean;
  onSelect: (id: string | null) => void;
  onRecheck: (id: string) => void;
  /** Vote on the verdict; omitted, no vote buttons. */
  onFeedback?: (id: string, vote: Feedback | null) => void;
}

/** A thumb (Lucide's, ISC licence), pointing down for "disagree". */
const Thumb = ({ down }: { down?: boolean }) => (
  <svg viewBox="0 0 24 24" width="13" height="13" aria-hidden style={down ? { transform: "rotate(180deg)" } : undefined}>
    <path
      d="M7 10v12M15 5.88 14 10h5.83a2 2 0 0 1 1.92 2.56l-2.33 8A2 2 0 0 1 17.5 22H4a2 2 0 0 1-2-2v-8a2 2 0 0 1 2-2h2.76a2 2 0 0 0 1.79-1.11L12 2a3.13 3.13 0 0 1 3 3.88Z"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
    />
  </svg>
);

/**
 * "Did the checker get this right?": two quiet buttons that show on hover, or once one is chosen.
 * Choosing the chosen one again takes the vote back.
 */
function Vote({ claim, onFeedback }: { claim: Claim; onFeedback: NonNullable<Props["onFeedback"]> }) {
  const button = (vote: Feedback, title: string) => (
    <button
      type="button"
      className={`note__vote-btn${claim.feedback === vote ? " is-chosen" : ""}`}
      title={claim.feedback === vote ? `${title} (click to undo)` : title}
      aria-label={title}
      aria-pressed={claim.feedback === vote}
      onClick={(e) => {
        e.stopPropagation();
        onFeedback(claim.id, claim.feedback === vote ? null : vote);
      }}
    >
      <Thumb down={vote === "disagree"} />
    </button>
  );
  return (
    <span className={`note__vote${claim.feedback ? " is-voted" : ""}`}>
      {button("agree", "The checker got this right")}
      {button("disagree", "The checker got this wrong")}
    </span>
  );
}

// Deliberately brief: cost, models, IDs and related claims live on the claims database page.
export function ClaimNote({ claim, minor, active, showSources, onSelect, onRecheck, onFeedback }: Props) {
  const pending = isPending(claim.status);
  const sameSource = restsOnAnswerSources(claim);
  const headline =
    claim.status === "skipped"
      ? `Likely accurate (${Math.round((claim.triageConfidence ?? 0) * 100)}%), so not checked`
      : pending
        ? claim.claim
        : claim.status === "error"
          ? claim.error
          : claim.summary;

  return (
    <div
      className={`note note--${minor ? "minor" : claim.status}${active ? " is-active" : ""}`}
      data-note-id={claim.id}
      onClick={() => onSelect(active ? null : claim.id)}
    >
      <div className="note__head">
        <span className="note__label">{minor ? "Minor" : statusInfo(claim.status).label}</span>
        {claim.fedBackIn && <span className="note__sent">sent</span>}
        {claim.confidence !== null && !pending && (
          <span className="note__conf" title="Verifier confidence">
            {Math.round(claim.confidence * 100)}%
          </span>
        )}
        {onFeedback && FINAL_STATUSES.includes(claim.status) && <Vote claim={claim} onFeedback={onFeedback} />}
      </div>
      <p className={`note__text${active ? "" : " clamp"}`}>
        <Bold text={headline ?? ""} />
      </p>
      {/* Opened, the note says why in full (below). */}
      {sameSource && !active && (
        <span className="note__same" title={SAME_SOURCE}>
          same source
        </span>
      )}

      {showSources && !active && claim.sources.length > 0 && (
        <p className="note__hosts" onClick={(e) => e.stopPropagation()}>
          {claim.sources.map((src) => (
            <a key={src.id} href={withTextFragment(src.url, src.quote)} target="_blank" rel="noreferrer noopener" title={src.quote || src.title}>
              {hostname(src.url)}
            </a>
          ))}
        </p>
      )}

      {active && (
        <div className="note__detail" onClick={(e) => e.stopPropagation()}>
          {claim.correction && <p className="note__correction">
              <Bold text={claim.correction} />
            </p>}
          {sameSource && <p className="note__caveat">{SAME_SOURCE}</p>}
          {claim.sources.length > 0 && (
            <ul className="sources">
              {claim.sources.map((src) => (
                <li key={src.id} className={`source source--${src.stance}`}>
                  <a href={withTextFragment(src.url, src.quote)} target="_blank" rel="noreferrer noopener" title={src.title}>
                    {hostname(src.url)}
                  </a>
                  {!src.retrieved && <span className="warn"> (not from search)</span>}
                  {src.citedByAnswer && <span className="muted"> (the answer&rsquo;s own source)</span>}
                  {src.quote && <blockquote className="clamp">{src.quote}</blockquote>}
                </li>
              ))}
            </ul>
          )}
          <div className="note__actions">
            <button className="link" disabled={pending} onClick={() => onRecheck(claim.id)}>
              Re-check
            </button>
            <Link className="link" href={`/claims?id=${claim.id}&from=${encodeURIComponent(`/?c=${claim.chatId}`)}`}>
              Details
            </Link>
          </div>
        </div>
      )}
    </div>
  );
}
