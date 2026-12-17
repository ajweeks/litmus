// The checker looks past the answer's own sources, and says when a verdict rests on them alone. Offline.

import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { useTempDb, chat, jsonRequest, readEvents, ofType, newId } from "./helpers";
import { installCassette, type Cassette } from "./replay";
import { anthropic, userTextOf } from "./fixtures/anthropic";

// lib/db.ts opens its file on first use, after this runs, so the hoisted imports above are fine.
useTempDb();
import { POST as chatRoute } from "../app/api/chat/route";
import { POST as recheck } from "../app/api/claims/[id]/route";
import * as db from "../lib/db";
import { createPipeline } from "../lib/factcheck";
import { Llm } from "../lib/llm";
import type { Claim } from "../lib/types";
import { resolver } from "../lib/safeFetch";
import { parseChat } from "../lib/session";
import { isReusable, restsOnAnswerSources } from "../lib/types";

const REPLY = "The bridge opened in 1932.\n\nIts main span is 503 metres long, per https://linked.example/span.";
const CITED = { url: "https://example.org/bridge", title: "Bridge", cited_text: "The bridge opened in 1932." };

/** The verifier prompts the cassette served, by a word in the claim. */
const verifierPrompts = (tape: Cassette, word: string) =>
  tape.served.map((s) => userTextOf(s.request)).filter((u) => u.startsWith("<claim>") && u.includes(word));

describe("the answer's own sources", () => {
  let tape: Cassette;
  before(() => {
    resolver.lookup = async () => ["93.184.216.34"];
  });
  after(() => tape?.uninstall());

  const chatId = newId("chat");

  it("are given to the checker, and a verdict resting only on them is flagged and not reused", async () => {
    tape = installCassette({
      mode: "replay",
      entries: [
        anthropic.reply(REPLY, { citations: [CITED] }),
        anthropic.extractor([
          { quote: "The bridge opened in 1932", claim: "The bridge opened in 1932." },
          { quote: "Its main span is 503 metres long", claim: "The bridge's main span is 503 metres long." },
        ]),
        // Only the page the answer cited confirms the date (written differently, but the same page).
        anthropic.verifier(
          {
            verdict: "supported",
            confidence: 0.95,
            summary: "Opened in 1932.",
            sources: [{ url: "https://www.example.org/bridge/?utm_source=openai", title: "Bridge", quote: "opened in 1932", stance: "supports" }],
          },
          (u) => u.includes("opened in 1932"),
        ),
        // The span is confirmed elsewhere; the answer's linked page is only context.
        anthropic.verifier(
          {
            verdict: "supported",
            confidence: 0.95,
            summary: "The span is 503 m.",
            sources: [
              { url: "https://records.example/bridge", title: "Records", quote: "main span of 503 m", stance: "supports" },
              { url: "https://linked.example/span", title: "Span", quote: "503 metres", stance: "context" },
            ],
          },
          (u) => u.includes("503 metres"),
        ),
        anthropic.title("Bridge facts"),
      ],
    });
    const res = await chatRoute(jsonRequest("/api/chat", { ...chat(chatId), content: "When did the bridge open?", settings: {} }));
    const events = await readEvents(res);
    assert.equal(ofType(events, "error").length, 0, JSON.stringify(ofType(events, "error")));
    assert.equal(tape.misses.length, 0);

    const done = ofType(events, "message_done")[0].message;
    assert.deepEqual(done.cited, ["https://example.org/bridge", "https://linked.example/span"], "citations first, then links");

    for (const word of ["opened in 1932", "503 metres"]) {
      const [prompt] = verifierPrompts(tape, word);
      assert.ok(prompt, word);
      assert.match(prompt, /<answer_sources>\nhttps:\/\/example\.org\/bridge\nhttps:\/\/linked\.example\/span\n<\/answer_sources>/);
      assert.match(prompt, /Look for the claim in other sources first/);
    }

    const claims = new Map(ofType(events, "claim").map((e) => [e.claim.id, e.claim]));
    const byQuote = (q: string) => [...claims.values()].find((c) => c.quote.includes(q))!;
    const opened = byQuote("1932");
    const span = byQuote("503");

    assert.equal(opened.status, "supported");
    assert.equal(opened.sources[0].citedByAnswer, true);
    assert.equal(restsOnAnswerSources(opened), true);
    assert.equal(isReusable(opened), false, "confirmed only by the answer's source, so not reused");

    assert.deepEqual(span.sources.map((s) => s.citedByAnswer), [false, true]);
    assert.equal(restsOnAnswerSources(span), false, "an independent source supports it");
    assert.equal(isReusable(span), true);

    // Stored that way too, with the answer's own sources beside the checker's.
    const stored = db.getClaim(opened.id)!;
    assert.equal(stored.sources[0].citedByAnswer, true);
    assert.deepEqual(stored.answerSources, ["https://example.org/bridge", "https://linked.example/span"]);
  });

  it("are sent back by the browser for a re-check, keeping only web addresses", async () => {
    const claim = db.listClaims({ chatId }).find((c) => c.quote.includes("1932"))!;
    tape.uninstall();
    tape = installCassette({
      mode: "replay",
      entries: [
        anthropic.verifier({
          verdict: "supported",
          confidence: 0.9,
          summary: "Opened in 1932.",
          sources: [{ url: "https://archive.example/bridge", title: "Archive", quote: "opened in 1932", stance: "supports" }],
        }),
        anthropic.summary(""),
      ],
    });
    const payload = chat(chatId, [{ role: "user", content: "When did the bridge open?" }]);
    payload.messages.push({
      id: claim.messageId,
      role: "assistant",
      content: REPLY,
      kind: "normal",
      model: null,
      createdAt: 1_700_000_000_100,
      cited: ["https://example.org/bridge", "javascript:alert(1)", 42, "https://b.example/x?utm_source=openai"],
    } as (typeof payload.messages)[number]);

    const res = await recheck(jsonRequest(`/api/claims/${claim.id}`, payload), { params: Promise.resolve({ id: claim.id }) });
    assert.equal(res.status, 200);
    const { claim: after } = (await res.json()) as { claim: typeof claim };
    const [prompt] = verifierPrompts(tape, "opened in 1932");
    assert.match(
      prompt,
      /<answer_sources>\nhttps:\/\/example\.org\/bridge\nhttps:\/\/b\.example\/x\nhttps:\/\/linked\.example\/span\n<\/answer_sources>/,
    );
    assert.equal(restsOnAnswerSources(after), false, "the re-check found the date elsewhere");
    assert.deepEqual(db.getClaim(claim.id)!.answerSources, ["https://example.org/bridge", "https://b.example/x", "https://linked.example/span"]);
  });

  it("include citations that arrived after a claim was checked", async () => {
    tape?.uninstall();
    tape = installCassette({
      mode: "replay",
      entries: [
        anthropic.extractor([{ quote: CITED.cited_text, claim: CITED.cited_text }]),
        anthropic.verifier({
          verdict: "supported",
          confidence: 0.99,
          sources: [{ url: "https://www.example.org/bridge/", title: CITED.title, quote: CITED.cited_text }],
        }),
      ],
    });
    let cited: string[] = [];
    const checked: Claim[] = [];
    const pipeline = createPipeline({
      chatId: newId("chat"),
      messageId: newId("msg"),
      llm: new Llm({ anthropic: "sk-ant-test" }),
      model: "claude-haiku-5-5",
      strictness: "facts",
      triage: { model: "", key: null, threshold: 1, auditRate: 0 },
      userQuestion: "When did the bridge open?",
      answerSources: () => cited,
      emit: (c) => {
        if (c.status !== "supported") return;
        checked.push(c);
        // Some providers only supply citations at the end of the stream.
        cited = [CITED.url];
      },
    });
    pipeline.addPassage(REPLY, 0, REPLY);
    await pipeline.finish();
    assert.equal(tape.misses.length, 0);
    assert.equal(checked.length, 2, "the browser gets the corrected source attribution");
    const [early, final] = checked;
    assert.equal(restsOnAnswerSources(early), false);
    assert.equal(restsOnAnswerSources(final), true);
    assert.deepEqual(final.answerSources, [CITED.url]);
    assert.equal(final.costUsd, early.costUsd);
    assert.equal(final.sources[0].id, early.sources[0].id);
    const stored = db.getClaim(early.id)!;
    assert.deepEqual(stored, final);
    assert.equal(isReusable(stored), false);
  });

  it("are only accepted on the assistant's messages", () => {
    const payload = chat(newId("chat"), [{ role: "user", content: "hi" }]);
    (payload.messages[0] as Record<string, unknown>).cited = ["https://a.example/"];
    assert.equal(parseChat(payload)!.messages[0].cited, undefined);
  });
});
