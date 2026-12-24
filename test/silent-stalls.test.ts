import assert from "node:assert/strict"
import { Effect } from "effect"
import { virtualTest } from "./effect-test.js"
import { IdentityError } from "../src/identity.js"
import type { Ending, RegisteredInstance } from "../src/model.js"
import { rexFixture } from "./rex-fixture.js"
import { reviewer } from "./thread-server.js"
const worker: RegisteredInstance = {
  ...reviewer,
  id: "worker",
  kind: "codex",
  address: { ...reviewer.address, blockId: "block:worker" }
}
const lab = (ending: () => Effect.Effect<Ending | undefined, IdentityError> = () => Effect.succeed(undefined)) =>
  Effect.gen(function* () {
    const rex = rexFixture({ ending })
    const service = yield* rex.service
    const clock = { value: 0 }
    const emit = (instance: RegisteredInstance, state: string, msg?: string) => {
      const { blockId } = instance.address
      const app = instance.kind === "claude" ? "claude-code" : "codex"
      const record = { state, updated_at: String(++clock.value).padStart(4, "0"), app, msg, owner: { pid: 1 } }
      rex.statuses.set(blockId, [record])
      const payload = { block_id: blockId, name: "program_status_changed", payload: { id: "", record } }
      for (const watcher of rex.watchers.filter((row) => row.address.blockId === blockId && !row.closed))
        watcher.receive({ payload: { event: { type: "block_event", payload } } })
    }
    emit(reviewer, "idle")
    for (const instance of [worker, reviewer]) yield* service.register(instance)
    yield* service.controller.attach("worker", "reviewer")
    const notices = () =>
      rex.requests.flatMap(({ address, operation }) =>
        operation.type === "paste" && address.blockId === "block:reviewer" ? [operation.data] : []
      )
    return { emit, notices, service }
  })
virtualTest(
  "a worker that waits for an approval is reported once after a minute, and its later stop as well",
  Effect.gen(function* () {
    const { emit, notices, service } = yield* lab()
    emit(worker, "working")
    emit(worker, "blocked")
    yield* Effect.sleep("50 seconds")
    assert.equal(notices().length, 0)
    yield* Effect.sleep("5 minutes")
    assert.equal(notices().length, 1)
    assert.match(notices()[0] ?? "", /belongs to the user, so do not answer it/u)
    assert.equal((yield* service.reconcile("worker")).phase, "blocked")
    emit(worker, "working")
    yield* Effect.sleep("1 second")
    emit(worker, "done")
    yield* Effect.sleep("5 seconds")
    assert.equal(notices().length, 2)
    assert.match(notices()[1] ?? "", /Turn ended/u)
  }),
  "100 millis"
)
virtualTest(
  "an approval that is answered within a minute is not reported",
  Effect.gen(function* () {
    const { emit, notices } = yield* lab()
    for (let prompt = 0; prompt < 3; prompt++) {
      emit(worker, "working")
      yield* Effect.sleep("1 second")
      emit(worker, "blocked")
      yield* Effect.sleep("40 seconds")
    }
    emit(worker, "working")
    yield* Effect.sleep("3 minutes")
    assert.equal(notices().length, 0)
  }),
  "100 millis"
)
virtualTest(
  "a blocked worker is not reported after detach",
  Effect.gen(function* () {
    const { emit, notices, service } = yield* lab()
    emit(worker, "working")
    emit(worker, "blocked")
    yield* Effect.sleep("30 seconds")
    yield* service.controller.detach("worker")
    yield* Effect.sleep("5 minutes")
    assert.equal(notices().length, 0)
  }),
  "100 millis"
)
const shell = "1 shell still running"
virtualTest(
  "a turn that leaves a command running is reported once after five minutes",
  Effect.gen(function* () {
    const { emit, notices, service } = yield* lab()
    emit(worker, "working")
    emit(worker, "working", shell)
    yield* Effect.sleep("4 minutes")
    assert.equal(notices().length, 0)
    assert.equal((yield* service.reconcile("worker")).phase, "working")
    yield* Effect.sleep("10 minutes")
    assert.equal(notices().length, 1)
    assert.match(notices()[0] ?? "", /background command of the worker still runs/u)
    yield* service.controller.review("worker")
  }),
  "100 millis"
)
virtualTest(
  "a background command that ends in time leads to the ordinary notice only",
  Effect.gen(function* () {
    const { emit, notices } = yield* lab()
    emit(worker, "working")
    emit(worker, "working", shell)
    yield* Effect.sleep("4 minutes")
    emit(worker, "working")
    yield* Effect.sleep("1 second")
    emit(worker, "done")
    yield* Effect.sleep("10 minutes")
    assert.equal(notices().length, 1)
    assert.match(notices()[0] ?? "", /Turn ended \(unknown\)/u)
  }),
  "100 millis"
)
virtualTest(
  "a reviewer whose background command runs still receives a stop",
  Effect.gen(function* () {
    const { emit, notices } = yield* lab()
    emit(reviewer, "working")
    emit(worker, "working")
    emit(worker, "done")
    yield* Effect.sleep("5 seconds")
    assert.equal(notices().length, 0)
    emit(reviewer, "working", shell)
    yield* Effect.sleep("5 seconds")
    assert.equal(notices().length, 1)
  }),
  "100 millis"
)
const successor: RegisteredInstance = { ...worker, identity: { ...worker.identity, pid: 2, start: "later" } }
for (const [knowledge, ending, text] of [
  ["exited", Effect.succeed("exited"), /The worker process exited\. Its registration now belongs to another agent/u],
  ["lost its terminal", Effect.succeed("disconnected"), /may still run in the container\. Its registration now/u],
  ["still runs", Effect.succeed(undefined), /Another process or conversation took this worker's place/u],
  ["cannot be checked", Effect.fail(new IdentityError({ cause: "timed out" })), /took this worker's place/u]
] satisfies readonly (readonly [string, Effect.Effect<Ending | undefined, IdentityError>, RegExp])[])
  virtualTest(
    `the reviewer learns that another process replaced a worker that ${knowledge}`,
    Effect.gen(function* () {
      const { emit, notices, service } = yield* lab(() => ending)
      emit(worker, "working")
      yield* service.register(successor)
      yield* Effect.sleep("8 seconds")
      assert.equal(notices().length, 1)
      assert.match(notices()[0] ?? "", text)
      assert.equal((yield* service.controller.status("worker")).binding, undefined)
    })
  )
const successors = { "same ID": successor, "same pane": { ...successor, id: "successor" } }
for (const [place, next] of Object.entries(successors))
  for (const paired of [true, false])
    virtualTest(
      `detaching a ${paired ? "paired" : "never paired"} replacement with the ${place} ${
        paired || place === "same ID" ? "withdraws" : "keeps"
      } the loss notice of its predecessor`,
      Effect.gen(function* () {
        const { emit, notices, service } = yield* lab(() => Effect.succeed("exited"))
        emit(worker, "working")
        emit(reviewer, "working")
        yield* service.register(next)
        if (paired) yield* service.controller.attach(next.id, "reviewer")
        yield* Effect.sleep("3 seconds")
        yield* service.controller.detach(next.id)
        emit(reviewer, "done")
        yield* Effect.sleep("40 seconds")
        // Without a pair, another ID does not say whose supervision ends.
        assert.equal(notices().length, paired || place === "same ID" ? 0 : 1)
      }),
      "50 millis"
    )
const other: RegisteredInstance = { ...reviewer, id: "other", address: { ...reviewer.address, blockId: "block:other" } }
virtualTest(
  "detaching a replacement that another reviewer supervised keeps the loss notice of the first reviewer",
  Effect.gen(function* () {
    const { emit, notices, service } = yield* lab(() => Effect.succeed("exited"))
    emit(other, "idle")
    yield* service.register(other)
    emit(worker, "working")
    emit(reviewer, "working")
    yield* service.register(successor)
    yield* service.controller.attach("worker", "other")
    yield* service.controller.detach("worker")
    emit(reviewer, "done")
    yield* Effect.sleep("40 seconds")
    assert.equal(notices().length, 1)
    assert.match(notices()[0] ?? "", /registration now belongs to another agent/u)
  }),
  "50 millis"
)
