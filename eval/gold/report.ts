// Scores a gold-eval run against your labels and across its reps. Offline: reads files only.
//
//   npx tsx eval/gold/report.ts <run name>          # prints markdown, also saved as runs/<name>/report.md
//
// Labels are read from cases.json when the report is built, so relabelling a case and re-running the
// report is enough; there's no need to re-run the models. Consistency needs no labels at all. A run
// made with --set is scored only against that set's verified answers (eval/gold/sets.ts).

import fs from "node:fs";
import path from "node:path";
import { isLabelled, loadCases, usable, type GoldCase } from "./cases";
import { RUNS_DIR, readRows, type ResultRow, type RunConfig } from "./results";
import {
  accurateTruth, auroc, brier, calibration, committedP, ece, fleissKappa, isProblem, jevLean, mean, mode, sd, shouldShow, unanimous,
  VERDICTS, type Label,
} from "./stats";

const THRESHOLDS = [0.5, 0.7, 0.8, 0.9, 0.95];
const APP_THRESHOLD = 0.9;

const pct = (x: number) => (Number.isFinite(x) ? `${Math.round(x * 100)}%` : "–");
const num = (x: number, d = 2) => (Number.isFinite(x) ? x.toFixed(d) : "–");
const short = (s: string, n = 90) => (s.length > n ? s.slice(0, n - 1) + "…" : s);
const table = (head: string[], rows: (string | number)[][]) =>
  [`| ${head.join(" | ")} |`, `|${head.map(() => "---").join("|")}|`, ...rows.map((r) => `| ${r.join(" | ")} |`)].join("\n");

/** Gold "should the app flag this?" for a label. */
const goldShow = (l: Label) => shouldShow(l.verdict, l.importance);
const goldAcceptable = (l: Label) => new Set<string>([l.verdict, ...l.acceptable]);

/** Rows of one system per case, successful only, in rep order. */
function byCase(rows: ResultRow[], system: ResultRow["system"]) {
  const m = new Map<string, ResultRow[]>();
  for (const r of rows.filter((r) => r.ok && r.system === system).sort((a, b) => a.rep - b.rep)) {
    // A rep can appear twice if a run was interrupted and resumed oddly; keep the first.
    const list = m.get(r.caseId) ?? [];
    if (!list.some((x) => x.rep === r.rep)) list.push(r);
    m.set(r.caseId, list);
  }
  return m;
}

/** Truncate every case to the same number of reps, as kappa needs. */
function evenReps<T>(lists: T[][]): T[][] {
  const multi = lists.filter((l) => l.length >= 2);
  if (!multi.length) return [];
  const k = Math.min(...multi.map((l) => l.length));
  return multi.map((l) => l.slice(0, k));
}

function jevSection(cases: Map<string, GoldCase>, jev: Map<string, ResultRow[]>): string[] {
  const out: string[] = ["## Jev"];
  const scored = [...jev.entries()].map(([id, rs]) => ({ c: cases.get(id)!, ps: rs.map((r) => r.p!), p: mean(rs.map((r) => r.p!)) })).filter((x) => x.c);
  const lab = scored.filter((x) => isLabelled(x.c));
  const pairs = lab.flatMap((x) => {
    const y = accurateTruth(x.c.label!);
    return y === null ? [] : [{ p: x.p, y, x }];
  });
  const served = [...new Set([...jev.values()].flat().map((r) => r.servedModel).filter(Boolean))];

  out.push("### Against your labels");
  if (!pairs.length) out.push("_No labelled cases with a supported or error label yet._");
  else {
    const bins = calibration(pairs);
    out.push(
      `${pairs.filter((p) => p.y).length} accurate and ${pairs.filter((p) => !p.y).length} erroneous claims (unverifiable ones are left out: they have no right answer). ` +
        `Each case uses Jev's mean over its reps. Model as served: ${served.join(", ") || "unknown"}.`,
      "",
      table(["Metric", "Value", "Meaning"], [
        ["AUROC", num(auroc(pairs)), "chance an accurate claim scores above an erroneous one; 0.5 = coin flip"],
        ["Brier", num(brier(pairs), 3), "mean squared error of P; 0.25 = always saying 0.5"],
        ["ECE", num(ece(bins), 3), "average gap between P and how often it's right"],
      ]),
      "",
      "Calibration (well calibrated when *actually accurate* ≈ *mean P*):",
      "",
      table(["P(accurate)", "Claims", "Mean P", "Actually accurate"], bins.map((b) => [`${num(b.lo, 1)}–${num(b.hi, 1)}`, b.n, num(b.meanP), b.n ? pct(b.observed) : "–"])),
    );
  }

  // What each threshold would skip, and which real errors would slip through.
  if (lab.length) {
    const unv = lab.filter((x) => x.c.label!.verdict === "unverifiable");
    out.push(
      "",
      `### Thresholds (the app uses ${APP_THRESHOLD})`,
      "",
      "Skipped claims get no web check. *Errors missed* are claims you labelled as errors the app should show (not minor) that Jev would have skipped.",
      "",
      table(
        ["Threshold", "Skipped", "Errors missed", "Minor errors skipped", "Unverifiable skipped"],
        THRESHOLDS.map((t) => {
          const skip = lab.filter((x) => x.p >= t);
          const missed = skip.filter((x) => goldShow(x.c.label!)).length;
          const minor = skip.filter((x) => isProblem(x.c.label!.verdict) && !goldShow(x.c.label!)).length;
          return [t, `${skip.length}/${lab.length} (${pct(skip.length / lab.length)})`, missed, minor, `${unv.filter((x) => x.p >= t).length}/${unv.length}`];
        }),
      ),
    );
    const missed = lab.filter((x) => x.p >= APP_THRESHOLD && goldShow(x.c.label!));
    if (missed.length)
      out.push("", `Errors Jev would skip at ${APP_THRESHOLD}:`, "", ...missed.map((x) => `- \`${x.c.id}\` P=${num(x.p)}: ${short(x.c.claim)}`));
  }

  out.push("", ...jevLeanSection(cases, jev));

  // Consistency: no labels needed.
  const multi = scored.filter((x) => x.ps.length >= 2);
  out.push("", "### Consistency across reps");
  if (!multi.length) out.push("_Needs at least 2 reps per case._");
  else {
    const flips = multi.filter((x) => new Set(x.ps.map((p) => p >= APP_THRESHOLD)).size > 1);
    const ranges = multi.map((x) => Math.max(...x.ps) - Math.min(...x.ps));
    out.push(
      table(["Metric", "Value"], [
        ["Cases with ≥ 2 reps", multi.length],
        ["Mean SD of P per case", num(mean(multi.map((x) => sd(x.ps))), 3)],
        ["Mean range (max − min)", num(mean(ranges), 3)],
        ["Largest range", num(Math.max(...ranges), 3)],
        [`Skip decision at ${APP_THRESHOLD} changes between reps`, `${flips.length} (${pct(flips.length / multi.length)})`],
      ]),
    );
    const worst = [...multi].sort((a, b) => sd(b.ps) - sd(a.ps)).slice(0, 5).filter((x) => sd(x.ps) > 0);
    if (worst.length) out.push("", "Least consistent:", "", ...worst.map((x) => `- \`${x.c.id}\` P = ${x.ps.map((p) => num(p)).join(", ")}: ${short(x.c.claim)}`));
  }
  return out;
}

/**
 * What Jev's low scores are made of. P(accurate) below the threshold can mean Jev doubts the claim or
 * only that it holds back ("unsure", which TRIAGE_INSTRUCTIONS asks for on figures, quotes and recent
 * events), and the app can't tell them apart. Needs runs that recorded all three shares.
 */
function jevLeanSection(cases: Map<string, GoldCase>, jev: Map<string, ResultRow[]>): string[] {
  const out = [`### What scores below ${APP_THRESHOLD} are made of`];
  const full = [...jev.entries()].flatMap(([id, rs]) => {
    const c = cases.get(id);
    const ok = rs.filter((r) => r.pInaccurate != null && r.pUnsure != null);
    if (!c || !ok.length) return [];
    const p = mean(ok.map((r) => r.p!)), pi = mean(ok.map((r) => r.pInaccurate!)), pu = mean(ok.map((r) => r.pUnsure!));
    return [{ c, p, pi, pu, lean: jevLean(pi, pu), y: isLabelled(c) ? accurateTruth(c.label!) : null }];
  });
  if (!full.length) return [...out, "_This run didn't record the unsure and inaccurate shares (runs from before they were added). Re-run Jev to see them._"];

  const low = full.filter((x) => x.p < APP_THRESHOLD);
  out.push(
    "",
    `${low.length} of ${full.length} claims score below ${APP_THRESHOLD} and get a web check. Split by which of the other two shares is larger: ` +
      "*leans unsure* means Jev mostly held back, *leans inaccurate* means it mostly doubted the claim. *Actually accurate* counts labelled supported and error cases only.",
    "",
    table(
      ["Lean", "Claims", "Mean P(accurate)", "Mean P(inaccurate)", "Mean P(unsure)", "Actually accurate"],
      (["unsure", "inaccurate"] as const).map((lean) => {
        const g = low.filter((x) => x.lean === lean);
        const graded = g.filter((x) => x.y !== null);
        return [
          lean, g.length, num(mean(g.map((x) => x.p))), num(mean(g.map((x) => x.pi))), num(mean(g.map((x) => x.pu))),
          graded.length ? `${graded.filter((x) => x.y).length}/${graded.length} (${pct(graded.filter((x) => x.y).length / graded.length)})` : "–",
        ];
      }),
    ),
  );

  // Does taking "unsure" out separate accurate from erroneous claims better than P(accurate) does?
  const pairs = full.filter((x) => x.y !== null);
  const committed = pairs.flatMap((x) => {
    const q = committedP(x.p, x.pi);
    return Number.isFinite(q) ? [{ p: q, y: x.y! }] : [];
  });
  if (pairs.length)
    out.push(
      "",
      table(["Score", "AUROC", "Claims"], [
        ["P(accurate), what the app uses", num(auroc(pairs.map((x) => ({ p: x.p, y: x.y! })))), pairs.length],
        ["P(accurate) ÷ (P(accurate) + P(inaccurate)), unsure taken out", num(auroc(committed)), committed.length],
        ["P(inaccurate), reversed", num(auroc(pairs.map((x) => ({ p: 1 - x.pi, y: x.y! })))), pairs.length],
      ]),
      "",
      "If a score without the unsure share ranks claims better, low P(accurate) is mostly Jev holding back, not doubting.",
    );
  return out;
}

function judgeSection(cases: Map<string, GoldCase>, judge: Map<string, ResultRow[]>): string[] {
  const out: string[] = ["## LLM judge"];
  const all = [...judge.entries()].map(([id, rs]) => ({ c: cases.get(id)!, rs })).filter((x) => x.c);
  const lab = all.filter((x) => isLabelled(x.c));
  const shown = (r: ResultRow) => shouldShow(r.verdict!, r.importance);

  out.push("### Against your labels");
  if (!lab.length) out.push("_No labelled cases yet._");
  else {
    // Per call (every rep counts) and by majority vote across a case's reps.
    const calls = lab.flatMap((x) => x.rs.map((r) => ({ x, r })));
    const errs = calls.filter(({ x }) => goldShow(x.c.label!));
    const rest = calls.filter(({ x }) => !goldShow(x.c.label!));
    const maj = lab.map((x) => ({ x, show: mode(x.rs.map(shown))!.value, verdict: mode(x.rs.map((r) => r.verdict!))!.value }));
    out.push(
      `${lab.length} labelled cases, ${calls.length} judge calls. *Shown right* is the decision that reaches the screen: flag real (moderate or major) errors, stay quiet otherwise.`,
      "",
      table(["Metric", "Per call", "Majority of reps"], [
        ["Shown right", pct(mean(calls.map(({ x, r }) => Number(shown(r) === goldShow(x.c.label!))))), pct(mean(maj.map((m) => Number(m.show === goldShow(m.x.c.label!)))))],
        ["Caught (errors flagged)", `${pct(mean(errs.map(({ r }) => Number(shown(r)))))} of ${errs.length}`, pct(mean(maj.filter((m) => goldShow(m.x.c.label!)).map((m) => Number(m.show))))],
        ["Quiet (non-errors not flagged)", `${pct(mean(rest.map(({ r }) => Number(!shown(r)))))} of ${rest.length}`, pct(mean(maj.filter((m) => !goldShow(m.x.c.label!)).map((m) => Number(!m.show))))],
        ["Verdict acceptable", pct(mean(calls.map(({ x, r }) => Number(goldAcceptable(x.c.label!).has(r.verdict!))))), pct(mean(maj.map((m) => Number(goldAcceptable(m.x.c.label!).has(m.verdict)))))],
      ]),
      "",
      "Verdicts (rows: your label, columns: judge, every call counted):",
      "",
      table(
        ["You \\ judge", ...VERDICTS.map((v) => v.replace("_", " "))],
        VERDICTS.map((g) => [g.replace("_", " "), ...VERDICTS.map((v) => calls.filter(({ x, r }) => x.c.label!.verdict === g && r.verdict === v).length)]),
      ),
    );
    const wrong = maj.filter((m) => m.show !== goldShow(m.x.c.label!));
    if (wrong.length)
      out.push(
        "",
        "Cases where the judge's majority gets the on-screen decision wrong (worth a second look at the label too):",
        "",
        ...wrong.map((m) => `- \`${m.x.c.id}\` you: ${m.x.c.label!.verdict}${m.x.c.label!.importance ? ` (${m.x.c.label!.importance})` : ""}, judge: ${m.x.rs.map((r) => r.verdict + (r.importance ? `/${r.importance}` : "")).join(", ")}: ${short(m.x.c.claim)}`),
      );
  }

  const multi = evenReps(all.map((x) => x.rs));
  out.push("", "### Consistency across reps");
  if (!multi.length) out.push("_Needs at least 2 reps per case._");
  else {
    const verdicts = multi.map((rs) => rs.map((r) => r.verdict!));
    const display = multi.map((rs) => rs.map((r) => String(shown(r))));
    out.push(
      `${multi.length} cases, ${multi[0].length} reps each (labels not needed). Kappa is agreement beyond chance: 1 = always the same, 0 = no better than chance.`,
      "",
      table(["Metric", "Value"], [
        ["Same verdict in every rep", pct(unanimous(verdicts))],
        ["Same on-screen decision in every rep", pct(unanimous(display))],
        ["Fleiss' kappa, verdict", num(fleissKappa(verdicts))],
        ["Fleiss' kappa, on-screen decision", num(fleissKappa(display))],
        ["Mean SD of the judge's own confidence", num(mean(multi.map((rs) => sd(rs.map((r) => r.confidence ?? NaN).filter(Number.isFinite)))), 3)],
      ]),
    );
    const flips = all.filter((x) => new Set(x.rs.map(shown)).size > 1);
    if (flips.length)
      out.push("", "On-screen decision changes between reps:", "", ...flips.map((x) => `- \`${x.c.id}\` ${x.rs.map((r) => r.verdict + (r.importance ? `/${r.importance}` : "")).join(", ")}: ${short(x.c.claim)}`));
  }
  return out;
}

function main() {
  const name = process.argv[2];
  if (!name || !/^[\w.\-]{1,60}$/.test(name)) throw new Error("usage: npx tsx eval/gold/report.ts <run name>");
  const dir = path.join(RUNS_DIR, name);
  if (!fs.existsSync(dir)) throw new Error(`no run at ${dir}`);
  const cfg = JSON.parse(fs.readFileSync(path.join(dir, "config.json"), "utf8")) as RunConfig;
  const rows = readRows(dir);
  const cases = new Map(loadCases().map((c) => [c.id, c]));
  const unknown = new Set(rows.filter((r) => !cases.has(r.caseId)).map((r) => r.caseId));
  const ok = rows.filter((r) => r.ok);
  const failedKeys = new Set(rows.filter((r) => !r.ok).map((r) => `${r.system}|${r.caseId}|${r.rep}`));
  for (const r of ok) failedKeys.delete(`${r.system}|${r.caseId}|${r.rep}`);
  const labelledN = [...cases.values()].filter(isLabelled).length;
  const flaggedN = [...cases.values()].filter((c) => !usable(c)).length;
  // A set run is scored on that set alone: one model against its own verified answers.
  const kept = new Map([...cases].filter(([, c]) => usable(c) && (!cfg.set || c.set?.family === cfg.set)));

  const out = [
    `# Gold eval: ${name}`,
    "",
    `Jev: ${cfg.jev ?? "not run"} · Judge: ${cfg.judge ?? "not run"} · Commit: ${cfg.commit ?? "?"}`,
    `${new Set(ok.map((r) => r.caseId)).size} cases run, ${labelledN} of ${cases.size} labelled, ${flaggedN} flagged as bad and left out. ` +
      `${ok.length} successful calls, ${failedKeys.size} still failing. Cost so far $${rows.reduce((a, r) => a + r.costUsd, 0).toFixed(3)}.`,
    ...(unknown.size ? [`${unknown.size} result case ids are no longer in cases.json and are ignored.`] : []),
    "",
    ...(cfg.set
      ? [`Set: **${cfg.set}**, scored only against its ${[...kept.values()].filter((c) => c.label).length} verified answers (of ${kept.size} cases in the set).`, ""]
      : []),
  ];
  // Cases flagged as bad after the run are left out of everything, consistency included.
  if (cfg.jev) out.push(...jevSection(kept, byCase(rows, "jev")), "");
  if (cfg.judge) out.push(...judgeSection(kept, byCase(rows, "judge")), "");
  const md = out.join("\n");
  fs.writeFileSync(path.join(dir, "report.md"), md);
  console.log(md);
}

try {
  main();
} catch (err) {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
}
