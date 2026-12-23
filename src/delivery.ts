import { Context, Data, Effect } from "effect"
import type { Participant } from "./model.js"
export class DeliveryError extends Data.TaggedError("DeliveryError")<{
  readonly operation: string
  readonly cause: unknown
}> {}
export interface Submission<E> {
  readonly text: string
  // Checked immediately before each irreversible step.
  readonly confirm: Effect.Effect<void, E>
  // Runs once before the first irreversible step. A failure after it has an unknown outcome.
  readonly started: Effect.Effect<void, E>
}
export interface DeliveryApi {
  // Identifies the destination for write serialization. Undefined means the participant cannot receive input.
  readonly route: (participant: Participant) => string | undefined
  readonly check: (participant: Participant) => Effect.Effect<void, DeliveryError>
  readonly submit: <E>(participant: Participant, submission: Submission<E>) => Effect.Effect<void, DeliveryError | E>
}
export class Delivery extends Context.Service<Delivery, DeliveryApi>()("nanny/Delivery") {}
export interface TerminalPort {
  readonly route: (participant: Participant) => string | undefined
  readonly verify: (participant: Participant) => Effect.Effect<void, DeliveryError>
  readonly ready: (participant: Participant) => Effect.Effect<void, DeliveryError>
  readonly paste: (participant: Participant, text: string) => Effect.Effect<void, DeliveryError>
  readonly enter: (participant: Participant) => Effect.Effect<void, DeliveryError>
}
export function terminalDelivery(port: TerminalPort): DeliveryApi {
  const check = (participant: Participant) => Effect.andThen(port.verify(participant), port.ready(participant))
  return {
    route: port.route,
    check,
    submit: (participant, { confirm, started, text }) =>
      Effect.gen(function* () {
        yield* check(participant)
        yield* port.verify(participant)
        // Identity checks take time in which a person can start typing, so look at the prompt last.
        yield* port.ready(participant)
        yield* confirm
        yield* started
        yield* port.paste(participant, text)
        yield* port.verify(participant)
        yield* confirm
        yield* port.enter(participant)
      })
  }
}
