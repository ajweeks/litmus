// What the user asked before each assistant reply, for giving chat cases their question. The server
// keeps few messages (chats live in the browser), so build.ts also reads an export of the browser's
// chats: paste this in the devtools console on the litmus page the chats were made in.
//
//   (async () => {
//     const db = await new Promise((ok, no) => { const r = indexedDB.open("factcheck"); r.onsuccess = () => ok(r.result); r.onerror = () => no(r.error); });
//     const chats = await new Promise((ok, no) => { const r = db.transaction("chats").objectStore("chats").getAll(); r.onsuccess = () => ok(r.result); r.onerror = () => no(r.error); });
//     const a = document.createElement("a");
//     a.href = URL.createObjectURL(new Blob([JSON.stringify(chats)], { type: "application/json" }));
//     a.download = "litmus-chats.json";
//     a.click();
//     console.log(`${chats.length} chats exported`);
//   })();

import fs from "node:fs";
import path from "node:path";
import { questionAskedAt, userQuestions } from "../../lib/factcheck";
import type { ChatMessage } from "../../lib/types";

type Msg = Pick<ChatMessage, "id" | "role" | "kind" | "content">;

const MAX_CHARS = 2000;
const clip = (s: string) => (s.length > MAX_CHARS ? s.slice(0, MAX_CHARS - 1) + "…" : s);

/**
 * The question each assistant reply answered, by message id, from one chat's messages in order: the
 * user's messages up to that reply, oldest first, since a follow-up like "what about France?" means
 * little alone. Later ones are marked "Follow-up:", so the last is the one being answered. Replies
 * with no user message before them are left out.
 */
export function questionsByReply(messages: Msg[]): Map<string, string> {
  const out = new Map<string, string>();
  messages.forEach((m, i) => {
    if (m.role !== "assistant") return;
    const asked = userQuestions(messages.slice(0, i));
    if (!asked.length) return;
    out.set(m.id, asked.map((q, j) => (j ? `Follow-up: ${clip(q)}` : clip(q))).join("\n\n"));
  });
  return out;
}

/** When the user sent their latest message before each assistant reply (ms), by reply id. */
export function askedAtByReply(messages: (Msg & { createdAt?: number })[]): Map<string, number> {
  const out = new Map<string, number>();
  messages.forEach((m, i) => {
    if (m.role !== "assistant") return;
    const t = questionAskedAt(messages.slice(0, i).map((x) => ({ ...x, createdAt: x.createdAt ?? 0 })));
    if (t) out.set(m.id, t);
  });
  return out;
}

/**
 * Chats from a browser export (the IndexedDB records, as a list or under `chats`), or from a folder
 * of single-chat files such as eval/conversations/out.
 */
export function readChatExport(file: string): { messages: Msg[] }[] {
  if (fs.statSync(file).isDirectory())
    return fs
      .readdirSync(file)
      .filter((f) => f.endsWith(".json"))
      .flatMap((f) => readChatExport(path.join(file, f)));
  const raw = JSON.parse(fs.readFileSync(file, "utf8"));
  const list = Array.isArray(raw) ? raw : Array.isArray(raw?.chats) ? raw.chats : raw?.messages ? [raw] : null;
  if (!list) throw new Error(`${file} isn't a chat export (expected a chat or a list of chats)`);
  return list.filter((c: { messages?: unknown }) => Array.isArray(c?.messages));
}
