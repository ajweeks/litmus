// Runs Jev (triage) and the LLM judge (the app's verifier) on every gold case, several times each,
// so the report can measure both accuracy against your labels and consistency between runs.
//
//   npx tsx eval/gold/run.ts --name jev-haiku --jev jev-latest --judge claude-haiku-5-5 --reps 3        # plan only
//   npx tsx eval/gold/run.ts --name jev-haiku --jev jev-latest --judge claude-haiku-5-5 --reps 3 --go   # spend money
//
// Without --go it prints what it would run and a cost estimate, and calls nothing.
// Keys come from the environment, one per provider: ANTHROPIC_API_KEY, OPENAI_API_KEY,
// GOOGLE_API_KEY (or GEMINI_API_KEY), XAI_API_KEY, MISTRAL_API_KEY, DEEPSEEK_API_KEY,
// ALIBABA_API_KEY, ZAI_API_KEY, OPENROUTER_API_KEY, TYPESAFE_API_KEY.
//
// Results go to eval/gold/runs/<name>/results.jsonl, one row per call, written as each finishes.
// Re-running the same command resumes: rows that succeeded are kept and only the rest run. Raising
// --reps later adds reps. The case list is read at run time, so new cases get run too.
//
// Per-model sets (eval/gold/sets.ts): --set claude|gpt|gemini runs that set's verified cases with the
// set's own model as judge, and nothing else; the report then scores it only against those answers.
//   npx tsx eval/gold/run.ts --name claude-1 --set claude --reps 1 --go
//
// Other options: --only jev|judge, --labelled (only cases you've labelled), --ids a,b,c,
// --limit N, --concurrency N (default 4).

import Database from "better-sqlite3";
import fs from "node:fs";
import path from "node:path";
import { askedOn, checkContext, verifyText } from "../../lib/factcheck";
import { Llm, describeError } from "../../lib/llm";
import { isCheckerModel, priceOf, providerOf } from "../../lib/models";
import { PROVIDER_IDS, type ApiKeys, type Provider } from "../../lib/providers";
import { ProviderError } from "../../lib/sse";
import { isValidTriageModel, triageClaim, triageProvider } from "../../lib/triage";
import { loadCases, usable, type GoldCase } from "./cases";
import { FAMILIES, SET_MODELS, type Family } from "./sets";
import { RUNS_DIR, readRows, type ResultRow, type RunConfig } from "./results";

const ROOT = path.join(__dirname, "../..");
const NO_QUESTION = "(The user's question wasn't recorded.)";

function parseArgs() {
  const a = {
    name: "", jev: null as string | null, judge: null as string | null, reps: 3, go: false,
    only: null as "jev" | "judge" | null, labelled: false, ids: null as Set<string> | null,
    limit: Infinity, concurrency: 4, set: null as Family | null,
  };
  const argv = process.argv.slice(2);
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i], v = argv[i + 1];
    const val = () => {
      if (v === undefined || v.startsWith("--")) throw new Error(`${k} needs a value`);
      i++;
      return v;
    };
    if (k === "--name") a.name = val();
    else if (k === "--jev") a.jev = val();
    else if (k === "--judge") a.judge = val();
    else if (k === "--reps") a.reps = Number(val());
    else if (k === "--go") a.go = true;
    else if (k === "--only") {
      const o = val();
      if (o !== "jev" && o !== "judge") throw new Error("--only takes jev or judge");
      a.only = o;
    } else if (k === "--labelled") a.labelled = true;
    else if (k === "--ids") a.ids = new Set(val().split(","));
    else if (k === "--limit") a.limit = Number(val());
    else if (k === "--concurrency") a.concurrency = Number(val());
    else if (k === "--set") {
      const f = val();
      if (!(FAMILIES as readonly string[]).includes(f)) throw new Error(`--set takes ${FAMILIES.join(", ")}`);
      a.set = f as Family;
    }
    else throw new Error(`unknown argument ${k}`);
  }
  if (!/^[\w.\-]{1,60}$/.test(a.name)) throw new Error("--name is required: letters, digits, . _ - only");
  if (!Number.isInteger(a.reps) || a.reps < 1 || a.reps > 20) throw new Error("--reps must be 1–20");
  if (!Number.isInteger(a.concurrency) || a.concurrency < 1 || a.concurrency > 16) throw new Error("--concurrency must be 1–16");
  if (a.set) {
    // A set is only ever compared with its own model.
    if (a.judge && a.judge !== SET_MODELS[a.set]) throw new Error(`the ${a.set} set is only run with ${SET_MODELS[a.set]}`);
    a.judge = SET_MODELS[a.set];
    a.labelled = true;
  }
  if (a.only === "jev") a.judge = null;
  if (a.only === "judge") a.jev = null;
  if (!a.jev && !a.judge) throw new Error("pass --jev <model>, --judge <model>, or both");
  if (a.jev && !isValidTriageModel(a.jev)) throw new Error(`not a decision-model id: ${a.jev}`);
  if (a.judge && !isCheckerModel(a.judge)) throw new Error(`not a checker model: ${a.judge} (see lib/models.ts)`);
  return a;
}

function keysFromEnv(): ApiKeys {
  const keys: ApiKeys = {};
  const alias: Partial<Record<Provider, string[]>> = { google: ["GEMINI_API_KEY"] };
  for (const p of PROVIDER_IDS) {
    const v = [`${p.toUpperCase()}_API_KEY`, ...(alias[p] ?? [])].map((n) => process.env[n]?.trim()).find(Boolean);
    if (v) keys[p] = v;
  }
  return keys;
}

function commit(): string | null {
  try {
    const head = fs.readFileSync(path.join(ROOT, ".git/HEAD"), "utf8").trim();
    if (!head.startsWith("ref: ")) return head.slice(0, 12);
    return fs.readFileSync(path.join(ROOT, ".git", head.slice(5)), "utf8").trim().slice(0, 12);
  } catch {
    return null;
  }
}

/**
 * Rough cost of one judge call: the mean of this model's real checks in your local database when
 * there are some, else a guess of ~20k input and ~1.5k output tokens plus two searches.
 */
function judgeCostEstimate(model: string, rows: ResultRow[]): { usd: number; basis: string } {
  const done = rows.filter((r) => r.system === "judge" && r.ok);
  if (done.length >= 5) return { usd: done.reduce((a, r) => a + r.costUsd, 0) / done.length, basis: `${done.length} calls in this run` };
  try {
    const db = new Database(path.join(ROOT, "data/factcheck.db"), { readonly: true, fileMustExist: true });
    const r = db
      .prepare(`SELECT avg(cost_usd) c, count(*) n FROM claims WHERE verifier_model = ? AND reused_from IS NULL AND cost_usd > 0`)
      .get(model) as { c: number | null; n: number };
    db.close();
    if (r.n >= 5 && r.c) return { usd: r.c, basis: `mean of ${r.n} checks in data/factcheck.db (includes triage cost)` };
  } catch {
    // no local database
  }
  const p = priceOf(model);
  return { usd: (20_000 * p.input + 1_500 * p.output) / 1e6 + 0.02, basis: "a guess (no earlier checks with this model)" };
}

const transient = (err: unknown) =>
  (err instanceof ProviderError && (err.status === 429 || err.status >= 500)) ||
  (err instanceof Error && /timeout|ECONNRESET|fetch failed|overloaded/i.test(err.message));

async function withRetry<T>(fn: () => Promise<T>, tries = 4): Promise<T> {
  for (let i = 0; ; i++) {
    try {
      return await fn();
    } catch (err) {
      if (i >= tries - 1 || !transient(err)) throw err;
      await new Promise((r) => setTimeout(r, 2000 * 2 ** i + Math.random() * 1000));
    }
  }
}

async function runJev(c: GoldCase, model: string, key: string): Promise<Partial<ResultRow>> {
  const s = await withRetry(() => triageClaim({ model, claim: c.claim, context: c.askedAt ? `${c.question || NO_QUESTION}\n\nAsked on ${askedOn(c.askedAt)}.` : c.question || NO_QUESTION, key }));
  return { p: s.pAccurate, pInaccurate: s.pInaccurate, pUnsure: s.pUnsure, servedModel: s.model, costUsd: s.costUsd };
}

async function runJudge(c: GoldCase, model: string, llm: Llm): Promise<Partial<ResultRow>> {
  const context = checkContext({ question: c.question || NO_QUESTION, excerpt: c.quote, askedAt: c.askedAt });
  const v = await withRetry(() => verifyText({ llm, model, claim: c.claim, quote: c.quote, context, strictness: c.strictness }));
  return {
    verdict: v.verdict.verdict,
    importance: v.verdict.importance,
    confidence: v.verdict.confidence,
    volatility: v.verdict.volatility,
    summary: v.verdict.summary,
    correction: v.verdict.correction,
    sources: v.sources.map((s) => ({ url: s.url, stance: s.stance, retrieved: s.retrieved })),
    searches: v.searches,
    costUsd: v.costUsd,
  };
}

const rowsExist = (dir: string) => fs.existsSync(path.join(dir, "results.jsonl"));

async function main() {
  const a = parseArgs();
  const dir = path.join(RUNS_DIR, a.name);
  const cfgPath = path.join(dir, "config.json");
  const prev: RunConfig | null = fs.existsSync(cfgPath) ? JSON.parse(fs.readFileSync(cfgPath, "utf8")) : null;
  // One run directory = one pair of models, so its reps are comparable.
  if (prev && ((a.jev && prev.jev && a.jev !== prev.jev) || (a.judge && prev.judge && a.judge !== prev.judge)))
    throw new Error(`run "${a.name}" used jev=${prev.jev} judge=${prev.judge}; pick a new --name for other models`);

  let cases = loadCases().filter(usable);
  if (prev && (prev.set ?? null) !== a.set && rowsExist(dir))
    throw new Error(`run "${a.name}" was made ${prev.set ? `for the ${prev.set} set` : "without --set"}; pick a new --name`);
  if (a.set) cases = cases.filter((c) => c.set?.family === a.set);
  if (a.labelled) cases = cases.filter((c) => c.label);
  if (a.ids) cases = cases.filter((c) => a.ids!.has(c.id));
  cases = cases.slice(0, a.limit);
  if (!cases.length)
    throw new Error(a.set ? `no verified cases in the ${a.set} set yet (pick them with eval/gold/sets.ts, verify them in the review page)` : "no cases to run (build them with: npx tsx eval/gold/build.ts)");

  const rows = readRows(dir);
  const done = new Set(rows.filter((r) => r.ok).map((r) => `${r.system}|${r.caseId}|${r.rep}`));
  type Job = { c: GoldCase; rep: number; system: "jev" | "judge"; model: string };
  const jobs: Job[] = [];
  for (let rep = 1; rep <= a.reps; rep++)
    for (const c of cases)
      for (const [system, model] of [["jev", a.jev], ["judge", a.judge]] as const)
        if (model && !done.has(`${system}|${c.id}|${rep}`)) jobs.push({ c, rep, system, model });

  const keys = keysFromEnv();
  const jevProvider: Provider | null = a.jev ? triageProvider(a.jev) : null;
  const judgeProvider: Provider | null = a.judge ? providerOf(a.judge) : null;
  const missing = [jevProvider, judgeProvider].filter((p): p is Provider => !!p && !keys[p]);

  const nJev = jobs.filter((j) => j.system === "jev").length;
  const nJudge = jobs.length - nJev;
  const est = a.judge ? judgeCostEstimate(a.judge, rows) : null;
  console.log(`Run "${a.name}": ${cases.length} cases × ${a.reps} reps`);
  if (a.jev) console.log(`  Jev    ${a.jev} (${jevProvider} key): ${nJev} calls to make, about $${(nJev * 300 * 0.042 / 1e6).toFixed(4)}`);
  if (a.judge && est)
    console.log(`  Judge  ${a.judge} (${judgeProvider} key): ${nJudge} calls to make, about $${(nJudge * est.usd).toFixed(2)} (from ${est.basis})`);
  if (missing.length) console.log(`  Missing keys: ${missing.map((p) => `${p.toUpperCase()}_API_KEY`).join(", ")}`);
  if (!jobs.length) return console.log("Nothing left to run.");
  if (!a.go) return console.log("Plan only. Add --go to run it.");
  if (missing.length) throw new Error("set the missing keys first");

  fs.mkdirSync(dir, { recursive: true });
  const cfg: RunConfig = { jev: a.jev ?? prev?.jev ?? null, judge: a.judge ?? prev?.judge ?? null, commit: commit(), set: a.set };
  fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2) + "\n");
  const out = path.join(dir, "results.jsonl");
  const llm = new Llm(keys);

  // Reps run in order (all of rep 1 before rep 2), so stopping early leaves whole reps.
  let next = 0, finished = 0, failed = 0, spent = 0;
  const started = Date.now();
  async function worker() {
    while (next < jobs.length) {
      const j = jobs[next++];
      const t = Date.now();
      let row: ResultRow;
      try {
        const r = j.system === "jev" ? await runJev(j.c, j.model, keys[jevProvider!]!) : await runJudge(j.c, j.model, llm);
        row = { caseId: j.c.id, rep: j.rep, system: j.system, model: j.model, ok: true, costUsd: 0, ...r, ms: Date.now() - t, at: new Date().toISOString() };
      } catch (err) {
        failed++;
        row = { caseId: j.c.id, rep: j.rep, system: j.system, model: j.model, ok: false, costUsd: 0, ms: Date.now() - t, error: describeError(err), at: new Date().toISOString() };
        console.error(`  ✗ ${j.system} ${j.c.id} rep ${j.rep}: ${row.error}`);
      }
      spent += row.costUsd;
      fs.appendFileSync(out, JSON.stringify(row) + "\n");
      if (++finished % 10 === 0 || finished === jobs.length)
        console.log(`  ${finished}/${jobs.length} done, ${failed} failed, $${spent.toFixed(3)}, ${Math.round((Date.now() - started) / 1000)} s`);
    }
  }
  await Promise.all(Array.from({ length: Math.min(a.concurrency, jobs.length) }, worker));
  console.log(`Done. Report: npx tsx eval/gold/report.ts ${a.name}` + (failed ? ` (${failed} failed; run again to retry them)` : ""));
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
