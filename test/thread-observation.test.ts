import assert from "node:assert/strict"
import { Effect, Layer, Result } from "effect"
import { virtualTest, eventually } from "./effect-test.js"
import { explain } from "../src/explain.js"
import type { VerifiedProcessIdentity } from "../src/model.js"
import { ObserversLive } from "../src/observers.js"
import { makeService } from "../src/service.js"
import { noDaemon, rexFixture } from "./rex-fixture.js"
import { observedThread, reviewer, threadServer } from "./thread-server.js"
const worker = observedThread("chosen")
const origin: VerifiedProcessIdentity = reviewer.identity
const reconnect = Effect.sleep("2300 millis")
const setup = Effect.gen(function* () {
  const server = threadServer()
  const rex = rexFixture()
  yield* server.begin("chosen", 1)
  yield* server.end("chosen", "completed")
  yield* server.begin("unrelated", 1)
  // Production observers with fake transports, alongside the unchanged Rex delivery.
  const observers = ObserversLive.pipe(Layer.provide(Layer.mergeAll(server.layer, rex.layer, noDaemon)))
  const services = Layer.merge(rex.layer, observers)
  const service = yield* Effect.flatMap(Layer.build(services), (context) => Effect.provide(makeService, context))
  rex.statuses.set("block:reviewer", [{ state: "idle", updated_at: "0", app: "claude-code", owner: { pid: 1 } }])
  yield* service.register(worker)
  yield* service.register(reviewer)
  yield* service.controller.attach(worker.id, reviewer.id)
  const pastes = () =>
    rex.requests.flatMap(({ address, operation }) =>
      operation.type === "paste" ? [{ pane: address.blockId, text: operation.data }] : []
    )
  const delivered = (count: number) =>
    eventually(() => rex.requests.filter((row) => row.operation.type === "enter").length >= count)
  const reviewerTurn = (state: string, updated_at: string) => {
    const record = { state, updated_at, app: "claude-code", owner: { pid: 1 } }
    rex.statuses.set("block:reviewer", [record])
    const payload = { block_id: "block:reviewer", name: "program_status_changed", payload: { id: "", record } }
    for (const watcher of rex.watchers) watcher.receive({ payload: { event: { type: "block_event", payload } } })
  }
  return { ...server, service, pastes, delivered, reviewerTurn }
})
virtualTest(
  "each finished turn of the enrolled thread notifies the reviewer once",
  Effect.gen(function* () {
    const { begin, changed, delivered, end, pastes, queries } = yield* setup
    yield* changed("chosen")
    assert.equal(pastes().length, 0, "history")
    yield* end("unrelated", "completed")
    assert.equal(pastes().length, 0, "another owner's thread")
    yield* begin("chosen", 2)
    yield* end("chosen", "completed")
    yield* delivered(1)
    yield* changed("chosen")
    yield* changed("chosen")
    assert.equal(pastes().length, 1, "duplicates")
    yield* begin("chosen", 3)
    yield* end("chosen", "failed")
    yield* delivered(2)
    assert.deepEqual(
      pastes().map(({ pane, text }) => [pane, /\((\w+)\)/u.exec(text)?.[1]]),
      [
        ["block:reviewer", "completed"],
        ["block:reviewer", "failed"]
      ]
    )
    assert.ok(queries.every((query) => query.threadId === "chosen"))
  })
)
virtualTest(
  "approval and input waits are not stops",
  Effect.gen(function* () {
    const { begin, changed, delivered, end, pastes, service, threads } = yield* setup
    yield* begin("chosen", 2)
    for (const flag of ["waitingOnApproval", "waitingOnUserInput"]) {
      const thread = threads.get("chosen")
      if (thread !== undefined) thread.status = { type: "active", activeFlags: [flag] }
      yield* changed("chosen")
      const phase = yield* service.reconcile(worker.id)
      assert.equal(phase.phase, "blocked")
      assert.match(phase.message ?? "", new RegExp(flag, "u"))
    }
    assert.equal(pastes().length, 0)
    yield* end("chosen", "interrupted")
    yield* delivered(1)
    assert.equal(pastes().length, 1)
  })
)
virtualTest(
  "a turn resumed before its stop is read produces no stale notice",
  Effect.gen(function* () {
    const { begin, delivered, end, pastes, service, threads } = yield* setup
    yield* begin("chosen", 2)
    const turns = threads.get("chosen")?.turns ?? []
    const last = turns.at(-1)
    if (last !== undefined) last.status = "completed"
    yield* begin("chosen", 3)
    assert.equal(pastes().length, 0)
    assert.equal((yield* service.reconcile(worker.id)).phase, "working")
    yield* end("chosen", "completed")
    yield* delivered(1)
    assert.equal(pastes().length, 1)
  })
)
virtualTest(
  "an endpoint restart keeps the registration and reports the missed turn once",
  Effect.gen(function* () {
    const { begin, connections, delivered, down, end, pastes, service, up } = yield* setup
    yield* begin("chosen", 2)
    yield* down
    yield* end("chosen", "completed")
    assert.ok(Result.isFailure(yield* Effect.result(service.reconcile(worker.id))))
    assert.deepEqual([...(yield* service.registrations)].sort(), [worker.id, reviewer.id].sort())
    yield* up
    yield* reconnect
    yield* delivered(1)
    assert.equal(pastes().length, 1)
    yield* down
    yield* up
    yield* reconnect
    assert.equal(pastes().length, 1, "reconnect repeats nothing")
    yield* service.remove(worker.id)
    yield* Effect.sleep("20 millis")
    assert.equal(connections.size, 0)
  })
)
virtualTest(
  "observation grants no input route and no reviewer role",
  Effect.gen(function* () {
    const { begin, delivered, end, pastes, service } = yield* setup
    yield* begin("chosen", 2)
    yield* end("chosen", "completed")
    yield* delivered(1)
    const phase = yield* service.reconcile(worker.id)
    assert.equal(phase.phase, "review-required")
    const sent = pastes().length
    const refused = yield* Effect.result(service.continue(worker.id, reviewer.id, phase.review, origin, "more"))
    assert.ok(Result.isFailure(refused))
    assert.match(explain(refused.failure), /observation-only/u)
    assert.ok(Result.isFailure(yield* Effect.result(service.controller.attach(reviewer.id, worker.id))))
    assert.equal(pastes().length, sent)
    assert.match(yield* service.capture(worker.id), /turn-2/u)
  })
)
virtualTest(
  "a thread the endpoint does not know is not enrolled",
  Effect.gen(function* () {
    const { service } = yield* setup
    assert.ok(Result.isFailure(yield* Effect.result(service.register(observedThread("missing")))))
    assert.equal((yield* service.registrations).length, 2)
  })
)
virtualTest(
  "a notice waiting for the reviewer survives an endpoint outage",
  Effect.gen(function* () {
    const { begin, delivered, down, end, pastes, reviewerTurn, up } = yield* setup
    reviewerTurn("working", "1")
    yield* begin("chosen", 2)
    yield* end("chosen", "failed")
    yield* down
    reviewerTurn("done", "2")
    yield* reconnect
    assert.equal(pastes().length, 0)
    yield* up
    yield* reconnect
    yield* reconnect
    yield* delivered(1)
    assert.equal(pastes().length, 1)
  })
)
virtualTest(
  "a stop is reported when confirming it fails once while the watch stays connected",
  Effect.gen(function* () {
    const { begin, control, delivered, end, pastes } = yield* setup
    yield* begin("chosen", 2)
    control.up = false
    yield* end("chosen", "completed")
    control.up = true
    yield* delivered(1)
    assert.equal(pastes().length, 1)
  })
)
virtualTest(
  "a turn without a recorded start time is still news",
  Effect.gen(function* () {
    const { changed, delivered, pastes, threads } = yield* setup
    threads
      .get("chosen")
      ?.turns.push({ id: "01a2a401-2d06-73c0-9fa8-d982d08b0178", status: "completed", startedAt: null })
    yield* changed("chosen")
    yield* delivered(1)
    assert.equal(pastes().length, 1)
  })
)
virtualTest(
  "detaching one observed thread keeps the pending loss of another under the same reviewer",
  Effect.gen(function* () {
    const { control, pastes, reviewerTurn, service } = yield* setup
    const unrelated = observedThread("unrelated")
    yield* service.register(unrelated)
    yield* service.controller.attach(unrelated.id, reviewer.id)
    yield* Effect.sync(() => reviewerTurn("working", "1"))
    // While the App Server is away, another agent takes the ID of the first thread. Neither thread has a route.
    control.up = false
    yield* service.register({ ...reviewer, id: worker.id, address: { ...reviewer.address, blockId: "block:taker" } })
    yield* service.controller.detach(unrelated.id)
    yield* Effect.sync(() => reviewerTurn("done", "2"))
    yield* Effect.sleep("20 seconds")
    assert.equal(pastes().length, 1)
    assert.match(pastes()[0]?.text ?? "", /\[nanny codex-thread-chosen\] .*took this worker's place/u)
  }),
  "50 millis"
)
virtualTest(
  "a turn whose end is recorded only after the thread became idle is still reported once",
  Effect.gen(function* () {
    const { begin, changed, pastes, threads } = yield* setup
    yield* begin("chosen", 2)
    const thread = threads.get("chosen")
    assert.ok(thread !== undefined)
    // Codex announces the idle thread first. Nothing announces the recorded end.
    thread.status = { type: "idle" }
    yield* changed("chosen")
    yield* Effect.sleep("3 seconds")
    assert.equal(pastes().length, 0)
    for (const turn of thread.turns) if (turn.status === "inProgress") turn.status = "failed"
    yield* Effect.sleep("20 seconds")
    assert.equal(pastes().length, 1)
    assert.match(pastes()[0]?.text ?? "", /Turn ended \(failed\)/u)
  }),
  "50 millis"
)
