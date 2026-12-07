// What a gold-eval run writes: eval/gold/runs/<name>/config.json and results.jsonl.

import fs from "node:fs";
import path from "node:path";

export const RUNS_DIR = path.join(__dirname, "runs");

export interface RunConfig {
  jev: string | null;
  judge: string | null;
  /** Code version the run started on, for comparing runs after a prompt change. */
  commit: string | null;
  /** The per-model set the run was made for (--set), if any: then only that set is scored. */
  set?: "claude" | "gpt" | "gemini" | null;
}

/** One call's result. `ok: false` rows are kept for the record and retried on the next run. */
export interface ResultRow {
  caseId: string;
  rep: number;
  system: "jev" | "judge";
  model: string;
  ok: boolean;
  /** Jev: P(accurate). */
  p?: number;
  /** Jev: the other two shares. Missing in runs made before they were recorded. */
  pInaccurate?: number | null;
  pUnsure?: number | null;
  /** The model version the API says answered. */
  servedModel?: string;
  /** Judge fields. */
  verdict?: string;
  importance?: string;
  confidence?: number;
  volatility?: string;
  summary?: string;
  correction?: string;
  sources?: { url: string; stance: string; retrieved: boolean }[];
  searches?: number;
  costUsd: number;
  ms: number;
  error?: string;
  at: string;
}

export function readRows(dir: string): ResultRow[] {
  const file = path.join(dir, "results.jsonl");
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, "utf8")
    .split("\n")
    .filter((l) => l.trim())
    .flatMap((l) => {
      try {
        return [JSON.parse(l) as ResultRow];
      } catch {
        return []; // a line cut off by a crash
      }
    });
}
