import { Effect, Layer } from "effect"
import { makeDaemonObservation } from "./daemon-threads.js"
import { isDaemonThread, isTerminal } from "./model.js"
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
    const daemons: ObservationApi = yield* makeDaemonObservation
    const observer = (participant: Participant) =>
      isTerminal(participant) ? terminals : isDaemonThread(participant) ? daemons : threads
    return {
      enroll: (participant) => observer(participant).enroll(participant),
      verify: (participant) => observer(participant).verify(participant),
      resting: (participant) => observer(participant).resting(participant),
      activity: (participant) => observer(participant).activity(participant),
      evidence: (participant) => observer(participant).evidence(participant),
      ending: (participant) => observer(participant).ending(participant),
      watch: (participant, receive) => observer(participant).watch(participant, receive),
      access: terminals.access
    }
  })
)
