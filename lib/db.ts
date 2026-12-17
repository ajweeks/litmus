// SQLite storage: the shared cache of checked claims, plus each chat's messages while a request
// for it is running. Chat history itself lives in the user's browser (lib/chatStore.ts); the
// route imports the chat at the start of a request and forgets it at the end, so prompts and
// replies aren't kept here. Claims are kept, so later chats can reuse their verdicts.
//
// Everything goes through the functions exported here, so swapping in a hosted
// Postgres (for a database shared between users) means reimplementing this file only.

import Database from "better-sqlite3";
import fs from "node:fs";
import path from "node:path";
import type {
  ChatMessage,
  ChatSummary,
  Claim,
  ClaimStatus,
  Source,
} from "./types";
import type { Feedback, Importance, ToolActivity } from "./types";
import { sharedVerdicts } from "./config";
import { sourceKey } from "./links";
import { CORRECTABLE_STATUSES, FINAL_STATUSES, isNotableProblem } from "./types";

/** No foreign keys to chats or messages: claims outlive the chat they came from. */
const claimsTable = (name: string) => `CREATE TABLE IF NOT EXISTS ${name} (
  id TEXT PRIMARY KEY,
  chat_id TEXT NOT NULL,
  message_id TEXT NOT NULL,
  quote TEXT NOT NULL,
  start_offset INTEGER NOT NULL,
  end_offset INTEGER NOT NULL,
  claim TEXT NOT NULL,
  category TEXT NOT NULL,
  strictness TEXT NOT NULL,
  status TEXT NOT NULL,
  confidence REAL,
  summary TEXT,
  correction TEXT,
  importance TEXT,
  volatility TEXT,
  expires_at INTEGER,
  superseded_by TEXT,
  duplicate_of TEXT,
  triage_confidence REAL,
  triage_model TEXT,
  triage_audit INTEGER NOT NULL DEFAULT 0,
  triage_inaccurate REAL,
  triage_unsure REAL,
  extractor_model TEXT NOT NULL,
  verifier_model TEXT,
  answer_model TEXT,
  contributed INTEGER NOT NULL DEFAULT 0,
  contributor TEXT,
  feedback TEXT,
  feedback_at INTEGER,
  feedback_contributor TEXT,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  search_count INTEGER NOT NULL DEFAULT 0,
  cost_usd REAL NOT NULL DEFAULT 0,
  reused_from TEXT,
  fed_back_in TEXT,
  error TEXT,
  created_at INTEGER NOT NULL,
  verified_at INTEGER
);`;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS chats (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
  role TEXT NOT NULL,
  content TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'normal',
  model TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS messages_chat ON messages(chat_id, created_at);

${claimsTable("claims")}

CREATE TABLE IF NOT EXISTS sources (
  id TEXT PRIMARY KEY,
  claim_id TEXT NOT NULL REFERENCES claims(id) ON DELETE CASCADE,
  url TEXT NOT NULL,
  title TEXT NOT NULL,
  quote TEXT NOT NULL,
  stance TEXT NOT NULL,
  retrieved INTEGER NOT NULL,
  cited_by_answer INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS sources_claim ON sources(claim_id);

-- Bug reports and suggestions from the in-app form, kept whether or not they could be emailed.
CREATE TABLE IF NOT EXISTS reports (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  message TEXT NOT NULL,
  email TEXT,
  user_agent TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS reports_created ON reports(created_at);

-- Undirected links between claims that concern the same proposition or topic.
CREATE TABLE IF NOT EXISTS claim_links (
  a TEXT NOT NULL REFERENCES claims(id) ON DELETE CASCADE,
  b TEXT NOT NULL REFERENCES claims(id) ON DELETE CASCADE,
  PRIMARY KEY (a, b)
);
CREATE INDEX IF NOT EXISTS claim_links_b ON claim_links(b);
`;

/**
 * The claims table only grows, so every lookup on it needs an index: by chat, by answer (the
 * summary and re-checks), and newest verdicts first (duplicate detection with shared verdicts).
 * Created after migrations, which may rebuild the table.
 */
const CLAIM_INDEXES = `
CREATE INDEX IF NOT EXISTS claims_chat ON claims(chat_id, created_at);
CREATE INDEX IF NOT EXISTS claims_message ON claims(message_id);
CREATE INDEX IF NOT EXISTS claims_status ON claims(status);
CREATE INDEX IF NOT EXISTS claims_verified ON claims(verified_at);
`;

/** Statements by SQL text, prepared once: preparing costs more than running most of these. */
const statements = new Map<string, Database.Statement>();

function statement(sql: string): Database.Statement {
  let s = statements.get(sql);
  if (!s) {
    s = getDb().prepare(sql);
    // Queries with a variable number of ids (`IN (?, ?, …)`) vary; keep the cache bounded.
    if (statements.size >= 500) statements.delete(statements.keys().next().value!);
    statements.set(sql, s);
  }
  return s;
}

/** A chat is only held while a request runs; one older than this was left by a crash or restart. */
const ORPHANED_CHAT_MS = 24 * 3_600_000;

let db: Database.Database | null = null;

function getDb(): Database.Database {
  if (db) return db;
  const file = process.env.FACTCHECK_DB_PATH || path.join(process.cwd(), "data", "factcheck.db");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  db = new Database(file);
  db.pragma("journal_mode = WAL");
  // Safe with WAL (a power cut can lose the last commits, never corrupt the file) and much faster
  // than FULL: every claim and verdict is its own small write.
  db.pragma("synchronous = NORMAL");
  // Another process (an eval, a backup) holding the write lock briefly shouldn't fail requests.
  db.pragma("busy_timeout = 5000");
  db.pragma("foreign_keys = ON");
  db.exec(SCHEMA);
  migrate(db);
  db.exec(CLAIM_INDEXES);
  // Chats are deleted when their last request ends; a crash skips that, so the prompts and replies
  // would stay on disk. Claims aren't tied to chats and are kept.
  db.prepare("DELETE FROM chats WHERE updated_at < ?").run(Date.now() - ORPHANED_CHAT_MS);
  return db;
}

/** Additive column changes for databases created by earlier versions. */
function migrate(d: Database.Database) {
  const columns = (table: string) =>
    (d.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name);
  const add = (table: string, cols: Record<string, string>) => {
    const have = columns(table);
    for (const [name, type] of Object.entries(cols))
      if (!have.includes(name)) d.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${type}`);
  };
  add("messages", {
    check_summary: "TEXT",
    tokens: "INTEGER NOT NULL DEFAULT 0",
    cost_usd: "REAL NOT NULL DEFAULT 0",
    check_tokens: "INTEGER NOT NULL DEFAULT 0",
    check_cost_usd: "REAL NOT NULL DEFAULT 0",
    thinking: "TEXT",
    thinking_ms: "INTEGER",
    activity: "TEXT",
    cited: "TEXT",
  });
  add("claims", CLAIM_COLUMNS);
  add("sources", { cited_by_answer: "INTEGER NOT NULL DEFAULT 0" });

  // Older databases tied claims to chats with ON DELETE CASCADE, so forgetting a chat after a
  // request would delete its claims. Rebuild the table without those keys (SQLite can't drop them).
  if ((d.prepare("PRAGMA foreign_key_list(claims)").all() as unknown[]).length) {
    const cols = columns("claims").join(", ");
    d.pragma("foreign_keys = OFF");
    d.transaction(() => {
      d.exec("DROP TABLE IF EXISTS claims_new");
      d.exec(claimsTable("claims_new"));
      add("claims_new", CLAIM_COLUMNS);
      d.exec(`INSERT INTO claims_new (${cols}) SELECT ${cols} FROM claims`);
      d.exec("DROP TABLE claims");
      d.exec("ALTER TABLE claims_new RENAME TO claims");
    })();
    d.pragma("foreign_keys = ON");
  }
}

const CLAIM_COLUMNS = {
  importance: "TEXT",
  volatility: "TEXT",
  expires_at: "INTEGER",
  superseded_by: "TEXT",
  duplicate_of: "TEXT",
  triage_confidence: "REAL",
  triage_model: "TEXT",
  triage_audit: "INTEGER NOT NULL DEFAULT 0",
  triage_inaccurate: "REAL",
  triage_unsure: "REAL",
  answer_model: "TEXT",
  contributed: "INTEGER NOT NULL DEFAULT 0",
  contributor: "TEXT",
  feedback: "TEXT",
  feedback_at: "INTEGER",
  feedback_contributor: "TEXT",
  answer_sources: "TEXT",
};

export const newId = (prefix: string) => `${prefix}_${crypto.randomUUID().replace(/-/g, "").slice(0, prefix === "chat" ? 32 : 16)}`;

// ---------- chats & messages ----------

type MessageRow = {
  id: string;
  chat_id: string;
  role: ChatMessage["role"];
  content: string;
  kind: ChatMessage["kind"];
  model: string | null;
  check_summary: string | null;
  created_at: number;
  tokens: number;
  cost_usd: number;
  check_tokens: number;
  check_cost_usd: number;
  thinking: string | null;
  thinking_ms: number | null;
  activity: string | null;
  cited: string | null;
};

function safeParse<T>(json: string): T | undefined {
  try {
    return JSON.parse(json) as T;
  } catch {
    return undefined;
  }
}

const toMessage = (r: MessageRow): ChatMessage => ({
  id: r.id,
  chatId: r.chat_id,
  role: r.role,
  content: r.content,
  kind: r.kind,
  model: r.model,
  checkSummary: r.check_summary,
  createdAt: r.created_at,
  usage: { tokens: r.tokens, costUsd: r.cost_usd, checkTokens: r.check_tokens, checkCostUsd: r.check_cost_usd },
  thinking: r.thinking,
  thinkingMs: r.thinking_ms,
  activity: r.activity ? safeParse<ToolActivity[]>(r.activity) : undefined,
  cited: r.cited ? safeParse<string[]>(r.cited) : undefined,
});

/** A server-side chat with a fresh id (the evals use this; the app imports chats from the browser). */
export function createChat(title: string): ChatSummary {
  const now = Date.now();
  const chat = { id: newId("chat"), title, createdAt: now, updatedAt: now };
  statement("INSERT INTO chats (id, title, created_at, updated_at) VALUES (?, ?, ?, ?)")
    .run(chat.id, chat.title, now, now);
  return chat;
}

export function deleteChat(id: string) {
  statement("DELETE FROM chats WHERE id = ?").run(id);
}

export function addMessage(m: Omit<ChatMessage, "id" | "createdAt" | "checkSummary">): ChatMessage {
  // Strictly increasing timestamps keep message order stable even within one millisecond.
  const last = statement("SELECT MAX(created_at) AS t FROM messages WHERE chat_id = ?")
    .get(m.chatId) as { t: number | null };
  const createdAt = Math.max(Date.now(), (last.t ?? 0) + 1);
  const msg: ChatMessage = { ...m, id: newId("msg"), checkSummary: null, createdAt };
  statement(
      "INSERT INTO messages (id, chat_id, role, content, kind, model, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    )
    .run(msg.id, msg.chatId, msg.role, msg.content, msg.kind, msg.model, msg.createdAt);
  statement("UPDATE chats SET updated_at = ? WHERE id = ?").run(createdAt, m.chatId);
  return msg;
}

export function updateMessageContent(id: string, content: string) {
  statement("UPDATE messages SET content = ? WHERE id = ?").run(content, id);
}

export function setMessageModel(id: string, model: string) {
  statement("UPDATE messages SET model = ? WHERE id = ?").run(model, id);
}

export function setThinking(id: string, thinking: string, ms: number | null) {
  statement("UPDATE messages SET thinking = ?, thinking_ms = ? WHERE id = ?").run(thinking, ms, id);
}

export function setActivity(id: string, activity: ToolActivity[]) {
  statement("UPDATE messages SET activity = ? WHERE id = ?").run(JSON.stringify(activity), id);
}

/** The pages a reply relied on (`ChatMessage.cited`). */
export function setCited(id: string, urls: string[]) {
  statement("UPDATE messages SET cited = ? WHERE id = ?").run(JSON.stringify(urls), id);
}

export function setMessageUsage(id: string, tokens: number, costUsd: number) {
  statement("UPDATE messages SET tokens = ?, cost_usd = ? WHERE id = ?").run(tokens, costUsd, id);
}

export function addCheckUsage(id: string, tokens: number, costUsd: number) {
  statement("UPDATE messages SET check_tokens = check_tokens + ?, check_cost_usd = check_cost_usd + ? WHERE id = ?")
    .run(tokens, costUsd, id);
}

export function setCheckSummary(id: string, summary: string | null) {
  statement("UPDATE messages SET check_summary = ? WHERE id = ?").run(summary, id);
}

export function deleteMessage(id: string) {
  statement("DELETE FROM messages WHERE id = ?").run(id);
}

export function getMessages(chatId: string): ChatMessage[] {
  const rows = statement("SELECT * FROM messages WHERE chat_id = ? ORDER BY created_at")
    .all(chatId) as MessageRow[];
  return rows.map(toMessage);
}

/** Request handlers supply the chat ID because message IDs come from the browser. */
export function getMessage(id: string, chatId?: string): ChatMessage | null {
  const row = (chatId === undefined
    ? statement("SELECT * FROM messages WHERE id = ?").get(id)
    : statement("SELECT * FROM messages WHERE id = ? AND chat_id = ?").get(id, chatId)) as MessageRow | undefined;
  return row ? toMessage(row) : null;
}

// ---------- claims ----------

type ClaimRow = {
  id: string;
  chat_id: string;
  message_id: string;
  quote: string;
  start_offset: number;
  end_offset: number;
  claim: string;
  category: Claim["category"];
  strictness: Claim["strictness"];
  status: ClaimStatus;
  confidence: number | null;
  summary: string | null;
  correction: string | null;
  importance: Claim["importance"];
  volatility: Claim["volatility"];
  expires_at: number | null;
  superseded_by: string | null;
  duplicate_of: string | null;
  triage_confidence: number | null;
  triage_model: string | null;
  triage_audit: number;
  triage_inaccurate: number | null;
  triage_unsure: number | null;
  extractor_model: string;
  verifier_model: string | null;
  answer_model: string | null;
  contributed: number;
  contributor: string | null;
  feedback: Claim["feedback"];
  feedback_at: number | null;
  feedback_contributor: string | null;
  input_tokens: number;
  output_tokens: number;
  search_count: number;
  cost_usd: number;
  reused_from: string | null;
  fed_back_in: string | null;
  error: string | null;
  created_at: number;
  verified_at: number | null;
  answer_sources: string | null;
};

type SourceRow = {
  id: string;
  claim_id: string;
  url: string;
  title: string;
  quote: string;
  stance: Source["stance"];
  retrieved: number;
  cited_by_answer: number;
};

function hydrate(rows: ClaimRow[]): Claim[] {
  if (rows.length === 0) return [];
  const ids = rows.map((r) => r.id);
  const marks = ids.map(() => "?").join(",");
  const sources = statement(`SELECT * FROM sources WHERE claim_id IN (${marks})`).all(...ids) as SourceRow[];
  const links = statement(`SELECT a, b FROM claim_links WHERE a IN (${marks}) OR b IN (${marks})`).all(...ids, ...ids) as {
    a: string;
    b: string;
  }[];

  // Group once. Scanning every source and link for each row made large reads quadratic.
  const byClaim = new Map<string, SourceRow[]>();
  const related = new Map<string, string[]>();
  function append<T>(map: Map<string, T[]>, id: string, value: T) {
    const group = map.get(id);
    if (group) group.push(value);
    else map.set(id, [value]);
  }
  for (const source of sources) append(byClaim, source.claim_id, source);
  for (const { a, b } of links) {
    append(related, a, b);
    append(related, b, a);
  }

  return rows.map((r) => ({
    id: r.id,
    chatId: r.chat_id,
    messageId: r.message_id,
    quote: r.quote,
    startOffset: r.start_offset,
    endOffset: r.end_offset,
    claim: r.claim,
    category: r.category,
    strictness: r.strictness,
    status: r.status,
    confidence: r.confidence,
    summary: r.summary,
    correction: r.correction,
    importance: r.importance,
    volatility: r.volatility,
    expiresAt: r.expires_at,
    supersededBy: r.superseded_by,
    duplicateOf: r.duplicate_of,
    triageConfidence: r.triage_confidence,
    triageModel: r.triage_model,
    triageAudit: !!r.triage_audit,
    triageInaccurate: r.triage_inaccurate,
    triageUnsure: r.triage_unsure,
    extractorModel: r.extractor_model,
    verifierModel: r.verifier_model,
    answerModel: r.answer_model,
    contributed: !!r.contributed,
    feedback: r.feedback === "agree" || r.feedback === "disagree" ? r.feedback : null,
    inputTokens: r.input_tokens,
    outputTokens: r.output_tokens,
    searchCount: r.search_count,
    costUsd: r.cost_usd,
    reusedFrom: r.reused_from,
    fedBackIn: r.fed_back_in,
    error: r.error,
    createdAt: r.created_at,
    verifiedAt: r.verified_at,
    answerSources: (r.answer_sources && safeParse<string[]>(r.answer_sources)) || [],
    sources: (byClaim.get(r.id) ?? []).map((s) => ({
      id: s.id,
      claimId: s.claim_id,
      url: s.url,
      title: s.title,
      quote: s.quote,
      stance: s.stance,
      retrieved: !!s.retrieved,
      citedByAnswer: !!s.cited_by_answer,
    })),
    relatedIds: related.get(r.id) ?? [],
  }));
}

export interface ClaimFilter {
  chatId?: string;
  messageId?: string;
  status?: ClaimStatus;
  category?: Claim["category"];
  verifierModel?: string;
  /** Case-insensitive text search over the claim and its quote. */
  q?: string;
  limit?: number;
}

export function listClaims(filter: ClaimFilter = {}): Claim[] {
  const where: string[] = [];
  const args: unknown[] = [];
  if (filter.messageId) {
    where.push("message_id = ?");
    args.push(filter.messageId);
  }
  if (filter.category) {
    where.push("category = ?");
    args.push(filter.category);
  }
  if (filter.verifierModel) {
    where.push("verifier_model = ?");
    args.push(filter.verifierModel);
  }
  if (filter.q) {
    const like = `%${filter.q.replace(/[\\%_]/g, "\\$&")}%`;
    where.push("(claim LIKE ? ESCAPE '\\' OR quote LIKE ? ESCAPE '\\')");
    args.push(like, like);
  }
  if (filter.chatId) {
    where.push("chat_id = ?");
    args.push(filter.chatId);
  }
  if (filter.status) {
    where.push("status = ?");
    args.push(filter.status);
  }
  const sql = `SELECT * FROM claims ${where.length ? "WHERE " + where.join(" AND ") : ""}
    ORDER BY created_at ${filter.chatId ? "ASC" : "DESC"} LIMIT ?`;
  const rows = statement(sql)
    .all(...args, Math.min(filter.limit ?? 1000, 5000)) as ClaimRow[];
  return hydrate(rows);
}

export function getClaim(id: string): Claim | null {
  const row = statement("SELECT * FROM claims WHERE id = ?").get(id) as ClaimRow | undefined;
  return row ? hydrate([row])[0] : null;
}

/** The extractor needs only the latest IDs and statements, in conversation order. */
export function recentChatClaims(chatId: string): Pick<Claim, "id" | "claim">[] {
  const rows = statement(
    "SELECT id, claim FROM claims WHERE chat_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1000",
  ).all(chatId) as Pick<Claim, "id" | "claim">[];
  return rows.reverse();
}

/**
 * Recent verified claims across all chats, offered to the extractor for de-duplication. Empty
 * when verdicts aren't shared between chats (FACTCHECK_SHARED_VERDICTS=off).
 */
export function recentVerifiedClaims(limit = 40): Pick<Claim, "id" | "claim" | "status">[] {
  if (!sharedVerdicts()) return [];
  const marks = FINAL_STATUSES.map(() => "?").join(",");
  return statement(
      `SELECT id, claim, status FROM claims WHERE status IN (${marks}) AND superseded_by IS NULL AND reused_from IS NULL
       ORDER BY verified_at DESC LIMIT ?`,
    )
    .all(...FINAL_STATUSES, limit) as Pick<Claim, "id" | "claim" | "status">[];
}

export type NewClaim = Pick<
  Claim,
  "chatId" | "messageId" | "quote" | "startOffset" | "endOffset" | "claim" | "category" | "strictness" | "extractorModel" | "duplicateOf"
> & {
  /** The model whose answer the claim was taken from. */
  answerModel?: string | null;
  /** Set when the user opted in to the public stats: their contributor hash (`contributorOf` in lib/contribute.ts). */
  contributor?: string | null;
};

export function insertClaim(c: NewClaim): Claim {
  const id = newId("clm");
  statement(
      `INSERT INTO claims (id, chat_id, message_id, quote, start_offset, end_offset, claim, category, strictness,
        status, duplicate_of, extractor_model, answer_model, contributed, contributor, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      id,
      c.chatId,
      c.messageId,
      c.quote,
      c.startOffset,
      c.endOffset,
      c.claim,
      c.category,
      c.strictness,
      c.duplicateOf,
      c.extractorModel,
      c.answerModel ?? null,
      c.contributor ? 1 : 0,
      c.contributor ?? null,
      Date.now(),
    );
  return getClaim(id)!;
}

export function setClaimStatus(id: string, status: ClaimStatus, error: string | null = null) {
  statement("UPDATE claims SET status = ?, error = ? WHERE id = ?").run(status, error, id);
}

export function saveVerdict(
  id: string,
  v: Pick<
    Claim,
    | "status"
    | "confidence"
    | "summary"
    | "correction"
    | "importance"
    | "volatility"
    | "expiresAt"
    | "verifierModel"
    | "inputTokens"
    | "outputTokens"
    | "searchCount"
    | "costUsd"
    | "reusedFrom"
  > & {
    sources: (Omit<Source, "id" | "claimId" | "citedByAnswer"> & { citedByAnswer?: boolean })[];
    /** The pages the checked answer relied on (`Claim.answerSources`). */
    answerSources?: string[];
  },
) {
  const d = getDb();
  d.transaction(() => {
    statement(
      `UPDATE claims SET status = ?, confidence = ?, summary = ?, correction = ?, importance = ?, volatility = ?,
        expires_at = ?, verifier_model = ?,
        input_tokens = input_tokens + ?, output_tokens = output_tokens + ?, search_count = search_count + ?,
        cost_usd = cost_usd + ?, reused_from = ?, error = NULL, verified_at = ?, answer_sources = ?,
        feedback = NULL, feedback_at = NULL, feedback_contributor = NULL
       WHERE id = ?`,
    ).run(
      v.status,
      v.confidence,
      v.summary,
      v.correction,
      v.importance,
      v.volatility,
      v.expiresAt,
      v.verifierModel,
      v.inputTokens,
      v.outputTokens,
      v.searchCount,
      v.costUsd,
      v.reusedFrom,
      Date.now(),
      JSON.stringify(v.answerSources ?? []),
      id,
    );
    statement("DELETE FROM sources WHERE claim_id = ?").run(id);
    const ins = statement(
      "INSERT INTO sources (id, claim_id, url, title, quote, stance, retrieved, cited_by_answer) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    );
    for (const s of v.sources)
      ins.run(newId("src"), id, s.url, s.title, s.quote, s.stance, s.retrieved ? 1 : 0, s.citedByAnswer ? 1 : 0);
  })();
}

/** Add usage that isn't tied to a verdict (e.g. this claim's share of an extraction call). */
export function addClaimUsage(id: string, inputTokens: number, outputTokens: number, costUsd: number) {
  statement(
      "UPDATE claims SET input_tokens = input_tokens + ?, output_tokens = output_tokens + ?, cost_usd = cost_usd + ? WHERE id = ?",
    )
    .run(inputTokens, outputTokens, costUsd, id);
}

export function setTriage(
  id: string,
  t: { confidence: number; inaccurate: number | null; unsure: number | null; model: string; audit: boolean; skip: boolean },
) {
  statement(
      `UPDATE claims SET triage_confidence = ?, triage_inaccurate = ?, triage_unsure = ?, triage_model = ?, triage_audit = ?,
        status = CASE WHEN ? THEN 'skipped' ELSE status END WHERE id = ?`,
    )
    .run(t.confidence, t.inaccurate, t.unsure, t.model, t.audit ? 1 : 0, t.skip ? 1 : 0, id);
}

/**
 * The user's verdict on a claim's verdict: "agree", "disagree", or null to take it back. A vote
 * is about the verdict it was given on, so a new verdict clears it (`saveVerdict`).
 * `contributor` is set when the user has opted in to the public stats (lib/contribute.ts).
 */
export function setFeedback(id: string, vote: Feedback | null, contributor: string | null) {
  statement("UPDATE claims SET feedback = ?, feedback_at = ?, feedback_contributor = ? WHERE id = ?")
    .run(vote, vote ? Date.now() : null, vote ? contributor : null, id);
}

/**
 * Correct the answer model on a message's claims, when the provider reports that a different
 * model answered than the one asked for (claims are extracted before the reply finishes).
 */
export function setAnswerModel(chatId: string, messageId: string, model: string) {
  statement("UPDATE claims SET answer_model = ? WHERE chat_id = ? AND message_id = ?").run(model, chatId, messageId);
}

/**
 * A streaming reply can cite a page after its early claims were checked. Correct the affected
 * verdicts' source attribution without replacing the verdict, its usage or the user's vote.
 */
export function reconcileAnswerSources(chatId: string, messageId: string, urls: string[]): Claim[] {
  const json = JSON.stringify(urls);
  return getDb().transaction(() => {
    const rows = statement(
      "UPDATE claims SET answer_sources = ? WHERE chat_id = ? AND message_id = ? AND answer_sources <> ? RETURNING *",
    ).all(json, chatId, messageId, json) as ClaimRow[];
    if (!rows.length) return [];
    const claims = hydrate(rows);
    const keys = new Set(urls.map(sourceKey));
    const update = statement("UPDATE sources SET cited_by_answer = ? WHERE id = ?");
    for (const claim of claims) {
      for (const source of claim.sources) {
        const cited = keys.has(sourceKey(source.url));
        if (source.citedByAnswer === cited) continue;
        update.run(cited ? 1 : 0, source.id);
        source.citedByAnswer = cited;
      }
    }
    return claims;
  })();
}

/** Mark an older verdict as replaced by a newer verification of the same proposition. */
export function supersede(oldId: string, newId: string) {
  statement("UPDATE claims SET superseded_by = ? WHERE id = ? AND id != ?").run(newId, oldId, newId);
}

export function linkClaims(a: string, b: string) {
  if (a === b) return;
  const [x, y] = a < b ? [a, b] : [b, a];
  statement("INSERT OR IGNORE INTO claim_links (a, b) VALUES (?, ?)").run(x, y);
}

/** Notable problem claims in a chat that have finished verifying but haven't been shown to the main model yet. */
export function unsentCorrections(chatId: string, minImportance: Importance): Claim[] {
  // Limit the corrections themselves. The first 1,000 claims may all have been sent already.
  const marks = CORRECTABLE_STATUSES.map(() => "?").join(",");
  const candidates = statement(
    `SELECT * FROM claims WHERE chat_id = ? AND fed_back_in IS NULL AND status IN (${marks}) ORDER BY created_at, rowid`,
  ).iterate(chatId, ...CORRECTABLE_STATUSES) as Iterable<ClaimRow>;
  const pending: ClaimRow[] = [];
  for (const row of candidates) {
    if (isNotableProblem(row, minImportance)) pending.push(row);
    if (pending.length === 1000) break;
  }
  return hydrate(pending);
}

export function markFedBack(claimIds: string[], messageId: string) {
  const stmt = statement("UPDATE claims SET fed_back_in = ? WHERE id = ?");
  getDb().transaction(() => claimIds.forEach((id) => stmt.run(messageId, id)))();
}

/**
 * Load a chat the browser sent so a request can run against it: the chat row and its messages
 * (claims are already here, in the shared cache). Existing rows are updated in place.
 */
export function importChat(
  chat: ChatSummary,
  messages: Pick<ChatMessage, "id" | "role" | "content" | "kind" | "model" | "createdAt">[],
) {
  const d = getDb();
  d.transaction(() => {
    statement(
      `INSERT INTO chats (id, title, created_at, updated_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET title = excluded.title, updated_at = excluded.updated_at`,
    ).run(chat.id, chat.title, chat.createdAt, chat.updatedAt);
    const put = statement(
      `INSERT INTO messages (id, chat_id, role, content, kind, model, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET content = excluded.content WHERE messages.chat_id = excluded.chat_id`,
    );
    for (const m of messages) put.run(m.id, chat.id, m.role, m.content, m.kind, m.model, m.createdAt);
  })();
}

/**
 * Claims by id, for a browser catching up on checks that finished while it was away. Only the
 * claims that belong to `chatId` are returned: a claim id alone is not enough to read a claim.
 */
export function getClaims(ids: string[], chatId: string): Claim[] {
  if (!ids.length) return [];
  const marks = ids.map(() => "?").join(",");
  const rows = statement(`SELECT * FROM claims WHERE chat_id = ? AND id IN (${marks})`)
    .all(chatId, ...ids) as ClaimRow[];
  return hydrate(rows);
}

export type ReportKind = "bug" | "suggestion";

export interface Report {
  id: string;
  kind: ReportKind;
  message: string;
  /** Where to reply, if the sender gave an address. */
  email: string | null;
  userAgent: string;
  createdAt: number;
}

export function addReport(r: Omit<Report, "id" | "createdAt">): Report {
  const report = { ...r, id: newId("rep"), createdAt: Date.now() };
  statement("INSERT INTO reports (id, kind, message, email, user_agent, created_at) VALUES (?, ?, ?, ?, ?, ?)").run(
    report.id,
    report.kind,
    report.message,
    report.email,
    report.userAgent,
    report.createdAt,
  );
  return report;
}

/** The newest reports first. */
export function listReports(limit = 50): Report[] {
  const rows = statement("SELECT * FROM reports ORDER BY created_at DESC LIMIT ?").all(limit) as {
    id: string;
    kind: ReportKind;
    message: string;
    email: string | null;
    user_agent: string;
    created_at: number;
  }[];
  return rows.map((r) => ({ id: r.id, kind: r.kind, message: r.message, email: r.email, userAgent: r.user_agent, createdAt: r.created_at }));
}
