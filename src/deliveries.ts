import { Effect, Layer } from "effect"
import { makeDaemonDelivery } from "./daemon-threads.js"
import { Delivery } from "./delivery.js"
import type { DeliveryApi } from "./delivery.js"
import { isDaemonThread } from "./model.js"
import type { Participant } from "./model.js"
import { makeRexDelivery } from "./rex-delivery.js"
// A thread in a shared daemon is reached through that daemon. Everything else has a terminal or no route.
export const DeliveriesLive = Layer.effect(
  Delivery,
  Effect.gen(function* () {
    const terminals: DeliveryApi = yield* makeRexDelivery
    const threads: DeliveryApi = yield* makeDaemonDelivery
    const to = (participant: Participant) => (isDaemonThread(participant) ? threads : terminals)
    return {
      route: (participant) => to(participant).route(participant),
      check: (participant) => to(participant).check(participant),
      submit: (participant, submission) => to(participant).submit(participant, submission),
      holds: (participant, text) => to(participant).holds(participant, text),
      finish: (participant, submission) => to(participant).finish(participant, submission)
    }
  })
)
