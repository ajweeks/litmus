"use client";

import type { ChatDetail, Claim, Feedback, Settings, StreamEvent } from "./types";
import { storageIssue, storageWarning } from "./storageWarnings";
import { DEFAULT_SETTINGS } from "./types";
import { clearAll as clearChats } from "./chatStore";
import { isCheckerModel, isMainModel, providerOf } from "./models";
import { triageProvider } from "./triage";
import type { ApiKeys, Provider } from "./providers";
import { PROVIDER_IDS, enabledKeys } from "./providers";

// API keys live in this browser's localStorage. Each request gets only the keys it uses.
const KEYS_STORAGE = "factcheck.keys";
// Single-key storage from before multi-provider support; read once and folded into KEYS_STORAGE.
const LEGACY_KEYS: [string, Provider][] = [
  ["factcheck.apiKey", "anthropic"],
  ["factcheck.openrouterKey", "openrouter"],
];
const SETTINGS_STORAGE = "factcheck.settings";

// If a write fails, keep the current tab consistent with Settings. Never fall back to
// using a previously saved API key after the user replaced or removed it.
const unsaved = new Map<string, string | null>();
const LOCAL_WARNING = "Browser storage is unavailable or full. Keys and settings may revert after reload. Allow site storage or free up space.";

function read(key: string): string | null {
  if (unsaved.has(key)) return unsaved.get(key)!;
  try {
    const value = localStorage.getItem(key);
    storageIssue(key, null);
    return value;
  } catch {
    if (typeof window !== "undefined") storageIssue(key, LOCAL_WARNING);
    return null;
  }
}

function write(key: string, value: string | null) {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
  } catch {
    unsaved.set(key, value);
    storageIssue(key, LOCAL_WARNING);
    return;
  }
  unsaved.delete(key);
  storageIssue(key, null);
}

export function loadKeys(): ApiKeys {
  let keys: ApiKeys = {};
  try {
    keys = JSON.parse(read(KEYS_STORAGE) ?? "{}");
  } catch {
    // Corrupt entry: start over.
  }
  const legacy = LEGACY_KEYS.filter(([name]) => read(name));
  if (legacy.length) {
    for (const [name, provider] of legacy) keys[provider] ||= read(name)!;
    saveKeys(keys);
    if (!unsaved.has(KEYS_STORAGE)) legacy.forEach(([name]) => write(name, null));
  }
  // Drop keys for providers that are no longer supported (NVIDIA was removed), so none linger unseen.
  const known = Object.fromEntries(Object.entries(keys).filter(([p]) => (PROVIDER_IDS as string[]).includes(p)));
  if (Object.keys(known).length !== Object.keys(keys).length) saveKeys(known);
  return known;
}

export function saveKeys(keys: ApiKeys) {
  const clean = Object.fromEntries(Object.entries(keys).filter(([, v]) => v?.trim()));
  write(KEYS_STORAGE, Object.keys(clean).length ? JSON.stringify(clean) : null);
}

export function loadSettings(): Settings {
  try {
    const s: Settings = { ...DEFAULT_SETTINGS, ...JSON.parse(read(SETTINGS_STORAGE) ?? "{}") };
    // "Only major errors" is no longer offered; fold it into the default.
    if (s.strictness === "facts" && s.minImportance === "major") s.minImportance = "moderate";
    // A model that's since been removed (e.g. NVIDIA's) would make every request fail: fall back to the default.
    if (!isMainModel(s.mainModel)) s.mainModel = DEFAULT_SETTINGS.mainModel;
    if (!isCheckerModel(s.checkerModel)) s.checkerModel = DEFAULT_SETTINGS.checkerModel;
    return s;
  } catch {
    return DEFAULT_SETTINGS;
  }
}
export const saveSettings = (s: Settings) => write(SETTINGS_STORAGE, JSON.stringify(s));

const SIDEBAR_STORAGE = "factcheck.sidebar";
export function loadSidebar(): { width: number; collapsed: boolean } {
  try {
    const v = JSON.parse(read(SIDEBAR_STORAGE) ?? "{}");
    return { width: Number(v.width) || 236, collapsed: !!v.collapsed };
  } catch {
    return { width: 236, collapsed: false };
  }
}
export const saveSidebar = (v: { width: number; collapsed: boolean }) => write(SIDEBAR_STORAGE, JSON.stringify(v));

const VISITED_STORAGE = "factcheck.visited";
let firstVisitThisLoad: boolean | undefined;
/**
 * Whether this is the first time litmus has been opened in this browser. The answer is fixed for
 * the page load, so calling it again (React runs effects twice in development) doesn't flip it.
 */
export function isFirstVisit(): boolean {
  if (firstVisitThisLoad === undefined) {
    firstVisitThisLoad = read(VISITED_STORAGE) !== "1";
    write(VISITED_STORAGE, "1");
  }
  return firstVisitThisLoad;
}

/**
 * Limit keys to the providers this request uses. Library callers that omit settings
 * keep the original behaviour of getting every enabled provider.
 */
export function authHeaders(settings?: Settings, job: "chat" | "extract" | "verify" = "chat"): Record<string, string> {
  const providers = new Set(settings ? [providerOf(settings.checkerModel)] : PROVIDER_IDS);
  if (settings && job === "chat") providers.add(providerOf(settings.mainModel));
  if (job !== "verify" && settings?.triageModel && !settings.contribute)
    providers.add(triageProvider(settings.triageModel));

  // Also honour keys switched off in another tab since this one loaded.
  const keys = enabledKeys(loadKeys(), [...(settings?.disabledKeys ?? []), ...loadSettings().disabledKeys]);
  return Object.fromEntries([...providers].filter((p) => keys[p]).map((p) => [`x-key-${p}`, keys[p]!]));
}

/** Forget this browser's keys and settings, and optionally every saved chat. */
export async function clearLocalData(opts: { chats: boolean }) {
  for (const k of [KEYS_STORAGE, SETTINGS_STORAGE, SIDEBAR_STORAGE, KEY_FAILURES_STORAGE, VISITED_STORAGE, ...LEGACY_KEYS.map(([name]) => name)])
    write(k, null);
  if (opts.chats) await clearChats();
  return !storageWarning(opts.chats);
}

/**
 * The chat as the server needs it for a request: chat history is kept only in this browser, so
 * it's sent along each time. Only what the model and checker need, not thinking or usage.
 */
export function chatPayload(d: ChatDetail) {
  return {
    chat: d.chat,
    messages: d.messages
      .filter((m) => !m.id.startsWith("tmp_"))
      .map(({ id, role, content, kind, model, createdAt, cited }) => ({ id, role, content, kind, model, createdAt, ...(cited?.length ? { cited } : {}) })),
  };
}

/**
 * If the server says the session has ended (a 401 marked `auth`, from lib/access.ts), go to the
 * sign-in page and come back here afterwards. Returns whether it did; a 401 for a missing API key
 * isn't marked and is left to the caller. Chats are kept in the browser, so nothing is lost.
 */
export async function signInIfExpired(res: Response | null | undefined): Promise<boolean> {
  if (res?.status !== 401) return false;
  const body = (await res.clone().json().catch(() => null)) as { auth?: unknown } | null;
  if (body?.auth !== true) return false;
  window.location.assign(`/login?next=${encodeURIComponent(window.location.pathname + window.location.search)}`);
  return true;
}

/** POST /api/chat and call `onEvent` for each NDJSON event until the stream ends. */
export const streamChat = (
  body: ReturnType<typeof chatPayload> & { content?: string; correctionRequest?: boolean; settings: Settings },
  onEvent: (e: StreamEvent) => void,
  signal?: AbortSignal,
) => streamEvents("/api/chat", body, onEvent, signal);

/** POST /api/check: retry fact-checking one answer, with the same events as the chat stream. */
export const streamCheck = (
  body: ReturnType<typeof chatPayload> & { messageId: string; reextract: boolean; settings: Settings },
  onEvent: (e: StreamEvent) => void,
  signal?: AbortSignal,
) => streamEvents("/api/check", body, onEvent, signal);

/**
 * Ask the server to stop the model calls working on these chats. Aborting a stream alone doesn't:
 * the server finishes a reply's checks after the browser leaves.
 */
export async function stopChats(chatIds: string[]): Promise<void> {
  if (!chatIds.length) return;
  await fetch("/api/stop", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ chatIds }),
    keepalive: true,
  }).catch(() => {});
}

async function streamEvents(
  url: "/api/chat" | "/api/check",
  body: { settings: Settings; reextract?: boolean },
  onEvent: (e: StreamEvent) => void,
  signal?: AbortSignal,
) {
  const job = url === "/api/chat" ? "chat" : body.reextract ? "extract" : "verify";
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...authHeaders(body.settings, job) },
    body: JSON.stringify(body),
    signal,
  });
  if (!res.ok || !res.body) {
    if (await signInIfExpired(res)) throw new Error("Signing in again…");
    const err = await res.json().catch(() => ({ error: res.statusText }));
    throw new Error(err.error ?? "Request failed");
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  let ended = false;
  for (;;) {
    const { done, value } = await reader.read();
    buf += decoder.decode(value, { stream: !done });
    if (done && buf) buf += "\n";
    let nl: number;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      let event: StreamEvent;
      try {
        event = JSON.parse(line) as StreamEvent;
      } catch {
        continue; // A damaged line shouldn't lose the rest of the stream.
      }
      if (event && typeof event.type === "string") {
        if (event.type === "end") ended = true;
        onEvent(event);
      }
    }
    if (done) break;
  }
  // Both routes always send an end event. A proxy can close a truncated stream cleanly.
  if (!ended) throw new Error("The connection closed before the reply or its checks finished.");
}

/** The current state of these claims, for catching up after a reload or dropped connection. Null if the request failed. */
export async function fetchClaims(chatId: string, ids: string[]): Promise<Claim[] | null> {
  const params = new URLSearchParams({ chat: chatId, ids: ids.join(",") });
  const res = await fetch(`/api/claims?${params}`).catch(() => null);
  if (await signInIfExpired(res)) return null;
  if (!res?.ok) return null;
  const body = (await res.json().catch(() => null)) as unknown;
  return Array.isArray(body) ? (body as Claim[]) : null;
}

/**
 * Vote on a claim's verdict (null takes the vote back). Counted in the public stats only when
 * `contribute` is on. Answers the claim as stored, or the failed response (null if unreachable).
 */
export async function sendFeedback(
  claim: Pick<Claim, "id" | "chatId">,
  vote: Feedback | null,
  contribute: boolean,
): Promise<{ claim: Claim } | { res: Response | null }> {
  const res = await fetch(`/api/claims/${claim.id}/feedback`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ chatId: claim.chatId, vote, contribute }),
  }).catch(() => null);
  if (!res?.ok) return { res };
  return { claim: (await res.json()) as Claim };
}

// ---------- keys that didn't work ----------

const KEY_FAILURES_STORAGE = "factcheck.keyFailures";

/** Providers whose key was last rejected, with why and when. Cleared when the key next works. */
export type KeyFailures = Partial<Record<Provider, { message: string; at: number }>>;

export function loadKeyFailures(): KeyFailures {
  try {
    return JSON.parse(read(KEY_FAILURES_STORAGE) ?? "{}");
  } catch {
    return {};
  }
}

export function saveKeyFailures(f: KeyFailures) {
  write(KEY_FAILURES_STORAGE, Object.keys(f).length ? JSON.stringify(f) : null);
}

/** Apply a key status from the server to the stored failures. */
export function withKeyStatus(f: KeyFailures, s: { provider: Provider; ok: boolean; message?: string }): KeyFailures {
  const next = { ...f };
  if (s.ok) delete next[s.provider];
  else next[s.provider] = { message: s.message ?? "The key was rejected.", at: Date.now() };
  return next;
}
