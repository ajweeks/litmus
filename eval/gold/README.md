# Gold eval: Jev and the LLM judge against hand labels

A set of claims you label yourself, then two questions about it:

- **How accurate are they?** Jev's P(accurate) is scored for calibration and for which real errors it would let skip the web check. The judge (the app's verifier) is scored on what the user would see on screen.
- **How consistent are they?** Every case runs several times (reps), and the report shows how often the answer changes. This part needs no labels.

```bash
npx tsx eval/gold/build.ts                    # 1. build or extend cases.json (offline)
npx tsx eval/gold/review.ts                   # 2. review, flag and label them at http://127.0.0.1:3100
npx tsx eval/gold/run.ts --name jev-haiku --jev jev-latest --judge claude-haiku-5-5 --reps 3   # 3. plan and cost
npx tsx eval/gold/run.ts --name jev-haiku --jev jev-latest --judge claude-haiku-5-5 --reps 3 --go
npx tsx eval/gold/report.ts jev-haiku         # 4. report, also saved as runs/jev-haiku/report.md
```

## Per-model verified sets (the quick way)

Each model family gets a small set of claims it gave a verdict on, and you verify each verdict once: right, or wrong and what it should be. A model is then only ever run against its own set, so every comparison is that model now against its own verified answers (for example after a prompt change).

| Set | Model | Where its verdicts come from |
|---|---|---|
| claude | `claude-haiku-5-5` | the app's verdicts in your chats |
| gpt | `openrouter:openai/gpt-6-luna` | the app's verdicts in your chats |
| gemini | `openrouter:google/gemini-4-argon` | a fresh check (`sets.ts --go`, about $1.70) |

```bash
npx tsx eval/gold/sets.ts            # pick 12 per set (half the model flagged, half it didn't); offline
npx tsx eval/gold/sets.ts --go       # get Gemini's verdicts for its set
npx tsx eval/gold/review.ts          # "Verify by model": y if the verdict is right, 1–5 for what it should be
npx tsx eval/gold/run.ts --name claude-1 --set claude --reps 1 --go   # rerun one model on its own set
npx tsx eval/gold/report.ts claude-1
```

`--set` picks the set's model as judge (any other is refused) and runs only the cases you've verified. Picking is stable and only adds: `--size 16` grows every set without changing what's in it.

## Comparing checkers (for the public stats)

The per-model sets above compare a model with itself. To compare checkers with each other, which is what the public stats publish (`docs/hallucination-index.md`), run each one as judge on the shared labelled cases, then compare the runs:

```bash
npx tsx eval/gold/run.ts --name haiku-1 --judge claude-haiku-5-5 --labelled --reps 3 --go
npx tsx eval/gold/run.ts --name luna-1 --judge openrouter:openai/gpt-6-luna --labelled --reps 3 --go
npx tsx eval/gold/compare.ts haiku-1 luna-1 --json eval/gold/checkers.json
```

`compare.ts` scores every checker on the same claims: the labelled, unflagged cases every run answered. Each case counts once, by the majority of its reps, and every figure comes with a 95% interval. With a few dozen labels the intervals are wide, so read them before reading the rates. Runs made with `--set` are refused. `--json` writes the figures for the public page.

These numbers come from your labels, not from users' votes. People vote mostly when a verdict looks wrong, so votes are used to find cases (below), not to score checkers.

## The cases

`build.ts` takes the 56 cases from `eval/verifier/cases.json` and up to 100 claims from your own chats in `data/factcheck.db` (`--chat N` to change). From the chats it picks every claim Jev let skip, then the errors the app found, then unverifiables, then supported claims spread across Jev's scores. Copies and duplicates are left out. Running it again only adds cases and never changes a label.

It also adds every verdict a user voted against in the app (thumbs down on a margin note), ahead of and on top of the `--chat` quota, since these are the likeliest wrong verdicts. By default it takes only votes from users who opted in to the public stats, because `cases.json` may be committed. `--all-disputes` takes every vote, for a database only you use, and `--no-disputes` takes none. Disputed cases are kept even without a question. The vote is a hint, hidden until you reveal hints, so it doesn't sway a blind label. A case already in the file gets the vote as a hint if its verdict is voted against later.

**`cases.json` contains claims from your chats, with the questions you asked.** Check it before committing.

Chat claims need the question the user asked, as in the app. The server keeps few messages (chats live in the browser), so `build.ts` looks questions up in three places: the database's messages, the transcripts in `eval/conversations/out/`, and an export of your browser's chats passed with `--chats` (the console snippet at the top of `questions.ts` downloads one). Existing chat cases get their question filled in. Unlabelled, unflagged ones whose question can't be found are dropped and replaced with claims whose question is known. `--dry-run` shows what would change without saving.

To get more chat claims with questions, run `eval/conversations/generate.ts`. It puts the questions in `eval/conversations/questions.json` through the real chat route and saves each conversation (plan first, `--go` to spend).

## Reviewing and labelling

`review.ts` has two views.

**List** shows every case on one page, so you can scan them and flag bad ones: not a factual claim, too vague, meaningless without the question, a duplicate, or an answer that changes over time. Select a case with j/k, press **f** and pick a reason (1–5, or type your own), and **u** unflags. Flagged cases stay in `cases.json` with their reason, but runs skip them and reports leave them out, even if they were already run. Search with /, and filter by flagged, unlabelled or source.

**Label one by one** shows a single case with links to search for it. Pick a verdict (keys 1–5). For an error, also pick how much it matters (q/w/e). *Minor* errors aren't shown to users, so they count as "should stay quiet". "Also accept" lists other verdicts you'd let the judge give, for judgement calls such as partially supported vs misleading. You can flag a case here too (x). Enter on a case in the list opens it here.

The app's earlier verdict and the old eval's label are hidden under **Show hints**. Opening it marks that label as not blind (`sawHints`), so you can tell those labels apart later. Label first, then check the hints if you want a second opinion.

Labels are read when the report is built, so after relabelling just rebuild the report. There's no need to re-run the models.

## Reading the report

- **Jev, against your labels:** AUROC (does a higher P mean more likely accurate?), Brier, a calibration table, and at each threshold how many claims would be skipped and **which real errors would slip through**. Unverifiable claims are left out of calibration, because "accurate" has no answer for them.
- **Jev, what low scores are made of:** Jev splits each answer across accurate, inaccurate and unsure, and the app uses only the accurate share. Our instructions ask Jev to be unsure about figures, quotes and recent events, so a low score often means it held back rather than doubted. This splits the claims below 0.9 by which other share is larger, and compares the AUROC of P(accurate) with a score that leaves unsure out. Runs from before the shares were recorded show a note instead.
- **Jev, consistency:** the spread of P for the same claim across reps, and how often the skip decision at 0.9 changes.
- **Judge, against your labels:** *Shown right* (did the on-screen decision match yours), *Caught* (recall on moderate and major errors), *Quiet* (no false alarms), and whether the verdict is one you accept. Each is given per call and by majority of reps, followed by a confusion matrix and the cases it got wrong.
- **Judge, consistency:** how often every rep agrees on the verdict and on the on-screen decision, Fleiss' kappa for both (agreement beyond chance), and the cases whose on-screen decision changes between reps.

## Running

- Keys come from environment variables named `<PROVIDER>_API_KEY`: `ANTHROPIC_API_KEY`, `TYPESAFE_API_KEY`, `OPENROUTER_API_KEY` and so on. Bare `jev-latest` needs a TypeSafe key, and `~typesafe/jev-latest` needs an OpenRouter key.
- Without `--go` nothing is called. You get the number of calls and a cost estimate, based on your past checks with that model in `data/factcheck.db`.
- Results are written as each call finishes. Re-running the same command resumes and retries failures, and raising `--reps` adds reps. One `--name` is tied to one pair of models.
- `--only jev` or `--only judge`, `--labelled` (labelled cases only), `--ids a,b`, `--limit N`, `--concurrency N`.
- The judge is the app's real `verifyText` (`lib/factcheck.ts`) with today's prompts, so a prompt change means a new run under a new name.
