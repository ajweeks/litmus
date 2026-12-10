// Stopping a chat's work on request. The server normally carries on after the browser leaves (so a
// reload doesn't lose a fact-check), which means closing the stream doesn't stop the model calls.
// Each request's work runs with an abort signal kept in AsyncLocalStorage instead; every model call
// picks it up (lib/sse.ts for plain-fetch providers, `stopOptions()` for the Anthropic SDK), and
// POST /api/stop aborts every request working on the chats it names.

import type { AsyncLocalStorage } from "node:async_hooks";
import { UserError } from "./errors";

// Loaded at runtime rather than imported: this module is reachable from browser code (Settings reads
// lib/triage.ts's model list), and bundlers can't resolve node: imports there. In the browser the
// store is absent and every helper below is a no-op.
const hooks =
  typeof process !== "undefined" && typeof process.getBuiltinModule === "function"
    ? process.getBuiltinModule("node:async_hooks")
    : undefined;
const current: AsyncLocalStorage<AbortSignal> | undefined = hooks ? new hooks.AsyncLocalStorage<AbortSignal>() : undefined;
const running = new Map<string, Set<AbortController>>();

/** Run `work` for `chatId` so that `stopChats([chatId])` aborts the calls it makes. */
export async function runStoppable<T>(chatId: string, work: () => Promise<T>): Promise<T> {
  const controller = new AbortController();
  const set = running.get(chatId) ?? new Set();
  set.add(controller);
  running.set(chatId, set);
  try {
    return await (current ? current.run(controller.signal, work) : work());
  } finally {
    set.delete(controller);
    if (!set.size) running.delete(chatId);
  }
}

/** Abort every request working on these chats. Returns how many were stopped. */
export function stopChats(chatIds: string[]): number {
  let n = 0;
  for (const id of chatIds) {
    for (const c of running.get(id) ?? []) {
      if (!c.signal.aborted) n++;
      c.abort(new StoppedError());
    }
  }
  return n;
}

/** The signal of the work this call belongs to, if it runs under `runStoppable`. */
export const stopSignal = (): AbortSignal | undefined => current?.getStore();

/** Whether the current work was stopped. */
export const stopped = (): boolean => !!current?.getStore()?.aborted;

/** Request options for an Anthropic SDK call, so a stop aborts it (without the SDK's retries). */
export const stopOptions = (): { signal?: AbortSignal } => {
  const signal = stopSignal();
  return signal ? { signal } : {};
};

/** `init` with the current stop signal added to any signal it already has. */
export function withStopSignal(init: RequestInit): RequestInit {
  const stop = stopSignal();
  if (!stop) return init;
  return { ...init, signal: init.signal ? AbortSignal.any([init.signal, stop]) : stop };
}

export class StoppedError extends UserError {
  constructor() {
    super("Stopped.");
    this.name = "StoppedError";
  }
}
