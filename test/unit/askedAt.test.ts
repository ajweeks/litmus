import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { askedOn, checkContext, questionAskedAt } from "../../lib/factcheck";
import { askedAtByReply } from "../../eval/gold/questions";

type Kind = "normal" | "corrections" | "correction_request";
const msg = (id: string, role: "user" | "assistant", createdAt: number, kind: Kind = "normal", content = "x") => ({ id, role, kind, content, createdAt });
const T = Date.UTC(2026, 9, 23, 13, 51);

describe("when the question was asked", () => {
  it("is the user's latest real message, not a correction request", () => {
    assert.equal(questionAskedAt([msg("u1", "user", T), msg("a1", "assistant", T + 5), msg("u2", "user", T + 9, "correction_request")]), T);
    assert.equal(questionAskedAt([msg("a1", "assistant", T)]), null);
    assert.equal(questionAskedAt([msg("u1", "user", T, "normal", "  ")]), null);
  });

  it("is written out unambiguously and goes into the checker's context", () => {
    assert.equal(askedOn(T), "Friday 23 October 2026, 13:51 UTC");
    assert.match(checkContext({ question: "q", excerpt: "e", askedAt: T }), /User asked: q\n\nAsked on: Friday 23 October 2026, 13:51 UTC\n\nAssistant/);
    assert.doesNotMatch(checkContext({ question: "q", excerpt: "e" }), /Asked on/);
  });

  it("is found for each reply in a chat", () => {
    const m = askedAtByReply([msg("u1", "user", T), msg("a1", "assistant", T + 1), msg("u2", "user", T + 60_000), msg("a2", "assistant", T + 60_001)]);
    assert.deepEqual([...m], [["a1", T], ["a2", T + 60_000]]);
  });
});
