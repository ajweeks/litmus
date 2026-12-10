# Plan: the hallucination index

A public page showing how often each model's answers contain errors, built from claims that
litmus users choose to contribute. Users pay with their own keys; the stats are the shared result.

## What it shows

- **Error rate per answer model**: refuted + misleading claims (moderate and major) per 100
  checked claims, with a confidence interval, broken down by category. Every number links to
  sample claims and their sources.
- **Per checker model**: the same rates split by which model did the checking, plus how often the
  checkers agree with each other and how accurate each is on the gold set. The checker matters (a weak checker
  misses errors), so rates are shown as an answer × checker matrix, with the headline number
  averaged over checkers. Models may check their own family; the matrix shows whether that
  makes them lenient.
- **Number of claims and distinct contributors** behind every figure.

## Decisions

- **Opt-in.** A "Contribute to the public stats" toggle, off by default. Only claims from requests
  made with it on are counted.
- **No triage.** The decision model skips claims it's confident about, which would skew the
  denominator, so triage is off while contributing.
- **Contributors are network addresses.** A contributor is the visitor's address as Cloudflare
  reports it (`CF-Connecting-IP`; an IPv6 /64 counts as one), stored only as an HMAC keyed with
  `CONTRIBUTOR_SECRET`, which lives in the environment and never in the database. It's still
  personal data under GDPR (the key holder can recover addresses), and the README says so. It's
  used to count distinct contributors and to cap how much any one of them can move a number.
  Faking many contributors then takes many addresses, not just a cleared browser.
- **Publish claims, not conversations.** Aggregates are public; sample claims are shown, but the
  questions and chats that produced them never leave the user's browser.
- **Votes find errors; they don't measure accuracy.** A subtle agree / disagree on each margin
  note. People vote mostly when a verdict bothers them, so "% of votes that disagree" would make
  every checker look worse, and checkers with more voters look different from those with few.
  Votes are used to find wrong verdicts to add to the gold set, and are shown on the page only as
  counts ("N verdicts disputed"), never as an accuracy rate. Each checker's published accuracy comes
  from the hand-labelled gold set (step 3).

## Steps

1. **Record what's needed.** Store each claim's answer model, whether it was contributed and the
   contributor hash. Add the opt-in toggle. *(done)*
2. **Agree / disagree** on margin notes, stored on the claim with the contributor hash. *(done)*
3. **Checker accuracy** against the human-labelled gold set (`eval/gold`), published alongside.
   *(tooling done: `eval/gold/compare.ts` scores checkers on the same labelled cases with 95%
   intervals; `build.ts` pulls in disputed verdicts. Needs many more labels before it's worth
   publishing.)*
4. **Aggregation** queries and an `/api/index` endpoint (cached, with per-contributor caps).
5. **The `/index` page.**
6. **Benchmark mode**: a rotating set of fixed questions anyone can run against any model in one
   click, so models are compared on the same questions, not just on whatever people asked them.

## Open questions

- **Limits of addresses.** People behind one NAT (an office, a university, mobile carriers) count
  as one contributor, and anyone with a VPN or proxies can still pose as several. That's much
  harder than clearing a browser. If it isn't enough, add a second signal, such as a keyed hash of
  the API key that paid for the answer.
- Count reused verdicts? They're real claims the model made, but the verdict came from an earlier
  check (possibly by another checker). Probably count them, attributed to the original checker.
- Minimum sample size before a model appears on the page.
- How to filter personal details out of the published sample claims.
