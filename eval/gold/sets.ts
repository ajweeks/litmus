// Per-model verified sets. Each model family (Claude, GPT, Gemini) gets a few claims it gave a verdict
// on; you verify each verdict once in the review page (right, or wrong and what it should be), and that
// becomes the case's label. A model is only ever run against its own set, so every comparison is
// "this model now" against "this model's verified answers".
//
//   npx tsx eval/gold/sets.ts                # pick the sets (offline) and show what's left to do
//   npx tsx eval/gold/sets.ts --go           # also get Gemini's verdicts for its set (paid, ~$1.50)
//   npx tsx eval/gold/sets.ts --size 12      # cases per set (default 12; only ever adds)
//
// Claude's and GPT's verdicts come from your chats (the app's verdict when it checked the claim).
// Gemini hasn't checked any of your claims, so its set gets fresh verdicts from SET_MODELS.gemini.

import { checkContext, verifyText } from "../../lib/factcheck";
import { Llm } from "../../lib/llm";
import { priceOf, providerOf } from "../../lib/models";
import { PROVIDER_IDS, type ApiKeys, type Provider } from "../../lib/providers";
import { loadCases, saveCases, usable, type GoldCase, type HintSource } from "./cases";
import { isProblem } from "./stats";

export const FAMILIES = ["claude", "gpt", "gemini"] as const;
export type Family = (typeof FAMILIES)[number];

/** The model each set tests, and the only one ever compared with it. */
export const SET_MODELS: Record<Family, string> = {
  claude: "claude-haiku-5-5",
  gpt: "openrouter:openai/gpt-6-luna",
  gemini: "openrouter:google/gemini-4-argon",
};

/** The verdict the set's model gave, which you verify. */
export interface ModelVerdict {
  model: string;
  verdict: string;
  importance: string | null;
  confidence: number | null;
  summary: string | null;
  correction: string | null;
  sources: HintSource[];
}

/** A case's place in a per-model set. `verdict` is null until the model has checked it (Gemini). */
export interface SetMembership {
  family: Family;
  verdict: ModelVerdict | null;
}

const VERDICT_STATUSES = new Set(["supported", "partially_supported", "misleading", "refuted", "unverifiable"]);

/** A stable pseudo-random order for case ids (FNV-1a), so picking again picks the same cases. */
export const hash = (s: string) => {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193) >>> 0;
  return h;
};
const stable = (a: GoldCase, b: GoldCase) => Number(!!b.label) - Number(!!a.label) || hash(a.id) - hash(b.id) || a.id.localeCompare(b.id);

/** The app's verdict on a chat case, if it gave one (not skipped by Jev, not failed). */
function appVerdict(c: GoldCase): ModelVerdict | null {
  const a = c.hints?.app;
  if (!a || !a.verifierModel || !VERDICT_STATUSES.has(a.status)) return null;
  return {
    model: a.verifierModel,
    verdict: a.status,
    importance: a.importance,
    confidence: a.confidence,
    summary: a.summary,
    correction: a.correction,
    sources: a.sources ?? [],
  };
}

/**
 * Take `n` cases for a set, half the model flagged and half it didn't (more of one kind if the other
 * runs short), so both its false alarms and its misses get checked. Cases you've labelled come first.
 */
function pickHalves(pool: GoldCase[], flagged: (c: GoldCase) => boolean, n: number): GoldCase[] {
  const yes = pool.filter(flagged).sort(stable);
  const no = pool.filter((c) => !flagged(c)).sort(stable);
  const half = Math.ceil(n / 2);
  const a = yes.slice(0, Math.max(half, n - no.length));
  return [...a, ...no.slice(0, n - a.length)];
}

/**
 * Add cases to each set until it has `size`. Never removes or reassigns a case, and a case is in one
 * set at most. Returns the cases with memberships set (a new array; the input isn't changed).
 */
export function assignSets(cases: GoldCase[], size: number): GoldCase[] {
  const out = cases.map((c) => ({ ...c }));
  const free = () => out.filter((c) => usable(c) && c.origin === "chat" && !c.set);
  for (const family of ["claude", "gpt"] as const) {
    const have = out.filter((c) => c.set?.family === family).length;
    if (have >= size) continue;
    const pool = free().filter((c) => appVerdict(c)?.model === SET_MODELS[family]);
    for (const c of pickHalves(pool, (x) => isProblem(x.hints.app!.status), size - have)) c.set = { family, verdict: appVerdict(c) };
  }
  // Gemini checks claims fresh. Half of them other models flagged, so it meets real errors too.
  const have = out.filter((c) => c.set?.family === "gemini").length;
  if (have < size) {
    const pool = free().filter((c) => appVerdict(c));
    for (const c of pickHalves(pool, (x) => isProblem(x.hints.app!.status), size - have)) c.set = { family: "gemini", verdict: null };
  }
  return out;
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

/** A rough cost of one check, from list prices: a search-heavy prompt, a short verdict, a few searches. */
function checkCostGuess(model: string) {
  const p = priceOf(model.replace(/^openrouter:[\w.-]+\//, ""));
  return (20_000 * p.input + 1_500 * p.output) / 1e6 + 0.03;
}

const NO_QUESTION = "The user's question wasn't recorded.";

async function main() {
  const argv = process.argv.slice(2);
  let size = 12, go = false;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--go") go = true;
    else if (argv[i] === "--size") size = Number(argv[++i]);
    else throw new Error(`unknown argument ${argv[i]}`);
  }
  if (!Number.isInteger(size) || size < 1 || size > 50) throw new Error("--size must be a whole number from 1 to 50");

  let cases = assignSets(loadCases(), size);
  saveCases(cases);
  for (const f of FAMILIES) {
    const set = cases.filter((c) => c.set?.family === f && usable(c));
    const flagged = set.filter((c) => c.set!.verdict && isProblem(c.set!.verdict.verdict)).length;
    console.log(
      `${f.padEnd(6)} ${SET_MODELS[f]}: ${set.length} cases (${flagged} flagged by it), ` +
        `${set.filter((c) => c.label).length} verified, ${set.filter((c) => !c.set!.verdict).length} still need its verdict`,
    );
  }

  const todo = cases.filter((c) => c.set && !c.set.verdict && usable(c));
  if (!todo.length) return console.log("Next: verify the sets in the review page (npx tsx eval/gold/review.ts).");
  const model = SET_MODELS.gemini;
  console.log(`Getting ${todo.length} verdicts from ${model}: about $${(todo.length * checkCostGuess(model)).toFixed(2)}.`);
  if (!go) return console.log("Plan only. Add --go to run it.");
  const keys = keysFromEnv();
  if (!keys[providerOf(model)]) throw new Error(`set ${providerOf(model).toUpperCase()}_API_KEY first`);
  const llm = new Llm(keys);

  let spent = 0;
  for (const c of todo) {
    try {
      const context = checkContext({ question: c.question || NO_QUESTION, excerpt: c.quote, askedAt: c.askedAt });
      const v = await verifyText({ llm, model, claim: c.claim, quote: c.quote, context, strictness: c.strictness });
      spent += v.costUsd;
      const verdict: ModelVerdict = {
        model,
        verdict: v.verdict.verdict,
        importance: isProblem(v.verdict.verdict) ? v.verdict.importance : null,
        confidence: v.verdict.confidence,
        summary: v.verdict.summary,
        correction: v.verdict.correction || null,
        sources: v.sources.map((s) => ({ url: s.url, title: s.title, quote: s.quote, stance: s.stance })),
      };
      // Load fresh and change only this case, so labels saved in the review page meanwhile are kept.
      cases = loadCases();
      const target = cases.find((x) => x.id === c.id);
      if (target?.set) target.set.verdict = verdict;
      saveCases(cases);
      console.log(`  ✓ ${c.id}: ${verdict.verdict}${verdict.importance ? ` (${verdict.importance})` : ""}, $${v.costUsd.toFixed(3)}`);
    } catch (err) {
      console.error(`  ✗ ${c.id}: ${err instanceof Error ? err.message : err}`);
    }
  }
  console.log(`Done: $${spent.toFixed(2)}. Run again to retry any that failed. Next: verify the sets in the review page.`);
}

if (require.main === module)
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
