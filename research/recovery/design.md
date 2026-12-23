# Recovery design

Status: implemented in [setup.ts](../../src/setup.ts); checked by [setup.test.ts](../../test/setup.test.ts) and the Docker probe.

Persist the intended pairing, never terminal commands. One versioned JSON document per worker conversation lives in the user's state directory with private permissions and atomic replacement. It names both logical participants, the goal path and its content hash, whether the goal was assigned, and one disposition. It contains no goal or prompt text. An unknown version is an error, not a guessed migration. A failed save prevents the write that would follow it. Documents stay until the user deletes them.

Process and pane ownership, readiness, registrations, watches and review tokens stay in memory. Recovery resolves and verifies both participants again before it registers them. A changed reviewer process or goal needs an explicit rebind. A worker is recognized by its conversation ID, or by its process when that ID is unknown. A matching title is not enough.

Before the first assignment is written, the document records an uncertain outcome. Handoff is recorded only after the terminal accepts the input. A crash in between leaves uncertainty, and nothing replays that input, including Enter. New activity cannot prove which input caused it. Another continuation needs a new stop and a new reviewer decision.

A confirmed loss of the worker ends its registration and is announced once. It changes no document. Only positive evidence counts, so failed checks leave the registration in place. Nothing restarts a worker: the user resumes the conversation and the reviewer repeats setup.

A detach is recorded before the binding is removed, so it holds even if the controller cannot be reached.

| Trace | Outcome | Input sent |
| --- | --- | --- |
| Controller restart, same participants | Verified again and rebound; a missed stop is offered for review, or announced when `nanny guard` restored the pair | Notification only |
| Reviewer process replaced | Explicit rebind required | None |
| Worker conversation resumed under the ID on record | Same record, new registration | None if the goal was assigned |
| Detached, then setup repeated | Explicit rebind required | None |
| Crash during the first assignment, or lost receipt | Uncertain; explicit rebind required | None |
| Same goal, new agent process in the same pane | Explicit rebind required | None |
| Overlapping setup commands | One waits for the other | One assignment |
| Goal missing | Setup fails | None |
| Goal content or path changed | Explicit rebind required | None |
| Pane moved between Rex sessions | Same registration; the stop missed meanwhile is reported | Notification only |
| Worker process exited or lost its terminal | Reviewer told once; review and continuation refused | Notification only |
| Rex or Docker unreachable for a while | Checks continue; the stop is reported later | Notification only |
| Goal file edited during supervision | Status and review report `changed`; the reviewer decides | None |
| Interrupted continuation | Outcome unknown; its review is spent | None |
