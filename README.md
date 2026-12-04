# litmus

An LLM chat interface that fact-checks the AI's answers in the background as they stream in.

A second LLM extracts each factual claim, de-duplicates against a database of previous claims, searches for primary sources, and then displays any discrepancies in margin with a verdict and sources.

Checked claims are stored in a database for future reference and to prevent duplicate searching.

**Try it live:** [litmus.ajweeks.com](https://litmus.ajweeks.com)

## Quick start

```bash
npm install
npm run dev
```

Then open **Settings** and paste an API key. Keys stay in your browser; the server never stores them.

Optional: `cp .env.example .env.local` to change where the claims database lives, turn on bug-report emails, or add a sign-in page.

## Other commands

```bash
npm test                       # run all tests (offline, no keys needed)
npm run typecheck
npm run build && npm start     # production
./start.sh                     # production behind a Cloudflare Tunnel, with sign-in (see script header)
```

## Settings worth knowing

- **Strictness**: check only hard facts, also flag opinions stated as fact, or go further and critique misleading framing.
- **Corrections to show**: hide nitpicks below a chosen importance.
- **Models**: the chat model and the checker can come from different providers.

## Your data

Chats live only in your browser. The server keeps just a cache of checked claims (`data/factcheck.db`). The **Claims database** page (`/claims`) lets you search and export the claims from your chats.

## More

How it works, the API, security model, testing and deployment: **[TECHNICAL.md](TECHNICAL.md)**.

MIT licensed.
