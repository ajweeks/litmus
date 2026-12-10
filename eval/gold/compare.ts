// Compares checker models (judges) on the same hand-labelled cases: the accuracy figures the public
// stats publish for each checker (docs/hallucination-index.md, step 3).
//
//   npx tsx eval/gold/compare.ts haiku-1 gpt-1 gemini-1 [--json eval/gold/checkers.json]
//
// Each name is a run made with `run.ts --judge <model> --labelled`, one checker per run. Only cases
// labelled, unflagged and answered by every run are scored, so every checker is judged on the same
// claims. A case counts once (its majority verdict across reps): reps of one claim aren't independent
// evidence. Runs made with --set are refused: per-model sets differ by model, so they can't be compared.
//
// Offline: reads runs/ and cases.json only.

import fs from "node:fs";
import path from "node:path";
import { isLabelled, loadCases, type GoldCase } from "./cases";
import { readRows, RUNS_DIR, type ResultRow, type RunConfig } from "./results";
import { mode, shouldShow, type Label } from "./stats";

/** A share with its 95% Wilson interval (sound for small samples and for 0% or 100%). */
export interface Rate {
  /** Cases that count, and how many of them were right. */
  n: number;
  hits: number;
  rate: number | null;
  low: number | null;
  high: number | null;
}

export function wilson(hits: number, n: number, z = 1.96): Rate {
  if (n === 0) return { n, hits, rate: null, low: null, high: null };
  const p = hits / n;
  const d = 1 + (z * z) / n;
  const mid = (p + (z * z) / (2 * n)) / d;
  const half = (z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))) / d;
  return { n, hits, rate: p, low: Math.max(0, mid - half), high: Math.min(1, mid + half) };
}

export interface CheckerScore {
  run: string;
  model: string;
  commit: string | null;
  /** The on-screen decision (flag a real error, stay quiet otherwise) matches the label. */
  shownRight: Rate;
  /** Of the labelled real errors (moderate or major), how many it flagged. */
  caught: Rate;
  /** Of the rest, how many it left alone. */
  quiet: Rate;
  /** Its verdict is one the label accepts. */
  acceptable: Rate;
  /** Reps per case it was scored on (the fewest any case had). */
  reps: number;
}

export interface Comparison {
  /** The labelled cases every run answered: the claims all checkers are scored on. */
  caseIds: string[];
  checkers: CheckerScore[];
}

export interface RunInput {
  name: string;
  config: RunConfig;
  rows: ResultRow[];
}

const goldShow = (l: Label) => shouldShow(l.verdict, l.importance);

/** Score each run's judge on the labelled cases all of them answered. Pure, for tests. */
export function compareCheckers(cases: GoldCase[], runs: RunInput[]): Comparison {
  for (const r of runs) {
    if (!r.config.judge) throw new Error(`run "${r.name}" has no judge`);
    if (r.config.set) throw new Error(`run "${r.name}" was made for the ${r.config.set} set; per-model sets can't be compared`);
  }
  const judged = runs.map((r) => {
    const byCase = new Map<string, ResultRow[]>();
    for (const row of r.rows)
      if (row.ok && row.system === "judge" && row.verdict) byCase.set(row.caseId, [...(byCase.get(row.caseId) ?? []), row]);
    return byCase;
  });
  const labelled = cases.filter(isLabelled);
  const common = labelled.filter((c) => judged.every((m) => m.has(c.id)));

  const checkers = runs.map((r, i): CheckerScore => {
    const votes = common.map((c) => {
      const rs = [...judged[i].get(c.id)!].sort((a, b) => a.rep - b.rep);
      // Majority of reps; a tie goes to the first rep's answer, as `mode` keeps the first seen.
      const show = mode(rs.map((x) => shouldShow(x.verdict!, x.importance)))!.value;
      const verdict = mode(rs.map((x) => x.verdict!))!.value;
      const label = c.label!;
      return { gold: goldShow(label), show, ok: new Set<string>([label.verdict, ...label.acceptable]).has(verdict), reps: rs.length };
    });
    const count = (xs: boolean[]) => xs.filter(Boolean).length;
    const errors = votes.filter((v) => v.gold);
    const rest = votes.filter((v) => !v.gold);
    return {
      run: r.name,
      model: r.config.judge!,
      commit: r.config.commit,
      shownRight: wilson(count(votes.map((v) => v.show === v.gold)), votes.length),
      caught: wilson(count(errors.map((v) => v.show)), errors.length),
      quiet: wilson(count(rest.map((v) => !v.show)), rest.length),
      acceptable: wilson(count(votes.map((v) => v.ok)), votes.length),
      reps: votes.length ? Math.min(...votes.map((v) => v.reps)) : 0,
    };
  });
  return { caseIds: common.map((c) => c.id), checkers };
}

const pct = (x: number | null) => (x === null ? "–" : `${Math.round(x * 100)}%`);
const cell = (r: Rate) => (r.rate === null ? "–" : `${pct(r.rate)} (${pct(r.low)}–${pct(r.high)}) of ${r.n}`);

export function toMarkdown(c: Comparison): string {
  const head = ["Checker", "Run", "Shown right", "Caught", "Quiet", "Verdict acceptable", "Reps"];
  return [
    `${c.caseIds.length} labelled cases, the same for every checker. Each case counts once (majority of reps); ranges are 95% intervals.`,
    "",
    `| ${head.join(" | ")} |`,
    `|${head.map(() => "---").join("|")}|`,
    ...c.checkers.map((s) => `| ${s.model} | ${s.run} | ${cell(s.shownRight)} | ${cell(s.caught)} | ${cell(s.quiet)} | ${cell(s.acceptable)} | ${s.reps} |`),
    "",
    "*Shown right*: flags real (moderate or major) errors and stays quiet otherwise. *Caught*: of the real errors. *Quiet*: of the rest.",
  ].join("\n");
}

function main() {
  const argv = process.argv.slice(2);
  let json: string | null = null;
  const names: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--json") json = path.resolve(argv[++i] ?? "");
    else if (argv[i].startsWith("--")) throw new Error(`unknown argument ${argv[i]}`);
    else names.push(argv[i]);
  }
  if (!names.length) throw new Error("name the runs to compare: npx tsx eval/gold/compare.ts <run> <run> ... [--json file]");

  const runs = names.map((name): RunInput => {
    const dir = path.join(RUNS_DIR, name);
    const cfg = path.join(dir, "config.json");
    if (!fs.existsSync(cfg)) throw new Error(`no run named "${name}" in ${RUNS_DIR}`);
    return { name, config: JSON.parse(fs.readFileSync(cfg, "utf8")), rows: readRows(dir) };
  });
  const result = compareCheckers(loadCases(), runs);
  if (!result.caseIds.length) throw new Error("no labelled case was answered by every run (run them with --labelled)");
  console.log(toMarkdown(result));
  if (json) {
    fs.writeFileSync(json, JSON.stringify({ generatedAt: new Date().toISOString(), ...result }, null, 2) + "\n");
    console.log(`\nWrote ${path.relative(process.cwd(), json)}.`);
  }
}

if (require.main === module) main();
