// Reading a decision model's full answer (accurate / inaccurate / unsure) and keeping it with the claim.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { useTempDb, newId } from "./helpers";

// lib/db.ts opens its file on first use, after this runs, so the hoisted imports above are fine.
useTempDb();
import * as db from "../lib/db";
import { parseShares } from "../lib/triage";

const close = (a: number | null, b: number) => assert.ok(a !== null && Math.abs(a - b) < 1e-9, `${a} ≉ ${b}`);
const answer = (probabilities: Record<string, unknown>) => ({ answers: { accuracy: { choice: "unsure", probabilities } } });

describe("parseShares", () => {
  it("reads all three shares", () => {
    const s = parseShares(answer({ accurate: 0.12, inaccurate: 0.04, unsure: 0.84 }));
    close(s.pAccurate, 0.12);
    close(s.pInaccurate, 0.04);
    close(s.pUnsure, 0.84);
  });

  it("rescales shares that don't sum to 1, and ignores options that aren't ours", () => {
    const s = parseShares(answer({ accurate: 0.2, inaccurate: 0.2, unsure: 0.6, maybe: 0.5 }));
    close(s.pAccurate, 0.2);
    const t = parseShares(answer({ accurate: 0.4, inaccurate: 0.4, unsure: 1.2 }));
    close(t.pAccurate, 0.2);
    close(t.pInaccurate, 0.2);
    close(t.pUnsure, 0.6);
  });

  it("keeps P(accurate) alone when the other shares are missing or unusable", () => {
    const s = parseShares(answer({ accurate: 0.97, unsure: "high" }));
    close(s.pAccurate, 0.97);
    assert.equal(s.pInaccurate, null);
    assert.equal(s.pUnsure, null);
  });

  it("clamps out-of-range values", () => {
    const s = parseShares(answer({ accurate: 1.3 }));
    close(s.pAccurate, 1);
  });

  it("throws without a usable P(accurate), so the claim gets the full check", () => {
    for (const body of [null, {}, answer({}), answer({ accurate: "0.9" }), answer({ accurate: NaN })])
      assert.throws(() => parseShares(body), /no probability/);
  });
});

describe("setTriage", () => {
  const claim = () =>
    db.insertClaim({
      chatId: newId("chat"),
      messageId: newId("msg"),
      quote: "The Eiffel Tower was completed in 1889",
      startOffset: 0,
      endOffset: 38,
      claim: "The Eiffel Tower was completed in 1889.",
      category: "empirical",
      strictness: "facts",
      extractorModel: "claude-haiku-5-5",
      duplicateOf: null,
    });

  it("stores every share with the claim", () => {
    const c = claim();
    db.setTriage(c.id, { confidence: 0.12, inaccurate: 0.04, unsure: 0.84, model: "jev-2026-11", audit: false, skip: false });
    const got = db.getClaim(c.id)!;
    close(got.triageConfidence, 0.12);
    close(got.triageInaccurate, 0.04);
    close(got.triageUnsure, 0.84);
    assert.equal(got.status, "pending");
  });

  it("stores null for shares the model didn't give, and still skips confident claims", () => {
    const c = claim();
    db.setTriage(c.id, { confidence: 0.97, inaccurate: null, unsure: null, model: "jev-2026-11", audit: false, skip: true });
    const got = db.getClaim(c.id)!;
    assert.equal(got.triageInaccurate, null);
    assert.equal(got.triageUnsure, null);
    assert.equal(got.status, "skipped");
  });
});
