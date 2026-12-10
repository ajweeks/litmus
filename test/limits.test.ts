// What keeps one visitor, or a flood, from taking the server down: request rates per network and
// caps on running work (lib/rateLimit.ts, proxy.ts), and the shared limit on page fetches
// (lib/concurrency.ts). Nothing here touches the network.

import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { NextRequest } from "next/server";
import { useTempDb } from "./helpers";

useTempDb();
import { ConcurrencyLimit } from "../lib/concurrency";
import { crossSiteWrite } from "../lib/api";
import { LIMITS } from "../lib/config";
import { networkKey, RateLimiter, WorkLimiter } from "../lib/rateLimit";
import { proxy } from "../proxy";

const saved = process.env.TRUST_PROXY;
beforeEach(() => {
  process.env.TRUST_PROXY = "1";
});
afterEach(() => {
  if (saved === undefined) delete process.env.TRUST_PROXY;
  else process.env.TRUST_PROXY = saved;
});

const from = (ip: string, init: { method?: string; headers?: Record<string, string> } = {}, path = "/api/claims") =>
  new NextRequest(`http://localhost${path}`, { method: init.method, headers: { "cf-connecting-ip": ip, ...init.headers } });

describe("RateLimiter", () => {
  it("allows a burst, then refills at the average rate", () => {
    const r = new RateLimiter(60);
    const t = 1_000_000;
    for (let i = 0; i < 60; i++) assert.equal(r.take("a", t), 0, `request ${i}`);
    assert.equal(r.take("a", t), 1, "the 61st waits about a second");
    assert.equal(r.take("b", t), 0, "other networks have their own bucket");
    assert.equal(r.take("a", t + 1000), 0, "one token back after a second");
    assert.ok(r.take("a", t + 1000) > 0);
  });
  it("doesn't let a client that keeps retrying push its own refill back", () => {
    const r = new RateLimiter(60);
    for (let i = 0; i < 60; i++) r.take("a", 0);
    for (let ms = 0; ms < 1000; ms += 100) r.take("a", ms);
    assert.equal(r.take("a", 1000), 0);
  });
});

describe("WorkLimiter", () => {
  it("caps work per network and in total, and counts released slots back", () => {
    const w = new WorkLimiter(2, 3);
    const a1 = w.acquire("a");
    const a2 = w.acquire("a");
    assert.ok("release" in a1 && "release" in a2);
    assert.equal((w.acquire("a") as { status: number }).status, 429);
    const b1 = w.acquire("b");
    assert.ok("release" in b1);
    assert.equal((w.acquire("c") as { status: number }).status, 503, "the total cap applies to everyone");
    a1.release();
    a1.release(); // twice is harmless
    assert.equal(w.running(), 2);
    assert.equal(w.running("a"), 1);
    assert.ok("release" in w.acquire("a"));
  });
  it("counts work without an address only towards the total", () => {
    const w = new WorkLimiter(1, 3);
    const slots = [w.acquire(null), w.acquire(null)];
    assert.ok(slots.every((s) => "release" in s));
    assert.equal(w.running(null), 0);
    assert.equal(w.running(), 2);
  });
});

describe("networkKey", () => {
  it("is the address behind a trusted proxy, and an IPv6 /64 as a whole", () => {
    assert.equal(networkKey(from("203.0.113.7")), "203.0.113.7");
    assert.equal(networkKey(from("2001:db8:1:2::1")), networkKey(from("2001:db8:1:2:ffff::9")));
    assert.notEqual(networkKey(from("2001:db8:1:2::1")), networkKey(from("2001:db8:1:3::1")));
  });
  it("is null without a trusted proxy, or for a header that isn't an address", () => {
    assert.equal(networkKey(from("not-an-ip")), null);
    delete process.env.TRUST_PROXY;
    assert.equal(networkKey(from("203.0.113.7")), null);
  });
});

describe("proxy", () => {
  it("answers 429 with Retry-After once a network uses up its rate, and only that network", async () => {
    const ip = "198.51.100.10";
    for (let i = 0; i < LIMITS.requestsPerMinute; i++) assert.notEqual(proxy(from(ip)).status, 429, `request ${i}`);
    const res = proxy(from(ip));
    assert.equal(res.status, 429);
    assert.ok(Number(res.headers.get("retry-after")) >= 1);
    assert.match((await res.json()).error, /Too many requests/);
    assert.notEqual(proxy(from("198.51.100.11")).status, 429);
  });
  it("limits nothing per network without a trusted proxy", () => {
    delete process.env.TRUST_PROXY;
    for (let i = 0; i <= LIMITS.requestsPerMinute; i++) assert.notEqual(proxy(from("198.51.100.12")).status, 429);
  });
  it("refuses API writes another site started, and nothing else", () => {
    const site = (method: string, value?: string, path = "/api/chat") =>
      proxy(from("198.51.100.13", { method, headers: value ? { "sec-fetch-site": value } : {} }, path)).status;
    assert.equal(site("POST", "cross-site"), 403);
    assert.equal(site("POST", "same-site"), 403);
    assert.equal(site("POST", "cross-site", "/api/login"), 403, "sign-in too");
    assert.notEqual(site("POST", "same-origin"), 403);
    assert.notEqual(site("POST"), 403, "clients that aren't browsers don't send the header");
    assert.notEqual(site("GET", "cross-site"), 403);
    assert.notEqual(site("GET", "cross-site", "/"), 403, "following a link to the app from elsewhere");
  });
  it("lets the sign-in page and its API through when access is gated", () => {
    process.env.ACCESS_PASSWORD = "hunter2";
    try {
      for (const path of ["/login", "/api/login", "/api/logout"])
        assert.equal(proxy(from("198.51.100.14", { method: path === "/login" ? "GET" : "POST" }, path)).headers.get("x-middleware-next"), "1", path);
      assert.equal(proxy(from("198.51.100.14", {}, "/api/claims")).status, 401);
    } finally {
      delete process.env.ACCESS_PASSWORD;
    }
  });
});

describe("crossSiteWrite", () => {
  it("only flags writes", () => {
    const req = (method: string) => new Request("http://localhost/api/x", { method, headers: { "sec-fetch-site": "cross-site" } });
    assert.equal(crossSiteWrite(req("POST")), true);
    assert.equal(crossSiteWrite(req("DELETE")), true);
    assert.equal(crossSiteWrite(req("GET")), false);
  });
});

describe("ConcurrencyLimit", () => {
  const later = () => {
    let resolve!: () => void;
    const promise = new Promise<void>((r) => (resolve = r));
    return { promise, resolve };
  };
  it("runs at most `max` at once and the rest in order", async () => {
    const limit = new ConcurrencyLimit(2, 10_000);
    const gates = [later(), later(), later()];
    const order: number[] = [];
    const runs = gates.map((g, i) =>
      limit.run(async () => {
        order.push(i);
        await g.promise;
        return i;
      }),
    );
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(order, [0, 1]);
    assert.deepEqual(limit.stats, { active: 2, waiting: 1 });
    gates[0].resolve();
    await runs[0];
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(order, [0, 1, 2]);
    gates[1].resolve();
    gates[2].resolve();
    assert.deepEqual(await Promise.all(runs), [0, 1, 2]);
    assert.deepEqual(limit.stats, { active: 0, waiting: 0 });
  });
  it("gives up on a task that waits too long, and frees the slot when a task throws", async () => {
    const limit = new ConcurrencyLimit(1, 20);
    const gate = later();
    const first = limit.run(() => gate.promise);
    assert.equal(await limit.run(async () => "late"), null);
    gate.resolve();
    await first;
    await assert.rejects(limit.run(async () => Promise.reject(new Error("boom"))), /boom/);
    assert.equal(await limit.run(async () => "next"), "next");
    assert.deepEqual(limit.stats, { active: 0, waiting: 0 });
  });
});
