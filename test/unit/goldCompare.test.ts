import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { compareCheckers, toMarkdown, wilson, type RunInput } from "../../eval/gold/compare";
import type { GoldCase } from "../../eval/gold/cases";
import type { ResultRow } from "../../eval/gold/results";
import type { Label, Verdict } from "../../eval/gold/stats";

const close = (a: number | null, b: number, eps = 1e-3) => assert.ok(a !== null && Math.abs(a - b) < eps, `${a} ≉ ${b}`);

const label = (verdict: Verdict, importance: Label["importance"] = null, acceptable: Verdict[] = []): Label => ({
  verdict,
  acceptable,
  importance,
  note: "",
  evidence: "",
  sawHints: false,
  labelledAt: "2026-12-07T00:00:00Z",
});

const gold = (id: string, l: Label | null, flag = false): GoldCase => ({
  id,
  origin: "verifier-eval",
  claim: `Claim ${id}`,
  quote: `Claim ${id}`,
  question: "",
  strictness: "facts",
  hints: {},
  label: l,
  flag: flag ? { reason: "Too vague or ambiguous", at: "" } : null,
});

const row = (caseId: string, verdict: string, importance: string | undefined = undefined, rep = 1, ok = true): ResultRow => ({
  caseId,
  rep,
  system: "judge",
  model: "m",
  ok,
  verdict: ok ? verdict : undefined,
  importance,
  costUsd: 0,
  ms: 0,
  at: "",
});

const run = (name: string, judge: string, rows: ResultRow[], set: RunInput["config"]["set"] = null): RunInput => ({
  name,
  config: { jev: null, judge, commit: "abc", set },
  rows,
});

describe("checker comparison", () => {
  it("gives Wilson intervals that stay inside 0–1 and widen for small samples", () => {
    const all = wilson(10, 10);
    close(all.rate, 1);
    assert.equal(all.high, 1);
    assert.ok(all.low! > 0.6 && all.low! < 0.75, String(all.low));
    const none = wilson(0, 10);
    assert.equal(none.low, 0);
    assert.ok(none.high! > 0.25 && none.high! < 0.35);
    const half = wilson(50, 100);
    close(half.low!, 0.404, 0.005);
    close(half.high!, 0.596, 0.005);
    assert.ok(wilson(1, 2).high! - wilson(1, 2).low! > half.high! - half.low!);
    assert.deepEqual(wilson(0, 0), { n: 0, hits: 0, rate: null, low: null, high: null });
  });

  it("scores every checker on the same labelled cases, one vote per case", () => {
    const cases = [
      gold("err", label("refuted", "major")),
      gold("minor", label("refuted", "minor")), // a minor error: the app should stay quiet
      gold("ok", label("supported")),
      gold("judgement", label("partially_supported", "moderate", ["misleading"])),
      gold("unlabelled", null),
      gold("flagged", label("supported"), true),
      gold("only-a", label("supported")),
    ];
    const a = run("a-1", "model-a", [
      row("err", "refuted", "major"),
      row("minor", "refuted", "minor"),
      row("ok", "supported"),
      row("judgement", "misleading", "moderate"),
      row("only-a", "supported"), // b never answered it: left out for both
      row("unlabelled", "supported"),
      row("flagged", "refuted", "major"),
    ]);
    const b = run("b-1", "model-b", [
      // Two of three reps miss the error: the majority misses it.
      row("err", "supported", undefined, 1),
      row("err", "refuted", "major", 2),
      row("err", "supported", undefined, 3),
      row("minor", "refuted", "major"), // flags what should stay quiet
      row("ok", "supported"),
      row("judgement", "partially_supported", "moderate"),
      row("ok", "refuted", "major", 2, false), // a failed call doesn't count
    ]);

    const c = compareCheckers(cases, [a, b]);
    assert.deepEqual(c.caseIds, ["err", "minor", "ok", "judgement"]);
    const [sa, sb] = c.checkers;

    assert.equal(sa.model, "model-a");
    assert.deepEqual([sa.shownRight.hits, sa.shownRight.n], [4, 4]);
    assert.deepEqual([sa.caught.hits, sa.caught.n], [2, 2]); // err and judgement are real errors
    assert.deepEqual([sa.quiet.hits, sa.quiet.n], [2, 2]);
    assert.deepEqual([sa.acceptable.hits, sa.acceptable.n], [4, 4]); // misleading is accepted for judgement
    assert.equal(sa.reps, 1);

    assert.deepEqual([sb.shownRight.hits, sb.shownRight.n], [2, 4]);
    assert.deepEqual([sb.caught.hits, sb.caught.n], [1, 2]);
    assert.deepEqual([sb.quiet.hits, sb.quiet.n], [1, 2]);
    assert.deepEqual([sb.acceptable.hits, sb.acceptable.n], [3, 4]); // supported for "err" isn't acceptable
    assert.equal(sb.reps, 1, "the fewest reps any case had");

    const md = toMarkdown(c);
    assert.match(md, /4 labelled cases, the same for every checker/);
    assert.match(md, /\| model-b \| b-1 \| 50% \(\d+%–\d+%\) of 4 \|/);
  });

  it("refuses per-model set runs and runs without a judge", () => {
    assert.throws(() => compareCheckers([], [run("s", "m", [], "claude")]), /per-model sets/);
    assert.throws(() => compareCheckers([], [{ name: "j", config: { jev: "jev-latest", judge: null, commit: null }, rows: [] }]), /no judge/);
  });
});
