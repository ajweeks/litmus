// Opting in to the public stats: what gets recorded on each claim, and that triage stays off
// while contributing (docs/hallucination-index.md).

import assert from "node:assert/strict";
import crypto from "node:crypto";
import { after, before, describe, it } from "node:test";
import { useTempDb, chat, jsonRequest, readEvents, ofType, TEST_KEYS, newId } from "./helpers";
import { installCassette, type Cassette } from "./replay";
import { anthropic } from "./fixtures/anthropic";

useTempDb();
import { POST } from "../app/api/chat/route";
import * as db from "../lib/db";
import { parseSettings } from "../lib/api";
import { contributorOf, effectiveSettings, networkOf } from "../lib/contribute";
import { resolver } from "../lib/safeFetch";
import { DEFAULT_SETTINGS } from "../lib/types";

// The server sits behind a Cloudflare Tunnel, as start.sh runs it: the visitor's address is believed.
process.env.TRUST_PROXY = "1";
const SECRET = "0123456789abcdef0123456789abcdef";
process.env.CONTRIBUTOR_SECRET = SECRET;
const VISITOR = { "cf-connecting-ip": "203.0.113.7" };
const from = (ip?: string) => jsonRequest("http://localhost/api/chat", {}, ip ? { "cf-connecting-ip": ip } : {});

const REPLY = "The Eiffel Tower was completed in 1887 for the World's Fair.";

function cassette(model?: string): Cassette {
  return installCassette({
    mode: "replay",
    entries: [
      anthropic.reply(REPLY, model ? { model } : {}),
      anthropic.extractor([{ quote: "completed in 1887", claim: "The Eiffel Tower was completed in 1887." }]),
      anthropic.verifier({
        verdict: "refuted",
        importance: "major",
        confidence: 0.97,
        summary: "It was finished in **1889**.",
        correction: "The Eiffel Tower was completed in **1889**.",
        sources: [{ url: "https://example.org/eiffel", title: "Eiffel Tower", quote: "opened on 31 March 1889", stance: "contradicts" }],
      }),
      anthropic.summary("Completed in **1889**, not 1887."),
      anthropic.title("Eiffel Tower"),
    ],
  });
}

/** Run one chat turn and return its claims as stored, plus any errors it streamed. */
async function turn(body: Record<string, unknown>, headers: Record<string, string> = { ...TEST_KEYS, ...VISITOR }) {
  const chatId = newId("chat");
  const res = await POST(jsonRequest("/api/chat", { ...chat(chatId), content: "When was the Eiffel Tower built?", ...body }, headers));
  assert.equal(res.status, 200);
  const events = await readEvents(res);
  return { claims: db.listClaims({ chatId }), errors: ofType(events, "error") };
}

describe("contributing to the public stats", () => {
  let tape: Cassette;
  before(() => {
    resolver.lookup = async () => ["93.184.216.34"];
  });
  after(() => tape?.uninstall());

  it("parses the setting, off by default", () => {
    assert.equal(parseSettings({}, { needMain: false })!.contribute, false);
    assert.equal(parseSettings({ contribute: true }, { needMain: false })!.contribute, true);
    assert.equal(parseSettings({ contribute: "yes" }, { needMain: false })!.contribute, false);
  });

  it("identifies a contributor by a keyed hash of their Cloudflare address, only when opted in", () => {
    const on = { ...DEFAULT_SETTINGS, contribute: true };
    const a = contributorOf(from("203.0.113.7"), on);
    assert.match(a ?? "", /^[0-9a-f]{32}$/);
    assert.equal(contributorOf(from("203.0.113.7"), on), a, "stable for the same address");
    assert.notEqual(contributorOf(from("203.0.113.8"), on), a);
    // Keyed: not a plain hash of the address, which could be reversed by hashing every IPv4 address.
    assert.notEqual(a, crypto.createHash("sha256").update("203.0.113.7").digest("hex").slice(0, 32));
    assert.equal(contributorOf(from("203.0.113.7"), DEFAULT_SETTINGS), null);
    assert.equal(contributorOf(from(), on), null, "no address");
    assert.equal(contributorOf(from("not-an-ip"), on), null);
  });

  it("keys the hash with CONTRIBUTOR_SECRET, and contributes nothing without a long enough one", () => {
    const on = { ...DEFAULT_SETTINGS, contribute: true };
    const withKey = (key: string) => {
      process.env.CONTRIBUTOR_SECRET = key;
      try {
        return contributorOf(from("203.0.113.7"), on);
      } finally {
        process.env.CONTRIBUTOR_SECRET = SECRET;
      }
    };
    assert.equal(withKey(SECRET), crypto.createHmac("sha256", SECRET).update("203.0.113.7").digest("hex").slice(0, 32));
    assert.notEqual(withKey("fedcba9876543210fedcba9876543210"), withKey(SECRET));
    assert.equal(withKey(""), null);
    assert.equal(withKey("too-short"), null);
  });

  it("ignores the address header without a trusted proxy", () => {
    process.env.TRUST_PROXY = "";
    try {
      assert.equal(contributorOf(from("203.0.113.7"), { ...DEFAULT_SETTINGS, contribute: true }), null);
    } finally {
      process.env.TRUST_PROXY = "1";
    }
  });

  it("counts an IPv6 /64 as one contributor, and a mapped IPv4 address as that address", () => {
    assert.equal(networkOf("2001:db8:1:2:aaaa::1"), "2001:0db8:0001:0002::/64");
    assert.equal(networkOf("2001:db8:1:2:bbbb:cccc:dddd:eeee"), "2001:0db8:0001:0002::/64");
    assert.equal(networkOf("[2001:db8::1]"), "2001:0db8:0000:0000::/64");
    assert.notEqual(networkOf("2001:db8:1:3::1"), networkOf("2001:db8:1:2::1"));
    assert.equal(networkOf("::ffff:203.0.113.7"), "203.0.113.7");
    assert.equal(networkOf("203.0.113.7"), "203.0.113.7");
    assert.equal(networkOf("unknown"), null);
  });

  it("turns triage off while contributing", () => {
    const s = { ...DEFAULT_SETTINGS, triageModel: "~typesafe/jev-latest" };
    assert.equal(effectiveSettings(s).triageModel, "~typesafe/jev-latest");
    assert.equal(effectiveSettings({ ...s, contribute: true }).triageModel, "");
  });

  it("records the answer model on every claim, contributed or not", async () => {
    tape = cassette();
    const { claims, errors } = await turn({ settings: {} });
    tape.uninstall();
    assert.equal(errors.length, 0, JSON.stringify(errors));
    assert.equal(claims.length, 1);
    assert.equal(claims[0].answerModel, DEFAULT_SETTINGS.mainModel);
    assert.equal(claims[0].contributed, false);
    assert.equal(claims[0].status, "refuted");
  });

  it("marks claims contributed, without exposing the contributor, and skips triage even with a decision model set", async () => {
    tape = cassette();
    // An OpenRouter key is present, so triage would run (and miss the cassette) if it weren't off.
    const headers = { ...TEST_KEYS, ...VISITOR, "x-key-openrouter": "sk-or-v1-abcdefghijklmnopqrstuvwxyz" };
    const { claims, errors } = await turn({ settings: { contribute: true, triageModel: "~typesafe/jev-latest" } }, headers);
    tape.uninstall();
    assert.equal(errors.length, 0, JSON.stringify(errors));
    assert.equal(claims.length, 1);
    assert.equal(claims[0].contributed, true);
    assert.equal(claims[0].triageModel, null);
    assert.equal(claims[0].status, "refuted");
    // The hash stays on the server: it's not part of the claim the browser gets.
    const json = JSON.stringify(claims[0]);
    assert.ok(!json.includes(contributorOf(from(VISITOR["cf-connecting-ip"]), { ...DEFAULT_SETTINGS, contribute: true })!));
    assert.ok(!json.includes(VISITOR["cf-connecting-ip"]));
  });

  it("isn't contributed without an address, even when opted in", async () => {
    tape = cassette();
    const { claims } = await turn({ settings: { contribute: true } }, TEST_KEYS);
    tape.uninstall();
    assert.equal(claims[0].contributed, false);
  });

  it("corrects the answer model when the provider reports a different one", async () => {
    tape = cassette("claude-opus-5-5-20261101");
    const { claims } = await turn({ settings: {} });
    tape.uninstall();
    assert.equal(claims[0].answerModel, "claude-opus-5-5-20261101");
  });
});
