// What the checkers are told the user is asking (lib/factcheck.ts focusQuestion), offline.

import assert from "node:assert/strict";
import { before, describe, it } from "node:test";
import { useTempDb, chat, jsonRequest, readEvents, ofType, newId } from "./helpers";
import { installCassette, type Cassette, type CassetteEntry } from "./replay";
import { anthropic, bodyOf, userTextOf } from "./fixtures/anthropic";

useTempDb();
import { POST as check } from "../app/api/check/route";
import { checkContext, focusQuestion, userQuestions } from "../lib/factcheck";
import { Llm } from "../lib/llm";
import { resolver } from "../lib/safeFetch";

const FOCUS = "How tall is the second-tallest mountain in the world, K2?";
const ANSWER = "K2 is 8,611 metres tall.";

/** Re-check an answer to a follow-up question; returns the requests the checkers made. */
async function recheckFollowUp(entries: CassetteEntry[]) {
  const tape = installCassette({ mode: "replay", entries });
  try {
    const messageId = newId("msg");
    const payload = chat(newId("chat"), [
      { role: "user", content: "What are the tallest mountains?" },
      { role: "assistant", content: "Everest, then K2, then Kangchenjunga." },
      { role: "user", content: "How tall is the second one?" },
      { role: "user", kind: "correction_request", content: "Please review the fact-check results." },
      { id: messageId, role: "assistant", content: ANSWER },
    ]);
    const res = await check(jsonRequest("/api/check", { ...payload, messageId, reextract: true, settings: {} }));
    assert.equal(res.status, 200);
    const events = await readEvents(res);
    return { tape, events };
  } finally {
    tape.uninstall();
  }
}

/** The user turns of the requests whose system prompt starts with `system`. */
const asked = (tape: Cassette, system: string) =>
  tape.served.filter((s) => String(bodyOf(s.request).system ?? "").startsWith(system)).map((s) => userTextOf(s.request));
const FOCUS_CALL = "You help an automated fact-checker";
const EXTRACTOR_CALL = "You are the claim extractor";
const VERIFIER_CALL = "You are the verifier";

describe("what the checkers are told the user is asking", () => {
  before(() => {
    resolver.lookup = async () => ["93.184.216.34"];
  });

  it("lists only what the user typed, not automatic correction requests", () => {
    const qs = userQuestions([
      { role: "user", kind: "normal", content: " First? " },
      { role: "assistant", kind: "normal", content: "Answer." },
      { role: "system", kind: "corrections", content: "notes" },
      { role: "user", kind: "correction_request", content: "Please review…" },
      { role: "user", kind: "normal", content: "Second?" },
    ]);
    assert.deepEqual(qs, ["First?", "Second?"]);
  });

  it("uses a first question as it is, without a model call", async () => {
    const tape = installCassette({ mode: "replay", entries: [] });
    try {
      const llm = new Llm({ anthropic: "sk-ant-test" });
      assert.equal(await focusQuestion({ llm, model: "claude-haiku-5-5", messageId: newId("msg"), questions: ["Why?"] }), "Why?");
      assert.equal(tape.served.length + tape.misses.length, 0);
    } finally {
      tape.uninstall();
    }
  });

  it("gives the extractor and verifier the follow-up resolved, and the user's real question", async () => {
    const { tape, events } = await recheckFollowUp([
      anthropic.focus(FOCUS),
      anthropic.extractor([{ quote: "K2 is 8,611 metres tall", claim: "K2 is 8,611 metres tall." }]),
      anthropic.verifier({ verdict: "supported", confidence: 0.99, summary: "8,611 m." }),
    ]);
    assert.equal(ofType(events, "error").length, 0, JSON.stringify(ofType(events, "error")));
    assert.equal(tape.misses.length, 0);

    const [focusAsked] = asked(tape, FOCUS_CALL);
    assert.match(focusAsked, /What are the tallest mountains\?/);
    assert.match(focusAsked, /<latest_user_message>\nHow tall is the second one\?/);
    assert.doesNotMatch(focusAsked, /Please review/, "a correction request isn't something the user asked");

    const [extractorAsked] = asked(tape, EXTRACTOR_CALL);
    assert.match(extractorAsked, /<user_question>\nHow tall is the second one\?\n<\/user_question>/);
    assert.ok(extractorAsked.includes(`<user_focus>\n${FOCUS}\n</user_focus>`));

    const [verifierAsked] = asked(tape, VERIFIER_CALL);
    assert.ok(verifierAsked.includes("User asked: How tall is the second one?"));
    assert.ok(verifierAsked.includes(`What the user wants to know: ${FOCUS}`));
  });

  it("quotes the recent questions when working out the focus fails", async () => {
    const { tape } = await recheckFollowUp([
      { route: "anthropic focus", match: (r) => /fact-checker understand/.test(r.body ?? ""), response: anthropic.error(400, "nope") },
      anthropic.extractor([]),
    ]);
    const [extractorAsked] = asked(tape, EXTRACTOR_CALL);
    assert.match(extractorAsked, /<user_focus>\nEarlier, the user asked:\n- What are the tallest mountains\?\nNow they ask: How tall is the second one\?/);
  });

  it("leaves the focus out of the verifier's context when it's just the question", () => {
    assert.equal(checkContext({ question: "Q?", focus: "Q?", excerpt: "A." }), "User asked: Q?\n\nAssistant replied (excerpt): A.");
  });
});
