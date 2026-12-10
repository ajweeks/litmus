// The newest bug reports and suggestions from the Feedback form, from the same database the
// server uses (FACTCHECK_DB_PATH in .env or .env.local, else ./data/factcheck.db).
//
//   npm run reports                  # the newest 50
//   npm run reports -- --limit 200

import fs from "node:fs";
import { parseArgs } from "node:util";
import { listReports } from "../lib/db";

for (const file of [".env", ".env.local"]) if (fs.existsSync(file)) process.loadEnvFile(file);

const { values } = parseArgs({ options: { limit: { type: "string", default: "50" } } });
const reports = listReports(Number(values.limit) || 50);
if (!reports.length) console.log("No reports yet.");
for (const r of reports.reverse()) {
  const when = new Date(r.createdAt).toISOString().replace("T", " ").slice(0, 16);
  console.log(`\n── ${r.kind === "bug" ? "Bug" : "Suggestion"} · ${when} UTC · ${r.email ?? "no email"} · ${r.id}`);
  console.log(r.message);
  console.log(`(${r.userAgent})`);
}
