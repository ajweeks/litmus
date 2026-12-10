// Many users chatting at once, with fast fakes for the model and the source pages (test/load.ts):
// every turn is answered and checked, the work cap turns the excess away cleanly, and nothing is
// left running. To measure capacity with realistic delays, run `npm run loadtest`.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { useTempDb } from "./helpers";
import { runLoad, type FakeTiming } from "./load";

useTempDb();
// Read when the app's modules load, which runLoad does lazily.
process.env.FACTCHECK_MAX_ACTIVE = "100";

const FAST: FakeTiming = { firstToken: 20, reply: 300, extract: 30, verify: 80, page: 30, small: 20, pageKb: 50 };

describe("load", () => {
  it("answers and checks every turn of 80 users at once", async (t) => {
    const r = await runLoad({ users: 80, durationMs: 60_000, rampMs: 0, thinkMs: 0, turnsPerUser: 1, timing: FAST });
    t.diagnostic(JSON.stringify(r));
    assert.equal(r.ok, 80, r.failures.join("; "));
    assert.equal(r.claims, 160);
    assert.equal(r.claimErrors, 0);
    const { runningWork } = await import("../lib/rateLimit");
    assert.equal(runningWork(), 0);
  });

  it("turns users past the work cap away with a 503, and serves the rest", async (t) => {
    const r = await runLoad({ users: 250, durationMs: 60_000, rampMs: 0, thinkMs: 0, turnsPerUser: 1, timing: FAST });
    t.diagnostic(JSON.stringify(r));
    assert.equal(r.failed, 0, r.failures.join("; "));
    assert.equal(r.ok, 100);
    assert.equal(r.refused[503], 150);
    const { runningWork } = await import("../lib/rateLimit");
    assert.equal(runningWork(), 0);
  });
});
