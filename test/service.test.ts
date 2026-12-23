import assert from "node:assert/strict"
import { effectTest } from "./effect-test.js"
import { Cause, Deferred, Effect, Result } from "effect"
import { makeService } from "../src/service.js"
import type { RegisteredInstance } from "../src/model.js"
import { rexFixture } from "./rex-fixture.js"
const instance: RegisteredInstance = {
  id: "source",
  kind: "codex",
  address: { server: "local", sessionId: "session:test", blockId: "block:source" },
  identity: { _tag: "Native", pid: 1, start: "start", executable: "/codex", tty: "tty1" }
}
function setup() {
  return Effect.gen(function* () {
    const fixture = rexFixture()
    const service = yield* Effect.provide(makeService, fixture.layer)
    const report = (state: string, updated_at: string) =>
      Effect.gen(function* () {
        const record = { state, updated_at, app: "codex", owner: { pid: 1 } }
        fixture.statuses.set("block:source", [record])
        fixture.watchers[0]?.receive({
          payload: {
            event: {
              type: "block_event",
              payload: { block_id: "block:source", name: "program_status_changed", payload: { id: "", record } }
            }
          }
        })
        yield* Effect.sleep("5 millis")
      })
    fixture.statuses.set("block:target", [{ state: "idle", updated_at: "0", app: "claude-code", owner: { pid: 1 } }])
    return { ...fixture, service, report }
  })
}
effectTest(
  "old watcher exit cannot remove a replacement registration",
  Effect.gen(function* () {
    const { service, watchers } = yield* setup()
    yield* service.register(instance)
    const before = (yield* service.controller.status("source")).registration
    yield* service.register(instance)
    assert.equal(watchers.length, 2)
    watchers[0]?.lost()
    yield* Effect.yieldNow
    assert.notEqual((yield* service.controller.status("source")).registration, before)
    yield* service.close()
  })
)
effectTest(
  "runtime origin and same-id live-pane collision reject",
  Effect.gen(function* () {
    const { service } = yield* setup()
    yield* service.register({ ...instance, logicalSessionId: "current-session" })
    yield* assertFailure(
      service.event("source", { type: "start", attribution: { sessionId: "old-session", transcriptPath: "/old" } }),
      /logical session/
    )
    yield* assertFailure(service.event("source", { type: "start" }, { ...instance.identity, start: "old" }), /Stale/)
    yield* assertFailure(
      service.register({ ...instance, address: { ...instance.address, blockId: "block:other" } }),
      /live pane/
    )
    yield* service.close()
  })
)
for (const terminal of ["idle", "error", "done"] as const) {
  effectTest(
    `fresh ${terminal} after working preserves stop outcome`,
    Effect.gen(function* () {
      const { report, requests, service } = yield* setup()
      yield* service.register(instance)
      yield* service.register({
        ...instance,
        id: "target",
        kind: "claude",
        address: { ...instance.address, blockId: "block:target" }
      })
      yield* service.controller.attach("source", "target")
      yield* report("idle", "2026-12-22T00:00:00Z")
      assert.equal(requests.filter((row) => row.operation.type === "paste").length, 0)
      yield* report("working", "2026-12-22T00:00:01Z")
      if (terminal === "done") yield* service.event("source", { type: "stop", outcome: "completed" })
      yield* report(terminal, "2026-12-22T00:00:02Z")
      const pasted = requests.filter((row) => row.operation.type === "paste")
      assert.equal(pasted.length, 1)
      assert.equal((yield* service.controller.status("source")).result._tag, "HandedOff")
      yield* service.close()
    })
  )
}
effectTest(
  "continued work and queued input invalidate candidates without relying on IDs",
  Effect.gen(function* () {
    const { report, requests, service } = yield* setup()
    yield* service.register(instance)
    yield* service.register({
      ...instance,
      id: "target",
      kind: "claude",
      address: { ...instance.address, blockId: "block:target" }
    })
    yield* service.controller.attach("source", "target")
    yield* report("working", "1")
    yield* service.event("source", { type: "stop", outcome: "completed" })
    yield* service.event("source", { type: "start" })
    yield* report("done", "2")
    assert.equal(
      requests.some((row) => row.operation.type === "paste"),
      false
    )
    yield* service.event("source", { type: "stop", outcome: "completed" })
    yield* report("done", "2")
    assert.equal(
      requests.some((row) => row.operation.type === "paste"),
      false
    )
    yield* report("done", "3")
    assert.equal(requests.filter((row) => row.operation.type === "paste").length, 1)
    yield* service.close()
  })
)
effectTest(
  "test Layer injects draft refusal and ambiguous Enter without replay",
  Effect.gen(function* () {
    const { captures, failures, report, requests, service } = yield* setup()
    yield* service.register(instance)
    yield* service.register({
      ...instance,
      id: "target",
      kind: "claude",
      address: { ...instance.address, blockId: "block:target" }
    })
    yield* service.controller.attach("source", "target")
    captures.set("block:target", "❯ human draft\n────")
    yield* report("working", "1")
    yield* service.event("source", { type: "stop", outcome: "completed" })
    yield* report("done", "2")
    assert.equal((yield* service.controller.status("source")).result._tag, "Failed")
    assert.equal(
      requests.some((row) => row.operation.type === "paste"),
      false
    )
    captures.delete("block:target")
    failures.set("enter", "lost receipt")
    yield* report("working", "3")
    yield* service.event("source", { type: "stop", outcome: "completed" })
    yield* report("done", "4")
    assert.equal((yield* service.controller.status("source")).lastAttempt?.result._tag, "Unknown")
    yield* report("done", "4")
    assert.equal(requests.filter((row) => row.operation.type === "paste").length, 1)
    yield* service.close()
  })
)

effectTest(
  "routing aliases replace one physical pane and close its old watch",
  Effect.gen(function* () {
    const { service, watchers } = yield* setup()
    yield* service.register(instance)
    yield* service.register({
      ...instance,
      id: "alias",
      address: { ...instance.address, server: "localhost", sessionId: "another-route" }
    })
    assert.equal(watchers[0]?.closed, true)
    assert.equal(watchers[1]?.closed, false)
    yield* assertFailure(service.controller.status("source"), /Unknown registration/)
    yield* assertFailure(service.controller.attach("alias", "alias"), /self/i)
    watchers[0]?.lost()
    yield* Effect.yieldNow
    assert.equal((yield* service.controller.status("alias")).instance.id, "alias")
    yield* service.close()
    assert.equal(watchers[1]?.closed, true)
  })
)
effectTest(
  "target alias replacement releases bindings to the old pane owner",
  Effect.gen(function* () {
    const { service, watchers } = yield* setup()
    yield* service.register(instance)
    const target = { ...instance, id: "target", address: { ...instance.address, blockId: "block:target" } }
    yield* service.register(target)
    yield* service.controller.attach("source", "target")
    yield* service.register({ ...target, id: "alias", address: { ...target.address, server: "localhost" } })
    assert.equal(watchers[1]?.closed, true)
    assert.equal((yield* service.controller.status("source")).binding, undefined)
    yield* assertFailure(service.controller.status("target"), /Unknown registration/)
    yield* service.controller.attach("source", "alias")
    assert.equal((yield* service.controller.status("source")).binding?.target.id, "alias")
    yield* service.close()
  })
)

effectTest(
  "a delayed duplicate terminal confirmation preserves the completed handoff",
  Effect.gen(function* () {
    const entered = yield* Deferred.make<void>()
    const release = yield* Deferred.make<void>()
    const delivered = yield* Deferred.make<void>()
    const confirmed = yield* Deferred.make<void>()
    let sourceChecks = 0
    let sourceReads = 0
    const fixture = rexFixture({
      verify: (candidate) =>
        Effect.gen(function* () {
          if (candidate.id === instance.id && ++sourceChecks === 1) {
            Deferred.doneUnsafe(entered, Effect.void)
            yield* Deferred.await(release)
          }
        }),
      request: (address, operation) => {
        if (operation.type === "enter") Deferred.doneUnsafe(delivered, Effect.void)
        if (address.blockId === instance.address.blockId && operation.type === "status" && ++sourceReads === 2)
          Deferred.doneUnsafe(confirmed, Effect.void)
      }
    })
    const service = yield* Effect.provide(makeService, fixture.layer)
    try {
      yield* service.register(instance)
      yield* service.register({
        ...instance,
        id: "target",
        kind: "claude",
        address: { ...instance.address, blockId: "block:target" }
      })
      fixture.statuses.set("block:target", [{ state: "idle", updated_at: "0", app: "claude-code", owner: { pid: 1 } }])
      yield* service.controller.attach("source", "target")
      yield* service.event("source", { type: "start" })
      const record = { state: "idle", updated_at: "2", app: "codex", owner: { pid: 1 } }
      fixture.statuses.set("block:source", [record])
      const watcher = fixture.watchers[0]
      assert.ok(watcher)
      const event = {
        payload: {
          event: {
            type: "block_event",
            payload: { block_id: "block:source", name: "program_status_changed", payload: { id: "", record } }
          }
        }
      }
      watcher.receive(event)
      yield* Deferred.await(entered)
      watcher.receive(event)
      yield* Deferred.await(delivered)
      yield* Effect.sleep("5 millis")
      const result = (yield* service.controller.status("source")).result
      assert.equal(result._tag, "HandedOff")
      Deferred.doneUnsafe(release, Effect.void)
      yield* Deferred.await(confirmed)
      yield* Effect.sleep("5 millis")
      assert.equal(fixture.requests.filter((row) => row.operation.type === "paste").length, 1)
      assert.equal(fixture.requests.filter((row) => row.operation.type === "enter").length, 1)
      assert.deepEqual((yield* service.controller.status("source")).result, result)
    } finally {
      Deferred.doneUnsafe(release, Effect.void)
      yield* service.close()
    }
  })
)

function assertFailure(effect: Effect.Effect<unknown, unknown>, pattern: RegExp) {
  return Effect.gen(function* () {
    const result = yield* Effect.exit(effect)
    assert.equal(result._tag, "Failure")
    if (result._tag === "Failure") assert.match(Cause.pretty(result.cause), pattern)
  })
}

for (const id of ["constructor", "toString", "__proto__"]) {
  effectTest(
    `service handles prototype-shaped ID ${id}`,
    Effect.gen(function* () {
      const { service } = yield* setup()
      assert.equal(Result.isFailure(yield* Effect.result(service.event(id, { type: "start" }))), true)
      yield* service.register({ ...instance, id, address: { ...instance.address, blockId: `block:${id}` } })
      yield* service.event(id, { type: "start" })
      assert.equal((yield* service.controller.status(id)).instance.id, id)
      yield* service.remove(id)
      assert.equal(Result.isFailure(yield* Effect.result(service.event(id, { type: "start" }))), true)
    })
  )
}
