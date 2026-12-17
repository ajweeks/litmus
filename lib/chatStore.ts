"use client";

// Chat history lives only in this browser, in IndexedDB. The server keeps a chat just for the
// length of a request, so this store is the record: every streamed event is applied here, whether
// or not that chat is on screen, and written back shortly after.
//
// If IndexedDB is unavailable (some private windows), chats still work but last only for the tab.

import { storageIssue } from "./storageWarnings";
import type { ChatDetail, ChatMessage, ChatSummary, Claim } from "./types";

// Storage names keep the project's old name so existing chats, keys and settings carry over.
const DB_NAME = "factcheck";
const STORE = "chats";
const WRITE_DELAY_MS = 400;

const cache = new Map<string, ChatDetail>();
const listeners = new Set<() => void>();
const dirty = new Set<string>();
let version = 0;
let loading: Promise<void> | null = null;
let flushTimer: ReturnType<typeof setTimeout> | null = null;

function openDb(): Promise<IDBDatabase | null> {
  return new Promise((resolve) => {
    try {
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => req.result.createObjectStore(STORE, { keyPath: "chat.id" });
      req.onblocked = () => storageIssue("chats.open", "Chat storage is blocked. Close other Litmus tabs to finish opening it.");
      req.onsuccess = () => {
        storageIssue("chats.open", null);
        resolve(req.result);
      };
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}
let dbPromise: Promise<IDBDatabase | null> | null = null;
const db = () => (dbPromise ??= openDb().then((d) => {
  if (!d) storageIssue("chats.open", "Chat storage is unavailable. Copy important messages before leaving this tab.");
  return d;
}));

function notify() {
  version++;
  listeners.forEach((fn) => fn());
}

/** Read every stored chat into memory (once). */
export function load(): Promise<void> {
  return (loading ??= (async () => {
    const d = await db();
    if (!d) return;
    const all = await new Promise<ChatDetail[]>((resolve) => {
      const failed = () => {
        storageIssue("chats.load", "Couldn't load saved chats. Allow site storage and try again.");
        resolve([]);
      };
      try {
        const tx = d.transaction(STORE);
        const req = tx.objectStore(STORE).getAll();
        tx.oncomplete = () => resolve(req.result as ChatDetail[]);
        tx.onabort = failed;
      } catch {
        failed();
      }
    });
    // Anything already changed in this tab wins over what was on disk.
    for (const c of all) if (!cache.has(c.chat.id)) cache.set(c.chat.id, c);
    notify();
  })());
}

async function flush() {
  flushTimer = null;
  const ids = [...dirty];
  dirty.clear();
  const d = await db();
  if (!d || !ids.length) return;
  const failed = () => {
    // Retry the latest state on the next change, without spinning while storage is full.
    ids.forEach((id) => dirty.add(id));
    storageIssue("chats.write", "Chat changes couldn't be saved. Copy important messages before reloading. Deleted chats may return.");
  };
  try {
    const tx = d.transaction(STORE, "readwrite");
    tx.onabort = failed;
    const store = tx.objectStore(STORE);
    for (const id of ids) {
      const c = cache.get(id);
      if (c) store.put(c);
      else store.delete(id);
    }
    tx.oncomplete = () => {
      if (!dirty.size) storageIssue("chats.write", null);
    };
  } catch {
    failed();
  }
}

function schedule(id: string) {
  dirty.add(id);
  flushTimer ??= setTimeout(flush, WRITE_DELAY_MS);
}

if (typeof window !== "undefined")
  window.addEventListener("pagehide", () => {
    if (flushTimer) clearTimeout(flushTimer);
    void flush();
  });

export const subscribe = (fn: () => void) => {
  listeners.add(fn);
  return () => listeners.delete(fn);
};
export const getVersion = () => version;

export const getChat = (id: string): ChatDetail | undefined => cache.get(id);

export const listChats = (): ChatSummary[] =>
  [...cache.values()].map((c) => c.chat).sort((a, b) => b.updatedAt - a.updatedAt);

/** Every claim in every stored chat, newest first (for the claims page). */
export const allClaims = (): Claim[] =>
  [...cache.values()].flatMap((c) => c.claims).sort((a, b) => b.createdAt - a.createdAt);

/** Change one chat. Updates must return new objects, never mutate, so views re-render. */
export function updateChat(id: string, fn: (d: ChatDetail) => ChatDetail, create?: ChatSummary) {
  const current = cache.get(id) ?? (create ? { chat: create, messages: [], claims: [] } : undefined);
  if (!current) return;
  cache.set(id, fn(current));
  schedule(id);
  notify();
}

/**
 * Only starting a reply can create a chat. Late events and cleanup must leave a chat
 * deleted if the user removed it while the answer or its checks were streaming.
 */
export function startReply(chat: ChatSummary, now: number, pending?: ChatMessage) {
  const { id } = chat;
  updateChat(id, (d) => ({
    ...d,
    chat: { ...d.chat, updatedAt: now },
    messages: pending ? [...d.messages, pending] : d.messages,
  }), chat);
  const update = (fn: (d: ChatDetail) => ChatDetail) => updateChat(id, fn);

  // Even the server's final message is a patch. An earlier extraction error may already
  // have set checkFailed, which only exists in the browser and enables Retry.
  const patchMessage = (messageId: string, patch: (m: ChatMessage) => Partial<ChatMessage>) =>
    update((d) => ({
      ...d,
      messages: d.messages.map((m) => (m.id === messageId ? { ...m, ...patch(m) } : m)),
    }));
  return { update, patchMessage };
}

/** Delete every chat in this browser. */
export async function clearAll() {
  cache.clear();
  dirty.clear();
  if (flushTimer) clearTimeout(flushTimer);
  flushTimer = null;
  const d = await db();
  await new Promise<void>((resolve) => {
    try {
      if (!d) return resolve();
      const tx = d.transaction(STORE, "readwrite");
      tx.objectStore(STORE).clear();
      tx.oncomplete = () => {
        for (const key of ["chats.load", "chats.write", "chats.clear"]) storageIssue(key, null);
        resolve();
      };
      tx.onabort = failed;
    } catch {
      failed();
    }
    function failed() {
      storageIssue("chats.clear", "Couldn't erase saved chats. Clear site data in your browser.");
      resolve();
    }
  });
  notify();
}

export function deleteChat(id: string) {
  cache.delete(id);
  schedule(id);
  notify();
}

/** Insert or replace a claim, keeping the rest of the chat as it is. */
export const upsertClaim = (d: ChatDetail, claim: Claim): ChatDetail => {
  const i = d.claims.findIndex((c) => c.id === claim.id);
  return { ...d, claims: i < 0 ? [...d.claims, claim] : d.claims.map((c, j) => (j === i ? claim : c)) };
};

/** Spend across every stored chat: the answering model and the fact-checking, separately. */
export function totalUsage() {
  const all = [...cache.values()];
  const messages = all.flatMap((c) => c.messages);
  return {
    chats: all.length,
    mainUsd: messages.reduce((n, m) => n + (m.usage?.costUsd ?? 0), 0),
    checkUsd:
      messages.reduce((n, m) => n + (m.usage?.checkCostUsd ?? 0), 0) +
      all.flatMap((c) => c.claims).reduce((n, c) => n + c.costUsd, 0),
  };
}
