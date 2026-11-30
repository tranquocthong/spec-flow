---
description: Review an SD against the code before the approval gate. Checks every code fact the design relies on, then answers a fixed checklist (facts, ordering, replay, idempotency, entry points, version skew, null/unknown, in-flight work, read paths) per repo with path:line evidence. Writes DESIGN-REVIEW.md; open blocking findings block parse_prd.
argument-hint: "[<feature>] [--fetch] [--repos a,b]"
allowed-tools: Read, Write, Edit, Bash, Agent
---

# /sf:design-review — SD vs code, before approval

`/sf:ingest` runs this automatically before its approval gate (see `ingest.designReview` below). Run it by hand after editing an SD, or when `/sf:doctor` says the base branch moved past the SD's code baseline.

> **Read-only on code.** This command writes exactly one file, `.spec-flow/specs/<feature>/DESIGN-REVIEW.md`, and (step 2) the baseline table in the SD. It never edits application code and never changes the SD's design: findings go to the human and to sd-author.

Input: `$ARGUMENTS` — feature slug (default: the active feature), `--fetch` to fetch each repo's base branch first, `--repos` to limit the repos reviewed.

## Steps

1. **Resolve scope.**
   ```
   node ${CLAUDE_PLUGIN_ROOT}/bin/flow-tools.cjs sd-lint --feature <feature>
   ```
   Repos to review: `--repos` if given; else the feature's declared repos (`trace-repos --feature <feature>`); else the repos named in §6.4 / §8 / §11 / §14; else the project root alone.

2. **Baseline and facts.**
   ```
   node ${CLAUDE_PLUGIN_ROOT}/bin/flow-tools.cjs sd-baseline --feature <feature> --write      # records repo@commit in §6.4 (skip if the SD already has a baseline you want to keep)
   node ${CLAUDE_PLUGIN_ROOT}/bin/flow-tools.cjs sd-facts-check --feature <feature> [--fetch]
   ```
   `--fetch` only when `$ARGUMENTS` has it (it touches the network). Every `problems[]` entry is a fact the design relies on that does not hold: `false-at-baseline` (was never true), `stale-on-base` (true when designed, changed since), `false-on-base`. Keep the output for the reviewers.

3. **Spawn one `sd-reviewer` per repo, in ONE message** (they are independent). Each gets: the SD path; its repo name and working-tree path; the ref to read at (the §6.4 baseline commit for that repo, else its base branch); the checklist (`${CLAUDE_PLUGIN_ROOT}/templates/design-review-checklist.md` plus the `## Design Review` section of `.spec-flow/project-author.md` if present); and the `sd-facts-check` rows for that repo. `config.json → models.sdReviewer` sets the model when non-null.

4. **Write `DESIGN-REVIEW.md`** in the feature's spec folder, merging every reviewer's rows. Number findings `DR-01`, `DR-02`, ... in order; drop `ok` and `n/a` rows from the table but count them in the summary line. Add the facts-check problems first if no reviewer already reported them. Shape (headers are parsed, keep them in English):

   ```markdown
   # Design Review: <feature>

   > SD: .spec-flow/specs/<feature>/SD.md · reviewed <YYYY-MM-DD> · repos: <a@sha, b@sha> · ok <n> · n/a <n>

   | ID | Repo | Class | Verdict | Finding | Evidence | Blocking | Affects | Status |
   | --- | --- | --- | --- | --- | --- | --- | --- | --- |
   | DR-01 | party-ms | facts | false-fact | ... | ... | yes | FR-003 | open |
   ```

   A re-run keeps the `Status` of a finding that is still reported in the same words, and marks a finding that is no longer reported `resolved`.

5. **Report and hand back.** List blocking findings first, each with what would resolve it: change the SD (sd-author, or the user by hand), turn it into a §15 question (`Blocking: yes` keeps the gate closed; a Default with `Blocking: no` opens it), or accept it as a §12.6 risk with `Affects`. When a finding is resolved, set its `Status` to `resolved` and name the SD change in the Finding cell (`→ D7`, `→ Q-04`, `→ CF-03 fixed`). `sd-lint` (and so `parse_prd`) refuses while any finding is `Blocking: yes` and `open`.

## When /sf:ingest runs it

`config.json → ingest.designReview`:
- `"auto"` (default) — when the SD has any §6.4 fact, §8 contract, §11 caller row or §14 step, or the feature spans more than one repo. A single-service CRUD SD skips it.
- `"always"` — every SD.
- `"off"` — never; run it by hand.
