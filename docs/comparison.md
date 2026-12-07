# How spec-flow compares

[GSD](https://github.com/open-gsd/gsd-core), [spec-kit](https://github.com/github/spec-kit) and
[BMAD-METHOD](https://github.com/bmad-code-org/BMAD-METHOD) are strong at turning your own idea
into a plan. spec-flow puts its weight on the other end: proving the code does what the spec
says, and keeping that true as the spec changes.

| | GSD | spec-kit | BMAD-METHOD | spec-flow |
| --- | --- | --- | --- | --- |
| Documents per unit of work | one per step: context, research, plan, summary, UAT, verification | spec, plan and tasks per feature | documents across several planning roles | one design per feature; bugs need none |
| Requirements change after build | add or re-plan phases | refine the artifacts and re-run | re-enter the planning loop | diff against a snapshot; only affected tasks reopen |
| When is it done | verification and UAT documents | convergence loop | verify phase | a test ran against the live service and asserted; empty tests count as not verified |
| Requirement to code | requirements mapped to phases | not a stated goal | not a stated goal | each requirement linked to its tests, tasks and files |

## How much process each kind of work costs

| The work | What spec-flow asks of you |
| --- | --- |
| A bug | A one-line description. It writes a failing test first, then fixes. No design document. |
| A small change to a shipped feature | One edited row in the design. |
| A feature | One design document to read and approve. |
| An epic (more than 25 requirements) | Approve a split into sub-features, each with its own design. |

Written from each project's public documentation in September 2026. If something is wrong,
open an issue and it gets fixed.
