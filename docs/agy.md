# Spec Flow for Antigravity (agy)

Claude Code, Codex and agy use the same SF source and the same project artifacts.
The agy plugin is generated; do not edit `dist/agy/` by hand, and do not revive the
old hand-ported `agy-spec-flow` fork. The build takes its version from
`.claude-plugin/plugin.json` and records the Git commit and the SHA-256 of every
source file in `build-info.json`.

Checked with agy CLI 1.5.25.

## Build and install locally

Prerequisites: Node >=18, Python 3 + PyYAML for manual testing, and the agy CLI.

From the SF repository root:

```sh
node scripts/build-agy.cjs
node scripts/validate-agy.cjs
agy plugin validate dist/agy/sf --strict
agy plugin install "$PWD/dist/agy/sf"
```

`agy plugin install` copies the plugin to `~/.gemini/config/plugins/sf`. Rebuilding
does not refresh that copy: after a rebuild, run `agy plugin uninstall sf` and
install again, then start a new conversation.

Do not install the repository root itself. agy would convert it as a Claude Code
plugin: the skills keep `${CLAUDE_PLUGIN_ROOT}` (empty in agy, so every engine
call fails first), the hooks read Claude payload fields and never fire, and the
whole repository, `.git` included, is copied into the plugin.

In the target project, run `/sf-status` (or `/sf-init` for a new project). For an
existing project, do not run init or convert artifacts just to switch hosts: read
the current feature's checkpoint and continue from disk.

## Entry points

| Claude Code | agy |
| --- | --- |
| `/sf:init` … `/sf:phase` … `/sf:doctor` | `/sf-init` … `/sf-phase` … `/sf-doctor` |
| bundled manual-test skill | `/sf-testing` |
| bundled srs-to-sd skill | `/sf-srs-to-sd` |
| bundled commit skill | `/sf-commit` |
| agents `sd-author`, `sd-reviewer`, `hybrid-executor` | the same names, as agy subagents (`invoke_subagent` with that `TypeName`) |

Every skill starts with the agy runtime contract (`adapters/agy/runtime.md`): how
to find `SPEC_FLOW_ROOT`, the tool-name mapping (Read → `read_file`, Bash →
`run_command`, AskUserQuestion → `ask_question`, ...), and what replaces Claude-only
features. Each command skill points at its full procedure in
`references/commands/`, because agy loads only the first 24000 bytes of a SKILL.md
(`/sf-phase` alone is about 34 KB). The build fails if a generated SKILL.md would
go over that.

Subagents get agy tool names mapped from their Claude grants and no `model`:
Claude model names (`sonnet`, `opus`, `models.hybridExecutor`) are not agy models,
so the session model is inherited.

## Finding the plugin

agy sets no plugin variable in the agent's shell (`CLAUDE_PLUGIN_ROOT` is empty).
The skills therefore use `"${SPEC_FLOW_ROOT}"`, resolved in this order:

1. The `[spec-flow] SPEC_FLOW_ROOT=<path>` note that the plugin hook injects at the
   start of a turn in a spec-flow project or when the prompt names SF. Subagent
   conversations get it too.
2. `sf-root`: the plugin's `bin/` is on PATH while the plugin is enabled.
3. Two levels above the SKILL.md (one above an agent file).

## Hooks and verification

agy hook payloads are camelCase (`toolCall.args.CommandLine`, `args.Path`), so the
Claude scripts cannot read them directly. `scripts/hook.cjs` adapts them:

| Claude hook | agy event | What it does |
| --- | --- | --- |
| `UserPromptSubmit` anchor | `PreInvocation`, first model call of a turn (`invocationNum` 0) | Injects the language rule, the STATE re-anchor and `SPEC_FLOW_ROOT` as a system message. |
| `PreToolUse` drift detect | `PostToolUse` on `write_file` / `edit_file` | Runs the shared drift script on the edited path. |
| `PostToolUse` checklist → VERIFICATION | `PostToolUse` on `run_command` | For `run-checklist.sh ... --tag regression`, reads the run's output and calls `verify-collect` for the feature named in the checklist path. |

`PostToolUse` notes are queued per conversation (under the plugin's
`PLUGIN_DATA`) and injected by the next `PreInvocation`, which runs before the
model reads the tool result. The hook never rewrites a tool result. No
`PreToolUse` hook is registered: in agy a `PreToolUse` hook that prints `{}` denies
the tool call, and one that prints `allow` bypasses the user's permission
settings.

Regression recording relies on agy's run result text (`Command exited with code
N.` then `Command output:`). A run without `--json` (the human table), a background
command, a truncated output, a non-zero exit or a checklist path without a feature
records nothing and tells the agent why, so it reruns with `--json` or calls
`verify-collect` itself. `run/last-result.json` is never used silently: after a
tag-filtered run it is merged with earlier runs. Hooks supplement the procedure: it still calls
`verify-collect` and updates state explicitly.

Edits made through the shell (`sed`, `cat >`) are not seen by the drift hook.

## Doctor

`scripts/flow-tools.cjs doctor` keeps the project and engine checks, drops the
checks that read Claude Code's plugin registry (`install:*`,
`plugin-source-sync`), and adds `agy-package:*` checks for the bundled files. It
does not inspect agy's registration: use `agy plugin list`.

## Release pipeline

`.github/workflows/agy-release.yml` builds and validates the distribution on Node
18 and 22 and uploads `spec-flow-agy.tar.gz` as a CI artifact. When an SF GitHub
release is published, it attaches the archive to that release after checking the
tag matches the manifest version. To install a published archive, extract it and
run `agy plugin install /path/to/extracted/sf`.

The Node suite (`test/agy-adapter.test.cjs`, run by the Codex workflow with the
rest of `test/`) covers reproducible packaging, the text and tool mapping, the
anchor, drift and regression hooks with agy payloads, doctor, and the keyless
GenerationSpec/import path. When the agy CLI is installed it also runs `agy plugin
validate --strict`. CI has no agy CLI, so run that check locally before a release:

```sh
node --test test/agy-adapter.test.cjs
node scripts/build-agy.cjs && node scripts/validate-agy.cjs
agy plugin validate dist/agy/sf --strict
```
