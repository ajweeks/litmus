import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { it } from "node:test";
import { pathToFileURL } from "node:url";
import { gunzipSync } from "node:zlib";
import Database from "better-sqlite3";
import { chat, newId, useTempDb } from "./helpers";
import * as db from "../lib/db";

it("backs up claims and feedback without retaining an active chat or deleted message bytes", () => {
  const file = useTempDb();
  const dir = path.dirname(file);
  const live = chat(newId("chat"), [{ role: "user", content: "private live prompt" }]);
  db.importChat(live.chat, live.messages);
  const claim = db.insertClaim({
    chatId: live.chat.id, messageId: newId("msg"), quote: "a fact", claim: "a fact",
    startOffset: 0, endOffset: 6, category: "empirical", strictness: "facts", extractorModel: "test", duplicateOf: null,
  });
  const report = db.addReport({ kind: "bug", message: "stored feedback", email: null, userAgent: "test" });

  // Simulate a previous request whose content remains on free pages.
  const source = new Database(file);
  try {
    source.pragma("secure_delete = OFF");
    source.prepare("INSERT INTO chats VALUES (?, ?, 1, 1)").run("previous", "discarded chat".repeat(2000));
    source.prepare("DELETE FROM chats WHERE id = ?").run("previous");
  } finally {
    source.close();
  }

  // Run outside the checkout so the CLI can't read the host's .env files.
  const loader = pathToFileURL(require.resolve("tsx")).href;
  execFileSync(process.execPath, ["--import", loader, path.resolve("scripts/backup.ts")], {
    cwd: dir, env: { ...process.env, FACTCHECK_DB_PATH: file, BACKUP_DIR: dir },
  });
  const archive = fs.readdirSync(dir).find((name) => name.endsWith(".db.gz"))!;
  const bytes = gunzipSync(fs.readFileSync(path.join(dir, archive)));
  assert.equal(bytes.includes("private live prompt"), false);
  assert.equal(bytes.includes("discarded chat"), false);
  const restored = new Database(bytes);
  try {
    assert.deepEqual(restored.prepare("SELECT * FROM chats").all(), []);
    assert.deepEqual(restored.prepare("SELECT * FROM messages").all(), []);
    assert.deepEqual(restored.prepare("SELECT id FROM claims").all(), [{ id: claim.id }]);
    assert.deepEqual(restored.prepare("SELECT id FROM reports").all(), [{ id: report.id }]);
    assert.deepEqual(restored.pragma("foreign_key_check"), []);
  } finally {
    restored.close();
  }
  assert.equal(db.getMessages(live.chat.id)[0].content, "private live prompt");
});
