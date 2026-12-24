import { Data, Effect, Ref } from "effect"
import type { Claim } from "./controller-state.js"
import { WithheldError } from "./delivery.js"
import type { DeliveryApi, Submission } from "./delivery.js"
import { explain } from "./explain.js"
import { isDaemonThread } from "./model.js"
import type { DeliveryResult, Participant } from "./model.js"
import type { ObservationApi } from "./observation.js"
// An older notification held the prompt. It was submitted, and the current one follows.
class PrecededError extends Data.TaggedError("PrecededError")<{ readonly message: string }> {}
class GoneError extends Data.TaggedError("GoneError")<{ readonly message: string }> {}
export interface HandoffServices {
  readonly observation: Pick<ObservationApi, "verify" | "resting">
  readonly delivery: DeliveryApi
}
// Whether the prompt still holds text that an earlier attempt pasted.
const holdsLeftover = Effect.fn("holdsLeftover")(function* (delivery: DeliveryApi, claim: Claim) {
  const { binding, leftover, state } = claim
  if (leftover === undefined) return false
  if (yield* delivery.holds(binding.target, leftover.text)) return true
  if (leftover.registration !== state.registration || leftover.activity !== state.activity) return false
  return yield* new GoneError({ message: "The pasted notification was submitted or deleted by someone else" })
})
// Fails unless the prompt can take the text. True means that it holds exactly this text already: a controller that
// died between the paste and Enter leaves it there, and no later one knows about it.
export const freePrompt = (delivery: DeliveryApi, target: Participant, text: string) =>
  delivery.check(target).pipe(
    Effect.as(false),
    Effect.catch((error) =>
      delivery.holds(target, text).pipe(
        Effect.mapError(() => error),
        Effect.flatMap((held) => (held ? Effect.succeed(true) : Effect.fail(error)))
      )
    )
  )
// Submits an older notification that occupies the prompt. Its Enter is sent at most once.
const clearPrompt = Effect.fn("clearPrompt")(function* <E>(
  delivery: DeliveryApi,
  { binding: { target } }: Claim,
  older: Submission<E>
) {
  const sent = yield* Ref.make(false)
  const submission = { ...older, started: Ref.set(sent, true) }
  yield* delivery
    .finish(target, submission)
    .pipe(Effect.catch((error) => Effect.flatMap(Ref.get(sent), (yes) => (yes ? Effect.void : Effect.fail(error)))))
  return yield* new PrecededError({ message: "An earlier notification was submitted first" })
})
// Sends a claimed notification. Text that already waits in the prompt is only completed, never sent again.
export const handoff = <E>({ delivery, observation }: HandoffServices, claim: Claim, submission: Submission<E>) =>
  Effect.gen(function* () {
    const { ended, instance } = claim.state
    const { target } = claim.binding
    // An ended worker stays ended, and its identity can no longer be verified.
    const verified = ended === undefined ? observation.resting(instance) : Effect.void
    yield* verified
    if (!(yield* holdsLeftover(delivery, claim))) {
      if (yield* freePrompt(delivery, target, submission.text)) return yield* delivery.finish(target, submission)
      yield* verified
      // A thread can turn busy after the check and take the text much later, so the worker is looked at again then.
      const confirm = isDaemonThread(target) ? Effect.andThen(verified, submission.confirm) : submission.confirm
      return yield* delivery.submit(target, { ...submission, confirm })
    }
    yield* verified
    const text = claim.leftover?.text ?? ""
    if (text !== submission.text) return yield* clearPrompt(delivery, claim, { ...submission, text })
    return yield* delivery.finish(target, submission)
  })
// Text left in the prompt outlives its stop, until it is submitted or found missing.
export const nextLeftover = (claim: Claim, text: string, error: unknown, { _tag }: DeliveryResult) => {
  const { activity, registration } = claim.state
  if (_tag === "Withheld") return { text, activity, registration }
  return _tag === "Failed" && !(error instanceof PrecededError) ? claim.leftover : undefined
}
// Only a failure after the first write leaves the outcome open, unless Enter is known to be missing.
export function failure(error: unknown, writing: boolean): DeliveryResult {
  const message = explain(error)
  if (error instanceof WithheldError) return { _tag: "Withheld", message }
  if (error instanceof PrecededError) return { _tag: "Failed", message }
  return { _tag: writing || error instanceof GoneError ? "Unknown" : "Failed", message }
}
