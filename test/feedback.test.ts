// Agreeing or disagreeing with a verdict (POST /api/claims/[id]/feedback): who may vote, what's
// stored, and that a new verdict clears the vote.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import Database from "better-sqlite3";
import { useTempDb, jsonRequest, newId } from "./helpers";

const file = useTempDb();
process.env.TRUST_PROXY = "1";
process.env.CONTRIBUTOR_SECRET = "0123456789abcdef0123456789abcdef";
import * as db from "../lib/db";
import { POST } from "../app/api/claims/[id]/feedback/route";
import type { Claim } from "../lib/types";

const VERDICT = {
  status: "refuted" as const,
  confidence: 0.9,
  summary: "Finished in 1889.",
  correction: null,
  importance: "major" as const,
  volatility: "stable" as const,
  expiresAt: null,
  verifierModel: "claude-haiku-5-5",
  inputTokens: 1,
  outputTokens: 1,
  searchCount: 1,
  costUsd: 0,
  reusedFrom: null,
  sources: [],
};

function claim(verified = true): Claim {
  const c = db.insertClaim({
    chatId: newId("chat"),
    messageId: newId("msg"),
    quote: "completed in 1887",
    startOffset: 0,
    endOffset: 17,
    claim: "The Eiffel Tower was completed in 1887.",
    category: "empirical",
    strictness: "facts",
    extractorModel: "test",
    duplicateOf: null,
  });
  if (verified) db.saveVerdict(c.id, VERDICT);
  return db.getClaim(c.id)!;
}

const vote = (id: string, body: Record<string, unknown>, ip = "203.0.113.7") =>
  POST(jsonRequest(`http://localhost/api/claims/${id}/feedback`, body, { "cf-connecting-ip": ip }), {
    params: Promise.resolve({ id }),
  });

/** The stored vote's contributor hash, which the API never returns. */
const voter = (id: string) =>
  (new Database(file, { readonly: true }).prepare("SELECT feedback_contributor AS c FROM claims WHERE id = ?").get(id) as { c: string | null }).c;

describe("feedback on a verdict", () => {
  it("records a vote, answers the claim, and takes it back", async () => {
    const c = claim();
    const res = await vote(c.id, { chatId: c.chatId, vote: "disagree" });
    assert.equal(res.status, 200);
    assert.equal(((await res.json()) as Claim).feedback, "disagree");
    assert.equal(db.getClaim(c.id)!.feedback, "disagree");

    await vote(c.id, { chatId: c.chatId, vote: "agree" });
    assert.equal(db.getClaim(c.id)!.feedback, "agree");

    await vote(c.id, { chatId: c.chatId, vote: null });
    assert.equal(db.getClaim(c.id)!.feedback, null);
  });

  it("needs the claim's own chat id", async () => {
    const c = claim();
    assert.equal((await vote(c.id, { chatId: newId("chat"), vote: "agree" })).status, 404);
    assert.equal((await vote(c.id, { vote: "agree" })).status, 404);
    assert.equal((await vote("clm_doesnotexist00", { chatId: c.chatId, vote: "agree" })).status, 404);
    assert.equal(db.getClaim(c.id)!.feedback, null);
  });

  it("rejects anything but agree, disagree or null", async () => {
    const c = claim();
    for (const v of ["yes", 1, true, undefined])
      assert.equal((await vote(c.id, { chatId: c.chatId, vote: v })).status, 400, String(v));
  });

  it("refuses a vote on a claim with no verdict yet", async () => {
    const c = claim(false);
    assert.equal((await vote(c.id, { chatId: c.chatId, vote: "agree" })).status, 409);
  });

  it("keeps the contributor hash only when the voter opted in, and never returns it", async () => {
    const c = claim();
    await vote(c.id, { chatId: c.chatId, vote: "agree" });
    assert.equal(voter(c.id), null);

    const res = await vote(c.id, { chatId: c.chatId, vote: "agree", contribute: true });
    const hash = voter(c.id);
    assert.match(hash ?? "", /^[0-9a-f]{32}$/);
    const text = JSON.stringify(await res.json());
    assert.ok(!text.includes(hash!) && !text.includes("203.0.113.7"));

    await vote(c.id, { chatId: c.chatId, vote: null, contribute: true });
    assert.equal(voter(c.id), null, "taking the vote back clears who cast it");
  });

  it("is cleared when the claim gets a new verdict", async () => {
    const c = claim();
    await vote(c.id, { chatId: c.chatId, vote: "disagree", contribute: true });
    db.saveVerdict(c.id, { ...VERDICT, status: "supported" });
    assert.equal(db.getClaim(c.id)!.feedback, null);
    assert.equal(voter(c.id), null);
  });
});
