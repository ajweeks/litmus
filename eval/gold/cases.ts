// The gold case file: claims with your hand labels, plus hints (the app's earlier verdict, the old
// eval's proposed label) kept apart so the review page can hide them until you've decided.

import type { SetMembership } from "./sets";
import fs from "node:fs";
import path from "node:path";
import type { Label, Verdict, Importance } from "./stats";

export const CASES_PATH = path.join(__dirname, "cases.json");

export interface HintSource {
  url: string;
  title: string;
  quote: string;
  stance: string;
}

export interface GoldCase {
  /** Stable id: `v-<old id>` for the verifier eval, `c-<claim id>` for claims from your chats. */
  id: string;
  origin: "verifier-eval" | "chat";
  /** The standalone claim, as the extractor wrote it. This is what Jev and the judge see. */
  claim: string;
  /** The assistant's original wording. */
  quote: string;
  /** What the user asked. Empty for chat claims: the server never stored the question. */
  question: string;
  strictness: "facts" | "judgments" | "critique";
  /** Shown only after you reveal hints. */
  hints: {
    proposed?: { verdict: Verdict; acceptable: Verdict[]; importance: Importance[] | null; rationale: string };
    app?: {
      status: string;
      confidence: number | null;
      importance: string | null;
      summary: string | null;
      correction: string | null;
      jev: number | null;
      verifierModel: string | null;
      sources: HintSource[];
      /** A user's vote on this verdict in the app ("disagree": they thought the checker got it wrong). */
      vote?: "agree" | "disagree" | null;
    };
  };
  label: Label | null;
  /** Set when you flag the case as bad (not a checkable claim, ambiguous, …): it's left out of runs and reports. */
  flag?: Flag | null;
  /** When the user asked (ms since epoch), for relative times like "the last three days". Chat cases only. */
  askedAt?: number | null;
  /** The per-model set this case belongs to, with that model's verdict for you to verify (see sets.ts). */
  set?: SetMembership;
}

export interface Flag {
  reason: string;
  at: string;
}

/** Reasons offered in the review page; any text is allowed. */
export const FLAG_REASONS = [
  "Not a factual claim",
  "Too vague or ambiguous",
  "Needs the question to make sense",
  "Duplicate of another case",
  "Answer changes over time",
];

export function loadCases(file = CASES_PATH): GoldCase[] {
  if (!fs.existsSync(file)) return [];
  const data = JSON.parse(fs.readFileSync(file, "utf8"));
  if (!Array.isArray(data)) throw new Error(`${file} is not a list of cases`);
  const ids = new Set<string>();
  for (const c of data) {
    if (typeof c?.id !== "string" || typeof c?.claim !== "string") throw new Error(`${file}: a case has no id or claim`);
    if (ids.has(c.id)) throw new Error(`${file}: duplicate id ${c.id}`);
    ids.add(c.id);
  }
  return data;
}

/** Write via a temp file and rename, so a crash mid-write never leaves half a file of labels. */
export function saveCases(cases: GoldCase[], file = CASES_PATH) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(cases, null, 2) + "\n");
  fs.renameSync(tmp, file);
}

/** Cases not flagged as bad. */
export const usable = (c: GoldCase) => !c.flag;

/** Usable cases you've labelled. */
export const isLabelled = (c: GoldCase) => usable(c) && !!c.label;
