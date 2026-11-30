---
description: Ingest an approved SRS into a Solution Design (SD) draft + CONTEXT.md + tasks seed + traceability. Replaces manual "convert SRS to SD" prompting. No file / just an idea? Bare invocation interviews you and writes the SRS first (AI-elicited input beats hand-typed prose).
argument-hint: "[<path/to/srs.md> | --from-design <path/to/plan.md> | --idea \"<seed>\"] [--type api|internal|hybrid|auto] [--epic <slug>] [--full]"
allowed-tools: Read, Write, Edit, Bash, Agent
---

# /sf:ingest — SRS → SD (one-way bootstrap)

> **Re-anchor:** the flow's position lives in `.spec-flow/STATE.md` (see its **Next Step**). Run `state-update` after each step so the flow survives long sessions.

> 🛑 **HARD GATE — `/sf:ingest` produces a SPEC, NEVER code.** Your only outputs are `.spec-flow/srs/<feature>.md` (Mode 0) and the SD + `trace.json` from the Steps. **Do NOT write or edit application code, do NOT run builds, do NOT implement anything** — not even if the interview made the solution obvious, not even if another loaded skill (e.g. a build/TDD skill) pushes you to implement. ingest **ENDS at STEP 8** (the SD review gate): report the SD and **STOP**, hand back to the user. Implementation happens later and ONLY via `/sf:phase`, after a human approves the SD. **If you are about to edit any file outside `.spec-flow/`, STOP — you have left the flow.** Discussing the feature in Mode 0 is NOT permission to build it.

Input: `$ARGUMENTS` (SRS file path + optional `--type`). Recommended home for the input: `.spec-flow/srs/<feature>.md` (a formal SRS *or* just your idea/description — it plays the SRS role; created by `/sf:init`). Any path works; `srs/` is convention. When requirements change later, edit that same file and run `/sf:resync` on it.
Output: SD draft ready for leader review + scaffolding for the rest of the workflow.

## Mode 0 — no input file? Interview to author the SRS first

If `$ARGUMENTS` carries **no file path** (bare `/sf:ingest`, or `--idea "<seed>"`), do **not** tell the user to go write a doc — **interview them and write it yourself**. AI elicitation produces better-structured input than hand-typed prose, and it still lands in the same place (`srs/<feature>.md`) so the rest of the flow is unchanged.

1. Pick/confirm a `<feature>` slug (kebab-case).
2. Ask in 1–2 compact rounds (skip anything already clear from the `--idea` seed):
   - **What & why** — what it does, the problem it solves
   - **Actor** — who / what system calls it
   - **Trigger** — API endpoint? event? screen/action?
   - **Behaviors** — the happy path as concrete steps → become **FRs**
   - **Rules / errors** — validations, edge + failure cases, limits → become **TCs + §12.2 error codes**
   - **Data** — entities/fields touched (feeds §6/§7)
   - **Out of scope** — explicit non-goals
   - **Done when** — acceptance criteria → become **TCs**
   - **NFR** — perf / security / etc., only if relevant
3. Write `.spec-flow/srs/<feature>.md` in that structure (it plays the SRS role).
4. **Show it and get the user's confirmation** — this is their first control point; edit until approved. (You are writing a SPEC file here — still no code.)
5. Run the **Steps below** with `path = .spec-flow/srs/<feature>.md` → produces the SD + trace, then **STOP at the STEP 8 gate**. The interview does NOT flow into implementation — coding is `/sf:phase`, later, after SD approval.

With a file path given, skip Mode 0 and go straight to the Steps.

## Mode D — `--from-design <plan.md>`: the input is an approved design, not an SRS

Use it when developers designed the feature themselves (no SRS from the SD / Product team) and the source of truth is an approved plan or design doc. Writing an SRS slice by hand just to feed the pipeline gives three documents describing one design, and they drift.

- Run the Steps with `path = <plan.md>`. `srs-snapshot` freezes the plan as the baseline (a later `/sf:resync` diffs the plan the same way).
- Pass-1 harvests little from a plan: `EMPTY_HARVEST` is expected here, not a problem to fix.
- Spawn sd-author (STEP 4) with an extra line `Input kind: design`. It maps the plan's sections onto the SD (rules → FR rows with `Source: <plan>:<line>`, principles → §6.3 decisions, claims about code → §6.4 facts, events → §8, flow matrix → §11, test table → §13.2, deploy order → §14, questions with proposed answers → §15 Default) instead of re-deriving them.
- After the human approves the SD (STEP 8), mark the plan superseded so nobody keeps editing it: insert, right under its title, `> **Superseded by \`.spec-flow/specs/<feature>/SD.md\` on <YYYY-MM-DD>.** Change the SD (\`/sf:change\`), not this file.` This is the only edit to the plan.

> **Resume (interrupted ingest).** Re-running on a feature that already has artifacts = a RESUME, not a restart: **skip every step whose output already exists.** Do NOT re-run `srs-snapshot` (it would add a dup baseline) and do NOT re-run `sd-skeleton` on an existing SD — the engine **refuses to overwrite an existing SD without `--force`** (that protects sd-author's / your cleaned SD). Continue from the first **missing** artifact: SD still has TODOs → re-spawn **sd-author**; no `trace.json` → `trace-build`; trace exists → the STEP 8 gate. `/sf:status` reads the disk and tells you the exact missing step.

## Steps

1. **Bootstrap state**
   ```
   node ${CLAUDE_PLUGIN_ROOT}/bin/flow-tools.cjs init
   ```
   Confirm `.spec-flow/` directories exist; read `config.json` (mode, smokeTag, regressionTag).

2. **Snapshot SRS** (baseline for future `/sf:resync` diffs)
   ```
   node ${CLAUDE_PLUGIN_ROOT}/bin/flow-tools.cjs srs-snapshot --srs <path>
   ```
   Writes `.spec-flow/snapshots/<feature>-001.md`. Required before any `srs-diff` call.

   **If `--epic <slug>` was passed:** after the snapshot, register this feature with the epic. First create (or confirm) the epic workspace:
   ```bash
   node ${CLAUDE_PLUGIN_ROOT}/bin/flow-tools.cjs epic-new --name <slug>
   ```
   `epic-new` is idempotent — if the epic already exists it returns `alreadyExists: true` and exits 0; proceed regardless. Then attach this feature to the epic:
   ```bash
   node ${CLAUDE_PLUGIN_ROOT}/bin/flow-tools.cjs epic-attach --epic <slug> --feature <feature>
   ```
   `epic-attach` is also idempotent — if the feature is already attached it returns `alreadyAttached: true` and exits 0. When `--epic` is absent, skip these calls entirely and continue; behavior is unchanged from the current flow.

   The sequence here matches §10.7 of the SD: srs-snapshot → epic-new (idempotent) → epic-attach → continue with sd-skeleton.

   **Declare what this phase builds on.** Attach with `--depends-on "<earlier phases>"` (`epic-attach --epic <slug> --feature <feature> --depends-on "p1,p3"`), and for each concrete thing it relies on (an event a phase publishes, an outbox row it writes), record a contract: `epic-contract --epic <slug> --id C-<n> --provider <phase> --consumers <feature> --frs <provider FR ids> --desc "<one line>"`. Then `epic-contracts --epic <slug> --feature <feature> --check`: a `broken` contract (the provider's FR file or fact is gone) or `at-risk` one (its files changed since ship) is a finding for the user and for sd-author, before designing on it.

   **Earlier phases of the same epic are inputs, not history.** For each sub-feature `epic-show --epic <slug>` lists as shipped, run `node ${CLAUDE_PLUGIN_ROOT}/bin/flow-tools.cjs drift-shipped --feature <phase>`. Read its `warnings` and `review[]` too: with no ship record it says which commit it measured from (`NO_SHIP_RECORD`), and `review[]` lists FRs whose files changed after shipping, which is where code removed inside a surviving file shows up. A `file-gone` or `fact-gone` entry means code an earlier phase shipped (and its SD still calls done) is no longer on the base branch: tell the user and pass it to sd-author, because this phase may be designed on top of it. Pass the SDs of the phases this one builds on to sd-author as well; it records them as §1.1 related artifacts so the executors read them.

   Then create the work branch (per `config.json → branching`):
   ```
   node ${CLAUDE_PLUGIN_ROOT}/bin/flow-tools.cjs branch-ensure --kind sd --name <feature>
   ```
   Creates/switches `feat/<feature>` when on the base branch (no-op if already on a work branch or `mode: off`). Keeps the whole SD → implement → ship lifecycle on one branch. **Multi-repo (`config.repos` set):** by default this branches **every** configured service repo. If this feature only targets a subset (the common case — the SD labels components by service), scope it: append **`--repos "auth-svc,billing-svc"`** (comma-separated repo names) so unrelated services don't get stray `feat/<feature>` branches. An unconfigured name errors (`REPO_NOT_CONFIGURED`) instead of misbranching.

3. **Pass-1 — deterministic harvest**
   ```
   node ${CLAUDE_PLUGIN_ROOT}/bin/flow-tools.cjs sd-skeleton \
     --srs <path> --type <type|auto> --out .spec-flow/specs/<feature>/SD.md [--full]
   ```
   Fills §5.1 FR (MoSCoW from AC), §5.2 NFR, §12.2 error codes, §13.2 TC (plus revision history and glossary in a full SD). Marks AI-needed sections `TODO:MANUAL-REVIEW`. Intentionally dirty — sd-author (Pass-2) is the intelligence layer.

   **Detail level — lean unless the user asks for full.** A lean SD (the default) holds what the engine, the executor and the reviewer read, and leaves out the sections written only for a human reader (§2 Background, §3.1 Goals, §6.1 diagram, revision history, glossary, long decision records). Pass `--full` only when `$ARGUMENTS` has `--full` or the user asks for a full / leader-review / documentation SD in words ("SD đầy đủ", "để leader review", "full SD"). `config.json → sd.detail: "full"` makes full the project default. An auto-mode or "save tokens" request never needs a flag: lean is already the default. The result's `stats.detail` is the level used.

   Check `data.warnings` in the result: if `epicScale: true`, surface the warning to the user and note the two options — (a) split into sub-feature SDs (each its own SD, linked via trace.json), or (b) have sd-author author section-by-section.

4. **Pass-2 — spawn sd-author**
   First read `config.language` (default `en`):
   ```
   node ${CLAUDE_PLUGIN_ROOT}/bin/flow-tools.cjs status-report   # or grep "language" .spec-flow/config.json
   ```
   Spawn **sd-author** with: SRS path + SD draft from step 3 + `CONTEXT.md` (if present) + `--type` **+ an explicit first line of the spawn prompt: `Author all SD/CONTEXT prose in language: <config.language>` (e.g. `vi`).** Pass this even though sd-author also reads `config.json` — surfacing it explicitly is what makes the language actually take effect (a buried rule the sub-agent may skip is not enough). If `config.language` is `en`, no directive needed. Add a second line `SD detail: <stats.detail from step 3>`. **Model:** read `config.json → models.sdAuthor`; if set to a non-null value, pass it as the Agent tool's `model` param. If absent/`null` (the default), omit the param — sd-author inherits the main session's model.

   **Code baseline for sd-author.** Before spawning it, pin the commit each repo's code is read at:
   ```
   node ${CLAUDE_PLUGIN_ROOT}/bin/flow-tools.cjs sd-baseline --feature <feature> --repos all     # multi-repo; single repo: omit --repos
   ```
   Pass every row to sd-author (`repo, root, commit, ref, worktree.atBaseline`). `WORKTREE_NOT_AT_BASELINE` means that repo's working tree is on another branch: sd-author then reads it with `git show` / `git grep` at the commit instead of Grep on the files. Do not check out anything in the user's repos to "fix" it. Mode D: add `Input kind: design`.

   sd-author will:
   - Merge fragmented/list-intro FR rows into atomic requirements; drop non-requirements.
   - Derive TC rows from BL failure rules + corresponding §12.2 error codes.
   - Fill §6 Architecture, §9.4/§10.8 Sequence Diagrams, §10.4 State Management.
   - Bind every decision, risk, contract, caller row, rollout step, open question and related artifact to the FRs it constrains (`Affects:`), so `sd-slice` hands it to the right executor.
   - Check claims about existing code (Grep / Read, read-only) and record them as §6.4 code facts.
   - Write §8 / §11 / §14 when the feature has events, several entry points into a guarded rule, or a cross-repo deploy order.
   - Leave `TODO:MANUAL-REVIEW` only where genuinely ambiguous.
   - Lean SD: return its Pass-2 summary in its reply. Relay the summary to the user in step 8; do not write it into the SD.

5. **Write CONTEXT.md**
   Extract locked decisions from SRS §4 AC + §5.1 User Journey. Feeds all downstream agents.

6. **Build traceability index**
   ```
   node ${CLAUDE_PLUGIN_ROOT}/bin/flow-tools.cjs trace-build \
     --sd .spec-flow/specs/<feature>/SD.md --feature <feature>
   ```
   Writes `.spec-flow/trace.json`: nodes (FR, TC, errors, states) + links (fr-tc, src-fr, fr-task). **Check `data.warnings`** — if `conventions.errorCodePattern` is set and any §12.2 code violates it, the warning lists the offending codes; surface it and fix the SD codes to the project's standard before the gate.

   **Multi-repo (`config.repos` set) — declare which repos this feature targets.** The SD labels every component/FR by service ("(auth-svc)", "(billing-svc)"). Collect the distinct services and record them as the feature's repo scope:
   ```
   node ${CLAUDE_PLUGIN_ROOT}/bin/flow-tools.cjs trace-repos --feature <feature> --set "auth-svc,billing-svc"
   ```
   This is the single source of truth read by both `branch-ensure` (so a later re-branch / `/sf:bug` / `/sf:change` scopes automatically, no `--repos` flag needed) and `verify-code` (declared intent scopes the gate above file-links). Skip on single-repo projects. If you scoped the early STEP 2 branch with `--repos`, declare the same set here so it persists.

6b. **Code baseline + facts** (skip when the SD has no §6.4 code facts and the feature is single-repo)
   ```
   node ${CLAUDE_PLUGIN_ROOT}/bin/flow-tools.cjs sd-baseline --feature <feature> --write
   node ${CLAUDE_PLUGIN_ROOT}/bin/flow-tools.cjs sd-facts-check --feature <feature>
   ```
   The first records `repo@commit` for every repo the SD relies on, so `/sf:doctor` can later say when the base branch moved past the design. The second checks every §6.4 fact at that commit. A `problems[]` entry is a fact the design is built on that is false: send it back to sd-author (or fix the SD with the user) before the gate. Do not approve an SD built on a false fact; it is the most expensive kind of bug to find later.

6c. **Design review** — per `config.json → ingest.designReview` (default `"auto"`: run when the SD has any §6.4 fact, §8 contract, §11 caller row or §14 step, or spans more than one repo; `"always"`; `"off"`). Follow `/sf:design-review <feature>` (commands/design-review.md): one read-only `sd-reviewer` per repo answers the fixed checklist with `path:line` evidence and the result lands in `.spec-flow/specs/<feature>/DESIGN-REVIEW.md`. Blocking findings that stay open keep the STEP 8 gate closed.

7. **Update state**
   ```
   node ${CLAUDE_PLUGIN_ROOT}/bin/flow-tools.cjs state-update \
     --feature <feature> --note "srs-ingest complete"
   ```
   **Check `data.warnings`** — `.spec-flow/trace.json`/`STATE.md` are a GLOBAL singleton mirror shared by every concurrent feature; an `ACTIVE FEATURE SWITCHED` warning here (or from `trace-build` in step 6) means this ingest just moved the mirror away from a feature with no ship record. Surface it to the user — if that other feature is still open, its position is no longer reflected by the global mirror (its durable state at `.spec-flow/specs/<feature>/STATE.md` is untouched, but nothing points at it until someone re-runs `state-update --feature <that-feature>`).

8. **Gate — SD approval is the human control point; do NOT seed tasks yet**
   ```
   node ${CLAUDE_PLUGIN_ROOT}/bin/flow-tools.cjs sd-lint --feature <feature>
   ```
   `ready: true` is the gate. `blockers` lists everything that keeps it closed: unresolved `TODO:MANUAL-REVIEW` markers, §15 questions that are `Open` and `Blocking: yes`, and open blocking findings in `DESIGN-REVIEW.md`. `warnings` are not blocking but go into the report: decisions / risks with no `Affects` (no executor will see them), open questions with no Default, event contracts with no `it` TC, entry points with no FR, missing artifacts. Report every blocker and warning to the human with its line.

   To count markers by hand: count remaining `TODO:MANUAL-REVIEW` markers with `grep -cE '\*\*TODO:MANUAL-REVIEW\*\*' <SD path>` — a **bare `grep TODO:MANUAL-REVIEW` is wrong** and over-counts: the string legitimately appears in the Pass-1 preamble banner, sd-author's Pass-2 summary (`TODO:MANUAL-REVIEW remaining: 0`), and revision-history entries recording markers that were already cleared. Only the **bold** `**TODO:MANUAL-REVIEW**` form is an unresolved marker — including one embedded mid-line inside a table cell (§5.1/§5.2/§12.2/§13.2 placeholder rows) or list item, not just a standalone blockquote. (`status-report` / `/sf:doctor --sd` already report the anchored count — prefer reading that over grepping.) Report: SD path, design type, section coverage (FR count, TC count, unresolved TODOs), and the full list of each TODO location and reason. **Refuse to call `parse_prd` while `sd-lint` reports any blocker.** Then **STOP and hand back to the human** to review + get leader approval — this is the one gate that is theirs. (`task-master parse-prd` itself also refuses with `SD_NOT_APPROVED` when the `--input` SD still has unresolved markers, a blocking open question or an open blocking design-review finding, so an accidental/early call is caught even if this instruction is skipped — `--force` is the explicit, intentional override, not a routine flag.)

   **After the human approves, the rest is the AGENT's job — not a list of CLI chores for the user.** Run `/sf:checklist` (scaffolds `CHECKLIST.yaml`), then `/sf:phase`, which seeds the tasks itself under a per-feature `--tag`. The seeding mechanics (the three-phase `parse-prd` handoff) live in `/sf:phase` Step 0 — do not duplicate them here, and do not run `parse-prd` from `/sf:ingest`.

   **Backfill ingest (the feature was implemented BEFORE this SD existed):** `parse-prd` seeds EVERYTHING as `pending` — including scope that already ships — so a later `/sf:phase` could re-implement working code. After the shipped scope has passed `/sf:manual-test` (VERIFICATION.md exists), run:
   ```
   node ${CLAUDE_PLUGIN_ROOT}/bin/flow-tools.cjs task-baseline --feature <feature>            # dry-run proposal
   node ${CLAUDE_PLUGIN_ROOT}/bin/flow-tools.cjs task-baseline --feature <feature> --apply    # after review
   ```
   It marks a task `done` ONLY when its full evidence set (TCs of the FRs it implements) is recorded `verified` in VERIFICATION.md — SD prose/status labels are never trusted. No VERIFICATION yet → it baselines nothing and points you to `/sf:manual-test`; the manual-test gate stays the only door to `done`.

## Output
- `.spec-flow/specs/<feature>/SD.md` (draft — Pass-1 harvest + Pass-2 clean)
- `CONTEXT.md` (locked decisions)
- `.spec-flow/trace.json` (FR/TC/error/state nodes + links)
- `.spec-flow/snapshots/<feature>-001.md` (SRS baseline)
- `.spec-flow/STATE.md` (position index)
- `.spec-flow/specs/<feature>/DESIGN-REVIEW.md` (when the design review ran)
- Summary: section coverage, unresolved `TODO:MANUAL-REVIEW` list, inferred design type.

## Pipeline recap
```
srs-snapshot → sd-skeleton (harvest) → sd-author (clean, anchored, facts checked) → trace-build → trace-repos (multi-repo)
  → sd-baseline + sd-facts-check → design review (sd-reviewer per repo → DESIGN-REVIEW.md) → state-update → sd-lint gate
```
No `parse_prd` until `sd-lint` reports `ready: true`.
