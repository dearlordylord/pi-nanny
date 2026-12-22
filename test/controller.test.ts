import assert from "node:assert/strict"
import { Deferred, Effect, Fiber, Ref, Result } from "effect"
import { effectTest } from "./effect-test.js"
import { makeController } from "../src/controller.js"
import type { ControllerPort } from "../src/controller.js"
import type { RegisteredInstance } from "../src/model.js"
function instance(id: string, kind: RegisteredInstance["kind"] = "codex"): RegisteredInstance {
  return {
    id,
    kind,
    address: { server: "local", sessionId: "session:test", blockId: `block:${id}` },
    identity: { _tag: "Native", pid: 1, start: "start", executable: "codex", tty: "ttys1" }
  }
}
const setup = (ready: ControllerPort["ready"] = () => Effect.void) =>
  Effect.gen(function* () {
    const writes = yield* Ref.make<readonly string[]>([])
    const controller = yield* makeController({
      verify: () => Effect.void,
      ready,
      paste: (_instance, text) => Ref.update(writes, (a) => [...a, text]),
      enter: () => Ref.update(writes, (a) => [...a, "enter"])
    })
    yield* controller.register(instance("source"))
    yield* controller.register(instance("target", "claude"))
    yield* controller.attach("source", "target")
    return { controller, writes }
  })
effectTest(
  "stop stores a candidate; fresh confirmation consumes once",
  Effect.gen(function* () {
    const { controller, writes } = yield* setup()
    yield* controller.event("source", { type: "stop", outcome: "completed" })
    assert.deepEqual(yield* Ref.get(writes), [])
    yield* controller.confirm("source", "codex", "completed")
    yield* controller.confirm("source", "codex", "completed")
    assert.equal((yield* Ref.get(writes)).length, 2)
  })
)
for (const change of ["detach", "resume", "replace"]) {
  effectTest(
    `${change} during readiness discards stale delivery`,
    Effect.gen(function* () {
      const ready = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const { controller, writes } = yield* setup(() =>
        Effect.andThen(Deferred.succeed(ready, undefined), Deferred.await(release))
      )
      yield* controller.event("source", { type: "stop", outcome: "completed" })
      const fiber = yield* Effect.forkScoped(controller.confirm("source", "codex", "completed"))
      yield* Deferred.await(ready)
      if (change === "detach") yield* controller.detach("source")
      else if (change === "resume") yield* controller.event("source", { type: "working" })
      else yield* controller.register(instance("target", "claude"))
      yield* Deferred.succeed(release, undefined)
      yield* Fiber.join(fiber)
      assert.deepEqual(yield* Ref.get(writes), [])
    })
  )
}
effectTest(
  "cycles reject without changing binding",
  Effect.gen(function* () {
    const { controller } = yield* setup()
    assert.equal(Result.isFailure(yield* Effect.result(controller.attach("source", "source"))), true)
    assert.equal(Result.isFailure(yield* Effect.result(controller.attach("target", "source"))), true)
    assert.equal((yield* controller.status("source")).binding?.target.id, "target")
  })
)
effectTest(
  "busy receiver refuses before paste",
  Effect.gen(function* () {
    const { controller, writes } = yield* setup(() => Effect.fail("busy"))
    yield* controller.event("source", { type: "stop", outcome: "completed" })
    yield* controller.confirm("source", "codex", "completed")
    assert.equal((yield* controller.status("source")).result._tag, "Failed")
    assert.deepEqual(yield* Ref.get(writes), [])
  })
)
for (const stage of ["paste", "enter"]) {
  for (const change of ["resume", "detach"]) {
    effectTest(
      `${change} during ${stage} retains Unknown`,
      Effect.gen(function* () {
        const atWrite = yield* Deferred.make<void>()
        const release = yield* Deferred.make<void, string>()
        const pastes = yield* Ref.make(0)
        const blocked = Effect.andThen(Deferred.succeed(atWrite, undefined), Deferred.await(release))
        const controller = yield* makeController({
          verify: () => Effect.void,
          ready: () => Effect.void,
          paste: () =>
            Effect.andThen(
              Ref.update(pastes, (n) => n + 1),
              stage === "paste" ? blocked : Effect.void
            ),
          enter: () => (stage === "enter" ? blocked : Effect.void)
        })
        yield* controller.register(instance("source"))
        yield* controller.register(instance("target", "claude"))
        yield* controller.attach("source", "target")
        yield* controller.event("source", { type: "stop", outcome: "completed" })
        const delivery = yield* Effect.forkScoped(controller.confirm("source", "codex", "completed"))
        yield* Deferred.await(atWrite)
        if (change === "resume") yield* controller.event("source", { type: "start" })
        else yield* controller.detach("source")
        yield* Deferred.fail(release, "lost receipt")
        yield* Fiber.join(delivery)
        assert.equal((yield* controller.status("source")).lastAttempt?.result._tag, "Unknown")
        yield* controller.confirm("source", "codex", "completed")
        assert.equal(yield* Ref.get(pastes), 1)
      })
    )
  }
}
effectTest(
  "start invalidates a stored candidate",
  Effect.gen(function* () {
    const { controller, writes } = yield* setup()
    yield* controller.event("source", { type: "stop", outcome: "completed" })
    yield* controller.event("source", { type: "start" })
    yield* controller.confirm("source", "codex", "completed")
    assert.deepEqual(yield* Ref.get(writes), [])
  })
)
effectTest(
  "restart retains no registrations",
  Effect.gen(function* () {
    const { controller } = yield* setup()
    const fresh = yield* makeController({
      verify: () => Effect.void,
      ready: () => Effect.void,
      paste: () => Effect.void,
      enter: () => Effect.void
    })
    assert.equal(Result.isFailure(yield* Effect.result(fresh.status("source"))), true)
    assert.equal((yield* controller.status("source")).result._tag, "Attached")
  })
)
effectTest(
  "two sources cannot occupy one target",
  Effect.gen(function* () {
    const ready = yield* Deferred.make<void>()
    const release = yield* Deferred.make<void>()
    const { controller, writes } = yield* setup(() =>
      Effect.andThen(Deferred.succeed(ready, undefined), Deferred.await(release))
    )
    yield* controller.register(instance("second"))
    yield* controller.attach("second", "target")
    yield* controller.event("source", { type: "stop", outcome: "completed" })
    const delivery = yield* Effect.forkScoped(controller.confirm("source", "codex", "completed"))
    yield* Deferred.await(ready)
    yield* controller.event("second", { type: "stop", outcome: "completed" })
    yield* controller.confirm("second", "codex", "completed")
    assert.equal((yield* controller.status("second")).result._tag, "Failed")
    yield* Deferred.succeed(release, undefined)
    yield* Fiber.join(delivery)
    assert.equal((yield* Ref.get(writes)).length, 2)
  })
)

for (const id of ["constructor", "toString", "__proto__"]) {
  effectTest(
    `controller handles prototype-shaped ID ${id}`,
    Effect.gen(function* () {
      const { controller } = yield* setup()
      assert.equal(Result.isFailure(yield* Effect.result(controller.status(id))), true)
      yield* controller.register(instance(id))
      assert.equal((yield* controller.status(id)).instance.id, id)
      yield* controller.attach(id, "target")
      assert.equal((yield* controller.status(id)).binding?.target.id, "target")
      yield* controller.remove(id)
      assert.equal(Result.isFailure(yield* Effect.result(controller.status(id))), true)
    })
  )
}
