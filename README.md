# litmus

A framework and interface for real-time fact checking of LLM responses.

LLMs are notorious for providing false information, often in a very convincing manner. Litmus can help you increase your confidence in the responses you get by automating the fact-checking process and providing the relevant corrections seamlessly.

**Try it here:** [litmus.ajweeks.com](https://litmus.ajweeks.com)

## Getting started

1. Open [litmus.ajweeks.com](https://litmus.ajweeks.com).
2. Open **Settings** and paste an API key from a supported provider. litmus has no account or subscription: you pay your provider directly for what you use.
3. Ask something.

*Supported providers*: Anthropic, OpenAI, Google (Gemini), xAI, Mistral, DeepSeek, Alibaba (Qwen), Z.ai (GLM) and OpenRouter. Triage can also use TypeSafe's Jev.

## How it works

1. As each paragraph of the answer is generated, another LLM extracts the claims that matter for your question.
2. Optionally, a decision model can estimate how likely each claim is to be accurate, and only the doubtful ones are checked.
3. Each claim is checked by the fact-checking LLM, which searches for reliable primary sources such as official records, papers and documentation. It's given the pages the answer itself cited and looks for *other* sources first, since re-reading the page the answer got wrong proves nothing. The verdict is one of: supported, partly supported, misleading, refuted or unverifiable. A verdict that rests only on the answer's own source is labelled "same source".
4. Verdicts are stored in a database so later checks of the same claim can reuse them, but only confident ones backed by a real search and an independent source.
5. Discrepancies are shown in the margin, next to the highlighted text, and by default sent with your next message so the chat model can correct itself (or straight away, with the button under the reply). Claims that checked out are hidden by default; click "N supported" under the response to see them.

## Settings worth knowing

- **What to flag**:
    1. Just facts (dates, numbers, names)
    2. Also include opinions stated as settled fact
    3. Full critique, including misleading framing and nitpicks
- **Show everything**: whether to display all claims, not only the disputed ones
- **Queue corrections for the next message**: turn off to send corrections only when you press the button

## Other things you can do

- **Agree or disagree with a verdict** with the thumbs on a margin note (shown on hover). Votes help find the checker's mistakes.
- **Re-check** a claim from its margin note, for instance after changing the fact-checking model, or retry an answer whose check failed.
- **Open the claims page** for a claim's full record: its sources, the answer's own sources and the triage scores.
- **Send feedback** (bug reports and suggestions) from the Feedback button.

## Your data

- **Chats stay in your browser.** They're sent to the server with each message and discarded once the reply is done, and clearing your browser's site data deletes them.
- **Your API keys stay in your browser** too. They pass through the server to reach the provider and are never stored there.
- **Checked claims are kept** on the server in the claim database, so that a claim that's already been checked recently doesn't need a new search. On [litmus.ajweeks.com](https://litmus.ajweeks.com) these are kept separate between users.
- **Contributing to the public stats is opt-in** (Settings → Usage and data). Your checked claims are then counted towards public error rates per model. To tell contributors apart, the server stores a keyed hash of your network address, never the address itself. Hashed or not, that's still personal data, so the key is kept apart from the database. Your questions and chats are never used.

## Limitations

The fact-checker model can also make mistakes or miss an important detail. Double checking the sources and keeping a critical eye is key.

## Running it yourself, and how it works

Details on setup, architecture, the API, security and testing can be found in **[TECHNICAL.md](TECHNICAL.md)**.

MIT licensed.
