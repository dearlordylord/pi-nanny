import { Data, Effect } from "effect"
import type { Claim } from "./controller-state.js"
import { WithheldError } from "./delivery.js"
import type { DeliveryApi, Submission } from "./delivery.js"
import { explain } from "./explain.js"
import type { DeliveryResult } from "./model.js"
import type { ObservationApi } from "./observation.js"
class GoneError extends Data.TaggedError("GoneError")<{ readonly message: string }> {}
export interface HandoffServices {
  readonly observation: Pick<ObservationApi, "verify">
  readonly delivery: DeliveryApi
}
// Sends a claimed notification. Text that already waits in the prompt is only completed, never sent again.
export const handoff = <E>(
  { delivery, observation }: HandoffServices,
  { binding: { target }, state }: Claim,
  submission: Submission<E>
) =>
  Effect.gen(function* () {
    const { withheld } = state
    yield* observation.verify(state.instance)
    const waiting = withheld !== undefined && (yield* delivery.holds(target, withheld.text))
    if (withheld?.activity === state.activity && !waiting)
      return yield* new GoneError({ message: "The pasted notification was submitted or deleted by someone else" })
    const same = waiting && withheld.text === submission.text
    if (!same) yield* delivery.check(target)
    yield* observation.verify(state.instance)
    yield* submission.confirm
    yield* same ? delivery.finish(target, submission) : delivery.submit(target, submission)
  })
// Only a failure after the first write leaves the outcome open, unless Enter is known to be missing.
export function failure(error: unknown, writing: boolean): DeliveryResult {
  const message = explain(error)
  if (error instanceof WithheldError) return { _tag: "Withheld", message }
  return { _tag: writing || error instanceof GoneError ? "Unknown" : "Failed", message }
}
export function pendingResult(result: DeliveryResult): boolean {
  return result._tag === "Failed" || result._tag === "Withheld"
}
