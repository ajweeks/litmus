# litmus: notes for agents

A Next.js chat UI (port 3000) that fact-checks the model's replies as they stream. See `README.md`, and `TECHNICAL.md` for internals.

litmus is also a library: `lib/*` is exported as `litmus/lib/*` (see `exports` in `package.json`). Stämmer siffrorna? (~/code/siffror) depends on this repository pinned to a release tag (`v0.1.0`), so changes to exported functions can break it. To release: bump `version` in `package.json`, commit, `git tag -a v<version>`, then bump the tag in siffror. Keep exported signatures compatible within a minor version.

API keys live only in the browser and are sent per request; the server never reads provider keys from the environment. Next.js is newer than your training data: read `AGENTS.md` before writing Next code.

Checks: `npm run typecheck && npm run lint && npm test` (offline). `lint` finds unused code (strict compiler flags) and unused files, exports and dependencies (knip, `knip.json`).

The public site may be running from this checkout (`start.sh`: `next start` on port 3000 behind the `litmus` tunnel). Check with `ss -ltnp | grep :3000` before running `next build` here, which replaces `.next` under it; build a copy elsewhere instead (a copy needs its own `node_modules`, Turbopack won't follow a symlink). Changes reach the site only when it's restarted.

Several agents may work in this checkout at once. When you start a task that edits files, register with `scripts/agents.sh start "<one line: your task>"` and keep the id it prints; run `scripts/agents.sh stop <id>` when you're done. `scripts/agents.sh others <id>` shows who else is working (exit 1 if nobody).
