# Recovery design proposal

Status: proposed; requires design evaluation before implementation.

Persist pairing intent, not executable terminal commands. Use a versioned JSON document in a task-owned directory selected explicitly by the caller. Store logical participant identities, project scope, goal path and content revision, intent revision, explicit detach tombstone and delivery disposition. Do not store goal content or prompt text. Reject unknown versions rather than guessing a migration. Retain until explicit cleanup; use atomic replacement and restrictive file permissions. A failed save must prevent a new write.

Process IDs, process start times, pane ownership, readiness, registrations, watch handles and review capabilities remain ephemeral. On restart load intent as requiring reconciliation. Independently resolve both participants and verify current ownership before creating new registrations. A changed process, container or conversation requires explicit rebind. Matching a pane title alone is insufficient. Reconciliation must never start an agent or submit an assignment.

Before terminal input, persist an uncertain delivery disposition. Persist handoff only after the writer's receipt. A crash between these operations leaves uncertainty. Never replay that operation, including Enter. Fresh evidence can establish activity but cannot prove which input caused it. A new reviewed stop and an independent reviewer decision are required for another continuation.

Explicit detach persists a tombstone before removing the binding. Recovery must honor the tombstone even if old participants remain visible. Goal revision changes invalidate review capabilities and require reconciliation against the supplied goal. Missing goals and unavailable participants remain blocked without background retry.

Expected trace outcomes for executable recovery checks:

| Trace | Outcome |
| --- | --- |
| Controller restart, same participants | Fresh verification, rebind, no input |
| Participant replacement | Explicit rebind required, no input |
| Explicit detach then restart | Detached, no input |
| Crash during paste or after lost receipt | Uncertain, no replay |
| Missing goal or changed goal revision | Blocked pending reconciliation |

The blind resend budget for every trace is zero. These are design expectations, not measured live results. No disposable-controller restart trial has been performed.
