import { Context, Data, Schedule } from "effect"
import type { Effect } from "effect"
import type { Outcome, Participant } from "./model.js"
export class ObservationError extends Data.TaggedError("ObservationError")<{
  readonly message: string
  readonly cause?: unknown
}> {}
// One failed probe does not show that an agent is gone. A subprocess can time out on a loaded machine.
export const recovery = { times: 4, schedule: Schedule.exponential("500 millis") }
export interface Activity {
  readonly state: string
  // Orders activity of one participant. A later observation never compares lower.
  readonly updated_at: string
  // Present when the source reports how a turn ended, not only that it ended.
  readonly outcome?: Outcome | undefined
}
export type ObservationEvent =
  | { readonly type: "working" }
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
  readonly activity: (participant: Participant) => Effect.Effect<Activity | undefined, ObservationError>
  readonly evidence: (participant: Participant) => Effect.Effect<string, ObservationError>
  // Follows the participant until the returned effect runs. Reports loss only when it cannot recover.
  readonly watch: (
    participant: Participant,
    receive: (event: ObservationEvent) => void,
    lost: () => void
  ) => Effect.Effect<() => void, ObservationError>
  readonly access: Effect.Effect<string>
}
export class Observation extends Context.Service<Observation, ObservationApi>()("nanny/Observation") {}
