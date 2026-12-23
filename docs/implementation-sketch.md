# General nanny implementation

One package preserves the Pi TypeScript extension and `/nanny` command, adds a compiled JavaScript CLI, and moves all bindings and delivery decisions into one explicitly started Mac controller. State is ephemeral.

The Controller is an Effect-returning interface built by `makeController`. One `Ref` owns an immutable model. Short state transitions claim delivery and replace snapshots. Rex I/O runs outside state transitions. The Service owns immutable listener metadata in separate references, with stable tokens for watcher callbacks and scoped event fibers. Synchronous Node callbacks use narrow Effect runtime entry points. There are no mutable business classes.

All authored workflows and ports return Effects. Boundary parsing uses effectful Schema decoders, or Option decoders for unrelated event envelopes. Expected failures use tagged errors. `src/pi-sdk.ts` is the only approved conversion from Effect to the Promise required by the Pi SDK. Its entire implementation is checked. Tests and probes adapt external asynchronous APIs into Effects and do not define Promise workflows.

NANNY configuration uses Effect Config. The default provider snapshots environment variables on its first read and treats empty values as missing. Restart the process after changing its environment. An explicit HTTP endpoint overrides NANNY_URL.

The controller owns schema-derived registered instances with explicit Rex addresses, native/Docker identities, one optional binding per source, binding generation, source activity version, pending outcome candidate, delivery result, last bounded attempt result, and target occupancy keyed by stable block ID within the single Mac Rex server. A registration carries a controller epoch/incarnation token. Pi session enrollment has a separate local revision within its module epoch. Every Pi session, including NANNY_INSTANCE reuse, obtains a fresh verified registration and captures the token returned by registration. A stale facade cannot detach or submit against a replacement registration.

`lastAttempt` retains Unknown after bytes may have been written even when a later input or detach has invalidated the binding. Late callbacks never overwrite a newer binding's result. There is no durable history or automatic replay.

Sources store Stop candidates before hook acknowledgement. A current root-status cursor is read before returning hook acknowledgement, so final status must be newer than that cursor. Native working/root prompt removal and every UserPromptSubmit invalidate candidates. Fresh owner-filtered done confirms a candidate; fresh error after working is failed waiting; fresh idle after working is unknown waiting unless explicit interrupt evidence exists. Startup idle cannot notify. Pi's authoritative agent_settled enters the same controller directly.

Native identity retains PID/start/TTY and the immutable executable reported by lsof, rather than mutable ps comm/process.title. Pi is Node with its qualified title or installed CLI path and exact Rex child/foreground PID. This does not prove the loaded JavaScript module against a hostile process. The cooperative local-agent trust boundary is intentional.

Docker identity separately retains full container ID, inner PID/start ticks/canonical executable/fd0 terminal, and Mac Rex outer docker-tools owner. Registration verifies all fields before and after a fresh output-only challenge, checks the nonce in the exact pane's nanny-attest child, and clears that child in finally. The parent architect accepted controller-origin docker-exec output on the independently verified fd0 TTY instead of a second hook round trip. One registration attempt per pane owns the challenge; keyboard input is never used. Same-PID same-binary exec remains outside the qualified identity guarantee.

Root status requires the expected app and current registered owner. Docker root owner is the independently verified outer process, not the inner PID. Attestation app=nanny and child removal cannot establish or invalidate root waiting.

The narrow HTTP endpoint exposes only nanny registration/events/binding/status/capture. It binds Mac loopback, bounds bodies and request time, and accepts explicit loopback or host.docker.internal client URLs. It exposes no arbitrary Rex RPC. Capture verifies the registered source and proxies through Mac.

The Effect Rex service exposes named process/status/capture/paste/Enter/watch operations. The live Layer owns bounded subprocesses and scoped watch cleanup. Identity is a separate injected Effect service. HTTP controller construction requires both services; no implicit live implementation is imported into tests. Ordinary tests use layers that record named commands, inject status/events/failures, and replace process identity. A PATH sentinel fails the suite if ordinary tests invoke rex, ps, docker or lsof.

Delivery verifies source and target, checks qualified idle/empty receiver input, rechecks identities/activity/binding, bracket-pastes once, rechecks before Enter, and records best-effort handoff. User input can race separate terminal effects; no atomic delivery or agent receipt is promised. Unknown writes are never replayed.

Qualified runtime evidence is maintained separately from implementation and ordinary tests. Local/direct Codex is supported; shared daemon automatic association is explicitly rejected. No transcript watcher or idle timeout manufactures settlement. Public Effect Rex packages were inspected; their extension coupling and incompatible dependency versions do not justify adding a runtime dependency.
