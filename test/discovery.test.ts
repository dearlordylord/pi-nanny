import assert from "node:assert/strict"
import { Effect, Result } from "effect"
import { effectTest } from "./effect-test.js"
import { validateHealth } from "../src/discovery.js"
const health = {
  service: "robonanny",
  protocol: 1,
  version: "0.0.0",
  instanceId: "instance",
  registrations: [],
  rexAccess: "not-probed"
}
for (const invalid of [{}, { ...health, service: "other" }, { ...health, protocol: 2 }]) {
  effectTest(
    "discovery rejects wrong or incompatible services",
    Effect.gen(function* () {
      assert.equal(Result.isFailure(yield* Effect.result(validateHealth(JSON.stringify({ result: invalid })))), true)
    })
  )
}
effectTest(
  "discovery distinguishes empty and registered controllers",
  Effect.gen(function* () {
    assert.deepEqual((yield* validateHealth(JSON.stringify({ result: health }))).registrations, [])
    assert.deepEqual(
      (yield* validateHealth(JSON.stringify({ result: { ...health, registrations: ["worker"] } }))).registrations,
      ["worker"]
    )
  })
)
