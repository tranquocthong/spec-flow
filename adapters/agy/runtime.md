## Antigravity (agy) runtime contract

This is the Antigravity build of SF. The procedures below are generated from the
shared Claude source; these runtime mappings apply to all of them.

- `SPEC_FLOW_ROOT` is the absolute plugin directory. Take it from the
  `[spec-flow] SPEC_FLOW_ROOT=` system note when present; otherwise run
  `sf-root` (the plugin's `bin/` is on PATH while it is enabled); otherwise use
  the directory two levels above this SKILL.md. Set it in **each shell call**
  that uses it (`SPEC_FLOW_ROOT=/abs/path; node "${SPEC_FLOW_ROOT}"/...`):
  shell variables do not persist between `run_command` calls. Keep the working
  directory at the target project (or its configured hub for task/trace
  operations). Quote paths. Do not run the engine from the plugin directory.
- Read the project's applicable instructions (`AGENTS.md`/`GEMINI.md` are
  loaded by agy; read `CLAUDE.md` too when the project has one),
  `.spec-flow/config.json`, `.spec-flow/project-author.md`, and the active
  feature's state/checkpoint before resuming. Retain `.spec-flow/`,
  `.taskmaster/`, and legacy `.claude/docs/manual-tests/` paths and formats. Do
  not reinitialize or migrate an existing project just because its host
  changed. Use per-feature state/trace when available; root files are mirrors.
  Serialize shared state/trace writes.
- `/sf-*` names are SF skills (the Claude spelling `/sf:*` means the same
  skill). `<user arguments>` is a placeholder for what the user asked, not shell
  syntax. Command procedures are in `references/commands/` under the plugin
  root; read the one the skill names in full (with `read_file`), and only the
  procedure needed for the current operation.
- Tool names: Read/Grep/Glob = `read_file`, Edit = `edit_file`, Write =
  `write_file`, Bash = `run_command`; questions to the user = `ask_question`.
  "Spawn **sd-author** / **sd-reviewer** / **hybrid-executor**" (the Agent or
  Task tool) means `invoke_subagent` with that `TypeName`. Several independent
  spawns "in ONE message" are several `invoke_subagent` calls in one step;
  `SendMessage` to a running executor is `send_message`. Always put the absolute
  `SPEC_FLOW_ROOT` and the target project path in the subagent prompt: a
  subagent does not inherit your shell variables. When `invoke_subagent` is
  unavailable, perform the role yourself from `agents/<name>.md`.
- Claude model names such as sonnet/opus and `models.hybridExecutor` /
  `models.sdAuthor` are not agy model identifiers: inherit the session model
  and omit any `model` argument unless the user names a supported agy model.
- Run engine operations through `scripts/flow-tools.cjs` and
  `scripts/task-master.cjs`. The wrappers declare a host with
  `SPEC_FLOW_HOST_AGENT=1`. In `agent-native` mode, a GenerationSpec is a
  request for YOU to generate schema-valid content, then call `tasks-import`;
  emitting a spec alone does not complete task generation. Existing explicit
  provider modes remain intact; report incompatibilities rather than changing
  project config.
- `/sf-init` uses the shared init procedure with agy provider setup. The engine
  defaults to `agent-native`; agy is the host. Keep existing model settings
  untouched. A missing Claude CLI is not a prerequisite failure for this mode.
  Where init offers the one-line `## spec-flow` pointer for `CLAUDE.md`, offer
  it for the project's `AGENTS.md` instead (agy loads that every turn).
- The optional pre-ship review step names a host `code-review` skill. That skill
  is a Claude Code built-in and is NOT part of this package. Delegate the review
  to a read-only subagent, or perform it yourself, against the step's own output
  contract (severity/title/file/line/category/detail): read-only, report only,
  never fix. Keep the gate's shape either way: `review-scope` decides whether to
  run and asks the user when it returns `gate: ask`, and `review-collect` is what
  makes the result real. A review you performed but did not collect did not
  happen.
- Bare `scripts/*.sh` in a procedure refers to the bundled testing helpers at
  `${SPEC_FLOW_ROOT}/skills/sf-testing/scripts/`, not a target project's
  scripts. Read `/sf-testing` for stack/auth/checklist details.
  `/sf-manual-test` runs the SF feature checklist; `/sf-commit` is the SF
  shipping skill.
- Preserve real SD/task review gates and existing user approvals. Use
  `ask_question` or chat for missing decisions. Workflow text does not authorize
  an unrelated push, publish, tag, or message. Follow the user's requested scope.
- Plugin hooks add the language/state note before each turn, an SD drift note
  after `write_file`/`edit_file`, and record a regression checklist run after
  `run_command`. Hooks are supplemental, not the verification gate: explicitly
  record verification through `verify-collect` when no `SF verification recorded`
  note follows the run, update state after completed tasks, and checkpoint
  before a voluntary handoff. Do not equate prose or exit 0 with a persisted
  passing result.
