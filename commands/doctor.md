---
description: "Health check: env, install, project, SD/trace consistency"
argument-hint: "[--sd <SD.md>] [--feature <f>]"
allowed-tools: Read, Bash
---

# /sf:doctor — health check

Utility command — the single health surface for spec-flow, replaces `verify-install.sh`.

```bash
node ${CLAUDE_PLUGIN_ROOT}/bin/flow-tools.cjs doctor $ARGUMENTS
```

## Present results

Parse `{ ok, data: { checks, summary } }`. Group by status:

**Failures (`fail`) — must fix**
- **`{name}`** — {detail} / Fix: `{fix}`

**Warnings (`warn`) — review**
- **`{name}`** — {detail} / Fix: `{fix}`

**OK (`ok`)**
- **`{name}`** — {detail}

## Verdict (one line)
- `summary.fail > 0`: **FAIL — {fail} issue(s) need fixing before spec-flow works correctly.**
- `summary.warn > 0`: **WARN — {warn} advisory item(s); spec-flow is usable but review the warnings.**
- else: **OK — all {ok} checks passed. spec-flow is healthy.**

## Notes
- `doctor` always reports, even when problems are found.
- Zero-install: `node /path/to/spec-flow/bin/flow-tools.cjs doctor [--sd <SD.md>]`
- `--sd`: also counts `TODO:MANUAL-REVIEW` markers in the SD (SD gate check). Without it, the active feature's SD is checked.
- `sd-gate` also reports blocking §15 questions and open blocking `DESIGN-REVIEW.md` findings (`sd-lint` has the full list).
- `sd-context` warns about anchored items no executor will see: a decision or risk with no `Affects`, an open question with no Default, an event contract with no `it` TC, an entry point with no FR, a related artifact that does not exist. Fix by adding `Affects: FR-xxx` (or `all`) in the SD.
- `sd-baseline` warns when the base branch of a repo has moved past the commit recorded in §6.4: run `sd-facts-check --feature <f>` to see whether a fact the design relies on changed.
- `--feature`: reserved for future feature-scoped checks; currently unused.
