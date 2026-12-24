import assert from "node:assert/strict"
import { Effect } from "effect"
import { command, timeLimit } from "../src/transport.js"
import { effectTest } from "./effect-test.js"

const limit = 300
// Docker's client answers a termination signal by exiting with code 0 and no output.
effectTest(
  "a command stopped at its time limit fails even when it would exit cleanly",
  Effect.gen(function* () {
    const script = "trap 'exit 0' TERM; echo partial; while :; do sleep 0.02; done"
    const error = yield* Effect.flip(command("sh", ["-c", script], { limit }))
    assert.equal(error.program, "sh")
    assert.match(String(error.cause), /^timed out/u)
  })
)
effectTest(
  "a command that ignores termination is still stopped at its time limit",
  Effect.gen(function* () {
    const error = yield* Effect.flip(command("sh", ["-c", "trap '' TERM; while :; do sleep 0.02; done"], { limit }))
    assert.match(String(error.cause), /^timed out/u)
  })
)
effectTest(
  "a busy container runtime gets longer to answer than local programs",
  Effect.sync(() => assert.ok(timeLimit("docker") > timeLimit("rex")))
)
