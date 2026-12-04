# litmus

An AI chat that fact-checks the AI's answers as they're being written.

LLMs are notorious for providing false information, sometimes in a very convincing way. This tool provides a way to improve your confidence in the answers you get by automating the fact-checking process in a smooth way.

**Try it here:** [litmus.ajweeks.com](https://litmus.ajweeks.com)

## Getting started

1. Open [litmus.ajweeks.com](https://litmus.ajweeks.com).
2. Open **Settings** and paste an API key from a supported provider. litmus has no account or subscription: you pay your provider directly for what you use.
3. Ask something.

*Supported providers*: Anthropic, OpenAI, Google (Gemini), xAI, Mistral, DeepSeek, Alibaba (Qwen), Z.ai (GLM), OpenRouters

## How it works

1. As each paragraph of the answer is generated, the selected fact-checking model extracts the claims that matter for what you asked.
2. If a decision model is enabled, it will give each claim a confidence. Claims below a certain threshold are scheduled for checking.
3. Each unique claim is checked by the checking LLM, via searching for reliable primary sources such as official records, papers and documentation. The result is then judged to be one of the following: supported, partly supported, misleading, refuted or unverifiable.
4. Claims are stored in a databse so future checks can reuse the results.
5. Discrepancies are displayed in the margin and by default included in the next message you send to the chat model so it can correct itself.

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

## Limitations

The fact-checker model can also make mistakes, miss an important detail. Double checking the sources and keeping a critical eye is key.

## Running it yourself, and how it works

Details on setup, architecture, the API, security and testing can be found in **[TECHNICAL.md](TECHNICAL.md)**.

MIT licensed.
