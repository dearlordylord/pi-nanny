import test from "node:test"
import { Cause, Effect, Fiber } from "effect"
import type { Duration, Scope } from "effect"
import { TestClock } from "effect/testing"

export function effectTest(name: string, effect: Effect.Effect<void, unknown, Scope.Scope>) {
  Effect.runFork(
    Effect.tryPromise(() =>
      test(name, (context, done) => {
        const fiber = Effect.runFork(
          Effect.matchCauseEffect(Effect.scoped(effect), {
            onFailure: (cause) => Effect.sync(() => done(new Error(Cause.pretty(cause)))),
            onSuccess: () => Effect.sync(() => done())
          })
        )
        context.after(() => {
          Effect.runFork(Fiber.interrupt(fiber))
        })
      })
    ).pipe(
      Effect.catchCause((cause) =>
        Effect.sync(() => {
          process.stderr.write(Cause.pretty(cause))
          process.exitCode = 1
        })
      )
    )
  )
}
const maximumProbes = 200
// Waits for asynchronous work instead of assuming how long it takes on a loaded machine.
export const eventually = (probe: () => boolean) =>
  Effect.gen(function* () {
    for (let attempt = 0; attempt < maximumProbes && !probe(); attempt++) yield* Effect.sleep("10 millis")
  })
const settled = Effect.callback<void>((resume) => {
  setImmediate(() => setImmediate(() => resume(Effect.void)))
})
// Time passes only when all ready work has run, so a test that waits seconds takes milliseconds.
// Use it when every service is a substitute. Real sockets, files and processes need effectTest.
// A coarser tick makes long simulations cheaper.
export function virtualTest(
  name: string,
  effect: Effect.Effect<void, unknown, Scope.Scope>,
  tick: Duration.Input = "5 millis"
) {
  const clock = Effect.forever(Effect.andThen(settled, TestClock.adjust(tick)))
  effectTest(name, Effect.provide(Effect.raceFirst(effect, clock), TestClock.layer()))
}
