// Runs the questions in questions.json through the real chat route (reply, claim extraction and
// checking) and saves each conversation as a transcript in out/<id>.json, in the same shape the
// browser stores chats in (ChatDetail). The transcripts give eval/gold/build.ts chat claims whose
// question is known, and are what example conversations for new users are picked from.
//
//   npx tsx eval/conversations/generate.ts                       # plan and cost estimate, calls nothing
//   npx tsx eval/conversations/generate.ts --go                  # spend money
//   npx tsx eval/conversations/generate.ts --only eiffel-basics,octopus-hearts --main claude-sonnet-5-5 --go
//
// Keys come from ANTHROPIC_API_KEY, OPENAI_API_KEY, GEMINI_API_KEY, OPENROUTER_API_KEY, ... (as for
// eval/gold/run.ts). Claims and verdicts go into data/factcheck.db like any chat's, so later chats can
// reuse them. Questions that already have a transcript are skipped; delete one to redo it.

import Database from "better-sqlite3";
import fs from "node:fs";
import path from "node:path";
import { POST } from "../../app/api/chat/route";
import { MODELS, providerOf } from "../../lib/models";
import { PROVIDER_IDS, type ApiKeys, type Provider } from "../../lib/providers";
import type { ChatDetail, ChatMessage, Claim, Settings, StreamEvent, Strictness } from "../../lib/types";

const HERE = __dirname;
const ROOT = path.join(HERE, "../..");
export const OUT_DIR = path.join(HERE, "out");

export interface Question {
  id: string;
  topic: string;
  style: string;
  /** The user's messages, sent one after another in the same chat. */
  turns: string[];
  /** A candidate example conversation for new users. */
  example?: boolean;
  /** The right answer changes over time: fine for testing, not for examples. */
  volatile?: boolean;
}

function args() {
  const a = {
    go: false,
    main: "claude-haiku-5-5",
    checker: "claude-haiku-5-5",
    strictness: "facts" as Strictness,
    only: null as Set<string> | null,
    limit: Infinity,
    concurrency: 2,
  };
  const argv = process.argv.slice(2);
  for (let i = 0; i < argv.length; i++) {
    const v = argv[i + 1];
    if (argv[i] === "--go") a.go = true;
    else if (argv[i] === "--main") (a.main = v), i++;
    else if (argv[i] === "--checker") (a.checker = v), i++;
    else if (argv[i] === "--strictness") (a.strictness = v as Strictness), i++;
    else if (argv[i] === "--only") (a.only = new Set(v.split(","))), i++;
    else if (argv[i] === "--limit") (a.limit = Number(v)), i++;
    else if (argv[i] === "--concurrency") (a.concurrency = Number(v)), i++;
    else throw new Error(`unknown argument ${argv[i]}`);
  }
  if (!["facts", "judgments", "critique"].includes(a.strictness)) throw new Error("--strictness must be facts, judgments or critique");
  if (!(a.concurrency >= 1)) throw new Error("--concurrency must be at least 1");
  return a;
}

export function loadQuestions(): Question[] {
  const qs = JSON.parse(fs.readFileSync(path.join(HERE, "questions.json"), "utf8")) as Question[];
  const ids = new Set<string>();
  for (const q of qs) {
    if (!/^[a-z0-9-]+$/.test(q.id)) throw new Error(`bad question id "${q.id}"`);
    if (ids.has(q.id)) throw new Error(`duplicate question id "${q.id}"`);
    if (!q.turns?.length || q.turns.some((t) => typeof t !== "string" || !t.trim())) throw new Error(`question "${q.id}" has no turns`);
    ids.add(q.id);
  }
  return qs;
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

const newId = (prefix: string) => `${prefix}_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;

/**
 * Rough cost of one turn from your own history: the mean main-model cost of a reply plus the mean
 * checking cost of a reply's claims. Null without enough history.
 */
function turnCostEstimate(): { usd: number; basis: string } | null {
  const file = path.join(ROOT, "data/factcheck.db");
  if (!fs.existsSync(file)) return null;
  const db = new Database(file, { readonly: true, fileMustExist: true });
  try {
    const check = db
      .prepare(`SELECT avg(c) c, count(*) n FROM (SELECT sum(cost_usd) c FROM claims WHERE reused_from IS NULL GROUP BY message_id)`)
      .get() as { c: number | null; n: number };
    const reply = db.prepare(`SELECT avg(cost_usd) c, count(*) n FROM messages WHERE role = 'assistant' AND cost_usd > 0`).get() as {
      c: number | null;
      n: number;
    };
    if (!check.c || check.n < 5) return null;
    const main = reply.c && reply.n >= 3 ? reply.c : 0.02;
    return { usd: check.c + main, basis: `mean checking cost of ${check.n} replies in data/factcheck.db, plus ${reply.n >= 3 ? "the mean" : "a guessed"} reply cost` };
  } finally {
    db.close();
  }
}

/** Every event of an NDJSON response, in order. */
async function readEvents(res: Response): Promise<StreamEvent[]> {
  return (await res.text())
    .split("\n")
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l) as StreamEvent);
}

async function converse(q: Question, settings: Partial<Settings>, keys: ApiKeys): Promise<{ chat: ChatDetail; costUsd: number; errors: string[] }> {
  const now = Date.now();
  const chat: ChatDetail = { chat: { id: newId("chat"), title: q.turns[0].slice(0, 80), createdAt: now, updatedAt: now }, messages: [], claims: [] };
  const claims = new Map<string, Claim>();
  const errors: string[] = [];
  let costUsd = 0;
  const headers: Record<string, string> = { "content-type": "application/json" };
  for (const [p, k] of Object.entries(keys)) headers[`x-key-${p}`] = k;

  for (const content of q.turns) {
    const body = {
      chat: chat.chat,
      messages: chat.messages.map(({ id, role, content, kind, model, createdAt }) => ({ id, role, content, kind, model, createdAt })),
      content,
      settings,
    };
    const res = await POST(new Request("http://localhost/api/chat", { method: "POST", headers, body: JSON.stringify(body) }));
    if (res.status !== 200) throw new Error(`chat route answered ${res.status}: ${await res.text()}`);
    let assistant: ChatMessage | null = null;
    for (const e of await readEvents(res)) {
      if (e.type === "meta") chat.messages.push(...[e.userMessage, e.systemMessage].filter((m): m is ChatMessage => !!m));
      else if (e.type === "message_done") assistant = e.message;
      else if (e.type === "claim") claims.set(e.claim.id, e.claim);
      else if (e.type === "title") chat.chat.title = e.title;
      else if (e.type === "error") errors.push(e.message);
    }
    if (!assistant) throw new Error(`no reply to "${content.slice(0, 60)}"${errors.length ? `: ${errors.join("; ")}` : ""}`);
    chat.messages.push(assistant);
    costUsd += assistant.usage?.costUsd ?? 0;
  }
  chat.claims = [...claims.values()];
  costUsd += chat.claims.reduce((s, c) => s + c.costUsd, 0);
  chat.chat.updatedAt = Date.now();
  return { chat, costUsd, errors };
}

async function main() {
  const a = args();
  // The script is its own user: no sign-in, whatever the local .env says.
  delete process.env.ACCESS_PASSWORD;
  delete process.env.TURNSTILE_SITE_KEY;
  delete process.env.TURNSTILE_SECRET_KEY;

  for (const m of [a.main, a.checker]) if (!MODELS.some((x) => x.id === m) && !m.startsWith("openrouter:")) console.warn(`Note: ${m} isn't in lib/models.ts.`);
  let qs = loadQuestions();
  if (a.only) {
    const unknown = [...a.only].filter((id) => !qs.some((q) => q.id === id));
    if (unknown.length) throw new Error(`no such question: ${unknown.join(", ")}`);
    qs = qs.filter((q) => a.only!.has(q.id));
  }
  const todo = qs.filter((q) => !fs.existsSync(path.join(OUT_DIR, `${q.id}.json`))).slice(0, a.limit);
  const turns = todo.reduce((n, q) => n + q.turns.length, 0);

  const keys = keysFromEnv();
  const missing = [...new Set([providerOf(a.main), providerOf(a.checker)])].filter((p) => !keys[p]);
  const est = turnCostEstimate();
  console.log(`${qs.length} questions, ${qs.length - todo.length} already done: ${todo.length} conversations, ${turns} turns to run.`);
  console.log(`  Chat ${a.main}, checked by ${a.checker} at "${a.strictness}".`);
  if (est) console.log(`  About $${(turns * est.usd).toFixed(2)} ($${est.usd.toFixed(3)} a turn, from ${est.basis}).`);
  else console.log("  No cost estimate: not enough history in data/factcheck.db.");
  if (missing.length) console.log(`  Missing keys: ${missing.map((p) => `${p.toUpperCase()}_API_KEY`).join(", ")}`);
  if (!todo.length) return console.log("Nothing left to run.");
  if (!a.go) return console.log("Plan only. Add --go to run it.");
  if (missing.length) throw new Error("set the missing keys first");

  fs.mkdirSync(OUT_DIR, { recursive: true });
  const settings: Partial<Settings> = { mainModel: a.main, checkerModel: a.checker, strictness: a.strictness, triageModel: "" };
  let next = 0, spent = 0, failed = 0;
  async function worker() {
    while (next < todo.length) {
      const q = todo[next++];
      const t = Date.now();
      try {
        const r = await converse(q, settings, keys);
        // Written whole at the end, so an interrupted run leaves no half transcript to skip next time.
        fs.writeFileSync(path.join(OUT_DIR, `${q.id}.json`), JSON.stringify({ question: q, ...r.chat }, null, 1) + "\n");
        spent += r.costUsd;
        const problems = r.chat.claims.filter((c) => ["partially_supported", "misleading", "refuted"].includes(c.status)).length;
        console.log(
          `  ✓ ${q.id}: ${r.chat.claims.length} claims, ${problems} flagged, $${r.costUsd.toFixed(3)}, ${Math.round((Date.now() - t) / 1000)} s` +
            (r.errors.length ? ` (errors: ${r.errors.join("; ")})` : ""),
        );
      } catch (err) {
        failed++;
        console.error(`  ✗ ${q.id}: ${err instanceof Error ? err.message : err}`);
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(a.concurrency, todo.length) }, worker));
  console.log(`Done: $${spent.toFixed(2)} spent${failed ? `, ${failed} failed (run again to retry them)` : ""}. Transcripts in ${path.relative(ROOT, OUT_DIR)}/.`);
}

if (require.main === module)
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
