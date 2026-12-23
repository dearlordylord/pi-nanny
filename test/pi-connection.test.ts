import assert from "node:assert/strict"
import { Deferred, Effect, Fiber, Ref } from "effect"
import { makePiConnection } from "../src/extension.js"
import type { PiController } from "../src/extension.js"
import { effectTest } from "./effect-test.js"
function controller(): PiController {
  return {
    attach: () => Effect.void,
    detach: () => Effect.void,
    event: () => Effect.void,
    status: () => Effect.succeed("fixture")
  }
}
effectTest(
  "late Pi connection cannot resurrect a shutdown session",
  Effect.gen(function* () {
    const connection = yield* makePiConnection()
    const waiting = yield* Deferred.make<void>()
    const entered = yield* Deferred.make<void>()
    const detached = yield* Ref.make(0)
    const pending = yield* Effect.forkScoped(
      connection.start(() =>
        Effect.gen(function* () {
          yield* Deferred.succeed(entered, undefined)
          yield* Deferred.await(waiting)
          return { ...controller(), detach: () => Ref.update(detached, (count) => count + 1) }
        })
      )
    )
    yield* Deferred.await(entered)
    yield* connection.clear()
    yield* Deferred.succeed(waiting, undefined)
    assert.equal(yield* Fiber.join(pending), false)
    assert.equal(yield* connection.current, undefined)
    assert.equal(yield* Ref.get(detached), 1)
  })
)
effectTest(
  "session replacement detaches prior binding and rejects late older connect",
  Effect.gen(function* () {
    const connection = yield* makePiConnection()
    const detached = yield* Ref.make(0)
    yield* connection.start(() =>
      Effect.succeed({ ...controller(), detach: () => Ref.update(detached, (count) => count + 1) })
    )
    const waiting = yield* Deferred.make<void>()
    const entered = yield* Deferred.make<void>()
    const staleDetached = yield* Ref.make(0)
    const old = yield* Effect.forkScoped(
      connection.start(() =>
        Effect.gen(function* () {
          yield* Deferred.succeed(entered, undefined)
          yield* Deferred.await(waiting)
          return { ...controller(), detach: () => Ref.update(staleDetached, (count) => count + 1) }
        })
      )
    )
    yield* Deferred.await(entered)
    const newest = controller()
    assert.equal(yield* connection.start(() => Effect.succeed(newest)), true)
    yield* Deferred.succeed(waiting, undefined)
    assert.equal(yield* Fiber.join(old), false)
    assert.equal(yield* connection.current, newest)
    assert.equal(yield* Ref.get(staleDetached), 1)
    assert.equal(yield* Ref.get(detached), 1)
  })
)
