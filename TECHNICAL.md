# litmus: technical notes

How to run litmus and how it works inside. For what it does and how to use it, see the [README](README.md).

## Running it

```bash
npm install
npm run dev                    # http://localhost:3000
```

Open **Settings** and paste an API key. Nothing else is needed for local use. To change where the claims database lives, have feedback emailed to you or add a sign-in page, copy `.env.example` to `.env.local`.

```bash
npm test                       # all tests, offline, no keys needed
npm run typecheck
npm run lint                   # unused code, files, exports and dependencies
npm run loadtest               # how many users at once one process serves (see Load testing)
npm run backup                 # a dated, checked copy of the database (see Deploying)
npm run build && npm start     # production
./start.sh                     # production behind a Cloudflare Tunnel, with sign-in (see the script's header)
```

## API keys

The browser keeps keys in localStorage. Each model request sends only the enabled keys it needs in `x-key-<provider>` headers. A single-claim re-check sends only the checker key. Stop and feedback requests send no provider keys. The server never stores them, has no keys of its own and ignores provider environment variables. The provider is recognized from the key's shape where possible (DeepSeek and Alibaba keys look identical, so you pick), and each key can be switched off without deleting it.

Providers: Anthropic, OpenAI, Gemini, xAI, Mistral, DeepSeek, Qwen (Alibaba), GLM (Z.ai) and OpenRouter. Any listed model can be the chat model or the checker (`lib/models.ts`); OpenRouter models are entered by id.

## How it works

```
browser ── POST /api/chat ──► route ──► chat model (streamed back to the browser)
   ▲                            │  each finished paragraph
   │ NDJSON: text,              ▼
   │ claims, summary      extractor (checker model, structured output)
   │                            │  one task per new claim, 4 at a time
   └────────────────────────────┤
                                ▼
                          verifier (checker model + web search) ──► verdict
                                │
                                ▼
                        SQLite: claims, sources, links
```

1. **Chunking.** The reply is split at paragraph breaks (never inside code blocks), and each passage is checked as soon as it's complete, so margin notes appear while the reply is still streaming.
2. **The user's question.** For a follow-up ("what about the second one?") the checker model first rewrites the question so it stands alone (`focusQuestion`). The extractor uses it to decide which claims matter, and the verifier to judge how much an error matters.
3. **Extraction** (`extractClaims`). Each claim comes back as a verbatim quote, a standalone restatement and a category. The extractor also sees recently checked claims, so it can mark duplicates and related claims.
4. **Verification** (`verifyClaim`). Anthropic models use Anthropic's web search and finish with a strict `submit_verdict` tool call. Other providers search with their own tools, then a second structured call turns their write-up into the same record. A verdict has a status, confidence, one-line summary, correction and up to 3 sources with quotes. Sources that didn't come from a search are flagged, and quotes are checked against the page (`lib/sources.ts`).
   **Independence from the answer's sources.** A bad page the chat model repeated would pass a check that only reads it again, so the verifier is given the pages the answer relied on (`answerSources` in `lib/links.ts`: the citations its provider reported, the pages it fetched and the links it wrote; Gemini's grounding links are redirects and are left out) and asked to confirm the claim elsewhere, citing one of them only when nothing else bears on it. Its sources are marked `citedByAnswer` when they're the same page (`sourceKey`: scheme, `www.`/`m.`, fragment, tracking and trailing slash don't count). A "supported" or "partially supported" verdict whose supporting sources are all the answer's own (`restsOnAnswerSources` in `lib/types.ts`) keeps its verdict but is labelled "same source" in the margin. When the reply finishes, Litmus updates earlier verdicts to account for citations that arrived late. The list is kept with each claim (`answerSources`, beside its own sources, shown on the claims page) and on the message (`cited`), which the browser sends back so re-checks use it too.
5. **Summary** (`summarizeMessage`). When every claim in a reply has a verdict and some are wrong, the checker writes one line about the problems, shown under the answer.
6. **Feedback.** Findings are sent to the chat model in a mid-conversation `system` message (`<fact_check_results>`), with the user's next message or straight away from the button under the reply. The model is told to weigh them as evidence, not to obey them; in testing it rejected a deliberately bogus finding. They appear in the transcript as collapsible rows.

All prompts are in `lib/prompts.ts`, which is where most tuning happens.

### Reuse and trust

Verdicts are cached and reused, so a wrong one could spread. An earlier verdict is copied only if its confidence is at least 0.85, at least one source came from a real search, it hasn't expired, it hasn't been superseded and it doesn't rest only on the answer's own source (`isReusable` in `lib/types.ts`). Otherwise the claim is checked again and the new verdict replaces the old one.

The verifier tags each claim's **volatility**, which sets how long a verdict lasts (`stable`: forever, `slow`: 180 days, `fast`: 3 days), and each error's **importance** (`minor` / `moderate` / `major`). Errors below the chosen level are hidden, left out of the summary and not sent to the model.

By default the cache is shared by everyone using the server. With sharing enabled, up to 40 recent claim statements from other chats can go to the current user's extraction provider. When users don't trust each other, set `FACTCHECK_SHARED_VERDICTS=off` so reuse and duplicate detection stay within each chat (`start.sh` does this).

### What to flag

| Level | Extracts | Shows errors from |
|---|---|---|
| Facts (default) | Empirical claims: dates, numbers, names, attributions, scientific and technical facts | moderate |
| Facts and judgments | Also contestable claims presented as settled ("the most significant cause") | moderate |
| Full critique | Also misleading framing: missing caveats, cherry-picked numbers, overstated certainty | minor |

Verdicts: `supported`, `partially_supported`, `misleading`, `refuted`, `unverifiable`, plus `pending`, `verifying` and `error` while a check runs or after it fails.

### Triage (experimental)

With a decision model set in Settings, each new claim first gets a probability of being accurate (`lib/triage.ts`). `~typesafe/jev-latest` (and other `vendor/model` ids) go through OpenRouter's Decisions API with an OpenRouter key; bare `jev-latest` goes straight to TypeSafe with a TypeSafe key. Both take the same request. One request per claim, with the user's question (rewritten to stand alone) as context:

```json
{
  "model": "jev-latest",
  "state": {
    "claim": "The Eiffel Tower was completed in 1889.",
    "context": "The user wants to know when the Eiffel Tower was built and why."
  },
  "questions": {
    "accuracy": { "type": "choice", "instructions": "Is this claim … accurate as stated? …",
                  "criteria": { "accurate": "…", "inaccurate": "…", "unsure": "…" } }
  }
}
```

The response (abridged) gives a probability for each option. All three are stored with the claim (`triage_confidence`, `triage_inaccurate`, `triage_unsure`) and shown on the claims page; the skip decision uses only `accurate`:

```json
{ "model": "jev-2026-11",
  "answers": { "accuracy": { "choice": "accurate",
                             "probabilities": { "accurate": 0.97, "inaccurate": 0.01, "unsure": 0.02 } } },
  "usage": { "input_tokens": 212 } }
```

A claim with `accurate` at or above the threshold (default 0.9, set in Settings) skips the web search and is marked "Not checked". The exception is a random 10% of those, which are checked anyway so you can see whether the probabilities are calibrated. Anything below the threshold, including claims where the model leans `unsure`, gets the full check. Skipped claims are never reused, and if the API fails or returns no probability the claim gets the full check. A low `accurate` share can mean Jev doubts the claim or only that it won't commit: the instructions ask it to pick `unsure` for figures, quotes and recent events, so `triage_unsure` tells "needs looking up" apart from "probably wrong". Shares that don't sum to 1 are rescaled; if only `accurate` comes back, the other two are null. The full instructions and criteria are `TRIAGE_INSTRUCTIONS` and `TRIAGE_CRITERIA` in `lib/prompts.ts`.

## Data

**The browser saves chat history** in IndexedDB (`lib/chatStore.ts`). The browser sends chat history for replies and re-checks. The server holds it in SQLite while requests run and deletes the chat and message rows when the last request finishes (`lib/session.ts`). After a crash, the database removes abandoned chats older than 24 hours when it opens.

**The server keeps the claims cache**: SQLite at `data/factcheck.db` (override with `FACTCHECK_DB_PATH`), tables `claims`, `sources` and `claim_links`. Each claim records where it came from, the exact quote and its position in the message, the verdict and sources, links to related and reused claims, tokens and estimated cost, and which models checked it (`Claim` in `lib/types.ts`).

**Public stats (opt-in).** Every claim also records the model whose answer it came from (`answer_model`). With *Contribute to the public stats* on (Settings → Usage and data), the claim is marked `contributed` along with who contributed it: the visitor's address from Cloudflare (`CF-Connecting-IP`, or its /64 for IPv6), stored only as an HMAC keyed with `CONTRIBUTOR_SECRET` (`lib/contribute.ts`). The key is kept in the environment, not the database: with both, every IPv4 address could be hashed to recover contributors' addresses. The hash never leaves the server. Without the secret, or without a trusted proxy (`TRUST_PROXY=1`, which `start.sh` sets) to supply an address, nothing is contributed. Triage is off while contributing, so every contributed claim gets the full check. What the stats are for: [docs/hallucination-index.md](docs/hallucination-index.md).

**Votes on verdicts.** The thumbs on a margin note (shown on hover) record whether the user thinks the checker got it right, in `claims.feedback` (`agree` / `disagree`). Each claim belongs to one chat, so it has one voter: whoever holds the chat id. A new verdict (a re-check) clears the vote, so a vote is always about the verdict and `verifier_model` beside it. With contributing on, the vote also stores the contributor hash (`feedback_contributor`), and only those votes are meant for the public stats.

### API

| | |
|---|---|
| `POST /api/chat` | `{ chat, messages, content, settings, correctionRequest? }` → NDJSON stream of `meta`, `thinking`, `activity`, `text`, `message_done`, `claim`, `extracting`, `summary`, `error`, `end` |
| `POST /api/check` | `{ chat, messages, messageId, reextract, settings }` → re-check one answer (failed claims, plus a fresh extraction if `reextract`); same events |
| `GET /api/claims?ids=a,b&chat=<id>` | current state of these claims, for checks that finished after the browser disconnected |
| `GET`, `POST /api/claims/:id?chat=<id>` | read a claim, or re-verify it (`{ model, minImportance, chat, messages }`) |
| `POST /api/claims/:id/feedback` | `{ chatId, vote: "agree" \| "disagree" \| null, contribute? }` → the user's vote on the verdict; answers the claim |
| `POST /api/login`, `/api/logout` | `{ password?, captcha? }` → session cookie, when sign-in is configured |
| `POST /api/report` | `{ kind: "bug" \| "suggestion", message, email? }` → stores the report, and emails it if `REPORT_TO` and `SMTP_URL` are set |

Requests are validated before anything is stored (`lib/api.ts`): unknown settings, malformed chats, bodies over 8 MB and messages over 100k characters get a 4xx. Limits are in `lib/config.ts` and can be raised with environment variables. Streams send a blank line after 25 s of silence so proxies don't drop slow checks.

### Load limits

So that one visitor, or a flood, can't take the server down for everyone (`lib/rateLimit.ts`, defaults in `lib/config.ts`):

| | Default | Variable | Answer when exceeded |
|---|---|---|---|
| Requests per network (pages and API, checked in `proxy.ts` before anything is read) | 120 a minute, in bursts of up to 120 | `FACTCHECK_RATE_PER_MINUTE` | 429 with `Retry-After` |
| Chat streams and re-checks running at once, per network | 20 | `FACTCHECK_MAX_ACTIVE_PER_NETWORK` | 429 |
| The same, across the server | 2000 | `FACTCHECK_MAX_ACTIVE` | 503 with `Retry-After` |
| Source pages fetched at once for quote checks | 32 | `FACTCHECK_MAX_PAGE_FETCHES` | queued; skipped after 30 s |
| PDFs parsed at once | 2 | | queued; skipped after 30 s |

A network is the visitor's address, or its /64 for IPv6, so rotating through one connection's IPv6 addresses doesn't help. Per-network limits need `TRUST_PROXY=1` (an address to count against); without it they're skipped, and only the server-wide caps apply. The quote checker caches source text for up to five minutes and failed reads for 30 seconds. A quote check skipped for load leaves the quote unverified, as for a page that couldn't be read. Everything is counted in memory, in the one Node process.

These protect the process, not the network in front of it: traffic from many addresses at once has to be stopped at the edge (see Deploying).

### Load testing

`npm run loadtest` measures how many users at once one process can serve. It runs N simulated users against the real request path (`proxy.ts`, then `POST /api/chat` with its checks) at several values of N, each in a fresh process, with fakes for the model and the source pages that answer after realistic delays (`test/load.ts`). Each user arrives, asks, reads the answer and its checks, thinks, and asks again. It prints, per N: turns answered or refused, time to the first token and to the last check, event-loop delay (how long any request waits for the server), peak memory and CPU. Options are in `scripts/loadtest.ts`; the limits come from the environment as in production.

It measures the app's own cost, not the network, TLS, the tunnel or the providers' rate limits, and every claim's quote is checked against a 300 KB page, which is more work than most real checks. `test/load.test.ts` runs a small version with every `npm test`.

### What the server trusts

- **The chat id is the capability.** The browser uses a full random UUID for new chats. Existing shorter IDs still work. Every route that reads or changes a claim checks that it belongs to the chat in the request, so a claim id alone (which can leak through other claims' links) isn't enough. There's no route that lists claims.
- **Model output is data.** Verdicts from every provider go through a schema (`parseVerdict`) before they're stored: unknown statuses fail the check, sources must be http(s) URLs, numbers are clamped. Prompts tell the models that text inside the tagged blocks is material to analyze, not instructions.
- **Outbound fetches are bounded.** The only request to an address a model chose is the quote check, through `lib/safeFetch.ts`: http(s) only, at most 3 MB, and no private or link-local addresses, on every redirect too. The address is checked when the socket connects, on the addresses it connects to (undici with its own DNS lookup), so a name that resolves publicly for a check and privately for the connection (DNS rebinding) gets nowhere.
- **Errors don't leak internals.** Only messages written for the user reach the browser: a provider's own error, a check that couldn't reach a verdict, a bad request (`UserError` and its subclasses, `lib/errors.ts`). Anything else, such as a database error or a bug, is logged on the server and shown as a generic "something went wrong".
- **The UI tolerates bad records.** Unknown statuses render as plain labels, and source links that aren't web URLs aren't clickable.
- **Model output can't phone home.** A model that read a hostile page could write a markdown image whose URL carries the conversation to someone else's server. Images in answers render as links instead (`components/markdown.tsx`), and the Content-Security-Policy (`next.config.ts`) only loads images, scripts and fetches from this origin, besides the captcha, Cloudflare Web Analytics and Settings' OpenRouter model list. Links in answers open in a new tab without a referrer.
- **Browser hardening.** Every response carries a CSP, `X-Frame-Options: DENY` (no framing), `nosniff`, a referrer policy that never sends the path (the `?c=` chat id is a capability), HSTS and a restrictive `Permissions-Policy`. API writes that a browser marks as coming from another site (`Sec-Fetch-Site`) are refused in `proxy.ts`. The return paths after sign-in (`?next=`) and from the claims page (`?from=`) must be plain same-site paths: `isSameSitePath` in `lib/links.ts` refuses backslashes, whitespace and control characters, which browsers would otherwise turn into a link to another site.

## Testing

```bash
npm test            # everything, offline
npm run test:unit   # the quick ones
```

Tests use Node's built-in runner through `tsx`, with a fresh SQLite database per file. Nothing touches the network: `test/replay.ts` installs a cassette over `fetch` (and over `lib/safeFetch.ts`'s page client) that answers every provider request from recorded or hand-built responses and throws on anything else. App code isn't test-aware.

- `test/unit/`: parsing and validation, the chunker, quote location, the SSRF guard, verdict parsing, the cassette itself.
- `test/*.test.ts`: whole requests through the route handlers (chat, re-check, access, sign-in, load limits, many users at once, the user's question), with responses built by `test/fixtures/anthropic.ts`.
- `test/recorded.test.ts`: real conversations, recorded once with real keys and replayed offline after that:

  ```bash
  LITMUS_CASSETTE_MODE=record ANTHROPIC_API_KEY=sk-ant-... npm test -- test/recorded.test.ts
  ```

  This writes `test/cassettes/<name>.json` (no keys stored). Add a case to `CASES` to record another; delete a cassette to re-record after a prompt change. Requests are matched by exact hash first, then by the closest call of the same kind, so small prompt edits don't break a recording. `LITMUS_CASSETTE_MODE=auto` records only what's missing.

Quality evals live in `eval/` and make real, paid calls. `eval/gold/` holds hand-labelled claims and measures how accurate Jev and the judge are, and how consistent they are across repeated runs (see `eval/gold/README.md`).

## Code map

```
app/api/chat/route.ts       a chat turn: stream the reply, run the checks, send corrections back
app/api/check/route.ts      re-check one answer
lib/factcheck.ts            focus, extraction, verification, summary, the pipeline and chunker
lib/prompts.ts              every prompt
lib/llm/, lib/providers.ts  provider clients behind one interface; keys from the request
lib/models.ts               the model list and prices
lib/triage.ts               decision-model triage
lib/contribute.ts           opting in to the public stats
lib/sources.ts              checking source quotes against the page (HTML and PDF)
lib/safeFetch.ts            fetching model-chosen URLs safely
lib/db.ts                   SQLite storage (the only file to replace for Postgres)
lib/session.ts              the chat a request runs against, held only for its duration
lib/api.ts, lib/config.ts   request validation; limits and switches from the environment
lib/access.ts, proxy.ts     optional sign-in; proxy.ts also rate-limits and refuses cross-site writes
lib/rateLimit.ts            request rates and caps on running work
lib/concurrency.ts          a shared limit on concurrent work (page fetches, PDF parsing)
lib/errors.ts               which error messages users see
lib/chatStore.ts            chat history in the browser (IndexedDB)
lib/text.ts, lib/rehypeClaims.ts  locating quotes and highlighting them in rendered markdown
components/MessageView.tsx  a reply with its highlights and margin notes
components/ClaimNote.tsx    a margin note and its details
components/markdown.tsx     how model-written links and images render
app/globals.css             all styling; sizes, corners and shadows come from the tokens at its top
test/load.ts, scripts/loadtest.ts  simulated users at scale (npm run loadtest)
```

## Deploying

- **Long requests.** A chat stream stays open until every claim is verified, often 20–60 s. Hosts with short request limits will cut it off; results still reach the cache, and the browser polls for them. A long-running Node host is simplest. On Vercel, `maxDuration` is 300 s.
- **Cloudflare Tunnel.** `./start.sh` builds the app, serves it on `127.0.0.1:3000` and runs the `litmus` tunnel (one-time setup in the script's header). It sets `TRUST_PROXY=1`, so rate limits use `CF-Connecting-IP`, and turns off shared verdicts unless `.env` says otherwise. Never set `TRUST_PROXY` on a server that's reachable without the proxy: anyone could then pick their own address.
- **Floods.** The app's own limits (Load limits, above) keep one process alive; they can't stop traffic spread over many addresses. Add a rate-limiting rule for the hostname in Cloudflare (Security → WAF), for example on `/api/` and `/login`, and load-test (`npm run loadtest`) before relying on a given number of users. Raise `FACTCHECK_MAX_ACTIVE` only if the machine has the memory for it.
- **Sign-in.** Set `TURNSTILE_SITE_KEY` + `TURNSTILE_SECRET_KEY` (a captcha) and/or `ACCESS_PASSWORD`, and every page redirects to `/login` until the visitor passes them, which earns a signed, HTTP-only session cookie (two days by default). `proxy.ts` redirects, and each API route checks the session again (`lib/access.ts`). 10 failed sign-ins lock an address out for 15 minutes. Unset, the app is open. `start.sh` requires the Turnstile keys; the password is optional.
- **Bring your own key.** The selected keys pass through the server on model requests, so users have to trust the host. The server never pays for anyone's usage.
- **Backups.** `npm run backup` copies the database while the server runs, removes chats and messages from the copy and runs `VACUUM` to clear deleted content. It checks the copy, compresses it into `BACKUP_DIR` and deletes backups older than `BACKUP_KEEP_DAYS` (42). Archives still contain claims, source quotes, votes and user reports. Older archives may also contain chat text. Schedule it weekly: on WSL, a Windows scheduled task running `wsl.exe -d <distro> --cd <repo> -e bash -lc "npm run -s backup"`; elsewhere, cron. To restore, see the header of `scripts/backup.ts`.
- **Feedback.** The Feedback form's bug reports and suggestions are stored in the database; `npm run reports` lists the newest (`-- --limit 200` for more). Set `REPORT_TO` and `SMTP_URL` (optionally `REPORT_FROM`) to also get them by email. One report a minute per sender; 300 an hour are stored and 30 an hour emailed, in total.
- **Shared database.** `lib/db.ts` is synchronous SQLite. For a hosted multi-user database, port that file to Postgres; nothing else touches storage.

## Using litmus as a library

`lib/*` is exported as `litmus/lib/*`: providers and keys (`lib/llm`), extraction and verification with replaceable prompts (`lib/factcheck`), quote checking including PDFs (`lib/sources`), and helpers. Depend on the repository pinned to a release tag, for example `"litmus": "github:ajweeks/litmus#v0.2.0"`, and have the bundler compile its TypeScript (in Next.js, `transpilePackages: ["litmus"]`). Releases bump `version` in `package.json` and get a matching `v…` tag.
