import { Context, Data, Schedule } from "effect"
import type { Effect } from "effect"
import type { Ending, Outcome, Participant } from "./model.js"
export class ObservationError extends Data.TaggedError("ObservationError")<{
  readonly message: string
  readonly cause?: unknown
}> {}
// Failed checks never show that an agent is gone, however many there are. A loaded machine can fail them for minutes.
export const recovery = Schedule.min([Schedule.exponential("500 millis"), Schedule.spaced("10 seconds")])
export interface Activity {
  readonly state: string
  // Orders activity of one participant. A later observation never compares lower.
  readonly updated_at: string
  // Present when the source reports how a turn ended, not only that it ended.
  readonly outcome?: Outcome | undefined
}
export type ObservationEvent =
  | { readonly type: "working" }
  // The observer has already established that this is a new end of a turn.
  | { readonly type: "settled"; readonly outcome: Outcome }
  | {
      readonly type: "waiting"
      readonly activity: Activity
      // The observer was disconnected before this event, so it may have missed a whole turn.
      readonly resumed?: boolean
    }
export interface ObservationApi {
  // Establishes that the participant exists as described and returns its verified form.
  readonly enroll: (participant: Participant) => Effect.Effect<Participant, ObservationError>
  readonly verify: (participant: Participant) => Effect.Effect<void, ObservationError>
  // Fails if the participant has moved on since its latest reported stop.
  readonly resting: (participant: Participant) => Effect.Effect<void, ObservationError>
  readonly activity: (participant: Participant) => Effect.Effect<Activity | undefined, ObservationError>
  readonly evidence: (participant: Participant) => Effect.Effect<string, ObservationError>
  // Answers only from evidence that the participant can never be supervised again. A failure means unknown.
  readonly ending: (participant: Participant) => Effect.Effect<Ending | undefined, ObservationError>
  // Follows the participant until the returned effect runs, across any loss of its connection.
  readonly watch: (
    participant: Participant,
    receive: (event: ObservationEvent) => void
  ) => Effect.Effect<() => void, ObservationError>
  readonly access: Effect.Effect<string>
}
export class Observation extends Context.Service<Observation, ObservationApi>()("nanny/Observation") {}
