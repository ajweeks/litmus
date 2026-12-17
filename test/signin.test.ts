// Sign-in gating for public hosting (lib/access.ts, proxy.ts, the API routes' own checks).
// Turnstile's siteverify is the only network call, and it's stubbed here.

import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { useTempDb, jsonRequest, chat } from "./helpers";

useTempDb();
import {
  accessConfig,
  hasAccess,
  newSession,
  resetSignInFailures,
  safeNext,
  SESSION_COOKIE,
  signIn,
  validSession,
} from "../lib/access";
import { POST as login } from "../app/api/login/route";
import { POST as logout } from "../app/api/logout/route";
import { POST as chatTurn } from "../app/api/chat/route";
import { GET as listClaims } from "../app/api/claims/route";
import { POST as report } from "../app/api/report/route";
import { proxy } from "../proxy";
import { NextRequest } from "next/server";

const ENV = ["ACCESS_PASSWORD", "TURNSTILE_SITE_KEY", "TURNSTILE_SECRET_KEY", "SESSION_SECRET", "SESSION_HOURS", "TRUST_PROXY"];
let saved: Record<string, string | undefined> = {};
const realFetch = globalThis.fetch;

beforeEach(() => {
  saved = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));
  for (const k of ENV) delete process.env[k];
  resetSignInFailures();
});
afterEach(() => {
  for (const k of ENV) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  globalThis.fetch = realFetch;
});

const withCookie = (req: Request, token: string) => {
  req.headers.set("cookie", `other=1; ${SESSION_COOKIE}=${token}`);
  return req;
};
const signInWith = (body: object, headers: Record<string, string> = {}) =>
  login(jsonRequest("http://localhost/api/login", body, headers));
const tokenFrom = (res: Response) => res.headers.get("set-cookie")?.match(new RegExp(`${SESSION_COOKIE}=([^;]*)`))?.[1] ?? "";

/** Stub Turnstile's siteverify: tokens in `good` pass. Records what was sent. */
function stubTurnstile(good: string[]) {
  const sent: URLSearchParams[] = [];
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    assert.match(String(url), /challenges\.cloudflare\.com\/turnstile\/v0\/siteverify/);
    const form = init?.body as URLSearchParams;
    sent.push(form);
    return Response.json({ success: good.includes(form.get("response") ?? ""), "error-codes": [] });
  }) as typeof fetch;
  return sent;
}

describe("access config", () => {
  it("is open unless a password or a complete Turnstile pair is set", () => {
    assert.equal(accessConfig().gated, false);
    process.env.TURNSTILE_SITE_KEY = "site";
    assert.equal(accessConfig().gated, false, "a site key without its secret can't verify anything");
    process.env.TURNSTILE_SECRET_KEY = "secret";
    assert.deepEqual(accessConfig(), { captchaSiteKey: "site", password: false, gated: true });
  });
  it("lets everything through when open", async () => {
    assert.equal(hasAccess(new Request("http://localhost/")), true);
    assert.equal((await signInWith({})).status, 200);
  });
});

describe("session tokens", () => {
  beforeEach(() => {
    process.env.ACCESS_PASSWORD = "hunter2";
  });
  it("accepts its own tokens until they expire", () => {
    const now = Date.now();
    const { token, maxAge } = newSession(now);
    assert.equal(validSession(token, now), true);
    assert.equal(maxAge, 48 * 3600);
    assert.equal(validSession(token, now + maxAge * 1000 + 1), false);
  });
  it("rejects tampered, malformed and foreign tokens", () => {
    const { token } = newSession();
    const [id, exp, sig] = token.split(".");
    assert.equal(validSession(`${id}.${Number(exp) + 1e9}.${sig}`), false, "a pushed-back expiry");
    assert.equal(validSession(`${id.replace(/^./, "0")}x.${exp}.${sig}`), false);
    assert.equal(validSession(token + ".extra"), false);
    assert.equal(validSession("garbage"), false);
    assert.equal(validSession(""), false);
    assert.equal(validSession(null), false);
    process.env.ACCESS_PASSWORD = "changed";
    assert.equal(validSession(token), false, "changing the password signs everyone out");
    process.env.SESSION_SECRET = "fixed";
    const fixed = newSession().token;
    process.env.ACCESS_PASSWORD = "changed again";
    assert.equal(validSession(fixed), true, "unless SESSION_SECRET is set");
  });
});

describe("POST /api/login", () => {
  it("takes the right password and sets a secure, http-only session cookie", async () => {
    process.env.ACCESS_PASSWORD = "hunter2";
    assert.equal((await signInWith({ password: "wrong" })).status, 403);
    assert.equal((await signInWith({})).status, 403);
    const ok = await signInWith({ password: "hunter2" });
    assert.equal(ok.status, 200);
    const cookie = ok.headers.get("set-cookie") ?? "";
    assert.match(cookie, /HttpOnly/);
    assert.match(cookie, /Secure/);
    assert.match(cookie, /SameSite=Lax/);
    assert.equal(validSession(tokenFrom(ok)), true);
  });
  it("needs the captcha before it will look at the password", async () => {
    process.env.ACCESS_PASSWORD = "hunter2";
    process.env.TURNSTILE_SITE_KEY = "site";
    process.env.TURNSTILE_SECRET_KEY = "secret";
    const sent = stubTurnstile(["good-token"]);
    assert.equal((await signInWith({ password: "hunter2" })).status, 403, "no captcha token");
    assert.equal(sent.length, 0, "an empty token isn't even sent to Cloudflare");
    const bad = await signInWith({ password: "hunter2", captcha: "bad-token" });
    assert.match((await bad.json()).error, /captcha/);
    const ok = await signInWith({ password: "hunter2", captcha: "good-token" });
    assert.equal(ok.status, 200);
    assert.equal(sent.at(-1)?.get("secret"), "secret");
  });
  it("passes the visitor's address to Turnstile only from a trusted proxy", async () => {
    process.env.TURNSTILE_SITE_KEY = "site";
    process.env.TURNSTILE_SECRET_KEY = "secret";
    const sent = stubTurnstile(["t"]);
    await signInWith({ captcha: "t" }, { "cf-connecting-ip": "203.0.113.7" });
    assert.equal(sent[0].get("remoteip"), null);
    process.env.TRUST_PROXY = "1";
    await signInWith({ captcha: "t" }, { "cf-connecting-ip": "203.0.113.7" });
    assert.equal(sent[1].get("remoteip"), "203.0.113.7");
  });
  it("fails closed when Turnstile can't be reached", async () => {
    process.env.TURNSTILE_SITE_KEY = "site";
    process.env.TURNSTILE_SECRET_KEY = "secret";
    globalThis.fetch = (async () => {
      throw new Error("offline");
    }) as typeof fetch;
    assert.equal((await signInWith({ captcha: "t" })).status, 403);
  });
  it("locks an address out after 10 failures, without affecting others", async () => {
    process.env.ACCESS_PASSWORD = "hunter2";
    process.env.TRUST_PROXY = "1";
    const from = (ip: string, password: string) => signIn(jsonRequest("http://localhost/api/login", {}, { "cf-connecting-ip": ip }), { password });
    for (let i = 0; i < 10; i++) assert.equal((await from("198.51.100.1", "guess" + i)).status, 403);
    assert.equal((await from("198.51.100.1", "hunter2")).status, 429, "even the right password waits out the lockout");
    assert.equal((await from("198.51.100.2", "hunter2")).status, 200);
    const later = Date.now() + 15 * 60_000 + 1;
    assert.equal(
      (await signIn(jsonRequest("http://localhost/api/login", {}, { "cf-connecting-ip": "198.51.100.1" }), { password: "hunter2" }, later)).status,
      200,
    );
  });
  it("counts failed sign-ins that finish concurrently after captcha verification", async () => {
    process.env.TURNSTILE_SITE_KEY = "site";
    process.env.TURNSTILE_SECRET_KEY = "secret";
    process.env.ACCESS_PASSWORD = "correct";
    stubTurnstile(["ok"]);
    const attempts = await Promise.all(Array.from({ length: 10 }, () => signInWith({ captcha: "ok", password: "wrong" })));
    assert.ok(attempts.every((res) => res.status === 403));
    assert.equal((await signInWith({ captcha: "ok", password: "correct" })).status, 429);
  });
  it("logout clears the cookie", async () => {
    const res = logout();
    assert.match(res.headers.get("set-cookie") ?? "", new RegExp(`${SESSION_COOKIE}=;.*Max-Age=0`));
  });
});

describe("gated API routes", () => {
  beforeEach(() => {
    process.env.ACCESS_PASSWORD = "hunter2";
  });
  it("answer 401 with `auth` before reading anything, and work with a session", async () => {
    const body = { ...chat(), content: "hi", settings: {} };
    for (const res of [
      await chatTurn(jsonRequest("http://localhost/api/chat", body)),
      listClaims(new Request("http://localhost/api/claims?chat=chat_0000000000000000")),
      await report(jsonRequest("http://localhost/api/report", { message: "hi" }, {})),
    ]) {
      assert.equal(res.status, 401);
      assert.deepEqual(await res.json(), { error: "Sign in to continue.", auth: true });
    }
    const { token } = newSession();
    const res = listClaims(withCookie(new Request("http://localhost/api/claims?chat=chat_0000000000000000"), token));
    assert.equal(res.status, 200);
  });
});

describe("proxy", () => {
  const visit = (path: string, token?: string) => {
    const req = new NextRequest(`http://localhost${path}`);
    if (token) req.headers.set("cookie", `${SESSION_COOKIE}=${token}`);
    return proxy(req);
  };
  it("passes everything through when open", () => {
    assert.equal(visit("/").headers.get("x-middleware-next"), "1");
  });
  it("sends pages to /login, remembering where they were going, and API calls get a 401", async () => {
    process.env.ACCESS_PASSWORD = "hunter2";
    assert.equal(visit("/").headers.get("location"), "http://localhost/login");
    assert.equal(visit("/?c=chat_0123456789abcdef").headers.get("location"), "http://localhost/login?next=%2F%3Fc%3Dchat_0123456789abcdef");
    assert.equal(visit("/claims?q=x").headers.get("location"), "http://localhost/login?next=%2Fclaims%3Fq%3Dx");
    const api = visit("/api/chat");
    assert.equal(api.status, 401);
    assert.equal((await api.json()).auth, true);
    assert.equal(visit("/claims", newSession().token).headers.get("x-middleware-next"), "1");
  });
});

describe("safeNext", () => {
  it("keeps same-site paths and drops everything else", () => {
    assert.equal(safeNext("/claims?q=1"), "/claims?q=1");
    assert.equal(safeNext(undefined), "/");
    const sneaky = ["/\t/evil.example", "/\n/evil.example", "/ /evil.example", "/x\\..\\\\evil.example", "/\u0000"];
    for (const bad of ["https://evil.example", "//evil.example", "/\\evil.example", "evil", "/login", "/login?next=/", "/api/chat", ...sneaky])
      assert.equal(safeNext(bad), "/", bad);
  });
});
