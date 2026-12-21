# Scope and architecture investigation

Purpose: estimate the smallest useful implementation before choosing its language and recovery guarantees.
Audience: product owners and contributors.
Status: research proposal, 2026-12-21.
Authority: advisory design and observed evidence; requirements.md identifies accepted user requirements.
Expected use: choose a delivery policy, attach interface, and implementation scope using the evidence below.
Lifecycle: review when the user chooses a scope, pi/Rex changes, or terminal delivery is qualified. Update model and requirements before implementing different semantics.

## Recommendation

Start with an extension loaded into the existing pi process. Subscribe to `agent_settled`, retain one nanny contact, and invoke existing Rex delivery with explicit targets. Do not add a separate resident daemon for completion detection.

TypeScript is a good fit because pi's extension API is already TypeScript. It is not necessary because the subscription logic is computationally complex. If TypeScript is selected, Effect is useful for bounded subprocesses, cancellation, structured errors and scoped shutdown. A general orchestration framework is unnecessary.

This is not a final implementation choice. The cheapest reliable way for an external nanny to change the binding and the behavior of a busy recipient still need a qualified application-level path. Reusing terminal input is narrower than adding a message broker, but it has weaker guarantees than a native inbox.

## Observed environment

- This report records the initial local research stage before publication.
- Installed pi is 0.85.1. The research dependency pins that version, not the newer registry release.
- Rex is 1.0.1, API revision 31. All inspection used explicit session and block IDs.
- The inspected pi and Codex nanny shared a Rex session.
- Pi's `program_status` returns an empty record list. Codex publishes a `done` record. Therefore a Rex-only observer does not currently have the source event it needs.
- A short capture of the current pair established that Codex reads pi output and sends instructions through Rex. The unrelated task transcript is not copied into this repository.
- No running agent was messaged or restarted. No Rex configuration, pi settings, hooks, or existing checkout was modified.

The machine-readable [environment receipt](../research/evidence/environment.json) contains versions, observed status and the installed terminal-write contract.

## What the runtime experiment established

[pi-lifecycle.ts](../research/probes/pi-lifecycle.ts) creates real SDK sessions and registers real extension handlers. Its provider returns deterministic offline responses. Credentials are in-memory fixtures, resource discovery points to a disposable directory, model-network refresh is disabled, and no tools are enabled.

| Scenario | Model fixture responses | `agent_end` handler calls | `agent_settled` handler calls |
| --- | --- | --- | --- |
| Normal response | 1 | 1 | 1 |
| Follow-up queued by an `agent_end` handler | 2 | 2 | 1 |
| A retryable 503 result followed by success | 2 | 2 | 1 |
| An aborted provider result | 1 | 1 | 1 |

Each scenario ended with `session.isIdle === true`. The script rejects unexpected counts and writes [the complete event order](../research/evidence/pi-lifecycle.json).

This is runtime evidence for extension dispatch and session settlement. It is not a live-provider test, a physical Escape-key test, a compaction test, a TUI command test, or a Codex/Claude receiving test. The installed source and documentation state that settlement follows compaction/automatic continuations; compaction was disabled in the experiment.

## Three designs

| Design | Extra resident process | Idle work | Main cost and limitation |
| --- | --- | --- | --- |
| Pi extension and Rex dispatch | None | No polling; handler waits inside pi | Cannot send new events after the pi process has died. Attach and receiver input need qualification. |
| Rex Lua event observer | One `rex do` CLI process while listening | Event-driven, no polling required | Current pi does not publish status. Must add status reporting, reconcile initial snapshot and reconnects, and infer run identity from reports. |
| Independent TypeScript observer/service | One managed process, possibly a client shim too | Event-driven if wired to pi/Rex | Adds service startup, ownership, IPC, reconnect, persistence, upgrades and shutdown. Useful only for an actual independent-lifetime requirement. |

The Lua observer is a live CLI client, not a handler that has automatically become part of the Rex server. The [Rex event documentation](https://www.superlogical.com/rex/docs/automate/lua-events.md) says `rex do` stays alive while handlers are registered. Configuration and CLI execution are different lifetimes.

Even an extension-only design has resident code inside pi. “No separate daemon” does not mean zero memory. Incremental memory and shutdown behavior have not been profiled. Reuse one long-lived Effect runtime per extension instance rather than starting a new Node process per stop event.

## Why the delivery policy determines complexity

The installed Rex `write` API returns once bytes are queued, without waiting for the foreground program to read them. Its receipt is `bytes_written`. A successful call does not acknowledge a model turn.

The current manual `rex send` plus `rex send-key enter` sequence can fail between calls. One `write` containing text and a carriage return can reduce that particular gap, but it still does not make application acceptance atomic or protect a human editor draft. Whether a combined write behaves correctly in Codex and Claude must be tested in a disposable real TUI.

Consider the indistinguishable cases after a connection drops:

1. Rex queued the notification and the nanny started a turn, but the response was lost.
2. Rex never queued the notification.

The sender sees the same error. Retrying helps case 2 and duplicates case 1. No language, extra process, or durable local queue removes this ambiguity without a receiver receipt or receiver-side deduplication. The formal model makes this distinction explicit.

A practical first version can promise one bounded attempt and a visible unknown/failure outcome. Stronger delivery requires new behavior, not just another retry loop. This is a product choice still awaiting acceptance.

## Binding ownership and command interface

The smallest state owner is the pi extension itself. One optional binding naturally enforces the one-nanny rule. An in-process generation token is enough to reject stale async results after replacement, provided all state changes are serialized by this owner.

Candidate commands are `attach`, `detach`, and `status`. An explicit replacement may be the same `attach` operation. These names are a proposal, not installed commands.

Two ways to expose them differ materially:

- A pi slash command keeps one state owner. A nanny can invoke it through Rex, but sending a command through another TUI has the same busy/draft/receipt questions as notification delivery. We have not demonstrated that a command submitted by Rex is accepted while that pi is busy.
- An external CLI can change a session-specific file without typing into pi. The extension can read it on settlement, so a polling watcher is not inherently required. Concurrent writers, atomic replacement, stale snapshots and acknowledgement need a defined contract. A UUID binding token avoids unsafe cross-process integer increments but does not make dispatch and detach atomic together.

Do not introduce a global mutable JSON file for all agents by default. A durable control CLI, if chosen, should isolate state by source session and use an existing atomic store or an explicit lock policy. Do not assume atomic rename provides compare-and-swap.

## Performance and scaling

Completion detection is event-driven. With no queue/retry service, idle observation requires no periodic work and each settlement performs bounded state work plus a small bounded number of Rex calls. Per-source control state can stay constant-size. Capturing entire terminal history would introduce work proportional to transcript size; a short event ID/contact and transcript reference avoid it.

At low notification rates, subprocess launch and recipient/model turn latency matter more than the binding lookup. If many pi sessions target one nanny, serializing input to that recipient becomes the bottleneck and a single per-source state slot no longer defines a full queue policy.

[startup-cost.ts](../research/probes/startup-cost.ts) can measure process startup and read-only Rex status calls. Workstation-specific samples are kept private. These measurements do not establish notification latency, memory overhead, or a need for a daemon.

## Estimated implementation scope

These are planning ranges, not measured production line counts or delivery-time commitments. They exclude copied development tooling and depend on the unresolved policies in requirements.md.

| Scope | Indicative authored code | Additional work |
| --- | --- | --- |
| Small extension, one owner, explicit target, one bounded attempt | Roughly 200–500 production lines | Focused transition tests, disposable Codex/Claude TUI probes, packaging and help. |
| External control CLI plus durable binding/status and runtime identity | Roughly 500–1,200 production lines total | Filesystem race/restart tests, two-process tests, control receipts and lifecycle cleanup. |
| Durable retry and confirmed receiver receipt across restarts | Beyond the small extension; no useful estimate until the receiver protocol is selected | Receiver adapters, duplicate suppression, durable queue, recovery, multi-source ordering and new model properties. |

The small feature has little algorithmic complexity. Most possible growth comes from specifying what “delivered” means, modifying bindings across processes, and surviving restarts. Those guarantees should be chosen explicitly before building infrastructure.

## Formal model scope

[nanny.qnt](../models/nanny.qnt) models one shared-state subscription coordinator and nondeterministic transport outcomes. Opaque nanny IDs range over two candidates, binding generations and source runs are bounded for simulation. Ghost audit state and the transport set are analysis instruments, not proposed runtime data structures.

The proposed policy permits cancellation of unsent old work on a new run or reassignment. An already submitted notification can reach the old nanny after detach. Late results may complete transport but must not replace a newer active notice. This is one concrete policy under study, not yet an accepted product contract.

The model checks dispatch under the current binding, no dispatch before settlement, no repeated attempt under the no-replay policy, and receipt only after an attempt. Reachability observations cover subscription changes, start/settle, submission, successful handoff, ambiguity, stale results, and late old-nanny handoff.

`pnpm model:check` also checks that stale async results cannot overwrite a newer notice and that the no-replay proposal does not produce duplicate receipts. The deterministic 1,000-trace simulation reached every declared observation without violating the combined safety predicate. Both ambiguous-but-received and ambiguous-but-lost cases were reached.

The deliberately unsafe [retry variant](../models/retry_counterexample.qnt) requeues an unknown-outcome notice. It produces a concrete `duplicateReceipt: true` counterexample. The check requires that specific evidence and an invariant violation, so a parser failure cannot masquerade as a successful negative check. See the [model receipt](../research/evidence/model-receipt.json), [simulation output](../research/evidence/model-simulation.txt), and [counterexample trace](../research/evidence/retry-counterexample.txt).

The six meaningful operations are attach, detach, start, settle, submit, and transport result. Notification absence and four delivery phases describe the active notice. The transport set permits late outcomes of notices already submitted; it is not a proposed durable queue. This is a small coordination problem. State-space size alone is not an engineering effort or runtime-performance measure.

Bounded termination is expected once the run/generation limits are exhausted. Short traces must not be advertised as indefinite-service liveness. Random simulation is not exhaustive model checking or a proof. No Apalache verification is run.

The model omits process identity discovery, human drafts, terminal editor behavior, real failure timing, shutdown/restart persistence, host routing, and multiple sources sharing one recipient. Definitive write rejection and retry after a proven non-delivery are not separate transitions. It cannot qualify an implementation of those boundaries. Update it before changing replay/cancellation semantics.

## Prior art used

Source class and verification state are separate. No third-party package below was installed into a user agent.

| Project | Treatment | Evidence and boundary |
| --- | --- | --- |
| [Pi lifecycle API](https://docs.earendil.com/pi/latest/extensions) | DEPEND ON | Installed 0.85.1 source inspected and SDK runtime probed. Online latest docs contain newer events too; do not assume they exist locally. |
| [Rex CLI and event API](https://www.superlogical.com/rex/docs/automate/lua-events.md) | DEPEND ON | Installed API schema and read methods observed; notification reception not exercised. |
| [rex-agent-relay](https://github.com/civitaspo/rex-agent-relay) | BORROW | Pair addressing and conversation delta concept. README supports Claude/Codex, not automatic pi stop subscription. No runtime trial. |
| [rex-pi-agent](https://github.com/motionid/rex-pi-agent) | BORROW | Completion returns automatically from pi children. Parent/child orchestration is outside this feature. README only. |
| [Pi Supervisor](https://github.com/ygncode/pi-supervisor) | BORROW | Attach/detach and wait-state UX. Terminal scraping, tmux and pi-only supervisor do not fit our chosen scope. README only. |
| [Agent Intercom](https://github.com/dataforxyz/agent-intercom-pi) | REJECT as dependency | Cross-runtime transport already supplied here by Rex. A second broker adds unrelated infrastructure. README only. |
| [Repowire](https://github.com/prassanna-ravishankar/repowire) | REJECT as dependency | Cross-runtime messaging and native inbox adapters are relevant precedents, but replacing Rex transport is not requested. README/docs only. |
| [Pi Fabric](https://github.com/fabric-runtime/pi-fabric) | REJECT as dependency | Explicitly excluded by the user. Lifecycle subscription confirms the idea is established; no adoption proposed. |

## Next implementation decision

The recommended next unit is a disposable real-TUI delivery probe for both Codex and Claude, covering idle, busy, a partially typed draft, and agent exit to shell. It needs task-owned terminal surfaces; this research did not create visible Rex tabs or interrupt existing agents.

Then choose the attach path and the one-attempt versus acknowledged-retry policy. If one-attempt delivery is enough, TypeScript inside pi with small Effect I/O boundaries is a reasonable implementation. There is no current performance or lifetime requirement that establishes a need for a separate service.
