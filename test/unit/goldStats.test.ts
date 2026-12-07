import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseFlag, parseLabel } from "../../eval/gold/review";
import { auroc, brier, calibration, committedP, ece, fleissKappa, jevLean, mode, sd, shouldShow, unanimous } from "../../eval/gold/stats";

const close = (a: number, b: number, eps = 1e-9) => assert.ok(Math.abs(a - b) < eps, `${a} ≉ ${b}`);

describe("gold eval stats", () => {
  it("splits a low score into holding back and doubting", () => {
    assert.equal(jevLean(0.1, 0.8), "unsure");
    assert.equal(jevLean(0.8, 0.1), "inaccurate");
    assert.equal(jevLean(0.4, 0.4), "unsure");
    close(committedP(0.12, 0.04), 0.75);
    assert.ok(Number.isNaN(committedP(0, 0)));
  });
  it("auroc ranks, counts ties as half and needs both classes", () => {
    close(auroc([{ p: 0.9, y: true }, { p: 0.1, y: false }]), 1);
    close(auroc([{ p: 0.1, y: true }, { p: 0.9, y: false }]), 0);
    close(auroc([{ p: 0.5, y: true }, { p: 0.5, y: false }]), 0.5);
    assert.ok(Number.isNaN(auroc([{ p: 0.5, y: true }])));
  });
  it("brier is 0 when right and certain, 0.25 at a coin flip", () => {
    close(brier([{ p: 1, y: true }, { p: 0, y: false }]), 0);
    close(brier([{ p: 0.5, y: true }, { p: 0.5, y: false }]), 0.25);
  });
  it("calibration puts p = 1 in the last bin and ece weights by size", () => {
    const bins = calibration([{ p: 1, y: true }, { p: 0.95, y: false }, { p: 0.1, y: false }], [0, 0.5, 1]);
    assert.deepEqual(bins.map((b) => b.n), [1, 2]);
    close(bins[1].observed, 0.5);
    close(ece(bins), (1 / 3) * 0.1 + (2 / 3) * Math.abs(0.975 - 0.5));
  });
  it("fleiss kappa: 1 when reps always agree, NaN with one category, ≤ 0 when random", () => {
    close(fleissKappa([["a", "a"], ["b", "b"], ["a", "a"]]), 1);
    assert.ok(Number.isNaN(fleissKappa([["a", "a"], ["a", "a"]])));
    assert.ok(fleissKappa([["a", "b"], ["b", "a"], ["a", "b"]]) <= 0);
    assert.throws(() => fleissKappa([["a", "a"], ["a", "b", "a"]]));
  });
  it("mode, unanimous, sd", () => {
    assert.deepEqual(mode(["x", "y", "y"]), { value: "y", share: 2 / 3 });
    assert.equal(mode([]), null);
    close(unanimous([["a", "a"], ["a", "b"]]), 0.5);
    close(sd([1, 1, 1]), 0);
    close(sd([0, 2]), Math.SQRT2);
  });
  it("shouldShow hides minor and non-problem verdicts", () => {
    assert.equal(shouldShow("refuted", "major"), true);
    assert.equal(shouldShow("refuted", "minor"), false);
    assert.equal(shouldShow("supported", "major"), false);
    assert.equal(shouldShow("unverifiable", null), false);
  });
});

describe("gold review labels", () => {
  it("accepts a full label and drops the verdict from its own acceptable list", () => {
    const l = parseLabel({ verdict: "refuted", acceptable: ["misleading", "refuted"], importance: "major", note: "n", evidence: "https://x.example", sawHints: true });
    assert.ok(typeof l !== "string");
    assert.deepEqual(l.acceptable, ["misleading"]);
    assert.equal(l.importance, "major");
  });
  it("rejects unknown verdicts, missing importance on errors and non-web evidence", () => {
    assert.equal(typeof parseLabel({ verdict: "true" }), "string");
    assert.equal(typeof parseLabel({ verdict: "bad" }), "string"); // bad cases are flags now, not verdicts
    assert.equal(typeof parseLabel({ verdict: "refuted" }), "string");
    assert.equal(typeof parseLabel({ verdict: "supported", evidence: "javascript:alert(1)" }), "string");
  });
  it("drops importance on non-errors", () => {
    const l = parseLabel({ verdict: "supported", importance: "major" });
    assert.ok(typeof l !== "string" && l.importance === null);
  });
});

describe("gold review flags", () => {
  it("needs a reason and trims it", () => {
    const f = parseFlag({ reason: "  Not a factual claim " });
    assert.ok(typeof f !== "string" && f.reason === "Not a factual claim");
    assert.equal(typeof parseFlag({ reason: "  " }), "string");
    assert.equal(typeof parseFlag({}), "string");
    assert.equal(typeof parseFlag("x"), "string");
  });
});
