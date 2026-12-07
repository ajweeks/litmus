// Builds or extends eval/gold/cases.json from two sources:
//   - the 56 hand-written cases in eval/verifier/cases.json (their labels become hints for you to check);
//   - claims from your own chats in data/factcheck.db, sampled so every kind is represented: all the
//     errors the app found, all the claims Jev let skip, unverifiables, and supported claims spread
//     across Jev's scores.
// Chat cases need the user's question. It's looked up in the database's messages, in the transcripts
// eval/conversations/generate.ts writes, and in an export of the browser's chats (--chats; see
// questions.ts for how to make one). Existing cases get theirs filled
// in (or refreshed, if how questions are written has changed); unlabelled, unflagged chat cases whose
// question can't be found are dropped and replaced by claims
// whose question is known. Labels and flags are never changed or removed.
//
//   npx tsx eval/gold/build.ts [--chat 100] [--seed 1] [--db data/factcheck.db] [--chats litmus-chats.json] [--dry-run]
//
// Offline: reads local files only.

import Database from "better-sqlite3";
import fs from "node:fs";
import path from "node:path";
import { CASES_PATH, loadCases, saveCases, type GoldCase, type HintSource } from "./cases";
import { askedAtByReply, questionsByReply, readChatExport } from "./questions";
import type { Importance, Verdict } from "./stats";

const ROOT = path.join(__dirname, "../..");

function args() {
  const a = { chat: 100, seed: 1, db: path.join(ROOT, "data/factcheck.db"), chats: null as string | null, dryRun: false };
  const argv = process.argv.slice(2);
  for (let i = 0; i < argv.length; i++) {
    const v = argv[i + 1];
    if (argv[i] === "--chat") (a.chat = Number(v)), i++;
    else if (argv[i] === "--seed") (a.seed = Number(v)), i++;
    else if (argv[i] === "--db") (a.db = path.resolve(v)), i++;
    else if (argv[i] === "--chats") (a.chats = path.resolve(v)), i++;
    else if (argv[i] === "--dry-run") a.dryRun = true;
    else throw new Error(`unknown argument ${argv[i]}`);
  }
  if (!Number.isInteger(a.chat) || a.chat < 0) throw new Error("--chat must be a whole number");
  return a;
}

/** Small seeded PRNG (mulberry32), so a rebuild with the same seed picks the same claims. */
function rng(seed: number) {
  return () => {
    seed |= 0;
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function shuffle<T>(xs: T[], rand: () => number) {
  const a = [...xs];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

const norm = (s: string) => s.toLowerCase().replace(/\s+/g, " ").trim();

function fromVerifierEval(): GoldCase[] {
  const old = JSON.parse(fs.readFileSync(path.join(ROOT, "eval/verifier/cases.json"), "utf8"));
  return old.map((c: any): GoldCase => ({
    id: `v-${c.id}`,
    origin: "verifier-eval",
    claim: c.claim,
    quote: c.claim,
    question: c.context ?? "",
    strictness: c.tags?.[1] ?? "facts",
    hints: {
      proposed: {
        verdict: c.expected as Verdict,
        acceptable: c.acceptable as Verdict[],
        importance: (c.importance ?? null) as Importance[] | null,
        rationale: c.rationale ?? "",
      },
    },
    label: null,
    flag: null,
  }));
}

/**
 * The question behind every assistant reply we can find, by message id: from the database's stored
 * messages and, if given, the browser export. Claim ids map to their reply in `claimReply`.
 */
function loadQuestions(dbPath: string, exportPath: string | null) {
  const byReply = new Map<string, string>();
  const timeByReply = new Map<string, number>();
  const claimReply = new Map<string, string>();
  if (fs.existsSync(dbPath)) {
    const db = new Database(dbPath, { readonly: true, fileMustExist: true });
    const msgs = (db.prepare(`SELECT id, chat_id, role, kind, content, created_at FROM messages ORDER BY chat_id, created_at`).all() as {
      id: string; chat_id: string; role: "user" | "assistant"; kind: "normal" | "corrections" | "correction_request"; content: string; created_at: number;
    }[]).map((m) => ({ ...m, createdAt: m.created_at }));
    const chats = new Map<string, typeof msgs>();
    for (const m of msgs) chats.set(m.chat_id, [...(chats.get(m.chat_id) ?? []), m]);
    for (const list of chats.values()) {
      for (const [k, v] of questionsByReply(list)) byReply.set(k, v);
      for (const [k, v] of askedAtByReply(list)) timeByReply.set(k, v);
    }
    for (const r of db.prepare(`SELECT id, message_id FROM claims`).all() as { id: string; message_id: string }[])
      claimReply.set(r.id, r.message_id);
    db.close();
  }
  // Generated conversations, then the browser's copy: both are full records, so they win over the database's.
  const transcripts = path.join(ROOT, "eval/conversations/out");
  for (const p of [fs.existsSync(transcripts) ? transcripts : null, exportPath]) {
    if (!p) continue;
    const chats = readChatExport(p);
    for (const c of chats) {
      for (const [k, v] of questionsByReply(c.messages)) byReply.set(k, v);
      for (const [k, v] of askedAtByReply(c.messages)) timeByReply.set(k, v);
    }
    console.log(`Read ${chats.length} chats from ${path.relative(ROOT, p)}.`);
  }
  return {
    questionOf: (claimId: string) => byReply.get(claimReply.get(claimId) ?? "") ?? "",
    askedAtOf: (claimId: string) => timeByReply.get(claimReply.get(claimId) ?? "") ?? null,
  };
}

interface Row {
  id: string;
  claim: string;
  quote: string;
  strictness: GoldCase["strictness"];
  status: string;
  confidence: number | null;
  importance: string | null;
  summary: string | null;
  correction: string | null;
  triage_confidence: number | null;
  verifier_model: string | null;
}

function fromChats(dbPath: string, want: number, seed: number, taken: Set<string>, questionOf: (claimId: string) => string, askedAtOf: (claimId: string) => number | null): GoldCase[] {
  if (!want) return [];
  if (!fs.existsSync(dbPath)) {
    console.warn(`No database at ${dbPath}; adding no chat claims.`);
    return [];
  }
  const db = new Database(dbPath, { readonly: true, fileMustExist: true });
  // Originals only: copies of reused verdicts and duplicates would repeat a claim.
  const rows = db
    .prepare(
      `SELECT id, claim, quote, strictness, status, confidence, importance, summary, correction,
              triage_confidence, verifier_model
       FROM claims
       WHERE reused_from IS NULL AND duplicate_of IS NULL
         AND status IN ('supported','partially_supported','misleading','refuted','unverifiable','skipped')
       ORDER BY created_at`,
    )
    .all() as Row[];
  const sourcesOf = db.prepare(`SELECT url, title, quote, stance FROM sources WHERE claim_id = ?`);

  // One row per proposition, none already in the file, and only claims whose question is known.
  const seen = new Set(taken);
  const unique = rows.filter((r) => {
    if (!questionOf(r.id)) return false;
    const k = norm(r.claim);
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });

  const rand = rng(seed);
  const errors = unique.filter((r) => ["partially_supported", "misleading", "refuted"].includes(r.status));
  const skipped = unique.filter((r) => r.status === "skipped");
  const unverifiable = unique.filter((r) => r.status === "unverifiable");
  const supported = unique.filter((r) => r.status === "supported");
  // Supported claims by Jev score, so the calibration curve has points everywhere.
  const bands = [
    supported.filter((r) => r.triage_confidence === null),
    supported.filter((r) => r.triage_confidence !== null && r.triage_confidence < 0.5),
    supported.filter((r) => r.triage_confidence !== null && r.triage_confidence >= 0.5 && r.triage_confidence < 0.8),
    supported.filter((r) => r.triage_confidence !== null && r.triage_confidence >= 0.8),
  ].map((b) => shuffle(b, rand));

  // Rarer groups first: errors and Jev's skips carry the most information.
  const picked: Row[] = [];
  const take = (xs: Row[], n: number) => picked.push(...xs.slice(0, Math.max(0, Math.min(n, want - picked.length))));
  take(shuffle(skipped, rand), want);
  take(shuffle(errors, rand), Math.ceil(want * 0.35));
  take(shuffle(unverifiable, rand), Math.ceil(want * 0.12));
  // Round-robin over the score bands for the rest.
  for (let i = 0; picked.length < want && bands.some((b) => i < b.length); i++)
    for (const b of bands) if (i < b.length && picked.length < want) picked.push(b[i]);

  const cases = picked.map((r): GoldCase => ({
    id: `c-${r.id}`,
    origin: "chat",
    claim: r.claim,
    quote: r.quote,
    question: questionOf(r.id),
    askedAt: askedAtOf(r.id),
    strictness: r.strictness,
    hints: {
      app: {
        status: r.status,
        confidence: r.confidence,
        importance: r.importance,
        summary: r.summary,
        correction: r.correction,
        jev: r.triage_confidence,
        verifierModel: r.verifier_model,
        sources: sourcesOf.all(r.id) as HintSource[],
      },
    },
    label: null,
    flag: null,
  }));
  db.close();
  return shuffle(cases, rand); // so the review order doesn't group errors together
}

function main() {
  const a = args();
  const { questionOf, askedAtOf } = loadQuestions(a.db, a.chats);

  // Give chat cases their question, or refresh it; drop the ones still without one, unless you've
  // labelled or flagged them. A question that can't be looked up again is kept as it is.
  let filled = 0, refreshed = 0, dated = 0;
  const dropped: GoldCase[] = [];
  const existing = loadCases().flatMap((c) => {
    if (c.origin !== "chat") return [c];
    const q = questionOf(c.id.replace(/^c-/, ""));
    const t = askedAtOf(c.id.replace(/^c-/, "")) ?? c.askedAt ?? null;
    if (t !== (c.askedAt ?? null)) dated++, (c = { ...c, askedAt: t });
    if (q && q !== c.question) return c.question ? refreshed++ : filled++, [{ ...c, question: q }];
    if (q || c.question || c.label || c.flag) return [c];
    dropped.push(c);
    return [];
  });
  const ids = new Set(existing.map((c) => c.id));
  const texts = new Set(existing.map((c) => norm(c.claim)));

  const added: GoldCase[] = [];
  for (const c of fromVerifierEval())
    if (!ids.has(c.id) && !texts.has(norm(c.claim))) added.push(c), texts.add(norm(c.claim));

  const haveChat = existing.filter((c) => c.origin === "chat").length;
  // Dropped claims can't come back: they have no question.
  for (const c of fromChats(a.db, Math.max(0, a.chat - haveChat), a.seed, texts, questionOf, askedAtOf))
    if (!ids.has(c.id)) added.push(c);

  if (a.dryRun) console.log("Dry run: nothing saved.");
  else saveCases([...existing, ...added]);
  const all = existing.length + added.length;
  const done = existing.filter((c) => c.label).length;
  console.log(`${path.relative(ROOT, CASES_PATH)}: ${all} cases (${added.length} new), ${done} labelled.`);
  if (filled) console.log(`Filled in the question for ${filled} chat cases.`);
  if (refreshed) console.log(`Updated the question for ${refreshed} chat cases.`);
  if (dated) console.log(`Recorded when the question was asked for ${dated} chat cases.`);
  if (dropped.length) console.log(`Dropped ${dropped.length} chat cases whose question couldn't be found.`);
  const kept = existing.filter((c) => c.origin === "chat" && !c.question).length;
  if (kept) console.log(`${kept} labelled or flagged chat cases still have no question.`);
  const chatCases = existing.filter((c) => c.origin === "chat").length + added.filter((c) => c.origin === "chat").length;
  if (chatCases < a.chat) console.log(`Only ${chatCases} of ${a.chat} chat cases: no more claims with a known question.`);
}

main();
