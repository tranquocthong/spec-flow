# Design review checklist

The fixed list `/sf:design-review` answers for every SD, before the human approval gate. Each class is a question that a cross-service design gets wrong often enough that it must be asked every time, not only when the reviewer of the day remembers it.

A project adds its own classes under `## Design Review` in `.spec-flow/project-author.md` (same table shape). They are asked after these.

Answer every class. A class that does not apply to this SD is `n/a` with a one-line reason. A class that applies but could not be checked is `unchecked`, never `ok`.

| Class | Question | Look at |
| --- | --- | --- |
| `facts` | Does every claim the SD makes about existing code hold today? (topics, payload shapes, columns, entry points, who listens to what) | §6.4 code facts (run `sd-facts-check`), and any claim in prose that is not a CF row yet |
| `ordering` | What decides the order of events or writes: partition, a version / LSN column, or an application clock? Two instances with skewed clocks, or a timestamp taken inside a transaction that commits later: does the order still hold? | §8 ordering source, compare-and-set conditions, `now()` inside transactions |
| `replay` | Does a replay / backfill / re-publish read its snapshot and write the outbox in the same transaction, with the row locked? Can it overwrite a newer state with an older snapshot? | §14 backfill steps, replay commands, outbox writers |
| `idempotency` | What is the idempotency key, where is it stored, and is it written in the same transaction as the business write? What happens on redelivery after a crash between the two? | §8 idempotency key, consumers, dedupe tables |
| `entry-points` | Are all callers of the guarded write listed (public API, internal API, consumers, schedulers, admin and batch tools)? Which one does not go through the guard? | §11 caller matrix vs a code search for the service method / repository write |
| `version-skew` | During each rollout step, service A runs the new version and B the old one (and the reverse). What does each step do with a message or a field the other side does not know yet? | §14 order, flags, §8 contracts |
| `null-unknown` | An empty field or an unknown enum value: does the rule open or close? Can "not set yet" be told apart from "no"? | §10.3 rules, new columns and their defaults, consumers of new fields |
| `in-flight` | Work started before the cut-over and finished after it (a transfer, a session, a job): which rule applies, and is it the same on every service? | §14 flag flip, state machine §10.4 |
| `read-paths` | Is the entity ever loaded by a query that lists its columns by hand, a projection, a cache, or a read model? A new column is then empty there and the guard passes. | repositories / mappers / caches of every entity the SD adds a column to |
