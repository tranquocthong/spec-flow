# spec-flow guide

The full reference behind the [README](../README.md): every flow step by step, the gates,
the files it writes, configuration, Codex, Antigravity (agy), and the engine commands.

- [The flows](#the-flows)
- [Gates that never move](#gates-that-never-move)
- [What lands in your repo](#what-lands-in-your-repo)
- [Configuration](#configuration)
- [Codex](#codex)
- [Antigravity (agy)](#antigravity-agy)
- [Engine reference](#engine-reference)
- [Repository layout](#repository-layout)
- [Status, tests and contributing](#status-tests-and-contributing)

## The flows

### Flow 1. New feature from an SRS or an idea

No SRS is the normal case. Run `/sf:ingest` bare and it asks about the actor, the behaviors, the rules and error cases, and the acceptance criteria, then writes `.spec-flow/srs/<feature>.md` for you. Prefer to write it yourself? A rough markdown file is fine. Behaviors become FRs, rules and errors become TCs and error codes, acceptance criteria become TCs. Spend your effort on behaviors and error cases. That is the part the AI cannot invent.

```
/sf:ingest <srs.md>
   srs-snapshot        frozen baseline for future diffs
   sd-skeleton         deterministic harvest into the SD template (dirty by design)
   sd-author (AI)      cleans the harvest into atomic FR/TC, fills architecture, API, state,
                       binds every decision / risk / contract to its FRs, checks code facts
   trace-build         FR <-> TC <-> error <-> state links in trace.json
   sd-baseline         records repo@commit the design was checked against
   sd-facts-check      every claim about existing code, re-checked at that commit
   design review (AI)  one read-only sd-reviewer per repo answers a fixed checklist
                       (ordering, replay, idempotency, entry points, version skew, ...)
                       -> DESIGN-REVIEW.md
   state-update        STATE.md with a deterministic next step
        |
   GATE  sd-lint ready: no TODO:MANUAL-REVIEW, no open blocking question,
         no open blocking review finding; review, approve      <- your only control point
        |
/sf:checklist <feature>          SD section 13.2 -> CHECKLIST.yaml, co-located with the SD
        |
/sf:phase <feature>
   parse-prd            seeds one task per FR under a per-feature tag (only after 0 TODO)
   route --sd           scores each FR 1-10:  1-3 fast  |  4-7 expand into subtasks  |  8-10 research first
   per task             sd-slice: the task's FR/TC rows + the decisions, facts, contracts,
                        risks, caller rows, rollout steps and artifacts bound to them
                        hybrid-executor writes code -> trace-link records files -> smoke run
                        PASS: done + state-update      FAIL: halt and surface
        |
   regression run       checklist-to-verification hook writes VERIFICATION.md
        |
   code review          OPTIONAL gate, off unless you enable it: an independent sub-agent
                        reviews the branch diff, review-collect writes CODE-REVIEW.md
                        critical/high halts the ship and hands you the decision
        |
   ship                 commit + push on the feature branch, PR/MR link surfaced
```

The SRS harvest is intentionally dirty. Judge the SD after `sd-author`, not the skeleton.

**No SRS, but an approved plan?** `/sf:ingest --from-design <plan.md>` takes the plan as the input: sd-author maps its sections onto the SD instead of re-deriving them, and after approval the plan is marked superseded so only the SD stays alive.

**What the executor sees.** Each task's executor gets only the SD it needs (`sd-slice`): its FR and TC rows, and every anchored item whose `Affects` names one of those FRs or says `all`. Anchored items have ids: decisions `D1` (§6.3), code facts `CF-01` (§6.4), event contracts `EV-01` (§8), caller-matrix rows `CM-01` (§11), known risks `RK-01` (§12.6), rollout steps `RO-01` (§14), open questions `Q-01` (§15) and related artifacts `AR-01` (§1.1, listed as files to read before coding). A decision with no `Affects` reaches nobody, so `sd-lint` and `/sf:doctor` warn about it. §8, §11 and §14 are optional and meant for cross-service work.

### Flow 1b. Epic split

When `/sf:ingest` reports `epicScale: true` (more than 25 FRs or 800 generated lines), run `/sf:split <srs.md>`. `sd-author` proposes two to five sub-features grouped by user-story range or bounded context. You approve or adjust the grouping. It is never auto-committed, because it is a design decision. Each sub-feature then gets its own SD, linked through the trace, and runs the normal pipeline independently. A later `/sf:resync` scopes impact to the affected sub-features only.

### Flow 2. Product changed the SRS (top-down)

```
/sf:resync <srs_v2.md>
   srs-diff        changeset against the last snapshot (anchored ids and tables, prose fallback)
   trace-impact    exact FR / TC / error / task ids touched
   sd-author       updates only the impacted SD sections
   GATE            review the delta, approve
   cascade         re-open impacted done tasks, regenerate impacted checklist rows
   srs-snapshot    new baseline, trace-build, state-update
/sf:phase <feature>   re-implement the re-opened tasks, re-test, close
```

This defends against "fix one place, forget three". Every touched task must pass manual-test again.

### Flow 3. You want to change the spec after implementation (bottom-up)

```
/sf:change "<description>" --type fix|enhance
   1. open .spec-flow/changes/<NNN>-change-<slug>.md          audit trail
   2. edit the SD section first, never patch code blind
   3. trace-impact -> impacted tasks, re-open them
   4. /sf:phase -> executor edits code -> smoke run
   5. satisfied: change done, VERIFICATION.md updated. Not satisfied: back to 2
```

Fast path: when the impact is one FR/TC and one task, the change record is one line, you edit the SD row directly, and only that TC is verified. Full regression runs at close. `/sf:change` requires an existing SD. If there is no SD, or the code simply misbehaves against a correct SD, it is a bug.

### Flow 4. Bug

A bug is not always a spec change. Triage decides the route:

| Kind | Criteria | Route |
| --- | --- | --- |
| Code bug | SD is right, code is wrong | Fix code only. Never edit the SD. Repro test stays as regression coverage |
| Spec bug | SD is wrong or incomplete | Hand off to `/sf:change --type fix` |
| SRS-level | Requirement misunderstanding | Hand off to `/sf:resync` |

**Repro first.** A failing `CHECKLIST.yaml` entry is written and confirmed red before any code changes. After the fix it turns green and stays.

**SD optional.** On a project or feature with no SD, `/sf:bug` skips triage and treats it as a code bug. The repro test plus expected/actual is the contract.

### Refactor and brownfield

A refactor is ordinary work. A substantial one gets an SRS whose requirements are the behaviors that must stay identical, and the checklist becomes the characterization suite. Capture those tests from the running system, not from prose you might misremember. A trivial one is just done.

For code written before you adopted spec-flow, do not retro-generate an SD. The SRS says as-specified, the code says as-built, and an SD that matches neither is worse than none because the whole model trusts it. Fix legacy bugs with `/sf:bug`. Spec only the delta for legacy changes with a focused `/sf:ingest`. Adopt forward, not backward.

## Gates that never move

1. **`/sf:ingest` never implements.** It stops at the SD review gate. Discussing a feature is not permission to build it.
2. **No task seeding while `sd-lint` reports a blocker:** a `TODO:MANUAL-REVIEW` marker, an open §15 question marked `Blocking`, or an open blocking finding in `DESIGN-REVIEW.md`. Layer 2 is `drift-check` (error codes in code versus SD section 12.2) and the `sd-drift-detect` hook (file edits outside the trace). Both advisory.
3. **`CHECKLIST.yaml` exists before the first task is implemented.**
4. **`verify-code` runs before every smoke run.** Tests, coverage threshold, forbidden patterns, secret scan, driven by config. Unconfigured means skipped, not blocked.
5. **`review` becomes `done` only after smoke passes.** A feature ships only when regression passes and `VERIFICATION.md` reads `status: passed`. A test that executed nothing is `notVerified`, and holds the status at `incomplete`.
6. **The pre-ship code review is optional, but its verdict is not.** `config.phase.codeReview` decides whether it runs (`off` by default: it never runs and never asks. Set `ask` to be asked once per ship, or `always` to run it every ship). Skipping it is silent. Running it and finding critical or high issues halts the ship until you fix them or record the override with `review-accept`, and `/sf:status` keeps surfacing an unaccepted blocking verdict across sessions.
7. **The SD is the source of truth.** Change the SD, then propagate. Never patch code without patching the SD.

## What lands in your repo

spec-flow is a two-tier overlay. The plugin is the engine and never changes per project. The project's `.spec-flow/` directory is the living profile, committed by default so the spec history travels with the code.

```
.spec-flow/
  config.json                 stack, conventions, branching, models, verify, language
  project-author.md           SD-authoring rules that accumulate via `learn`
  srs/<feature>.md            the live input: a formal SRS or your idea
  specs/<feature>/
    SD.md                     the Solution Design, your control point
    CHECKLIST.yaml            manual tests, permanent regression coverage
    trace.json                durable per-feature traceability matrix
    file-links.json           task -> file and FR -> file evidence, survives rebuilds
    STATE.md                  per-feature state with a deterministic next step
    checkpoint.md             mid-task checkpoint, cleared when the task is done
    ship.json                 written at ship, retires the next step
  snapshots/                  frozen SRS baselines, never hand-edited
  bugs/  changes/  epics/     records for the change loops
  trace.json  STATE.md  VERIFICATION.md    mirrors of the active feature
.taskmaster/                  tasks.json (one tag per feature) + state.json
CONTEXT.md                    locked decisions, fed to every agent
```

Per-feature files are keyed by the feature directory, so two features can never clobber each other. The root mirrors are derived and regenerated on every `trace-build` or `state-update`. `init-project` git-ignores the two root mirrors (`.spec-flow/trace.json`, `.spec-flow/STATE.md`) because tracked they dirty the tree on every build and get committed holding another feature's state; `/sf:doctor` warns (`state-mirror-tracked`) when a project still tracks them. If a mirror does conflict, it is benign: take either side and rebuild.

## Configuration

Everything policy-shaped lives as data in `.spec-flow/config.json`, seeded by `/sf:init`.

**Branching.** One SD is one branch. `/sf:ingest` creates `feat/<feature>`. Bugs and changes get `fix/<id>-<slug>` and `<type>/<id>-<slug>`. The bundled commit skill refuses to commit on the base branch unless `mode` is `off`. Works the same on GitHub and GitLab.

```json
"branching": {
  "mode": "per-sd",
  "base": "main",
  "templates": { "sd": "feat/{feature}", "bug": "fix/{id}-{slug}", "change": "{type}/{id}-{slug}" }
}
```

**Models.** Which model spawns each agent is config, not hardcoded. `null` inherits the session's model.

```json
"models": { "sdAuthor": null, "hybridExecutor": "sonnet", "codeReviewer": "sonnet", "sdReviewer": "sonnet" }
```

**AI mode for task generation.** Default is `agent-native`: the active Claude Code, Codex or agy session fulfils a generation spec and the engine validates and imports the result. For CI or cron with no host agent, set `taskCore.headlessFallback` to an HTTP endpoint, model and key from the environment. Off by default, and the engine opens no HTTP client unless it is configured. Details in [docs/ai-hybrid-usage.md](ai-hybrid-usage.md).

**Verification gate.** `verify.testCommand`, `coverageThreshold`, `forbiddenPatterns`, `secretScan`, per repo when a feature spans several repositories (`config.repos`). `verify-code --task` (or `--files`) runs only that task's tests; on a multi-repo hub the declared repos that hold none of the task's files skip tests (`testsSkippedRepos`) instead of running their full suite, and a path without the `<repo>/` prefix goes to the one repo where it exists or fails `FILES_REPO_UNKNOWN`. `--repos` empty, naming an unknown repo, or misspelt `--repo` is an error, never a fallback to every repo. Scoped tests run: automatically for Gradle, Maven and a plain `go test` command (narrowed to the task's packages; leading env assignments such as `APP_TEST_DB=1 go test ./...` are kept, so put the env a DB-backed suite needs right in `testCommand`), through `verify.taskTestCommand` (a template with `{files}`) for other stacks. An empty `testCommand` makes the gate skip tests on every task; `/sf:doctor` warns `WARN_TESTCOMMAND_EMPTY` and names the command to set. `verify.scanPath` is the directory forbidden-patterns, code rules and secret-scan read; `/sf:init` sets `src` only when it exists, and a path that does not exist makes those checks warn "nothing was scanned".

**Code rules.** Team coding rules are enforced in two layers.

- *Machine-checkable* rules go in `verify.rules`. `verify-code` runs them on every task and fails on a violation **in the code this branch added or changed** (against the merge-base with `branching.base`, uncommitted and untracked files included). Violations already in old code do not fail; they are counted as `preexisting` so the debt stays visible. That is what makes a rule safe to add to a project that already breaks it. Each rule has an `id`, a `message`, an optional `glob`/`exclude`, and either `forbid` (a line regex) or `when` + `require` (a file that matches `when` must also match `require`). `scope: "all"` checks the whole tree instead, once a team has cleaned up. A malformed rule is skipped with a warning and never fails the gate; `/sf:doctor` lists what is wrong with it.

  ```json
  "rules": [
    { "id": "no-response-entity", "glob": "**/*Controller.java", "forbid": "ResponseEntity<",
      "message": "Use @ResponseStatus and return the body" },
    { "id": "scheduled-needs-shedlock", "glob": "**/*.java", "when": "@Scheduled", "require": "@SchedulerLock",
      "message": "Multi-pod: every @Scheduled job needs @SchedulerLock" },
    { "id": "timestamptz", "glob": "**/migration/*.sql", "forbid": "\\btimestamp\\b(?!\\s+with\\s+time\\s+zone)",
      "message": "Use timestamptz" }
  ]
  ```

- *Judgment* rules go as bullets under `## Code Rules` in `project-author.md`. `/sf:phase` pastes them verbatim into every executor prompt, and the executor must return one `pass | n/a | violated` row per bullet; a missing table or an open `violated` row is sent back. The pre-ship reviewer answers each bullet as a checklist item, and any violation is a `project-rule` finding that **blocks the ship** (severity at least `medium`), with `review-accept` as the explicit override.

`forbiddenPatterns` keeps its old behaviour (whole `scanPath`, every task) for existing projects; new rules belong in `verify.rules`.

**Language.** `language: "vi"` makes the agent reply and author SD prose in Vietnamese. Code, identifiers, commit messages, section headings and FR/TC ids stay English. SRS harvesting understands English and Vietnamese keyword packs.

**SD detail.** `sd.detail` is `"lean"` (the default) or `"full"`. A lean SD keeps what the engine, the executor and the reviewer read and leaves out the sections written only for a human reader: §2 Background, §3.1 Goals, the §6.1 diagram, revision history, the glossary, and long decision records (about 20% of an SD, measured on 292 shipped ones). Use `"full"`, or `/sf:ingest --full` for one feature, when the SD is also a document a leader or another team reads. `/sf:resync` and `/sf:change` keep the level an SD was written at; an SD written before this setting existed counts as full.

**Active feature.** In a git repo the active feature comes from the branch (`branching.templates.sd`, `feat/{feature}` by default), then from this worktree's pointer inside `.git` (written by `trace-build` and `state-update`). The global `.spec-flow/trace.json` and `STATE.md` mirror is no longer written there, so parallel sessions on their own branches or worktrees never re-point each other; `/sf:doctor` asks you to delete a leftover mirror. Outside git the mirror is kept. `state.globalMirror: true` brings the old behavior back.

**Design review.** `ingest.designReview` is `"auto"` (the default), `"always"` or `"off"`. Before the approval gate, `/sf:ingest` runs `/sf:design-review`: one read-only `sd-reviewer` per repo answers a fixed checklist (`templates/design-review-checklist.md`: facts, ordering, replay, idempotency, entry points, version skew, null/unknown values, in-flight work, read paths) with `path:line` evidence and writes `DESIGN-REVIEW.md`. `"auto"` runs it only when the SD has code facts, event contracts, caller-matrix rows or rollout steps, or spans more than one repo. Add project-specific classes under `## Design Review` in `project-author.md`. `models.sdReviewer` picks the reviewer's model.

**Phase.** Options for `/sf:phase`, all under `phase`:

| Option | Default | What it does |
| --- | --- | --- |
| `confirmTasks` | `true` | Pause after seeding to show the task list before building. |
| `taskNotes` | `false` | Append an AI-written progress note to each task. Costs one AI call per task; only for a human-readable history. |
| `codeReview` | `"off"` | Independent review of the finished diff before ship: `"off"`, `"ask"` (asks you each time) or `"always"`. |
| `executorReuse` | `false` | Keep the executor running across **related** tasks of a feature. A task is related when it depends on the one the executor just finished or works in the same component, package or files; it is handed over with `SendMessage` and skips re-learning the codebase (about a quarter of a task's time on a measured epic). An unrelated task still gets a fresh executor that loads its own context. Hosts without `SendMessage` (Codex) always spawn fresh; agy hands the task over with `send_message`. Messaging an executor re-sends its whole transcript, which is cheap only while the prompt cache is warm (about 5 minutes). **Cost guard:** reuse only within `executorReuseMaxIdleSec` (default `240`) of the executor's last return and for at most `executorReuseMaxTasks` tasks (default `3`); never across a pause, `--resume`, `/sf:checkpoint` or a wait on you. A cold resume re-bills the full transcript uncached and can exhaust a usage window in one message. Leave this option `false` if you often step away mid-run. |

```json
"phase": { "confirmTasks": true, "taskNotes": false, "codeReview": "off", "executorReuse": false, "executorReuseMaxIdleSec": 240, "executorReuseMaxTasks": 3 }
```

Related options elsewhere: `models.hybridExecutor` picks the executor's model; `verify.testCommand` and `verify.taskTestCommand` decide how much test each task runs (below).

**Evolving the authoring rules.** When `sd-author` learns a reusable team convention, it is appended to `project-author.md` with a timestamp:

```
node ${CLAUDE_PLUGIN_ROOT}/bin/flow-tools.cjs learn --note "Always include audit_log in the data model" --category always
```

Commit it and the whole team inherits the rule.

## Codex

The Codex plugin is generated from the same sources, so there is no second copy of the workflow to maintain. Build and validate locally:

```sh
node scripts/build-codex.cjs
node scripts/validate-codex.cjs
codex plugin marketplace add ./dist/codex
codex plugin add sf@spec-flow-codex
```

Then, in the target project, trust the three hooks through `/hooks` and run `$sf-status`. Every `/sf:<name>` command maps to `$sf-<name>`. Project artifacts under `.spec-flow/` and `.taskmaster/` are shared byte for byte, so a feature started in Claude Code continues in Codex from the same checkpoint, and back.

The release workflow runs the Node and Python suites on Node 18 and 22, builds and validates the distribution, and attaches `spec-flow-codex.tar.gz` to each GitHub release. Full guide: [docs/codex.md](codex.md).

## Antigravity (agy)

The agy plugin is generated from the same sources too. Build, validate and install locally:

```sh
node scripts/build-agy.cjs
node scripts/validate-agy.cjs
agy plugin validate dist/agy/sf --strict
agy plugin install "$PWD/dist/agy/sf"
```

Every `/sf:<name>` command maps to the `/sf-<name>` skill, and the three agents install as agy subagents with the same names. Project artifacts are shared with Claude Code and Codex byte for byte. Install the generated `dist/agy/sf`, not the repository root: agy's automatic Claude Code conversion leaves `${CLAUDE_PLUGIN_ROOT}` empty and the hooks unable to read agy's payloads. Full guide, including how the hooks map to agy events: [docs/agy.md](agy.md).

## Engine reference

Two CLIs ship in `bin/`. Both are zero-network and print one JSON line per call.

`bin/flow-tools.cjs` is the deterministic workflow engine, 52 subcommands. `bin/task-master` is the task engine with AI-shaped operations (`parse-prd`, `expand`, `update`, `research`) that are fulfilled by the host session.

<details><summary><code>flow-tools.cjs</code> subcommands</summary>

| Group | Command | Does |
| --- | --- | --- |
| Project | `init` | bootstrap `.spec-flow/` dirs and read config |
| | `init-project [--name] [--stack] [--design-type]` | idempotent per-project init, auto-detects stack from `build.gradle`, `pom.xml`, `package.json`, `go.mod`, `pyproject.toml`, `*.csproj` |
| | `learn --note --category` | append a timestamped rule to `project-author.md` |
| | `doctor [--sd] [--feature]` | env, plugin files, version sync, install state, trace health, SD gate, task-engine binding |
| | `status-report [--feature]` | pure-read aggregate behind `/sf:status`, with a deterministic `nextStep` |
| SRS to SD | `srs-snapshot --srs` | freeze an SRS baseline |
| | `sd-skeleton --srs --feature [--type]` | harvest SRS into the SD template |
| | `srs-diff --new [--old]` | changeset between SRS versions, anchored ids plus prose fallback |
| | `route --sd` | score each FR 1-10 into fast, expand, deep |
| Checklist | `checklist-gen --sd --feature [--type]` | SD section 13.2 into `CHECKLIST.yaml`, HTTP stub for api/hybrid, `live-e2e` scaffold otherwise |
| | `checklist-status --feature` | classify each test as filled, scaffold, no-verify or live-e2e |
| Trace | `trace-build --sd [--feature] [--tasks]` | build the per-feature trace, merge `file-links.json`, write the mirror |
| | `trace-link --task --feature --files [--fr]` | record task-to-file and FR-to-file evidence; `--fr` takes a comma list, and a re-link adds FRs instead of replacing them |
| | `trace-impact --ids / --keywords / --changeset` | impacted FR, TC, error, task and file nodes |
| | `trace-repos --feature [--set]` | declare or read the repo subset a feature targets |
| | `drift-check --feature` | error codes in code versus SD section 12.2, `spec-not-evidenced` and `impl-not-specced` |
| | `drift-shipped --feature [--ref] [--since] [--fr <id>]` | for a shipped feature: files each FR was built in that are gone from the base branch, §6.4 facts that no longer hold, and `review[]`: FRs whose files changed after shipping, with the commits. Without a ship record it measures from the first commit after the last trace-link and warns `NO_SHIP_RECORD`. A file counts for every FR of the task that touched it; `--fr` explains one FR (its tasks, files, how each was attributed, the commit range). Commits that landed the feature's own files are not counted (`landing[]`; `--landing`, `--keep-landing`); an FR with a deleted file is still reviewed for its other files |
| | `trace-repos --feature [--set] [--uses "consumer:provider,..."] [--publish "provider=<cmd>"]` | declare the repos of a feature, which repo uses which (a shared SDK), and the provider's publish command |
| | `repo-plan --feature` | repo order and waves (providers first), tasks per repo, publish steps, consumer tasks held back; `wave-plan` applies the same hold (`repoBlocked`) |
| | `repo-publish --feature --repo [--version]` | record that a provider's artifact is published, releasing its consumers' tasks |
| SD context | `sd-lint --feature [--sd]` | the approval gate: `ready`, `blockers` (TODO markers, blocking open questions, open blocking design-review findings) and `warnings` (decisions/risks bound to no FR, questions with no Default, events with no `it` TC, entry points with no FR, missing artifacts, dangling ids) |
| | `sd-facts-check --feature [--fetch]` | every §6.4 code fact checked at the repo's baseline commit and on the base branch: `holds`, `false-at-baseline`, `stale-on-base`, `false-on-base`; a `!` ref is a negative fact (must be absent); `.md` files and `.spec-flow/` never count as evidence |
| | `sd-baseline --feature [--ref] [--write]` | the commit each repo the SD relies on is at; `--write` records it in §6.4 |
| | `design-review-scope --feature` | for `/sf:design-review --recheck`: the (repo, class) pairs with an open finding in DESIGN-REVIEW.md, and whether the SD changed since (`sd-hash`) |
| | `rollout-order --feature` | §14 steps in order, `mergeOrder` (providers first, then §14 order) and `opsSteps`: a step whose Repo is `ops` (or not a configured repo) is kept as a step but never counted as a repo |
| Verify | `verify-collect --results` | runner output into `VERIFICATION.md` truths, `notVerified` holds status at `incomplete`; when the result carries `tests` rows it also writes a `## Summary` with per-suite (and, if rows carry an `evidence` label, per-evidence) counts |
| | `verify-code [--feature] [--task\|--files] [--repos] [--expect fail]` | tests, coverage, forbidden patterns, secret scan, scoped to the repos a feature touched |
| Review | `review-scope [--feature]` | whether the optional pre-ship review runs (`config.phase.codeReview`: off by default, or ask, always) and over what: base branch, `<base>...HEAD`, the files from `file-links.json`, plus any prior verdict and whether HEAD moved past it |
| | `review-collect --feature --findings [--target]` | reviewer findings into `CODE-REVIEW.md`, verdict `clean`, `advisory` or `blocking` (any critical/high) |
| | `review-accept --feature --note` | record that a human chose to ship with open blocking findings |
| State | `state-update --feature [--note] [--shipped]` | refresh per-feature `STATE.md` plus the mirror; with `--shipped` also warns about leftover linked worktrees |
| | `worktree-info` | list linked git worktrees (cwd and `config.repos`) with size and the `git worktree remove` command; read-only |
| | `checkpoint-write` / `checkpoint-clear` | mid-task checkpoint |
| | `task-baseline --feature [--apply]` | mark tasks done from verification evidence only, dry-run by default |
| | `wave-plan [--max]` | ready set of pending tasks whose dependencies are done |
| | `sd-slice --feature (--task <id> \| --ids) [--out]` | the SD rows one task covers (FR, its TCs, the error codes they name), the design context bound to them (`data.bound`), a "Read before coding" list of artifacts, and a line-numbered outline that flags human-only sections; `/sf:phase` pastes it into the executor prompt instead of the SD path |
| Records | `bug-new` / `bug-list` | bug records in `.spec-flow/bugs/` |
| | `backlog-new --title --priority high\|medium\|low` / `backlog-list [--status] [--epic] [--feature]` / `backlog-set --id [--priority] [--status]` | deferred-work records in `.spec-flow/backlog/`, listed in priority order; priority is required on create; hand-written files without the record marker are still listed (`legacy`, priority `unset`) and never rewritten by a list |
| | `epic-new --name [--subs]` / `epic-attach --epic --feature` / `epic-list` / `epic-show --epic` | epic workspaces: `.spec-flow/epics/<slug>/` with `EPIC.md` plus `srs/ decisions/ state/ assets/` for cross-phase docs; a feature joins one epic (`specs/<feature>/EPIC` points back); progress is computed from each sub-feature's tasks and ship record; single-file epics still read, never auto-migrated |
| | `epic-attach --depends-on "p1,p2"` / `epic-depends --epic --feature --on` | the phases this one builds on; `epic-show` lists `blocked` phases (a dependency has not shipped) and each phase's `provides` / `consumes` contracts |
| | `epic-contract --epic --id C-01 --provider --consumers [--frs] [--desc] [--remove]` / `epic-contracts --epic [--feature] [--check]` | contracts between phases; `--check` runs drift-shipped on each provider and grades every contract `pending`, `broken`, `at-risk`, `unverified` or `holds` |
| | `epic-close --epic [--dry-run]` | close an epic once every sub-feature's `VERIFICATION.md` passes the ship gate (`passed` or `verified-adhoc`); lists every blocker at once and writes nothing if any; otherwise writes a `## Close-out` table to `EPIC.md` (counts from the verify-collect summary or record, else `run/last-result.json`; hand-written records are listed as not counted) and sets `status: closed`; re-runnable |
| | `branch-ensure --kind sd\|bug\|change` | create or switch the work branch from config templates, no-op off base |
| Tasks | `task-add`, `task-get`, `task-list`, `task-next`, `task-set-status`, `task-update` | CRUD on `.taskmaster/tasks/tasks.json` per tag |
| | `task-use-tag`, `task-add-dep`, `task-remove-dep`, `task-add-subtask`, `task-expand` | tag switching, dependencies with cycle detection, subtasks |
| Models | `taskmaster-model-plan`, `taskmaster-model-check` | decide whether a model change is needed for a role, and check provider keys are present |

</details>

<details><summary><code>task-master</code> subcommands</summary>

```
init [--yes]                              initialise .taskmaster/
use-tag <tagName>                         switch the tag namespace
parse-prd --input <file> [--tag]          SD into tasks (AI, agent-native)
analyze-complexity [--tag]                complexity report (AI, not used by the loop)
expand --id <id> [--tag]                  task into subtasks (AI)
update --from <id> [--prompt]             cascade a changeset into tasks (AI)
update-task --id <id> [--prompt] [--tag]  update one task
research <query> [--tag]                  research a query (AI)
tasks-import --tag [--file]               validate and import AI-generated task JSON
models [flags]                            kept for compatibility, no-op
```

</details>

## Repository layout

```
.claude-plugin/    plugin.json, marketplace.json
commands/          12 slash commands: init ingest checklist manual-test phase resync change bug split checkpoint status doctor
agents/            sd-author (SRS to clean SD), hybrid-executor (implements one task)
skills/            srs-to-sd (intent routing), manual-test (checklist runner, Python), commit (conventional commit + push)
hooks/             spec-flow-anchor (UserPromptSubmit), sd-drift-detect (PreToolUse), checklist-to-verification (PostToolUse)
bin/               flow-tools.cjs, task-master
lib/               core, trace, verify, drift, maintenance, task-core, tag/dependency/subtask managers, ai-router, two-phase
templates/         sd-template.md, srs-template.md, lang/{en,vi}.json
adapters/codex/    Codex adapter sources.   scripts/build-codex.cjs generates dist/codex/
adapters/agy/      agy adapter sources.     scripts/build-agy.cjs generates dist/agy/sf
docs/              guide.md, codex.md, agy.md, ai-hybrid-usage.md, agent-native-two-phase.md, cutover-runbook.md
test/              node --test test/*.test.cjs
```

## Status, tests and contributing

Current release: see [releases](https://github.com/tranquocthong/spec-flow/releases). Every version is a git tag on `main` and has an entry in [CHANGELOG.md](../CHANGELOG.md), which records the bugs each release found and how they were verified.

```sh
node --test test/*.test.cjs                                     # 1323 engine tests
cd skills/manual-test/scripts && python3 -m unittest checklist_lib.tests.test_checklist_lib   # 114 runner tests
node scripts/build-codex.cjs && node scripts/validate-codex.cjs # Codex distribution
node scripts/build-agy.cjs && node scripts/validate-agy.cjs     # agy distribution
```

spec-flow is in active dogfooding on real multi-repo projects. Fixes ship from live-use feedback, and the changelog is candid about what was wrong. Before a team-wide rollout, expect one or two tuning passes of the `sd-author` prompt on your own SRSs via `project-author.md`.

Contributing: after cloning, run `git config core.hooksPath .githooks` once. The pre-commit hook enforces the per-file line ceiling on the engine. Dependencies are pinned and documented in [DEPENDENCIES.md](../DEPENDENCIES.md).

MIT. See [LICENSE](../LICENSE).
