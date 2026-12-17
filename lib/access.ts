// Access control for hosting publicly: a Cloudflare Turnstile captcha and/or a shared password,
// exchanged once for a signed session cookie. Everything is off unless configured, so local use
// needs no setup.
//
//   TURNSTILE_SITE_KEY, TURNSTILE_SECRET_KEY   captcha, solved once per session (both or neither)
//   ACCESS_PASSWORD                            shared password, asked once per session
//   SESSION_SECRET                             signs session cookies (default: derived from the above)
//   SESSION_HOURS                              session lifetime (default 48, two days)
//
// Settings are read on each call rather than at import: `proxy.ts` and the route handlers are
// bundled separately, and both must agree. For the same reason the default signing key is derived
// from the configured secrets instead of being random per process. Changing the password or the
// Turnstile secret therefore signs everyone out, unless SESSION_SECRET is set.

import crypto from "node:crypto";
import { clientAddress } from "./api";
import { isSameSitePath } from "./links";

export const SESSION_COOKIE = "litmus_session";
const SITEVERIFY = "https://challenges.cloudflare.com/turnstile/v0/siteverify";

export interface AccessConfig {
  /** Turnstile site key, when the captcha is fully configured (site and secret key). */
  captchaSiteKey: string | null;
  password: boolean;
  gated: boolean;
}

export function accessConfig(): AccessConfig {
  const site = process.env.TURNSTILE_SITE_KEY?.trim() || null;
  const secret = process.env.TURNSTILE_SECRET_KEY?.trim() || null;
  const captchaSiteKey = site && secret ? site : null;
  const password = !!process.env.ACCESS_PASSWORD;
  return { captchaSiteKey, password, gated: !!captchaSiteKey || password };
}

function signingKey(): string {
  const explicit = process.env.SESSION_SECRET?.trim();
  if (explicit) return explicit;
  return crypto
    .createHash("sha256")
    .update(`litmus-session\0${process.env.ACCESS_PASSWORD ?? ""}\0${process.env.TURNSTILE_SECRET_KEY ?? ""}`)
    .digest("hex");
}

const sessionMs = () => {
  const h = Number(process.env.SESSION_HOURS);
  return (Number.isFinite(h) && h > 0 ? h : 48) * 3_600_000;
};

const sign = (data: string) => crypto.createHmac("sha256", signingKey()).update(data).digest("base64url");

/** Hashing first makes the comparison constant-time whatever the lengths. */
function safeEqual(a: string, b: string): boolean {
  const x = crypto.createHash("sha256").update(a).digest();
  const y = crypto.createHash("sha256").update(b).digest();
  return crypto.timingSafeEqual(x, y);
}

/** A new session token (`id.expiry.signature`) and its lifetime in seconds. */
export function newSession(now = Date.now()): { token: string; maxAge: number } {
  const ms = Math.floor(sessionMs());
  const body = `${crypto.randomBytes(16).toString("hex")}.${now + ms}`;
  return { token: `${body}.${sign(body)}`, maxAge: Math.floor(ms / 1000) };
}

/** Whether a token is one this server signed and hasn't expired. */
export function validSession(token: string | null | undefined, now = Date.now()): boolean {
  if (!token || token.length > 200) return false;
  const parts = token.split(".");
  if (parts.length !== 3) return false;
  const [id, exp, sig] = parts;
  if (!id || !exp || !sig || !safeEqual(sig, sign(`${id}.${exp}`))) return false;
  return Number(exp) > now;
}

function cookieValue(req: Request, name: string): string | null {
  for (const part of (req.headers.get("cookie") ?? "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return null;
}

/** Whether the request may use the app: always when access isn't gated, else with a valid session. */
export function hasAccess(req: Request): boolean {
  return !accessConfig().gated || validSession(cookieValue(req, SESSION_COOKIE));
}

/** The 401 an API route answers without a session; `auth: true` tells the page to send the user to sign in. */
export const unauthorized = () =>
  Response.json({ error: "Sign in to continue.", auth: true }, { status: 401, headers: { "Cache-Control": "no-store" } });

/**
 * Secure always (browsers accept it on http://localhost too). Lax rather than Strict so following
 * a link to the app from elsewhere keeps the session; cross-site POSTs still don't carry it.
 */
export const sessionCookie = (token: string, maxAge: number) =>
  `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAge}`;
export const clearedCookie = () => `${SESSION_COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`;

async function verifyCaptcha(token: unknown, ip: string): Promise<boolean> {
  if (typeof token !== "string" || !token || token.length > 2048) return false;
  const form = new URLSearchParams({ secret: process.env.TURNSTILE_SECRET_KEY!.trim(), response: token });
  if (ip !== "unknown") form.set("remoteip", ip);
  try {
    const res = await fetch(SITEVERIFY, { method: "POST", body: form, signal: AbortSignal.timeout(10_000) });
    const out = (await res.json().catch(() => ({}))) as { success?: boolean; "error-codes"?: string[] };
    if (out.success !== true) console.warn("turnstile rejected:", out["error-codes"]);
    return out.success === true;
  } catch (err) {
    console.error("turnstile verification failed:", err);
    return false;
  }
}

// Failed sign-ins per address. The captcha already costs something per attempt; this also covers
// password-only setups, where guesses would otherwise be free. Without TRUST_PROXY every caller is
// "unknown", so a lockout then applies to everyone, which is the safe direction to fail.
const MAX_FAILURES = 10;
const LOCKOUT_MS = 15 * 60_000;
const MAX_TRACKED = 10_000;
const failures = new Map<string, { count: number; until: number }>();

function prune(now: number) {
  for (const [ip, f] of failures) if (f.until <= now) failures.delete(ip);
  while (failures.size >= MAX_TRACKED) failures.delete(failures.keys().next().value!);
}

export type SignInResult = { status: number; error?: string; session?: { token: string; maxAge: number } };

/** Check the captcha and password in a sign-in request body. */
export async function signIn(req: Request, body: Record<string, unknown>, now = Date.now()): Promise<SignInResult> {
  const cfg = accessConfig();
  if (!cfg.gated) return { status: 200 };
  const ip = clientAddress(req);
  prune(now);
  const locked = () => (failures.get(ip)?.count ?? 0) >= MAX_FAILURES;
  const lockout = { status: 429, error: "Too many attempts. Try again in 15 minutes." };
  if (locked()) return lockout;
  const fail = (error: string): SignInResult => {
    const current = failures.get(ip);
    failures.set(ip, { count: (current?.count ?? 0) + 1, until: Math.max(current?.until ?? 0, now + LOCKOUT_MS) });
    return { status: 403, error };
  };
  if (cfg.captchaSiteKey) {
    // Other attempts can finish while Turnstile answers. Recheck before testing the password.
    const passed = await verifyCaptcha(body.captcha, ip);
    if (locked()) return lockout;
    if (!passed) return fail("The captcha check failed. Try again.");
  }
  if (cfg.password) {
    const given = typeof body.password === "string" ? body.password : "";
    if (!safeEqual(given, process.env.ACCESS_PASSWORD!)) return fail("Wrong password.");
  }
  failures.delete(ip);
  return { status: 200, session: newSession(now) };
}

/** Forget remembered failures (tests). */
export const resetSignInFailures = () => failures.clear();

/** A same-site path to return to after signing in (`isSameSitePath`); anything else becomes "/". */
export function safeNext(raw: string | null | undefined): string {
  if (!isSameSitePath(raw)) return "/";
  if (raw === "/login" || raw.startsWith("/login?") || raw.startsWith("/api/")) return "/";
  return raw.slice(0, 2000);
}
