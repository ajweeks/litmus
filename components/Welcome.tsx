"use client";

import type { ReactNode } from "react";
import { article, PROVIDERS, type Provider } from "@/lib/providers";

const INTRO = "Ask a question, litmus will fact-check the response in real time.";

const GREETINGS = [
  "Welcome back.",
  "What would you like to know?",
  "What are we checking today?",
  "Ask away.",
  "Back again. What's the question?",
];

/** A greeting for someone who's been here before: one of a few, sometimes matched to the time of day. */
export function pickGreeting(now = new Date(), random = Math.random): string {
  const h = now.getHours();
  const timely =
    h >= 5 && h < 12 ? "Good morning." : h >= 12 && h < 18 ? "Good afternoon." : h >= 18 && h < 23 ? "Good evening." : null;
  const options = timely ? [...GREETINGS, timely] : GREETINGS;
  return options[Math.floor(random() * options.length)];
}

/**
 * The empty chat screen. A first visit gets one line on what litmus does; later visits a short
 * greeting. Until a usable key is added, it also shows the one step needed before anything can be sent.
 */
export function Welcome({
  greeting,
  needsKey,
  anyKey,
  missingProvider,
  missingModelLabel,
  switchedOff,
  models,
  onAddKey,
}: {
  /** null on a first visit (show the intro); undefined until that's known, so nothing flashes. */
  greeting: string | null | undefined;
  /** The chosen models lack a usable key (only once keys have loaded). */
  needsKey: boolean;
  /** Some key is saved, even if not one the chosen models can use. */
  anyKey: boolean;
  missingProvider: Provider;
  missingModelLabel: string;
  /** The missing provider's key is saved but switched off. */
  switchedOff: boolean;
  /** "Model → checked by model", which opens Settings. */
  models: ReactNode;
  onAddKey: () => void;
}) {
  return (
    <div className="hero" style={greeting === undefined ? { visibility: "hidden" } : undefined}>
      <p className={`hero__lead${greeting ? " hero__lead--greeting" : ""}`}>{greeting ?? INTRO}</p>
      {needsKey ? (
        <div className="hero__step">
          <button className="btn hero__cta" onClick={onAddKey}>
            {!anyKey
              ? "Add an API key to get started"
              : `${switchedOff ? "Switch on your" : `Add ${article(PROVIDERS[missingProvider].label)}`} ${PROVIDERS[missingProvider].label} key for ${missingModelLabel}`}
          </button>
          <span className="hero__note">{anyKey ? "or pick another model" : "Keys stay in this browser"}</span>
        </div>
      ) : (
        models
      )}
    </div>
  );
}
