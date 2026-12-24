import { Effect, Layer, Ref } from "effect"
import { Identity } from "./identity.js"
import { isTerminal } from "./model.js"
import type { Participant, RegisteredInstance } from "./model.js"
import { Observation, ObservationError, recovery } from "./observation.js"
import type { ObservationApi, ObservationEvent } from "./observation.js"
import { Rex } from "./rex.js"
import { normalizeEvent, statusRecords } from "./runtime.js"
const rewatchPause = 500
const longestRewatchPause = 10000
interface Stream {
  readonly close: () => void
  readonly attempts: number
  // Identifies the stream, so a late signal from a replaced one is ignored.
  readonly serial: number
}
const terminal = <A, E>(participant: Participant, run: (instance: RegisteredInstance) => Effect.Effect<A, E>) =>
  isTerminal(participant)
    ? run(participant).pipe(
        Effect.mapError((cause) => new ObservationError({ message: "Terminal observation failed", cause }))
      )
    : Effect.fail(new ObservationError({ message: "Not a terminal participant" }))
export const makeRexObservation = Effect.gen(function* () {
  const rex = yield* Rex
  const identity = yield* Identity
  const scope = yield* Effect.scope
  // Events arrive outside any fiber. Their work keeps this clock and tracer.
  const run = Effect.runForkWith(yield* Effect.context())
  const activity = (instance: RegisteredInstance) =>
    Effect.map(statusRecords(instance, rex), (records) => (records.length === 1 ? records[0] : undefined))
  const launch = (effect: Effect.Effect<void>) => {
    run(Effect.forkIn(effect, scope))
  }
  const follow = (instance: RegisteredInstance, receive: (event: ObservationEvent) => void) =>
    Effect.gen(function* () {
      const initial: Stream = { close: () => {}, attempts: 0, serial: 0 }
      const open = yield* Ref.make<Stream | undefined>(initial)
      const start = Effect.gen(function* () {
        const serial = (yield* Ref.get(open))?.serial
        const close = yield* rex.watch(
          instance.address,
          (raw) => {
            const event = normalizeEvent(raw, instance)
            if (event === undefined) return
            if (event.type === "moved") return launch(rewatch(serial))
            launch(Ref.update(open, (current) => (current === undefined ? current : { ...current, attempts: 0 })))
            receive(event)
          },
          () => launch(rewatch(serial))
        )
        // A retry replaces the stream that its failed attempt opened.
        const obsolete = yield* Ref.modify(open, (current) =>
          current?.serial === serial && current !== undefined
            ? [current.close, { ...current, close }]
            : [close, current]
        )
        yield* Effect.sync(obsolete)
      })
      const resume = Effect.gen(function* () {
        yield* identity.verify(instance)
        yield* start
        return yield* activity(instance)
      })
      // A moved block leaves its old event stream, so follow it and report the status that stream missed.
      const rewatch = (serial: number | undefined): Effect.Effect<void> =>
        Effect.gen(function* () {
          const previous = yield* Ref.modify(open, (current) =>
            current === undefined || current.serial !== serial
              ? [undefined, current]
              : [current, { close: () => {}, attempts: current.attempts + 1, serial: current.serial + 1 }]
          )
          if (previous === undefined) return
          yield* Effect.sync(previous.close)
          yield* Effect.sleep(Math.min(previous.attempts * rewatchPause, longestRewatchPause))
          const latest = Effect.map(Ref.get(open), (stream) => stream?.serial === previous.serial + 1)
          const current = yield* resume.pipe(Effect.retry({ schedule: recovery, while: () => latest }))
          if (current === undefined || (yield* Ref.get(open)) === undefined) return
          yield* Effect.sync(() =>
            receive(
              current.state === "working" ? { type: "working" } : { type: "waiting", activity: current, resumed: true }
            )
          )
        }).pipe(Effect.ignore)
      yield* start
      return () => {
        Effect.runSync(Ref.getAndSet(open, undefined))?.close()
      }
    })
  return {
    enroll: (participant) =>
      terminal(participant, (instance) =>
        Effect.gen(function* () {
          const owned = yield* identity.owner(instance)
          yield* identity.attest(owned)
          return owned
        })
      ),
    verify: (participant) => terminal(participant, identity.verify),
    resting: (participant) => terminal(participant, identity.verify),
    activity: (participant) => terminal(participant, activity),
    ending: (participant) => terminal(participant, identity.ending),
    evidence: (participant) => terminal(participant, (instance) => rex.request(instance.address, { type: "capture" })),
    watch: (participant, receive) => terminal(participant, (instance) => follow(instance, receive)),
    access:
      rex.probe === undefined
        ? Effect.succeed("not-probed")
        : rex.probe.pipe(Effect.match({ onFailure: () => "unavailable", onSuccess: () => "available" }))
  } satisfies ObservationApi
})
export const RexObservationLive = Layer.effect(Observation, makeRexObservation)
