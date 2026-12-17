"use client";

import { useSyncExternalStore } from "react";

// Keep storage failures separate from transient request errors. A successful write to one
// key cannot clear a warning about a different key or the chat database.
const issues = new Map<string, string>();
const listeners = new Set<() => void>();

export function storageIssue(key: string, message: string | null) {
  if ((issues.get(key) ?? null) === message) return;
  if (message) issues.set(key, message);
  else issues.delete(key);
  listeners.forEach((fn) => fn());
}

export function storageWarning(includeChats = true) {
  const messages = new Set<string>();
  for (const [key, message] of issues) {
    if (includeChats || !key.startsWith("chats.")) messages.add(message);
  }
  return [...messages].join(" ");
}

function subscribe(fn: () => void) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export function useStorageWarning() {
  return useSyncExternalStore(subscribe, storageWarning, () => "");
}
