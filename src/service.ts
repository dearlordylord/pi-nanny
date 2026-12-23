import { randomUUID } from "node:crypto"
import type { Duration } from "effect"
import { Data, Effect, Option, Ref, Schedule } from "effect"
import { makeController } from "./controller.js"
import type { SourceEvent } from "./controller.js"
import { Delivery } from "./delivery.js"
import { isTerminal } from "./model.js"
import type { Ending, Outcome, Participant, RegisteredInstance, SourceState, VerifiedProcessIdentity } from "./model.js"
import { Observation, recovery } from "./observation.js"
import type { Activity, ObservationEvent } from "./observation.js"
import { atPrompt, stopped } from "./runtime.js"
import {
  handledStop,
  missedTurn,
  outcomeOf,
  reported,
  sameActivity,
  sameStop,
  startedTurn,
  stopOutcome
} from "./stops.js"
import type { WaitingEvent } from "./stops.js"
export class ServiceError extends Data.TaggedError("ServiceError")<{ readonly message: string }> {}
interface Listener {
  readonly instance: Participant
  readonly token: number
  readonly close: () => void
  readonly active: boolean
  readonly storing: number
  readonly floor: string
  // Counts events, so that retries of an older one stop.
  readonly events: number
}
// A worker that moves on within this time is not reported. A user at the desk answers a prompt sooner, and many
// background commands are tests or builds whose end wakes the worker.
const patience = new Map<Outcome, Duration.Input>([
  ["blocked", "1 minute"],
  ["background", "5 minutes"]
])
const turnPatience = "10 seconds"
const turnPause = "500 millis"
const endingPause = "10 seconds"
const fail = (message: string) => Effect.fail(new ServiceError({ message }))
export const makeService = Effect.gen(function* () {
  const observation = yield* Observation
  const delivery = yield* Delivery
  const scope = yield* Effect.scope
  // Events arrive outside any fiber. Their work keeps this clock and tracer.
  const run = Effect.runForkWith(yield* Effect.context())
  const controller = yield* makeController({ observation, delivery }, randomUUID())
  const entries = yield* Ref.make<Readonly<Record<string, Listener>>>({})
  const locks = yield* Ref.make<readonly string[]>([])
  const serial = yield* Ref.make(0)
  const get = (id: string) => Ref.get(entries).pipe(Effect.map((rows) => lookup(rows, id)))
  const update = (entry: Listener, f: (row: Listener) => Listener) =>
    Ref.update(entries, (rows) => {
      const row = lookup(rows, entry.instance.id)
      return row?.token === entry.token ? { ...rows, [entry.instance.id]: f(row) } : rows
    })
  const unfollow = (id: string) =>
    Effect.gen(function* () {
      const previous = yield* Ref.modify(entries, (rows) => [
        lookup(rows, id),
        Object.fromEntries(Object.entries(rows).filter(([key]) => key !== id))
      ])
      if (previous) yield* Effect.sync(previous.close)
    })
  const remove = (id: string) => Effect.andThen(unfollow(id), controller.remove(id))
  const removeCurrent = (entry: Listener) =>
    Effect.gen(function* () {
      if ((yield* get(entry.instance.id))?.token === entry.token) yield* remove(entry.instance.id)
    })
  const current = ({ instance, token }: Listener) => Effect.map(get(instance.id), (row) => row?.token === token)
  const end = (entry: Listener, ending: Ending) =>
    Effect.gen(function* () {
      const { id } = entry.instance
      if (!(yield* current(entry))) return
      // Without a reviewer there is nobody to tell.
      if ((yield* controller.status(id)).binding === undefined) return yield* remove(id)
      yield* unfollow(id)
      yield* controller.end(id, ending)
    })
  // Rex reports no reliable event when an agent dies, so its process is checked from time to time.
  const endIfGone = (entry: Listener) =>
    Effect.gen(function* () {
      const ending = yield* observation.ending(entry.instance)
      if (ending !== undefined) yield* end(entry, ending)
    }).pipe(Effect.ignore)
  // Another process or conversation takes this worker's place, so its supervision is over in any case.
  const displace = (entry: Listener) => Effect.andThen(endIfGone(entry), end(entry, "replaced"))
  const awaitEnd = (entry: Listener) =>
    Effect.gen(function* () {
      do {
        yield* Effect.sleep(endingPause)
        yield* endIfGone(entry)
      } while (yield* current(entry))
    })
  const close = () =>
    Effect.gen(function* () {
      for (const id of Object.keys(yield* Ref.get(entries))) yield* remove(id)
    })
  yield* Effect.addFinalizer(close)
  const confirmStop = (entry: Listener, stop: Activity, before: SourceState, outcome: Outcome) =>
    Effect.gen(function* () {
      yield* observation.verify(entry.instance)
      if (!sameActivity(yield* observation.activity(entry.instance), stop)) return
      const latest = yield* get(entry.instance.id)
      if (latest?.token !== entry.token || latest.storing !== 0 || stop.updated_at <= latest.floor) return
      const now = yield* controller.status(entry.instance.id)
      if (now.continuation !== undefined || !sameStop(before, now)) return
      yield* update(entry, (r) => ({ ...r, active: false, floor: stop.updated_at }))
      yield* controller.event(entry.instance.id, { type: "stop", outcome })
      yield* controller.confirm(entry.instance.id, entry.instance.kind, outcome)
    })
  const observe = (entry: Listener, event: ObservationEvent): Effect.Effect<void, unknown> =>
    Effect.gen(function* () {
      const row = yield* get(entry.instance.id)
      if (row?.token !== entry.token) return
      if (event.type === "waiting") return yield* waiting(entry, row, event)
      yield* update(entry, (r) => ({ ...r, active: true }))
      yield* controller.event(entry.instance.id, { type: "working" })
    })
  const waiting = (entry: Listener, row: Listener, event: WaitingEvent) =>
    Effect.gen(function* () {
      const { activity } = event
      const { id } = entry.instance
      if (atPrompt.includes(activity.state)) yield* controller.receiverReady(id)
      if (row.storing !== 0 || activity.updated_at <= row.floor) return
      const { candidate } = yield* controller.status(id)
      const missed = missedTurn(row, event)
      if (missed) yield* observe(entry, { type: "working" })
      const outcome = stopOutcome(entry.instance, row.active || missed, activity, reported(candidate))
      if (outcome === undefined) return
      const before = yield* controller.status(id)
      const pause = patience.get(outcome)
      if (pause !== undefined) yield* Effect.sleep(pause)
      yield* confirmStop(entry, activity, before, outcome)
    })
  const launch = (effect: Effect.Effect<void, unknown>) => {
    run(Effect.forkIn(effect, scope))
  }
  // An outage postpones an event. Only a newer event or the end of the registration cancels it.
  const follow = (entry: Listener, event: ObservationEvent) =>
    Effect.gen(function* () {
      yield* update(entry, (row) => ({ ...row, events: row.events + 1 }))
      const own = yield* get(entry.instance.id)
      const latest = Effect.map(
        get(entry.instance.id),
        (row) => row?.token === entry.token && row.events === own?.events
      )
      yield* observe(entry, event).pipe(Effect.retry({ schedule: recovery, while: () => latest }))
    })
  const watch = (entry: Listener) => observation.watch(entry.instance, (event) => launch(follow(entry, event)))
  const supersede = (candidate: Participant, key: string) =>
    Effect.gen(function* () {
      const existing = yield* get(candidate.id)
      if (existing === undefined) return
      if (olderEnrollment(candidate, existing.instance)) return yield* fail("Stale Pi session enrollment")
      if ((delivery.route(existing.instance) ?? existing.instance.id) === key) return
      const live = yield* observation
        .verify(existing.instance)
        .pipe(Effect.match({ onFailure: () => false, onSuccess: () => true }))
      if (live) return yield* fail("Registration ID belongs to another live pane")
      yield* displace(existing)
      yield* removeCurrent(existing)
    })
  const register = (candidate: Participant) =>
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const key = delivery.route(candidate) ?? candidate.id
        const acquired = yield* Ref.modify(locks, (all) =>
          all.includes(key) || all.includes(candidate.id) ? [false, all] : [true, [...all, key, candidate.id]]
        )
        if (!acquired) return yield* fail("Registration already in progress")
        yield* restore(
          Effect.gen(function* () {
            yield* supersede(candidate, key)
            const instance = yield* observation.enroll(candidate)
            for (const row of Object.values(yield* Ref.get(entries)))
              if (replaces(instance, row.instance, delivery.route)) yield* displace(row)
            yield* remove(instance.id)
            for (const [id, row] of Object.entries(yield* Ref.get(entries)))
              if (delivery.route(row.instance) === key) yield* remove(id)
            yield* Effect.uninterruptibleMask((restoreSubscription) =>
              Effect.gen(function* () {
                yield* controller.register(instance)
                const token = yield* Ref.updateAndGet(serial, (n) => n + 1)
                const entry: Listener = {
                  instance,
                  token,
                  close: () => {},
                  active: false,
                  storing: 0,
                  floor: "",
                  events: 0
                }
                yield* Ref.update(entries, (rows) => ({ ...rows, [instance.id]: entry }))
                const unsubscribe = yield* restoreSubscription(watch(entry)).pipe(
                  Effect.onExit((exit) => (exit._tag === "Failure" ? removeCurrent(entry) : Effect.void))
                )
                if ((yield* get(instance.id))?.token === token)
                  yield* update(entry, (r) => ({ ...r, close: unsubscribe }))
                else yield* Effect.sync(unsubscribe)
                yield* Effect.forkIn(awaitEnd(entry), scope)
              })
            )
          })
        ).pipe(
          Effect.ensuring(Ref.update(locks, (all) => all.filter((value) => value !== key && value !== candidate.id)))
        )
      })
    )
  // Reports a stop that the event stream delivered before it could be recognized as one.
  const refresh = (entry: Listener) =>
    Effect.gen(function* () {
      const activity = yield* observation.activity(entry.instance)
      if (activity !== undefined && atPrompt.includes(activity.state))
        yield* Effect.forkIn(follow(entry, { type: "waiting", activity }), scope)
    })
  const event = (id: string, input: SourceEvent, origin?: VerifiedProcessIdentity) =>
    Effect.gen(function* () {
      const entry = yield* get(id)
      if (!entry) return yield* fail("Unknown registration")
      yield* validateHook(entry.instance, input, origin)
      yield* controller.event(id, input)
      if (input.type === "start" || input.type === "working") {
        yield* update(entry, (r) => ({ ...r, active: true }))
        return
      }
      if (input.type !== "stop") return
      if (isTerminal(entry.instance) && entry.instance.stopSource === "terminal") return yield* refresh(entry)
      yield* Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          yield* update(entry, (r) => ({ ...r, storing: r.storing + 1 }))
          yield* restore(
            Effect.gen(function* () {
              const before = yield* controller.status(id)
              const observed = yield* observation.activity(entry.instance)
              if ((yield* get(id))?.token !== entry.token) return
              const now = yield* controller.status(id)
              if (now.activity === before.activity && now.generation === before.generation) {
                const floor = observed?.updated_at
                if (floor !== undefined) yield* update(entry, (r) => ({ ...r, floor }))
              }
            })
          ).pipe(Effect.ensuring(update(entry, (r) => ({ ...r, storing: r.storing - 1 }))))
        })
      )
    })
  const aliases = yield* Ref.make<Readonly<Record<string, string>>>({})
  const resolve = (id: string) =>
    Effect.gen(function* () {
      if ((yield* get(id)) !== undefined) return id
      const known = lookup(yield* Ref.get(aliases), id)
      return known !== undefined && (yield* get(known)) !== undefined ? known : id
    })
  // Hooks can register an agent that setup already enrolled. Both IDs then name one registration.
  const adopt = (known: RegisteredInstance, candidate: RegisteredInstance) =>
    Effect.gen(function* () {
      const instance = {
        ...known,
        ...(candidate.logicalSessionId === undefined ? {} : { logicalSessionId: candidate.logicalSessionId }),
        ...(candidate.transcriptPath === undefined ? {} : { transcriptPath: candidate.transcriptPath })
      }
      yield* observation.verify(instance)
      const entry = yield* get(known.id)
      if (entry === undefined) return yield* fail("Registration changed")
      yield* update(entry, (row) => ({ ...row, instance }))
      yield* controller.describe(instance)
      yield* Ref.update(aliases, (all) => ({ ...all, [candidate.id]: known.id }))
    })
  // Accepted input does not prove a turn, so the worker's own status must show one.
  const renewed = ({ activity, instance }: SourceState, before: Activity | undefined) =>
    Effect.gen(function* () {
      const now = yield* Effect.option(observation.activity(instance))
      const ran = (yield* controller.status(instance.id)).activity > activity
      if (Option.isNone(now) || !startedTurn(before, now.value, ran)) return yield* fail("No turn yet")
    }).pipe(Effect.retry(Schedule.spaced(turnPause)), Effect.timeoutOption(turnPatience), Effect.map(Option.isSome))
  // Unlike status, this checks no process, so it can be asked often.
  const pairing = (id: string) =>
    Effect.gen(function* () {
      const state = yield* controller.status(id)
      const row = yield* get(id)
      const handled = handledStop(state) && row !== undefined && row.floor !== "" ? { handled: row.floor } : {}
      const { binding, ended, instance } = state
      return { instance, target: binding?.target, goal: binding?.goal, ended, ...handled }
    })
  // After a restart the event stream starts empty. Reports the stop that the worker is in, if it is a newer one.
  const announce = (id: string, after: string | undefined) =>
    Effect.gen(function* () {
      const entry = yield* get(id)
      if (entry === undefined) return yield* fail("Unknown registration")
      const activity = yield* observation.activity(entry.instance)
      if (activity === undefined || activity.state === "working") return yield* observe(entry, { type: "working" })
      if (after !== undefined && activity.updated_at <= after)
        return yield* update(entry, (row) => ({ ...row, floor: activity.updated_at }))
      yield* observe(entry, { type: "working" })
      // The outcome of a hook is lost with the controller that received it.
      const event: WaitingEvent = { type: "waiting", activity: { outcome: outcomeOf(activity.state), ...activity } }
      yield* Effect.forkIn(follow(entry, event), scope)
    })
  const capture = (id: string) =>
    Effect.gen(function* () {
      const { instance } = yield* controller.live(id)
      yield* observation.verify(instance)
      return yield* observation.evidence(instance)
    })
  const observeWorking = (id: string, before: SourceState) =>
    Effect.gen(function* () {
      const entry = yield* get(id)
      if (before.activity === 0 || before.candidate !== undefined) yield* controller.event(id, { type: "working" })
      if (entry === undefined) return
      yield* update(entry, (row) => ({ ...row, active: true }))
      yield* refresh(entry)
    })
  const reconcile = (id: string): Effect.Effect<Phase, unknown> =>
    Effect.gen(function* () {
      const before = yield* controller.live(id)
      yield* observation.verify(before.instance)
      const record = yield* observation.activity(before.instance)
      const phase = workerPhase(record?.state, before)
      if (phase.phase === "working") yield* observeWorking(id, before)
      if (phase.phase !== "review-required") return phase
      const current = yield* observation.activity(before.instance)
      const after = yield* controller.status(id)
      if (!sameStop(before, after) || !sameActivity(current, record))
        return yield* fail("Worker changed during reconciliation")
      const review = yield* controller.observeStop(id)
      const entry = yield* get(id)
      if (entry !== undefined && record !== undefined)
        yield* update(entry, (row) => ({ ...row, active: false, floor: record.updated_at }))
      return { ...phase, review }
    })
  return {
    controller,
    reconcile,
    route: delivery.route,
    verify: observation.verify,
    rexAccess: observation.access,
    register,
    adopt,
    resolve,
    remove,
    close,
    event,
    capture,
    pairing,
    announce,
    continue: (
      id: string,
      reviewer: string,
      review: string | undefined,
      origin: VerifiedProcessIdentity,
      text: string,
      initial = false
    ) =>
      Effect.gen(function* () {
        const caller = yield* controller.status(reviewer)
        if (!isTerminal(caller.instance) || !sameOrigin(caller.instance.identity, origin))
          return yield* fail("Caller is not the registered reviewer")
        yield* observation.verify(caller.instance)
        if (!initial && review === undefined) return yield* fail("Provide a current review")
        const worker = yield* controller.live(id)
        const before = yield* observation.activity(worker.instance)
        const sent =
          review === undefined || initial
            ? yield* controller.assign(id, reviewer, text)
            : yield* controller.continue(id, reviewer, review, text)
        return { ...sent, turn: (yield* renewed(worker, before)) ? "started" : "not-observed" }
      }),
    registrations: Ref.get(entries).pipe(Effect.map((rows) => Object.keys(rows)))
  }
})
export type Service = Effect.Success<typeof makeService>
export function sameOrigin(left: VerifiedProcessIdentity, right: VerifiedProcessIdentity): boolean {
  return (
    left._tag === right._tag &&
    left.pid === right.pid &&
    left.start === right.start &&
    left.executable === right.executable &&
    left.tty === right.tty &&
    sameContainer(left, right)
  )
}
function sameContainer(left: VerifiedProcessIdentity, right: VerifiedProcessIdentity): boolean {
  if (left._tag !== "Docker") return true
  return right._tag === "Docker" && left.containerId === right.containerId
}

// Whether another process or conversation takes the ID or the pane of a registered agent.
function replaces(next: Participant, old: Participant, route: (participant: Participant) => string | undefined) {
  if (!isTerminal(next) || !isTerminal(old)) return false
  const sessions = new Set([next.logicalSessionId, old.logicalSessionId].filter((id) => id !== undefined))
  if (sameOrigin(next.identity, old.identity) && sessions.size <= 1) return false
  return next.id === old.id || route(next) === route(old)
}
function olderEnrollment(candidate: Participant, existing: Participant): boolean {
  if (!isTerminal(existing) || !isTerminal(candidate)) return false
  if (candidate.enrollmentRevision === undefined || existing.enrollmentRevision === undefined) return false
  return (
    candidate.enrollmentEpoch === existing.enrollmentEpoch &&
    sameOrigin(candidate.identity, existing.identity) &&
    candidate.enrollmentRevision < existing.enrollmentRevision
  )
}

export interface Phase {
  readonly phase: "working" | "review-required" | "awaiting-activity" | "blocked"
  readonly message?: string
  readonly review?: string
}
function workerPhase(state: string | undefined, { continuation }: SourceState): Phase {
  if (state === "working" || state === "background") return { phase: "working" }
  if (continuation !== undefined)
    return { phase: "awaiting-activity", message: `Input was ${continuation._tag}; the worker has not started a turn` }
  if (state !== undefined && stopped.includes(state)) return { phase: "review-required" }
  return { phase: "blocked", message: `Worker reports ${state ?? "no single status"}` }
}
function lookup<A>(rows: Readonly<Record<string, A>>, key: string): A | undefined {
  return Object.hasOwn(rows, key) ? rows[key] : undefined
}

function validateHook(instance: Participant, input: SourceEvent, origin: VerifiedProcessIdentity | undefined) {
  return Effect.gen(function* () {
    if (!isTerminal(instance)) return yield* fail("Observed threads do not accept hooks")
    if (origin !== undefined && !sameOrigin(origin, instance.identity)) return yield* fail("Stale runtime hook origin")
    if (
      input.attribution !== undefined &&
      instance.logicalSessionId !== undefined &&
      input.attribution.sessionId !== instance.logicalSessionId
    )
      return yield* fail("Stale logical session hook")
  })
}
