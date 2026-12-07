# spec-flow

**Spec-driven development plugin for Claude Code, Codex and Antigravity (agy).**

You give it the requirements. It writes a design (SD) for you to approve, splits it into tasks,
implements each task, tests it against your running service, and opens the PR.

[![release](https://img.shields.io/github/v/release/tranquocthong/spec-flow)](https://github.com/tranquocthong/spec-flow/releases)
[![license](https://img.shields.io/github/license/tranquocthong/spec-flow)](LICENSE)
[![codex release](https://github.com/tranquocthong/spec-flow/actions/workflows/codex-release.yml/badge.svg)](https://github.com/tranquocthong/spec-flow/actions/workflows/codex-release.yml)
[![agy release](https://github.com/tranquocthong/spec-flow/actions/workflows/agy-release.yml/badge.svg)](https://github.com/tranquocthong/spec-flow/actions/workflows/agy-release.yml)

```
/plugin marketplace add tranquocthong/spec-flow
/plugin install sf@claude-spec-flow
```

## Quick start

```
/sf:init                          # once per repo
/sf:ingest docs/srs/refund.md     # requirements -> design .spec-flow/specs/refund/SD.md, you approve it
/sf:checklist refund              # the design's test cases -> runnable CHECKLIST.yaml
/sf:phase refund                  # tasks -> code -> tests -> commit -> PR
```

No requirements file? Run `/sf:ingest` with no argument and it interviews you.
Back in a new session? `/sf:status` prints the next command.

## What it does

- **Requirements to design.** Prose, tables or bullets, English or Vietnamese, become atomic
  requirements, test cases and error codes in one design document. Ambiguous spots are flagged
  for you to resolve before any task is created.
- **Design to code.** Tasks are scored by complexity: small ones go straight to code, bigger ones
  are split into subtasks, the hardest are researched first.
- **Tests against the real service.** `CHECKLIST.yaml` runs HTTP calls, Kafka events, SQL and
  Redis checks against your running service. A feature ships only when its regression run is
  green. A test that asserts nothing is reported as not verified.
- **Changes and bugs.** `/sf:change` edits one row in the design and reopens only the tasks it
  touches. `/sf:resync` diffs a new version of the requirements and updates only what changed.
  `/sf:bug` writes a failing reproduction test first, then fixes.
- **Traceability.** Every requirement links to its test cases, tasks and source files.
- **State in your repo.** Markdown, YAML and JSON committed next to your code. Pick up in any
  session, in Claude Code, Codex or agy.
- **Your code rules enforced.** Write them once in `project-author.md`; every task is checked
  against them.

Zero-dependency Node CLI. No API key, no server, no MCP.

![The API answers 202, but the CHECKLIST checks the database and fails: no delivery log was written. After the fix, the same command passes.](docs/assets/demo.gif)

*The API answered 202. The CHECKLIST also checked the database, found no delivery log, and
failed. Same command after the fix: green.*

## Commands

| You want to | Run |
| --- | --- |
| Set up spec-flow in this repo | `/sf:init` |
| Start a feature from a requirements file | `/sf:ingest <srs.md>` |
| Start a feature from an idea | `/sf:ingest` (interview) |
| Build an approved feature | `/sf:phase <feature>` |
| Run the feature's tests | `/sf:manual-test <feature>` |
| Change a shipped feature | `/sf:change "<description>"` |
| Apply a new version of the requirements | `/sf:resync <srs_v2.md>` |
| Fix a bug, including in legacy code | `/sf:bug "<description>"` |
| Split a feature too big for one design | `/sf:split <srs.md>` |
| Save state before context runs out | `/sf:checkpoint` |
| See where you are, check the install | `/sf:status`, `/sf:doctor` |

## Good fit, bad fit

Built for backend services and APIs that live for months, with requirements that change. Works
on existing codebases from today forward, and across several service repos from one design.

Not the right tool for prototyping, for UI work that is tested by looking at the screen, or for
long-horizon roadmap planning (GSD and BMAD-METHOD do that well).

## Install

**Claude Code:** the two commands at the top, then reload and run `/sf:doctor`. Needs Node 18+
and Python 3 with PyYAML (`pip3 install pyyaml`) for the test runner.

**Codex:** download `spec-flow-codex.tar.gz` from a
[release](https://github.com/tranquocthong/spec-flow/releases) and see [docs/codex.md](docs/codex.md).
**Antigravity (agy):** download `spec-flow-agy.tar.gz` from a
[release](https://github.com/tranquocthong/spec-flow/releases), extract it and run
`agy plugin install <path>/sf`. Commands are spelled `/sf-init`, `/sf-phase` and so on. See
[docs/agy.md](docs/agy.md).

A feature started in one tool continues in the others: they share the same files in your repo.

## Learn more

- [docs/guide.md](docs/guide.md): every flow step by step, the files it writes, configuration.
- [docs/codex.md](docs/codex.md), [docs/agy.md](docs/agy.md): running it in Codex and in Antigravity.
- [docs/comparison.md](docs/comparison.md): how it differs from GSD, spec-kit and BMAD-METHOD.
- [CHANGELOG.md](CHANGELOG.md): every release.

Issues and contributions welcome, see [CONTRIBUTING.md](CONTRIBUTING.md). MIT licensed.
