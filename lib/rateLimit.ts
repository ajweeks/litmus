// Limits that keep one visitor, or a flood of requests, from taking the server down for everyone.
// Server-only. Two kinds:
//
//   - a request rate per network (a token bucket), checked in proxy.ts before a request is read;
//   - a cap on long-running work (chat streams, re-checks), per network and in total, taken by the
//     routes that start it and given back when it ends, connected or not.
//
// A "network" is the visitor's address as a trusted proxy reports it, or its /64 for IPv6 (one
// connection usually gets a whole /64, so counting single IPv6 addresses would be no limit at all).
// Without TRUST_PROXY there is no address: per-network limits are then skipped, since applying them
// to every caller at once would let one visitor lock everyone out. The total cap always applies.
//
// State is in memory, per process. That suits the one long-running Node process litmus is built for
// (`start.sh`); spread over several instances, each would enforce its own limits.

import { clientAddress } from "./api";
import { LIMITS } from "./config";
import { networkOf } from "./contribute";

/** The network a request is counted against, or null when there's no trusted address. */
export function networkKey(req: Request): string | null {
  return networkOf(clientAddress(req));
}

/** Networks remembered at once. Past this, the oldest are forgotten (they'd have refilled anyway). */
const MAX_TRACKED = 50_000;

/** A token bucket per key: `perMinute` requests a minute on average, in bursts of up to `perMinute`. */
export class RateLimiter {
  private buckets = new Map<string, { tokens: number; at: number }>();

  constructor(private readonly perMinute: number) {}

  /** Take one token for `key`. Returns 0 if allowed, or the seconds to wait before trying again. */
  take(key: string, now = Date.now()): number {
    const rate = this.perMinute / 60_000;
    const b = this.buckets.get(key);
    const tokens = b ? Math.min(this.perMinute, b.tokens + (now - b.at) * rate) : this.perMinute;
    if (tokens < 1) {
      // Not updated: a client retrying in a loop shouldn't push its own refill back.
      return Math.max(1, Math.ceil((1 - tokens) / rate / 1000));
    }
    // Re-inserted, so the map stays in least-recently-used order for pruning.
    this.buckets.delete(key);
    this.buckets.set(key, { tokens: tokens - 1, at: now });
    if (this.buckets.size > MAX_TRACKED) this.buckets.delete(this.buckets.keys().next().value!);
    return 0;
  }

  /** Networks currently tracked (tests). */
  get size() {
    return this.buckets.size;
  }
}

/** A unit of long-running work. `release` gives it back; calling it again does nothing. */
export interface WorkSlot {
  release: () => void;
}

export type SlotRefusal = { status: 429 | 503; error: string };

/** Counts running work per network and in total, refusing more than either cap allows. */
export class WorkLimiter {
  private perKey = new Map<string, number>();
  private total = 0;

  constructor(
    private readonly maxPerKey: number,
    private readonly maxTotal: number,
  ) {}

  acquire(key: string | null): WorkSlot | SlotRefusal {
    if (this.total >= this.maxTotal)
      return { status: 503, error: "The server is busy right now. Try again in a minute." };
    const mine = key ? (this.perKey.get(key) ?? 0) : 0;
    if (key && mine >= this.maxPerKey)
      return { status: 429, error: "Too many requests are running from your network. Wait for one to finish." };
    this.total++;
    if (key) this.perKey.set(key, mine + 1);
    let released = false;
    return {
      release: () => {
        if (released) return;
        released = true;
        this.total--;
        if (!key) return;
        const n = (this.perKey.get(key) ?? 1) - 1;
        if (n > 0) this.perKey.set(key, n);
        else this.perKey.delete(key);
      },
    };
  }

  /** Work running now, in total and for one network (tests and diagnostics). */
  running(key?: string | null): number {
    return key === undefined ? this.total : key === null ? 0 : (this.perKey.get(key) ?? 0);
  }
}

const requests = new RateLimiter(LIMITS.requestsPerMinute);
const work = new WorkLimiter(LIMITS.activePerNetwork, LIMITS.activeTotal);

/** A 429 if this request's network has used up its rate, else null. Checked before anything is read. */
export function rateLimited(req: Request): Response | null {
  const key = networkKey(req);
  if (!key) return null;
  const wait = requests.take(key);
  if (!wait) return null;
  return Response.json(
    { error: `Too many requests. Try again in ${wait}s.` },
    { status: 429, headers: { "Retry-After": String(wait), "Cache-Control": "no-store" } },
  );
}

/**
 * Reserve a slot for long-running work (a chat stream, a re-check), or get the response that
 * refuses it. Pair every slot with `release()`, however the request ends.
 */
export function startWork(req: Request): WorkSlot | Response {
  const out = work.acquire(networkKey(req));
  if ("release" in out) return out;
  return Response.json(
    { error: out.error },
    { status: out.status, headers: { "Retry-After": out.status === 503 ? "30" : "10", "Cache-Control": "no-store" } },
  );
}

/** Work running now across the server (tests and diagnostics). */
export const runningWork = () => work.running();
