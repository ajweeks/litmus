// A local page for reviewing the gold cases by hand: a list to scan them and flag bad ones, and a
// one-at-a-time view to label them. Serves eval/gold/review.html and saves straight into cases.json.
//
//   npx tsx eval/gold/review.ts            # http://127.0.0.1:3100
//
// Listens on localhost only. Writes go through one validated endpoint and an atomic file write.

import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { FLAG_REASONS, loadCases, saveCases, type Flag, type GoldCase } from "./cases";
import { IMPORTANCES, VERDICTS, type Label } from "./stats";

const PORT = Number(process.env.PORT ?? 3100);
const HOST = "127.0.0.1";
const PAGE = path.join(__dirname, "review.html");

/** Checks a label from the page; returns an error message or the clean label. */
export function parseLabel(raw: unknown): Label | string {
  if (!raw || typeof raw !== "object") return "label must be an object";
  const r = raw as Record<string, unknown>;
  if (typeof r.verdict !== "string" || !(VERDICTS as readonly string[]).includes(r.verdict)) return "unknown verdict";
  const acceptable = Array.isArray(r.acceptable) ? r.acceptable : [];
  if (!acceptable.every((v) => typeof v === "string" && (VERDICTS as readonly string[]).includes(v))) return "unknown acceptable verdict";
  const problem = ["partially_supported", "misleading", "refuted"].includes(r.verdict);
  const importance = r.importance ?? null;
  if (importance !== null && !(IMPORTANCES as readonly unknown[]).includes(importance)) return "unknown importance";
  if (problem && importance === null) return "an error needs an importance";
  const note = typeof r.note === "string" ? r.note.slice(0, 4000) : "";
  const evidence = typeof r.evidence === "string" ? r.evidence.trim().slice(0, 1000) : "";
  if (evidence && !/^https?:\/\//i.test(evidence)) return "evidence must be an http(s) URL";
  return {
    verdict: r.verdict as Label["verdict"],
    acceptable: [...new Set(acceptable as Label["acceptable"])].filter((v) => v !== r.verdict),
    importance: problem ? (importance as Label["importance"]) : null,
    note,
    evidence,
    sawHints: r.sawHints === true,
    labelledAt: new Date().toISOString(),
  };
}

/** Checks a flag from the page: a reason, required, plain text. */
export function parseFlag(raw: unknown): Flag | string {
  if (!raw || typeof raw !== "object") return "flag must be an object";
  const reason = (raw as Record<string, unknown>).reason;
  if (typeof reason !== "string" || !reason.trim()) return "a flag needs a reason";
  return { reason: reason.trim().slice(0, 500), at: new Date().toISOString() };
}

/** Load the file fresh, change one case and save, so edits made elsewhere aren't overwritten. */
function updateCase(id: string, change: (c: GoldCase) => void): boolean {
  const cases = loadCases();
  const c = cases.find((x) => x.id === id);
  if (!c) return false;
  change(c);
  saveCases(cases);
  return true;
}

function send(res: http.ServerResponse, status: number, body: string, type = "application/json") {
  res.writeHead(status, { "Content-Type": `${type}; charset=utf-8`, "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" });
  res.end(body);
}

/** Only the page itself may write: same-origin JSON, so another site in your browser can't post labels. */
function sameOrigin(req: http.IncomingMessage) {
  const origin = req.headers.origin;
  const host = req.headers.host ?? "";
  const okHost = host === `${HOST}:${PORT}` || host === `localhost:${PORT}`;
  return okHost && (!origin || origin === `http://${host}`) && (req.headers["content-type"] ?? "").startsWith("application/json");
}

async function body(req: http.IncomingMessage): Promise<unknown> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const c of req) {
    size += c.length;
    if (size > 64_000) throw new Error("too large");
    chunks.push(c);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url ?? "/", `http://${HOST}`);
    if (req.method === "GET" && url.pathname === "/") return send(res, 200, fs.readFileSync(PAGE, "utf8"), "text/html");
    if (req.method === "GET" && url.pathname === "/api/cases") return send(res, 200, JSON.stringify(loadCases()));
    if (req.method === "POST" && url.pathname === "/api/label") {
      if (!sameOrigin(req)) return send(res, 403, JSON.stringify({ error: "forbidden" }));
      const b = (await body(req)) as { id?: unknown; label?: unknown };
      if (typeof b?.id !== "string") return send(res, 400, JSON.stringify({ error: "no id" }));
      const label = b.label === null ? null : parseLabel(b.label);
      if (typeof label === "string") return send(res, 400, JSON.stringify({ error: label }));
      if (!updateCase(b.id, (c) => (c.label = label))) return send(res, 404, JSON.stringify({ error: "no such case" }));
      return send(res, 200, JSON.stringify({ ok: true, label }));
    }
    if (req.method === "POST" && url.pathname === "/api/flag") {
      if (!sameOrigin(req)) return send(res, 403, JSON.stringify({ error: "forbidden" }));
      const b = (await body(req)) as { id?: unknown; flag?: unknown };
      if (typeof b?.id !== "string") return send(res, 400, JSON.stringify({ error: "no id" }));
      const flag = b.flag === null ? null : parseFlag(b.flag);
      if (typeof flag === "string") return send(res, 400, JSON.stringify({ error: flag }));
      if (!updateCase(b.id, (c) => (c.flag = flag))) return send(res, 404, JSON.stringify({ error: "no such case" }));
      return send(res, 200, JSON.stringify({ ok: true, flag }));
    }
    if (req.method === "GET" && url.pathname === "/api/reasons") return send(res, 200, JSON.stringify(FLAG_REASONS));
    send(res, 404, JSON.stringify({ error: "not found" }));
  } catch (err) {
    send(res, 500, JSON.stringify({ error: err instanceof Error ? err.message : "error" }));
  }
});

server.on("error", (err: NodeJS.ErrnoException) => {
  console.error(err.code === "EADDRINUSE" ? `Port ${PORT} is in use. Is the review page already running? Pick another with PORT=3101.` : err.message);
  process.exit(1);
});

if (require.main === module)
  server.listen(PORT, HOST, () => {
    const cases = loadCases();
    const n = (f: (c: GoldCase) => unknown) => cases.filter(f).length;
    console.log(`${cases.length} cases, ${n((c) => c.label)} labelled, ${n((c) => c.flag)} flagged: http://${HOST}:${PORT}`);
  });
