// How many users at once can one litmus process serve? Runs the load simulation in test/load.ts
// at several user counts, each in a fresh process, and prints one row per count.
//
//   npm run loadtest                                  # 250, 500, 1000, 2000 and 5000 users
//   npm run loadtest -- --users 100,300 --duration 30 --think 20 --speed 2
//
// --duration  seconds during which users start new turns (default 60); turns in flight then finish
// --ramp      seconds over which users arrive (default 30)
// --think     mean seconds a user reads before asking again (default 45)
// --speed     divides the fake model and page delays (default 1: realistic, see REALISTIC)
//
// Limits come from the environment as in production (FACTCHECK_MAX_ACTIVE and so on), and so does
// NODE_OPTIONS, for instance --max-old-space-size to match the server's memory.

import { spawnSync } from "node:child_process";
import { parseArgs } from "node:util";
import { useTempDb } from "../test/helpers";
import { REALISTIC, runLoad, type LoadOptions, type LoadReport } from "../test/load";

const { values } = parseArgs({
  options: {
    users: { type: "string", default: "250,500,1000,2000,5000" },
    duration: { type: "string", default: "60" },
    ramp: { type: "string", default: "30" },
    think: { type: "string", default: "45" },
    speed: { type: "string", default: "1" },
    child: { type: "string" },
  },
});

if (values.child) {
  // One level, in this process: report as JSON on the last line of stdout.
  useTempDb();
  const opts = JSON.parse(values.child) as LoadOptions;
  runLoad(opts).then((r) => {
    process.stdout.write(`\n${JSON.stringify(r)}\n`);
    process.exit(0);
  });
} else {
  const speed = Number(values.speed);
  const timing = Object.fromEntries(
    Object.entries(REALISTIC).map(([k, v]) => [k, k === "pageKb" ? v : Math.round(v / speed)]),
  ) as LoadOptions["timing"];
  const base = { durationMs: Number(values.duration) * 1000, rampMs: Number(values.ramp) * 1000, thinkMs: Number(values.think) * 1000, timing };

  console.log(`Fake delays (ms): ${JSON.stringify(timing)}`);
  console.log(`Each user: arrives within ${values.ramp}s, asks, reads the answer and its checks, thinks ~${values.think}s, asks again; new turns for ${values.duration}s.`);
  console.log(`Work cap: FACTCHECK_MAX_ACTIVE=${process.env.FACTCHECK_MAX_ACTIVE ?? "(default 1000)"}\n`);

  const cols = ["users", "turns", "ok", "busy 503", "limit 429", "failed", "1st token p50/p95", "turn p50/p95", "delay p99/max", "streams", "RSS MB", "CPU", "verdict"];
  console.log(cols.join(" | "));
  for (const users of values.users.split(",").map(Number)) {
    const run = spawnSync(process.execPath, ["--import", "tsx", __filename, "--child", JSON.stringify({ ...base, users })], {
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const last = run.stdout.trim().split("\n").at(-1) ?? "";
    if (run.status !== 0 || !last.startsWith("{")) {
      const why = run.signal ?? `exit ${run.status}`;
      console.log(`${users} | crashed (${why}): ${run.stderr.trim().split("\n").slice(-3).join(" / ")}`);
      continue;
    }
    const r = JSON.parse(last) as LoadReport;
    const s = (ms: number) => (ms / 1000).toFixed(1);
    console.log(
      [
        r.users,
        r.turns,
        r.ok,
        r.refused[503],
        r.refused[429],
        r.failed,
        `${s(r.firstToken.p50)}s / ${s(r.firstToken.p95)}s`,
        `${s(r.turn.p50)}s / ${s(r.turn.p95)}s`,
        `${r.loopDelay.p99}ms / ${r.loopDelay.max}ms`,
        r.peakStreams,
        r.peakRssMb,
        r.cpu,
        verdict(r),
      ].join(" | "),
    );
    if (r.failures.length) console.log(`  failures: ${r.failures.join("; ")}`);
  }
  console.log(
    "\nverdict: fine = every turn answered and the server stayed responsive (event-loop delay p99 under 100 ms);" +
      "\nslow = answered, but every request waited; busy = the work cap turned users away; failing = turns broke.",
  );
}

function verdict(r: LoadReport): string {
  if (r.failed) return "failing";
  if (r.refused[503] || r.refused[429]) return "busy";
  return r.loopDelay.p99 < 100 ? "fine" : "slow";
}
