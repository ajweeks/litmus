// A load simulation: N users chatting at once against the real request path (proxy.ts, then
// POST /api/chat with its fact-checking), in this process. The model and the source pages are
// fakes that answer after realistic delays, so what is measured is the server's own cost:
// memory, CPU, event-loop delay, and how the load limits hold. Not measured: HTTP parsing, TLS,
// the tunnel and the network, and the providers' own rate limits.
//
// Used by test/load.test.ts (a small run) and `npm run loadtest` (scripts/loadtest.ts, the full
// sweep). The app modules are imported only when a run starts, so callers can set limits
// (FACTCHECK_MAX_ACTIVE and so on) in the environment first.

import { monitorEventLoopDelay } from "node:perf_hooks";
import { chat, newId, TEST_KEYS } from "./helpers";
import { bodyOf, extraction, message, stream, textBlock, userTextOf, verdict } from "./fixtures/anthropic";
import type { RecordedRequest } from "./replay";

/** How long the fakes take, in ms, and how big a source page is. */
export interface FakeTiming {
  /** Before the reply's first token. */
  firstToken: number;
  /** From the first token to the last. */
  reply: number;
  /** Claim extraction, per passage. */
  extract: number;
  /** One claim's check, including its web search. */
  verify: number;
  /** Fetching a source page. */
  page: number;
  /** Summary, title and the other short calls. */
  small: number;
  /** Source page size in KB. */
  pageKb: number;
}

/** Roughly what the real providers take (Opus replying, Haiku checking with web search). */
export const REALISTIC: FakeTiming = { firstToken: 1500, reply: 15_000, extract: 4000, verify: 15_000, page: 1500, small: 1500, pageKb: 300 };

export interface LoadOptions {
  users: number;
  /** New turns start until this much time has passed; turns in flight then finish. */
  durationMs: number;
  /** Users start spread evenly over this long. */
  rampMs: number;
  /** Mean pause between a user's turns (each pause is 0.5-1.5x this). */
  thinkMs: number;
  /** Stop each user after this many turns (default: no limit). */
  turnsPerUser?: number;
  timing: FakeTiming;
}

export interface LoadReport {
  users: number;
  turns: number;
  /** Turns that finished with an answer and no error. */
  ok: number;
  /** Turns refused by the rate limit (429) or the work cap (503). */
  refused: { 429: number; 503: number };
  /** Turns that got an error event or an unexpected status. */
  failed: number;
  /** A few of the failures' messages. */
  failures: string[];
  /** Claims checked, and how many ended in an error. */
  claims: number;
  claimErrors: number;
  /** Source pages the fake served (quote checks that weren't skipped). */
  pagesFetched: number;
  /** Turn latency, ms: to the first token, and to the end of the stream (checks included). */
  firstToken: Percentiles;
  turn: Percentiles;
  /** Event-loop delay, ms: how long any request waited for the server to get to it. */
  loopDelay: Percentiles & { max: number };
  peakStreams: number;
  peakRssMb: number;
  peakHeapMb: number;
  /** Process CPU time over wall time (1 = one core busy). */
  cpu: number;
  wallMs: number;
}

export interface Percentiles {
  p50: number;
  p95: number;
  p99: number;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const jitter = (ms: number) => ms * (0.75 + Math.random() * 0.5);

function percentiles(values: number[]): Percentiles {
  const s = [...values].sort((a, b) => a - b);
  const at = (p: number) => (s.length ? Math.round(s[Math.min(s.length - 1, Math.floor(p * s.length))]) : 0);
  return { p50: at(0.5), p95: at(0.95), p99: at(0.99) };
}

// ---- The fakes -------------------------------------------------------------------------------

/** The user number a fake request is about: every prompt and answer carries "user <n>". */
const userOf = (text: string) => Number(/\buser (\d+)\b/.exec(text)?.[1] ?? 0);

/** A reply with two checkable sentences and some filler, all specific to user `n`. */
function replyFor(n: number): string {
  const filler = `The structure has been studied for user ${n} in some detail, and its history is well documented. `.repeat(6);
  return `Here is what I found for user ${n}.\n\nTower ${n} is ${300 + (n % 100)} metres tall. ${filler}\n\nTower ${n} was completed in ${1800 + (n % 200)}.`;
}

const CLAIM = /Tower (\d+) (is \d+ metres tall|was completed in \d+)/g;

/** A source page about user `n`'s tower, `kb` KB of HTML, containing the quote the verifier cites. */
function pageFor(n: number, kb: number): string {
  const para = `<p>Tower ${n} is a landmark. Visitors come from far away to see it, year after year.</p>\n`;
  const body = para.repeat(Math.max(1, Math.round((kb * 1024) / para.length)));
  return `<!doctype html><html><head><title>Tower ${n}</title><style>p{margin:0}</style></head><body>${body}<p>Records show Tower ${n} stands as described.</p></body></html>`;
}

const json = (body: object, delayMs: number) =>
  sleep(jitter(delayMs)).then(() => new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } }));

/** An SSE body that trickles out over `t.reply` ms after `t.firstToken` ms, as a model streams. */
function trickle(sse: string, t: FakeTiming, signal?: AbortSignal | null): Response {
  const events = sse.split(/(?<=\n\n)/);
  const gap = jitter(t.reply) / events.length;
  const encoder = new TextEncoder();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      let i = 0;
      const next = () => {
        if (signal?.aborted) return controller.error(signal.reason);
        controller.enqueue(encoder.encode(events[i++]));
        if (i < events.length) timer = setTimeout(next, gap);
        else controller.close();
      };
      timer = setTimeout(next, jitter(t.firstToken));
    },
    cancel: () => clearTimeout(timer),
  });
  return new Response(body, { headers: { "content-type": "text/event-stream" } });
}

/** Answers the model calls a chat turn makes. Anything else is a test bug and throws. */
async function fakeModel(req: RecordedRequest, init: RequestInit | undefined, t: FakeTiming): Promise<Response> {
  if (!req.url.startsWith("https://api.anthropic.com/v1/messages")) throw new Error(`load test: unexpected request to ${req.url}`);
  const body = bodyOf(req);
  const system = typeof body.system === "string" ? body.system : "";
  const user = userTextOf(req);
  if (body.stream === true) {
    const all = JSON.stringify(body.messages);
    return trickle(stream(replyFor(userOf(all)), { chunk: 12 }), t, init?.signal);
  }
  if (system.startsWith("You are the claim extractor")) {
    const passage = /<passage_to_extract_from>([\s\S]*?)<\/passage_to_extract_from>/.exec(user)?.[1] ?? "";
    const claims = [...passage.matchAll(CLAIM)].map((m) => ({ quote: m[0], claim: `${m[0]}.` }));
    return json(extraction(claims), t.extract);
  }
  if (system.startsWith("You are the verifier")) {
    const n = userOf(user) || Number(/Tower (\d+)/.exec(user)?.[1] ?? 0);
    // The search snippet doesn't contain the quote, so the page itself is fetched to confirm it.
    const source = { url: `https://pages.example/tower-${n}`, title: `Tower ${n}`, quote: `Records show Tower ${n} stands as described.` };
    const v = verdict({ verdict: "supported", confidence: 0.9, summary: "The record agrees.", sources: [source] });
    for (const block of v.content as { citations?: { cited_text: string }[] }[]) block.citations?.forEach((c) => (c.cited_text = "A page about towers."));
    return json(v, t.verify);
  }
  if (system.startsWith("You name chats")) return json(message([textBlock(`Tower ${userOf(user)}`)]), t.small);
  return json(message([textBlock("Checked; nothing to add.")]), t.small);
}

// ---- The users -------------------------------------------------------------------------------

interface TurnResult {
  status: number;
  ok: boolean;
  firstTokenMs: number | null;
  turnMs: number;
  claims: number;
  claimErrors: number;
  error?: string;
}

/** A user's address, as Cloudflare would report it: each user on a network of their own. */
const addressOf = (n: number) => `11.${(n >> 16) & 255}.${(n >> 8) & 255}.${n & 255}`;

/** Run the simulation. Installs the fakes over fetch for its duration. */
export async function runLoad(o: LoadOptions): Promise<LoadReport> {
  const { NextRequest } = await import("next/server");
  const { proxy } = await import("../proxy");
  const { POST } = await import("../app/api/chat/route");
  const { runningWork } = await import("../lib/rateLimit");
  const { resolver, transport } = await import("../lib/safeFetch");

  let pagesFetched = 0;
  const realFetch = globalThis.fetch;
  const realTransport = transport.fetch;
  const realLookup = resolver.lookup;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : input.toString();
    const raw = init?.body ?? (input instanceof Request ? await input.clone().text() : null);
    const body = raw == null ? null : typeof raw === "string" ? raw : await new Response(raw).text();
    const req: RecordedRequest = { method: (init?.method ?? "GET").toUpperCase(), url, body };
    return fakeModel(req, init, o.timing);
  }) as typeof fetch;
  transport.fetch = async (url) => {
    await sleep(jitter(o.timing.page));
    pagesFetched++;
    return new Response(pageFor(Number(/tower-(\d+)/.exec(url.pathname)?.[1] ?? 0), o.timing.pageKb), { headers: { "content-type": "text/html" } });
  };
  resolver.lookup = async () => ["93.184.216.34"];
  const trustProxy = process.env.TRUST_PROXY;
  process.env.TRUST_PROXY = "1";

  async function turn(n: number, i: number): Promise<TurnResult> {
    const started = performance.now();
    const headers = { ...TEST_KEYS, "content-type": "application/json", "cf-connecting-ip": addressOf(n), "sec-fetch-site": "same-origin" };
    const gate = proxy(new NextRequest("http://localhost/api/chat", { method: "POST", headers }));
    const done = (r: Partial<TurnResult> & { status: number }): TurnResult => ({
      ok: false, firstTokenMs: null, claims: 0, claimErrors: 0, turnMs: performance.now() - started, ...r,
    });
    if (gate.headers.get("x-middleware-next") !== "1") return done({ status: gate.status });
    const payload = { ...chat(newId("chat")), content: `Tell me about the tower of user ${n} (question ${i}).`, settings: {} };
    const res = await POST(new Request("http://localhost/api/chat", { method: "POST", headers, body: JSON.stringify(payload) }));
    if (res.status !== 200) return done({ status: res.status, error: (await res.text()).slice(0, 200) });

    // Read the stream as a browser would, parsing only the lines that matter.
    let firstTokenMs: number | null = null;
    let answered = false;
    let error: string | undefined;
    const claims = new Map<string, string>();
    const reader = res.body!.pipeThrough(new TextDecoderStream()).getReader();
    let buffer = "";
    for (;;) {
      const { done: end, value } = await reader.read();
      if (end) break;
      buffer += value;
      const lines = buffer.split("\n");
      buffer = lines.pop()!;
      for (const line of lines) {
        if (firstTokenMs === null && line.startsWith('{"type":"text"')) firstTokenMs = performance.now() - started;
        else if (line.startsWith('{"type":"message_done"')) answered = true;
        else if (line.startsWith('{"type":"claim"')) {
          const { claim } = JSON.parse(line) as { claim: { id: string; status: string } };
          claims.set(claim.id, claim.status);
        } else if (line.startsWith('{"type":"error"')) error ??= (JSON.parse(line) as { message: string }).message;
      }
    }
    const claimErrors = [...claims.values()].filter((s) => s === "error").length;
    return done({ status: 200, ok: answered && !error, firstTokenMs, claims: claims.size, claimErrors, error });
  }

  const results: TurnResult[] = [];
  const loop = monitorEventLoopDelay({ resolution: 10 });
  let peakStreams = 0;
  let peakRss = 0;
  let peakHeap = 0;
  const sample = () => {
    const m = process.memoryUsage();
    peakStreams = Math.max(peakStreams, runningWork());
    peakRss = Math.max(peakRss, m.rss);
    peakHeap = Math.max(peakHeap, m.heapUsed);
  };
  let sampler: ReturnType<typeof setInterval> | undefined;
  let cpu0 = process.cpuUsage();
  let t0 = performance.now();

  try {
    // One turn first, unmeasured, so loading modules and opening the database don't count as load.
    await turn(0, 0);
    sampler = setInterval(sample, 250);
    cpu0 = process.cpuUsage();
    t0 = performance.now();
    loop.enable();
    await Promise.all(
      Array.from({ length: o.users }, async (_, n) => {
        let pause = (o.rampMs * n) / o.users;
        for (let i = 0; i < (o.turnsPerUser ?? Infinity); i++) {
          await sleep(pause);
          if (performance.now() - t0 >= o.durationMs) break;
          const r = await turn(n + 1, i).catch((err: unknown): TurnResult => ({ status: 0, ok: false, firstTokenMs: null, turnMs: 0, claims: 0, claimErrors: 0, error: String(err) }));
          results.push(r);
          // A refused user comes back after about as long as Retry-After asks (10-30 s).
          pause = r.status === 429 || r.status === 503 ? jitter(15_000) : o.thinkMs * (0.5 + Math.random());
        }
      }),
    );
  } finally {
    loop.disable();
    clearInterval(sampler);
    sample();
    globalThis.fetch = realFetch;
    transport.fetch = realTransport;
    resolver.lookup = realLookup;
    if (trustProxy === undefined) delete process.env.TRUST_PROXY;
    else process.env.TRUST_PROXY = trustProxy;
  }

  const wallMs = performance.now() - t0;
  const cpu = process.cpuUsage(cpu0);
  const answered = results.filter((r) => r.status === 200);
  const failed = results.filter((r) => !r.ok && r.status !== 429 && r.status !== 503);
  const ms = (ns: number) => Math.round(ns / 1e6);
  return {
    users: o.users,
    turns: results.length,
    ok: results.filter((r) => r.ok).length,
    refused: { 429: results.filter((r) => r.status === 429).length, 503: results.filter((r) => r.status === 503).length },
    failed: failed.length,
    failures: [...new Set(failed.map((r) => `${r.status}: ${r.error ?? "no answer"}`))].slice(0, 5),
    claims: answered.reduce((n, r) => n + r.claims, 0),
    claimErrors: answered.reduce((n, r) => n + r.claimErrors, 0),
    pagesFetched,
    firstToken: percentiles(answered.flatMap((r) => (r.firstTokenMs === null ? [] : [r.firstTokenMs]))),
    turn: percentiles(answered.map((r) => r.turnMs)),
    loopDelay: { p50: ms(loop.percentile(50)), p95: ms(loop.percentile(95)), p99: ms(loop.percentile(99)), max: ms(loop.max) },
    peakStreams,
    peakRssMb: Math.round(peakRss / 2 ** 20),
    peakHeapMb: Math.round(peakHeap / 2 ** 20),
    cpu: Math.round(((cpu.user + cpu.system) / 1000 / wallMs) * 100) / 100,
    wallMs: Math.round(wallMs),
  };
}
