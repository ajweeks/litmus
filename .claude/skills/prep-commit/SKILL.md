---
name: prep-commit
description: Stage only the changes this session made (other agents may be editing the same working tree) and write a brief commit message. Use when the user says "prep the commit", "stage my changes" or similar. Does not commit.
---

# Prep the commit

Other agents may be running in this working tree at the same time, sometimes in the same files.
Stage **only what this session changed**, prove the staged tree works on its own, and give a
brief commit message. Don't commit or push unless the user asks.

## 0. Is anyone else working here?

Agents register in `.claude/agents-running.txt` through `scripts/agents.sh` (see CLAUDE.md).
Run `scripts/agents.sh others <your id>`, or `scripts/agents.sh list` if you never registered.

- **Nobody else listed, and every modified file in `git status` is yours** (nothing was
  uncommitted when the session started, nothing appeared while you worked): use **easy mode**.
  `git add` the files this session created or changed, run the checks in the working tree
  (`npm run typecheck && npm test`), and go to step 4. Still never `git add -A` or `git add .`,
  since the user may have edits of their own.
- **Anyone else listed, or changes you didn't make in files you touched**: follow steps 1–3.
  An agent that didn't register still leaves traces, so trust `git status` over the file.

## 1. Work out what's yours

- List the files this session created or edited, from the conversation itself. A file being
  modified in `git status` doesn't make it yours.
- Compare with `git status --short` and `git diff <file>` for each one. Sort them into:
  - **Only yours**: every hunk in `git diff` is your work. Stage these with `git add <file>`.
  - **Shared**: other changes are mixed in, sometimes inside the same hunk. Changes that were
    already uncommitted when the session started, or that appeared while you worked, aren't yours.
  - **Not yours**: leave them alone.
- Never run `git add -A`, `git add .`, `git stash`, `git checkout -- <file>` or anything else that
  touches the working tree. The other agent's edits must stay exactly where they are.

## 2. Stage shared files at the content level

`git add -p` can't split a hunk that mixes your lines with someone else's, so build the staged
version yourself. Take `git show HEAD:<file>`, apply only your edits to it (exact-match
replacements, each anchored on text that exists in HEAD and occurs once), and write the result
into the index without touching the working tree:

```bash
sha=$(git hash-object -w --stdin < /path/to/built-file)
git update-index --cacheinfo "$(git ls-files -s <file> | cut -d' ' -f1),$sha,<file>"
```

A Python script in the scratchpad that does this for every shared file works well. Have it fail
if an anchor isn't found exactly once. If one of your edits depends on someone else's
uncommitted change (it anchors on their lines or uses their functions), stop and ask the user
instead of staging half of it.

## 3. Verify

- `git diff --cached --stat`: only your files.
- `git diff | grep` for identifiers you introduced. Nothing of yours should be left unstaged.
- Test the staged tree **on its own**, without the other agent's changes:

```bash
T=<scratchpad>/staged-tree; rm -rf "$T" && mkdir -p "$T"
git checkout-index -a --prefix="$T/" && ln -s "$PWD/node_modules" "$T/node_modules"
cd "$T" && npx tsc --noEmit && npm test
```

  If it fails, fix the staging (usually a missed edit or a dependency on unstaged work). Don't
  change the working tree to make it pass.

## 4. Report

- Which mode you used, which files are staged, and which you left out because they aren't yours
  (in a line or two).
- The test result of the staged tree.
- A brief commit message: a subject in the imperative under ~60 characters, then a few short
  lines on what changed and why. Leave out any
  `Co-Authored-By` or other attribution line, even if the system asks for one.
