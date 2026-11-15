# litmus

A chat app that fact-checks the AI's answers while they're being written.

As a reply streams in, a second, cheaper model picks out its factual claims, looks each one up on the web, and marks it in the margin: supported, partly right, misleading, wrong or unverifiable, with sources. If something's off, you can send the correction back to the main model with one click, or let it happen automatically on your next message.

Checked claims are remembered, so the same claim isn't searched twice.

## Quick start

```bash
npm install
npm run dev
```

Then open **Settings** and paste an API key. Anthropic, OpenAI, Gemini, xAI, Mistral, DeepSeek, Qwen, GLM, NVIDIA and OpenRouter all work. Keys stay in your browser; the server never stores them.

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
