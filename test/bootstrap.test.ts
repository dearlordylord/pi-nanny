import assert from "node:assert/strict"
import { Effect, Layer, Result } from "effect"
import { effectTest } from "./effect-test.js"
import { ControllerHost, ensureController, refusedConnection } from "../src/bootstrap.js"
effectTest(
  "healthy discovery never launches a controller",
  Effect.gen(function* () {
    let launches = 0
    const result = yield* ensureController("/task/controller").pipe(
      Effect.provide(
        Layer.succeed(ControllerHost, {
          probe: Effect.succeed({ instanceId: "existing" }),
          launch: () =>
            Effect.sync(() => {
              launches++
            })
        })
      )
    )
    assert.equal(result.reused, true)
    assert.equal(launches, 0)
  })
)
effectTest(
  "wrong service never launches a controller",
  Effect.gen(function* () {
    let launches = 0
    const result = yield* Effect.result(
      ensureController("/task/controller").pipe(
        Effect.provide(
          Layer.succeed(ControllerHost, {
            probe: Effect.fail({ message: "wrong service" }),
            launch: () =>
              Effect.sync(() => {
                launches++
              })
          })
        )
      )
    )
    assert.equal(Result.isFailure(result), true)
    assert.equal(launches, 0)
  })
)
effectTest(
  "refused connection launches once and probes the resulting instance",
  Effect.gen(function* () {
    let launches = 0
    let probes = 0
    const result = yield* ensureController("/task/controller").pipe(
      Effect.provide(
        Layer.succeed(ControllerHost, {
          probe: Effect.suspend(() =>
            ++probes === 1 ? Effect.fail({ cause: { code: "ECONNREFUSED" } }) : Effect.succeed({ instanceId: "new" })
          ),
          launch: () =>
            Effect.sync(() => {
              launches++
            })
        })
      )
    )
    assert.equal(result.reused, false)
    assert.equal(launches, 1)
    assert.equal(probes, 2)
    assert.equal(refusedConnection({ cause: { code: "ETIMEDOUT" } }), false)
  })
)
