# litmus

A framework and interface for real-time fact checking of LLM responses.

LLMs are notorious for providing false information, often in a very convincing manner. Litmus can help you increase your confidence in the responses you get by automating the fact-checking process and providing the relevant corrections seamlessly.

**Try it here:** [litmus.ajweeks.com](https://litmus.ajweeks.com)

## Getting started

1. Open [litmus.ajweeks.com](https://litmus.ajweeks.com).
2. Open **Settings** and paste an API key from a supported provider. litmus has no account or subscription: you pay your provider directly for what you use.
3. Ask something.

*Supported providers*: Anthropic, OpenAI, Google (Gemini), xAI, Mistral, DeepSeek, Alibaba (Qwen), Z.ai (GLM), OpenRouters

## How it works

1. As each paragraph of the answer is generated, another LLM extracts the relevant claims for your question.
2. If a decision model is enabled, it will give each claim a confidence. Claims below a certain confidence threshold are scheduled for checking.
3. Each unique claim is then checked by the fact-checking LLM, via searching for reliable primary sources such as official records, papers and documentation. The result is then judged to be one of the following: supported, partly supported, misleading, refuted or unverifiable.
4. Claims are stored in a databse so future checks can reuse the results.
5. Discrepancies are displayed in the margin and by default included in the next message you send to the chat model so it can correct itself. Correct claims are by default not shown, but can be viewed by clicking on the "N supported" text at the bottom of the response.

## Settings worth knowing

- **What to flag**:
    1. Just facts (dates, numbers, names)
    2. Also include opinions stated as settled fact
    3. Full critique, including misleading framing and nitpicks
- **Show everything**: whether to display all claims, not only the disputed ones

## Your data

- **Chats stay in your browser.** They're sent to the server with each message and discarded once the reply is done, and clearing your browser's site data deletes them.
- **Your API keys stay in your browser** too. They pass through the server to reach the provider and are never stored there.
- **Checked claims are kept** on the server in the claim database, so that a claim that's already been checked recently doesn't need a new search. On [litmus.ajweeks.com](https://litmus.ajweeks.com) these are kept separate between users.
- **Contributing to the public stats is opt-in** (Settings → Usage and data). Your checked claims are then counted towards public error rates per model. To tell contributors apart, the server stores a keyed hash of your network address, never the address itself. Hashed or not, that's still personal data, so the key is kept apart from the database. Your questions and chats are never used.

## Limitations

The fact-checker model can also make mistakes, miss an important detail. Double checking the sources and keeping a critical eye is key.

## Running it yourself, and how it works

Details on setup, architecture, the API, security and testing can be found in **[TECHNICAL.md](TECHNICAL.md)**.

MIT licensed.
