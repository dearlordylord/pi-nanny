import { Effect, Layer } from "effect"
import { isTerminal } from "./model.js"
import type { Participant } from "./model.js"
import { Observation } from "./observation.js"
import type { ObservationApi } from "./observation.js"
import { makeRexObservation } from "./rex-observation.js"
import { makeThreadObservation } from "./thread-observation.js"
// Observation is chosen per participant. Delivery is configured separately and never follows from it.
export const ObserversLive = Layer.effect(
  Observation,
  Effect.gen(function* () {
    const terminals: ObservationApi = yield* makeRexObservation
    const threads: ObservationApi = yield* makeThreadObservation
    const observer = (participant: Participant) => (isTerminal(participant) ? terminals : threads)
    return {
      enroll: (participant) => observer(participant).enroll(participant),
      verify: (participant) => observer(participant).verify(participant),
      activity: (participant) => observer(participant).activity(participant),
      evidence: (participant) => observer(participant).evidence(participant),
      ending: (participant) => observer(participant).ending(participant),
      watch: (participant, receive) => observer(participant).watch(participant, receive),
      access: terminals.access
    }
  })
)
