import assert from "node:assert/strict"
import { Deferred, Effect, Fiber, Ref, Result } from "effect"
import { virtualTest } from "./effect-test.js"
import { DeliveryError } from "../src/delivery.js"
import { terminalController } from "./terminal-controller.js"
import type { ControllerPort } from "./terminal-controller.js"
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
    const controller = yield* terminalController({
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
virtualTest(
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
  virtualTest(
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
virtualTest(
  "cycles reject without changing binding",
  Effect.gen(function* () {
    const { controller } = yield* setup()
    assert.equal(Result.isFailure(yield* Effect.result(controller.attach("source", "source"))), true)
    assert.equal(Result.isFailure(yield* Effect.result(controller.attach("target", "source"))), true)
    assert.equal((yield* controller.status("source")).binding?.target.id, "target")
  })
)
virtualTest(
  "busy receiver refuses before paste",
  Effect.gen(function* () {
    const { controller, writes } = yield* setup(() =>
      Effect.fail(new DeliveryError({ operation: "ready", cause: "busy" }))
    )
    yield* controller.event("source", { type: "stop", outcome: "completed" })
    yield* controller.confirm("source", "codex", "completed")
    assert.equal((yield* controller.status("source")).result._tag, "Failed")
    assert.deepEqual(yield* Ref.get(writes), [])
  })
)
for (const stage of ["paste", "enter"]) {
  for (const change of ["resume", "detach"]) {
    virtualTest(
      `${change} during ${stage} retains Unknown`,
      Effect.gen(function* () {
        const atWrite = yield* Deferred.make<void>()
        const release = yield* Deferred.make<void, DeliveryError>()
        const pastes = yield* Ref.make(0)
        const blocked = Effect.andThen(Deferred.succeed(atWrite, undefined), Deferred.await(release))
        const controller = yield* terminalController({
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
        yield* Deferred.fail(release, new DeliveryError({ operation: stage, cause: "lost receipt" }))
        yield* Fiber.join(delivery)
        assert.equal((yield* controller.status("source")).lastAttempt?.result._tag, "Unknown")
        yield* controller.confirm("source", "codex", "completed")
        assert.equal(yield* Ref.get(pastes), 1)
      })
    )
  }
}
virtualTest(
  "start invalidates a stored candidate",
  Effect.gen(function* () {
    const { controller, writes } = yield* setup()
    yield* controller.event("source", { type: "stop", outcome: "completed" })
    yield* controller.event("source", { type: "start" })
    yield* controller.confirm("source", "codex", "completed")
    assert.deepEqual(yield* Ref.get(writes), [])
  })
)
virtualTest(
  "restart retains no registrations",
  Effect.gen(function* () {
    const { controller } = yield* setup()
    const fresh = yield* terminalController({
      verify: () => Effect.void,
      ready: () => Effect.void,
      paste: () => Effect.void,
      enter: () => Effect.void
    })
    assert.equal(Result.isFailure(yield* Effect.result(fresh.status("source"))), true)
    assert.equal((yield* controller.status("source")).result._tag, "Attached")
  })
)
virtualTest(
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
  virtualTest(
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

virtualTest(
  "a delayed Pi settlement cannot consume a later unconfirmed stop",
  Effect.gen(function* () {
    const writes = yield* Ref.make<readonly string[]>([])
    const controller = yield* terminalController({
      verify: () => Effect.void,
      ready: () => Effect.void,
      paste: (_target, text) => Ref.update(writes, (values) => [...values, text]),
      enter: () => Ref.update(writes, (values) => [...values, "enter"])
    })
    yield* controller.register(instance("source", "pi"))
    yield* controller.register(instance("target", "codex"))
    yield* controller.attach("source", "target")
    yield* controller.event("source", { type: "settled", outcome: "completed" })
    yield* controller.event("source", { type: "start" })
    yield* controller.event("source", { type: "stop", outcome: "failed" })
    yield* Effect.yieldNow
    assert.deepEqual(yield* Ref.get(writes), [])
    assert.equal((yield* controller.status("source")).candidate?.outcome, "failed")
  })
)

for (const stage of ["ready", "paste", "enter"]) {
  virtualTest(
    `interruption during ${stage} records the attempt and releases the writer`,
    Effect.gen(function* () {
      const entered = yield* Deferred.make<void>()
      const first = yield* Ref.make(true)
      const pause = Effect.gen(function* () {
        if (yield* Ref.getAndSet(first, false)) {
          yield* Deferred.succeed(entered, undefined)
          return yield* Effect.never
        }
      })
      const controller = yield* terminalController({
        verify: () => Effect.void,
        ready: () => (stage === "ready" ? pause : Effect.void),
        paste: () => (stage === "paste" ? pause : Effect.void),
        enter: () => (stage === "enter" ? pause : Effect.void)
      })
      yield* controller.register(instance("source"))
      yield* controller.register(instance("second"))
      yield* controller.register(instance("target", "claude"))
      yield* controller.attach("source", "target")
      yield* controller.attach("second", "target")
      yield* controller.event("source", { type: "stop", outcome: "completed" })
      const delivery = yield* Effect.forkScoped(controller.confirm("source", "codex", "completed"))
      yield* Deferred.await(entered)
      yield* Fiber.interrupt(delivery)
      const state = yield* controller.status("source")
      assert.equal(state.lastAttempt?.result._tag, stage === "ready" ? "Failed" : "Unknown")
      assert.equal(state.candidate, undefined)
      yield* controller.event("second", { type: "stop", outcome: "completed" })
      yield* controller.confirm("second", "codex", "completed")
      assert.equal((yield* controller.status("second")).result._tag, "HandedOff")
    })
  )
}
virtualTest(
  "a confirmed review allows one continuation and no replay",
  Effect.gen(function* () {
    const { controller, writes } = yield* setup()
    yield* controller.event("source", { type: "stop", outcome: "completed" })
    yield* controller.confirm("source", "codex", "completed")
    const token = yield* controller.review("source")
    assert.equal(
      (yield* controller.continue(
        "source",
        "target",
        token,
        "The original goal remains unmet. Continue; choose the method."
      ))._tag,
      "HandedOff"
    )
    assert.equal(
      Result.isFailure(yield* Effect.result(controller.continue("source", "target", token, "duplicate"))),
      true
    )
    assert.equal((yield* Ref.get(writes)).length, 4)
  })
)
for (const action of ["detach", "working"]) {
  virtualTest(
    `continuation rejects ${action} after review`,
    Effect.gen(function* () {
      const { controller, writes } = yield* setup()
      yield* controller.event("source", { type: "stop", outcome: "completed" })
      yield* controller.confirm("source", "codex", "completed")
      const token = yield* controller.review("source")
      if (action === "detach") yield* controller.detach("source")
      else yield* controller.event("source", { type: "working" })
      assert.equal(
        Result.isFailure(yield* Effect.result(controller.continue("source", "target", token, "continue"))),
        true
      )
      assert.equal((yield* Ref.get(writes)).length, 2)
    })
  )
}
virtualTest(
  "uncertain continuation consumes its review and never presses Enter after failed paste",
  Effect.gen(function* () {
    const writes: string[] = []
    let fail = false
    const controller = yield* terminalController({
      verify: () => Effect.void,
      ready: () => Effect.void,
      paste: (_instance, text) => {
        writes.push(text)
        return fail ? Effect.fail(new DeliveryError({ operation: "paste", cause: "lost receipt" })) : Effect.void
      },
      enter: () =>
        Effect.sync(() => {
          writes.push("enter")
        })
    })
    yield* controller.register(instance("source"))
    yield* controller.register(instance("target", "claude"))
    yield* controller.attach("source", "target")
    yield* controller.event("source", { type: "stop", outcome: "completed" })
    yield* controller.confirm("source", "codex", "completed")
    const token = yield* controller.review("source")
    fail = true
    assert.equal((yield* controller.continue("source", "target", token, "gap"))._tag, "Unknown")
    assert.equal(Result.isFailure(yield* Effect.result(controller.continue("source", "target", token, "retry"))), true)
    assert.equal(writes.length, 3)
  })
)
virtualTest(
  "initial assignment is attempted once without a synthetic prior worker turn",
  Effect.gen(function* () {
    const { controller, writes } = yield* setup()
    assert.equal(
      (yield* controller.assign("source", "target", "Work toward goal.md; choose your method."))._tag,
      "HandedOff"
    )
    assert.equal(Result.isFailure(yield* Effect.result(controller.assign("source", "target", "duplicate"))), true)
    assert.equal((yield* Ref.get(writes)).length, 2)
  })
)
virtualTest(
  "reconciliation cannot resurrect a consumed review",
  Effect.gen(function* () {
    const { controller, writes } = yield* setup()
    const token = yield* controller.observeStop("source")
    yield* controller.continue("source", "target", token, "gap")
    assert.equal(Result.isFailure(yield* Effect.result(controller.observeStop("source"))), true)
    assert.equal((yield* Ref.get(writes)).length, 2)
  })
)
