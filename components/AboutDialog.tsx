"use client";

import { useEscape } from "./useEscape";

/** Who made this and why. */
export function AboutDialog({ onClose }: { onClose: () => void }) {
  useEscape(onClose);
  return (
    <div className="overlay" onClick={onClose}>
      <div className="dialog about" role="dialog" aria-labelledby="about-title" onClick={(e) => e.stopPropagation()}>
        <h2 id="about-title">
          litmus
        </h2>
        <p>
          This tool was built by AJ Weeks as a way to automate fact-checking LLM responses, for more reliable answers.
        </p>
        <p className="muted">
          While the LLM produces its answer, a second LLMs extracts the factual claims and checks each one against sources on the web. Errors and misleading phrasings are corrected in the margin, and they can be passed back to the LLM in the next turn. You provide your own API keys, and they stay in your browser.
        </p>
        <div className="dialog__actions">
          <button className="btn" onClick={onClose} autoFocus>
            Close
          </button>
        </div>
      </div>
    </div>
  );
}
