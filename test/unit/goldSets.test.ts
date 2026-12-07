import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { GoldCase } from "../../eval/gold/cases";
import { assignSets, SET_MODELS } from "../../eval/gold/sets";

const chat = (id: string, model: string | null, status: string, over: Partial<GoldCase> = {}): GoldCase => ({
  id, origin: "chat", claim: id, quote: id, question: "q", strictness: "facts", label: null, flag: null,
  hints: { app: { status, importance: status === "supported" ? null : "moderate", confidence: 0.9, summary: "s", correction: null, jev: null, verifierModel: model, sources: [] } },
  ...over,
});
const many = (prefix: string, model: string | null, status: string, n: number) => Array.from({ length: n }, (_, i) => chat(`${prefix}-${i}`, model, status));

const pool = [
  ...many("claude-bad", SET_MODELS.claude, "refuted", 8),
  ...many("claude-ok", SET_MODELS.claude, "supported", 8),
  ...many("gpt-bad", SET_MODELS.gpt, "partially_supported", 2),
  ...many("gpt-ok", SET_MODELS.gpt, "supported", 10),
  ...many("other-bad", "claude-sonnet-5-5", "misleading", 6),
  ...many("other-ok", "claude-sonnet-5-5", "supported", 6),
  ...many("skipped", null, "skipped", 5),
];

describe("assignSets", () => {
  const out = assignSets(pool, 6);
  const set = (f: string) => out.filter((c) => c.set?.family === f);

  it("gives each model its own verdicts, half it flagged and half it didn't", () => {
    assert.equal(set("claude").length, 6);
    assert.ok(set("claude").every((c) => c.set!.verdict!.model === SET_MODELS.claude));
    assert.equal(set("claude").filter((c) => c.set!.verdict!.verdict === "refuted").length, 3);
  });

  it("makes up a short half from the other kind", () => {
    assert.equal(set("gpt").length, 6);
    assert.equal(set("gpt").filter((c) => c.set!.verdict!.verdict !== "supported").length, 2);
  });

  it("gives Gemini claims to check fresh, never ones Jev skipped or another set has", () => {
    assert.equal(set("gemini").length, 6);
    assert.ok(set("gemini").every((c) => c.set!.verdict === null && c.hints.app!.status !== "skipped"));
    const ids = out.filter((c) => c.set).map((c) => c.id);
    assert.equal(new Set(ids).size, ids.length);
  });

  it("is stable, only adds, and prefers cases you've already labelled", () => {
    assert.deepEqual(assignSets(pool, 6).map((c) => c.set?.family ?? null), out.map((c) => c.set?.family ?? null));
    const grown = assignSets(out, 8);
    for (const c of out.filter((x) => x.set)) assert.equal(grown.find((x) => x.id === c.id)!.set!.family, c.set!.family);
    assert.equal(grown.filter((c) => c.set?.family === "claude").length, 8);
    const labelled = pool.map((c) => (c.id === "claude-ok-7" ? { ...c, label: { verdict: "supported", acceptable: [], importance: null, note: "", evidence: "", sawHints: false, labelledAt: "" } as GoldCase["label"] } : c));
    assert.equal(assignSets(labelled, 2).find((c) => c.id === "claude-ok-7")!.set?.family, "claude");
  });

  it("leaves flagged cases and the input alone", () => {
    const flagged = pool.map((c) => (c.id.startsWith("claude") ? { ...c, flag: { reason: "bad", at: "" } } : c));
    assert.equal(assignSets(flagged, 6).filter((c) => c.set?.family === "claude").length, 0);
    assert.ok(pool.every((c) => !c.set));
  });
});
