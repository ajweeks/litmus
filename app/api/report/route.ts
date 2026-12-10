import nodemailer from "nodemailer";
import { BadRequest, clientAddress, jsonError, readJson } from "@/lib/api";
import { hasAccess, unauthorized } from "@/lib/access";
import { addReport, type Report, type ReportKind } from "@/lib/db";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Bug reports and suggestions from the in-app form. Each one is stored in the database (read them
// with `npm run reports`), and also emailed to the maintainer when REPORT_TO (the address, which
// never reaches the browser) and SMTP_URL (e.g. smtps://user:password@smtp.example.com:465) are set;
// REPORT_FROM is the sender (default: the SMTP user).
const MAX_CHARS = 2000;
const PER_SENDER_MS = 60_000;
/** Ceilings across everyone, so a flood from many addresses can't fill the database or the inbox. */
const STORED_PER_HOUR = 300;
const EMAILED_PER_HOUR = 30;
/** Senders remembered at once; the oldest are forgotten first. */
const MAX_SENDERS = 10_000;
const KINDS: ReportKind[] = ["bug", "suggestion"];

const lastBySender = new Map<string, number>();
const stored: number[] = [];
const emailed: number[] = [];

/** Drop senders whose cooldown has passed, so a flood of spoofed addresses can't grow the map forever. */
function pruneSenders(now: number) {
  for (const [sender, at] of lastBySender) if (now - at >= PER_SENDER_MS) lastBySender.delete(sender);
  while (lastBySender.size >= MAX_SENDERS) {
    const oldest = lastBySender.keys().next().value;
    if (oldest === undefined) break;
    lastBySender.delete(oldest);
  }
}

/** Whether another event fits in the last hour's ceiling; counts it if so. */
function withinHourly(times: number[], ceiling: number, now: number): boolean {
  while (times.length && now - times[0] > 3600_000) times.shift();
  if (times.length >= ceiling) return false;
  times.push(now);
  return true;
}

export async function POST(req: Request) {
  if (!hasAccess(req)) return unauthorized();
  let body: Record<string, unknown>;
  try {
    body = await readJson(req, 64 * 1024);
  } catch (err) {
    if (err instanceof BadRequest) return jsonError(err.message, err.status);
    throw err;
  }
  const kind = body.kind === undefined ? "bug" : (body.kind as ReportKind);
  const message = typeof body.message === "string" ? body.message.trim() : "";
  const email = typeof body.email === "string" ? body.email.trim() : "";
  if (!KINDS.includes(kind)) return jsonError("Unknown kind of report.");
  if (!message) return jsonError(kind === "bug" ? "Describe the bug first." : "Write your suggestion first.");
  if (message.length > MAX_CHARS) return jsonError(`Keep it under ${MAX_CHARS} characters.`);
  if (email && (email.length > 200 || !/^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]+$/.test(email)))
    return jsonError("That email address doesn't look right.");

  const now = Date.now();
  // Only meaningful behind a trusted proxy (TRUST_PROXY=1); the hourly ceilings cover the rest.
  const sender = clientAddress(req);
  pruneSenders(now);
  const last = lastBySender.get(sender) ?? 0;
  if (now - last < PER_SENDER_MS)
    return jsonError(`You can send one report a minute. Try again in ${Math.ceil((PER_SENDER_MS - (now - last)) / 1000)}s.`, 429);
  if (!withinHourly(stored, STORED_PER_HOUR, now)) return jsonError("Too many reports right now. Try again later.", 429);
  lastBySender.set(sender, now);

  const report = addReport({
    kind,
    message,
    email: email || null,
    userAgent: (req.headers.get("user-agent") ?? "unknown").slice(0, 300),
  });
  // Stored either way, so a mail failure is only logged: the report isn't lost.
  const smtp = process.env.SMTP_URL;
  const to = process.env.REPORT_TO;
  if (smtp && to && withinHourly(emailed, EMAILED_PER_HOUR, now))
    await sendMail(report, smtp, to).catch((err) => console.error("report email failed:", err));
  return Response.json({ ok: true });
}

async function sendMail(r: Report, smtp: string, to: string) {
  await nodemailer.createTransport(smtp).sendMail({
    from: process.env.REPORT_FROM || decodeURIComponent(new URL(smtp).username),
    to,
    ...(r.email ? { replyTo: r.email } : {}),
    subject: r.kind === "bug" ? "litmus bug report" : "litmus suggestion",
    text: [
      r.message,
      "",
      "--",
      `From: ${r.email || "(no email given)"}`,
      `Browser: ${r.userAgent}`,
      `Sent: ${new Date(r.createdAt).toISOString()}`,
      `Id: ${r.id}`,
    ].join("\n"),
  });
}
