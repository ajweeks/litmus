import assert from "node:assert/strict";
import { it } from "node:test";
import { newId, useTempDb } from "./helpers";
import { anthropic, userTextOf } from "./fixtures/anthropic";
import { installCassette } from "./replay";
import * as db from "../lib/db";
import { extractClaims } from "../lib/factcheck";
import { Llm } from "../lib/llm";

useTempDb();
process.env.FACTCHECK_SHARED_VERDICTS = "off";

it("keeps recent claims and unsent corrections available after 1,000 older claims", async () => {
  const chatId = newId("chat");
  const messageId = newId("msg");
  const item = {
    chatId, messageId, quote: "a fact", startOffset: 0, endOffset: 6, category: "empirical" as const,
    strictness: "facts" as const, extractorModel: "test", duplicateOf: null,
  };
  for (let i = 0; i < 1000; i++) db.insertClaim({ ...item, claim: "older " + i });
  const latest = db.insertClaim({ ...item, claim: "most recent fact" });
  db.setClaimStatus(latest.id, "refuted");
  const tape = installCassette({ mode: "replay", entries: [anthropic.extractor([])] });
  try {
    await extractClaims({
      llm: new Llm({ anthropic: "test" }), model: "claude-haiku-5-5", ...item,
      userQuestion: "Question", passage: "Answer", passageOffset: 0, replySoFar: "Answer",
    });
    const prompt = userTextOf(tape.served[0].request);
    assert.ok(prompt.includes(latest.id), "the extractor must see the latest claim");
    assert.deepEqual(db.unsentCorrections(chatId, "major"), []);
    assert.deepEqual(db.unsentCorrections(chatId, "moderate").map((c) => c.id), [latest.id]);
    db.markFedBack([latest.id], newId("msg"));
    assert.deepEqual(db.unsentCorrections(chatId, "moderate"), []);
  } finally {
    tape.uninstall();
  }
});
