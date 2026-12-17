// Back up the database (claims, verdicts and feedback): a consistent copy taken while the server
// runs, checked, and gzipped into BACKUP_DIR. Then backups older than BACKUP_KEEP_DAYS are deleted,
// never the one just made. Settings come from the environment, .env or .env.local:
//
//   FACTCHECK_DB_PATH   the database (default ./data/factcheck.db)
//   BACKUP_DIR          where backups go (default ./data/backups; better on another disk)
//   BACKUP_KEEP_DAYS    how long to keep them (default 42, six weeks)
//
//   npm run backup
//
// Each run appends a line to backup.log in BACKUP_DIR. Exits non-zero if the backup failed.
//
// To restore: stop the server, `gunzip -c <backup> > data/factcheck.db`, delete
// data/factcheck.db-wal and data/factcheck.db-shm, and start it again.

import fs from "node:fs";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import zlib from "node:zlib";
import Database from "better-sqlite3";

for (const file of [".env", ".env.local"]) if (fs.existsSync(file)) process.loadEnvFile(file);

const source = process.env.FACTCHECK_DB_PATH || path.join("data", "factcheck.db");
const dir = process.env.BACKUP_DIR || path.join("data", "backups");
const keepDays = Number(process.env.BACKUP_KEEP_DAYS) > 0 ? Number(process.env.BACKUP_KEEP_DAYS) : 42;
const NAME = /^factcheck-\d{4}-\d{2}-\d{2}T\d{4}Z\.db\.gz$/;

function log(line: string) {
  const entry = `${new Date().toISOString()} ${line}`;
  console.log(entry);
  fs.appendFileSync(path.join(dir, "backup.log"), entry + "\n");
}

async function main() {
  fs.mkdirSync(dir, { recursive: true });
  const stamp = new Date().toISOString().slice(0, 16).replace(":", "") + "Z";
  const target = path.join(dir, `factcheck-${stamp}.db.gz`);
  // Private workspace per run. A partial archive must never replace a good one.
  const work = fs.mkdtempSync(path.join(dir, ".factcheck-"));
  const temp = path.join(work, "snapshot.db");
  const archive = path.join(work, "snapshot.db.gz");

  try {
    // SQLite's online backup: a consistent snapshot, even mid-write, without stopping the server.
    const db = new Database(source, { fileMustExist: true });
    try {
      await db.backup(temp);
    } finally {
      db.close();
    }
    const copy = new Database(temp);
    let claims: number;
    let reports: number;
    try {
      // A single self-contained file to restore; the server turns WAL back on when it opens it.
      copy.pragma("journal_mode = DELETE");
      // A live snapshot can include in-flight prompts and replies. Scrub only the copy,
      // including deleted content still present in unused space on SQLite pages.
      if ((copy.pragma("foreign_key_list(claims)") as unknown[]).length)
        throw new Error("Open this legacy database with litmus to migrate its claims before backing it up.");
      copy.exec("DELETE FROM messages; DELETE FROM chats; VACUUM;");
      const check = copy.pragma("quick_check", { simple: true });
      if (check !== "ok") throw new Error(`the copy failed its integrity check: ${check}`);
      claims = (copy.prepare("SELECT COUNT(*) AS n FROM claims").get() as { n: number }).n;
      const hasReports = copy.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'reports'").get();
      reports = hasReports ? (copy.prepare("SELECT COUNT(*) AS n FROM reports").get() as { n: number }).n : 0;
    } finally {
      copy.close();
    }
    await pipeline(fs.createReadStream(temp), zlib.createGzip({ level: 9 }), fs.createWriteStream(archive, { mode: 0o600 }));
    fs.renameSync(archive, target);
    const kb = Math.round(fs.statSync(target).size / 1024);
    log(`ok ${path.basename(target)} (${kb} KB; claims: ${claims}, reports: ${reports})`);
  } finally {
    for (const file of [temp, temp + "-wal", temp + "-shm", temp + "-journal", archive]) fs.rmSync(file, { force: true });
    fs.rmdirSync(work);
  }

  // Only after a good backup, so a run of failures never deletes the last good copies.
  const cutoff = Date.now() - keepDays * 86_400_000;
  for (const name of fs.readdirSync(dir)) {
    const file = path.join(dir, name);
    if (NAME.test(name) && file !== target && fs.statSync(file).mtimeMs < cutoff) {
      fs.rmSync(file);
      log(`deleted ${name} (older than ${keepDays} days)`);
    }
  }
}

main().catch((err) => {
  try {
    log(`FAILED: ${err instanceof Error ? err.message : String(err)}`);
  } catch {
    console.error(err);
  }
  process.exit(1);
});
