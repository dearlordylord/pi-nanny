import { Data, Effect } from "effect"
import { isDeepStrictEqual } from "node:util"

export class ProbeError extends Data.TaggedError("ProbeError")<{ readonly message: string }> {}

export const fail = (message: string) => Effect.fail(new ProbeError({ message }))

export const expectEqual = (what: string, actual: unknown, expected: unknown) =>
  isDeepStrictEqual(actual, expected)
    ? Effect.void
    : fail(`${what}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`)

const deadline = "2 minutes"

export const eventually = <A, E, R>(what: string, read: Effect.Effect<A | undefined, E, R>) =>
  Effect.gen(function* () {
    while (true) {
      const value = yield* read
      if (value !== undefined) return value
      yield* Effect.sleep("20 millis")
    }
  }).pipe(Effect.timeoutOrElse({ duration: deadline, orElse: () => fail(`No ${what} within ${deadline}`) }))
