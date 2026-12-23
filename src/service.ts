import { randomUUID } from "node:crypto"
import { Data, Effect, Ref } from "effect"
import { makeController } from "./controller.js"
import type { SourceEvent } from "./controller.js"
import { Identity } from "./identity.js"
import { Rex } from "./rex.js"
import type { Outcome, RegisteredInstance, SourceState, VerifiedProcessIdentity } from "./model.js"
import { paneKey } from "./model.js"
import { receiverPort, statusRecords, subscribe } from "./runtime.js"
import type { StatusRecord, TerminalEvent } from "./runtime.js"
export class ServiceError extends Data.TaggedError("ServiceError")<{ readonly message: string }> {}
interface Listener {
  readonly instance: RegisteredInstance
  readonly token: number
  readonly close: () => void
  readonly active: boolean
  readonly storing: number
  readonly floor: string
}
const lastRecord = -1
const fail = (message: string) => Effect.fail(new ServiceError({ message }))
export const makeService = Effect.gen(function* () {
  const rex = yield* Rex
  const identity = yield* Identity
  const scope = yield* Effect.scope
  const controller = yield* makeController(receiverPort(rex, identity.verify), randomUUID())
  const entries = yield* Ref.make<Readonly<Record<string, Listener>>>({})
  const locks = yield* Ref.make<readonly string[]>([])
  const serial = yield* Ref.make(0)
  const get = (id: string) => Ref.get(entries).pipe(Effect.map((rows) => lookup(rows, id)))
  const update = (entry: Listener, f: (row: Listener) => Listener) =>
    Ref.update(entries, (rows) => {
      const row = lookup(rows, entry.instance.id)
      return row?.token === entry.token ? { ...rows, [entry.instance.id]: f(row) } : rows
    })
  const remove = (id: string) =>
    Effect.gen(function* () {
      const previous = yield* Ref.modify(entries, (rows) => [
        lookup(rows, id),
        Object.fromEntries(Object.entries(rows).filter(([key]) => key !== id))
      ])
      if (previous) yield* Effect.sync(previous.close)
      yield* controller.remove(id)
    })
  const removeCurrent = (entry: Listener) =>
    Effect.gen(function* () {
      if ((yield* get(entry.instance.id))?.token === entry.token) yield* remove(entry.instance.id)
    })
  const close = () =>
    Effect.gen(function* () {
      for (const id of Object.keys(yield* Ref.get(entries))) yield* remove(id)
    })
  yield* Effect.addFinalizer(close)
  const confirmTerminal = (entry: Listener, record: StatusRecord, before: SourceState, outcome: Outcome) =>
    Effect.gen(function* () {
      yield* identity.verify(entry.instance)
      const records = yield* statusRecords(entry.instance, rex)
      if (!records.some((r) => r.state === record.state && r.updated_at === record.updated_at)) return
      const latest = yield* get(entry.instance.id)
      if (latest?.token !== entry.token || latest.storing !== 0 || record.updated_at <= latest.floor) return
      const now = yield* controller.status(entry.instance.id)
      if (now.activity !== before.activity || now.generation !== before.generation) return
      yield* update(entry, (r) => ({ ...r, active: false, floor: record.updated_at }))
      yield* controller.event(entry.instance.id, { type: "stop", outcome })
      yield* controller.confirm(entry.instance.id, entry.instance.kind, outcome)
    })
  const terminal = (entry: Listener, event: TerminalEvent) =>
    Effect.gen(function* () {
      const row = yield* get(entry.instance.id)
      if (row?.token !== entry.token) return
      if (event.type === "invalidate") {
        yield* update(entry, (r) => ({ ...r, active: true }))
        yield* controller.event(entry.instance.id, { type: "working" })
        return
      }
      if (row.storing !== 0 || event.record.updated_at <= row.floor) return
      const before = yield* controller.status(entry.instance.id)
      const outcome = waitingOutcome(event.record.state, row.active, before.candidate?.outcome)
      if (outcome === undefined) return
      yield* confirmTerminal(entry, event.record, before, outcome)
    })
  const launch = (effect: Effect.Effect<void, unknown>) => {
    Effect.runFork(Effect.forkIn(effect, scope))
  }
  const register = (candidate: RegisteredInstance) =>
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const key = paneKey(candidate.address)
        const acquired = yield* Ref.modify(locks, (all) =>
          all.includes(key) || all.includes(candidate.id) ? [false, all] : [true, [...all, key, candidate.id]]
        )
        if (!acquired) return yield* fail("Registration already in progress")
        yield* restore(
          Effect.gen(function* () {
            const existing = yield* get(candidate.id)
            if (olderEnrollment(candidate, existing?.instance)) return yield* fail("Stale Pi session enrollment")
            if (existing && paneKey(existing.instance.address) !== key) {
              const live = yield* identity
                .verify(existing.instance)
                .pipe(Effect.match({ onFailure: () => false, onSuccess: () => true }))
              if (live) return yield* fail("Registration ID belongs to another live pane")
              yield* removeCurrent(existing)
            }
            const instance = yield* identity.owner(candidate)
            yield* identity.attest(instance)
            yield* remove(instance.id)
            for (const [id, row] of Object.entries(yield* Ref.get(entries)))
              if (paneKey(row.instance.address) === key) yield* remove(id)
            yield* Effect.uninterruptibleMask((restoreSubscription) =>
              Effect.gen(function* () {
                yield* controller.register(instance)
                const token = yield* Ref.updateAndGet(serial, (n) => n + 1)
                const entry: Listener = { instance, token, close: () => {}, active: false, storing: 0, floor: "" }
                yield* Ref.update(entries, (rows) => ({ ...rows, [instance.id]: entry }))
                const unsubscribe = yield* restoreSubscription(
                  subscribe(
                    instance,
                    (event) => launch(terminal(entry, event).pipe(Effect.catchCause(() => removeCurrent(entry)))),
                    () => launch(removeCurrent(entry)),
                    rex
                  )
                ).pipe(Effect.onExit((exit) => (exit._tag === "Failure" ? removeCurrent(entry) : Effect.void)))
                if ((yield* get(instance.id))?.token === token)
                  yield* update(entry, (r) => ({ ...r, close: unsubscribe }))
                else yield* Effect.sync(unsubscribe)
              })
            )
          })
        ).pipe(
          Effect.ensuring(Ref.update(locks, (all) => all.filter((value) => value !== key && value !== candidate.id)))
        )
      })
    )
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
      yield* Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          yield* update(entry, (r) => ({ ...r, storing: r.storing + 1 }))
          yield* restore(
            Effect.gen(function* () {
              const before = yield* controller.status(id)
              const records = yield* statusRecords(entry.instance, rex)
              if ((yield* get(id))?.token !== entry.token) return
              const now = yield* controller.status(id)
              if (now.activity === before.activity && now.generation === before.generation) {
                const floor = records
                  .map((r) => r.updated_at)
                  .sort()
                  .at(lastRecord)
                if (floor !== undefined) yield* update(entry, (r) => ({ ...r, floor }))
              }
            })
          ).pipe(Effect.ensuring(update(entry, (r) => ({ ...r, storing: r.storing - 1 }))))
        })
      )
    })
  const capture = (id: string) =>
    Effect.gen(function* () {
      const { instance } = yield* controller.status(id)
      yield* identity.verify(instance)
      return yield* rex.request(instance.address, { type: "capture" })
    })
  return {
    controller,
    register,
    remove,
    close,
    event,
    capture,
    registrations: Ref.get(entries).pipe(Effect.map((rows) => Object.keys(rows)))
  }
})
export type Service = Effect.Success<typeof makeService>
export function waitingOutcome(state: string, active: boolean, candidate: Outcome | undefined): Outcome | undefined {
  if (state === "done" && candidate !== undefined) return candidate
  if (!active) return
  if (state === "error") return "failed"
  if (state === "idle") return candidate === "interrupted" ? "interrupted" : "unknown"
}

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

function olderEnrollment(candidate: RegisteredInstance, existing: RegisteredInstance | undefined): boolean {
  if (existing === undefined || candidate.enrollmentRevision === undefined || existing.enrollmentRevision === undefined)
    return false
  return (
    candidate.enrollmentEpoch === existing.enrollmentEpoch &&
    sameOrigin(candidate.identity, existing.identity) &&
    candidate.enrollmentRevision < existing.enrollmentRevision
  )
}

function lookup<A>(rows: Readonly<Record<string, A>>, key: string): A | undefined {
  return Object.hasOwn(rows, key) ? rows[key] : undefined
}

function validateHook(instance: RegisteredInstance, input: SourceEvent, origin: VerifiedProcessIdentity | undefined) {
  return Effect.gen(function* () {
    if (origin !== undefined && !sameOrigin(origin, instance.identity)) return yield* fail("Stale runtime hook origin")
    if (
      input.attribution !== undefined &&
      instance.logicalSessionId !== undefined &&
      input.attribution.sessionId !== instance.logicalSessionId
    )
      return yield* fail("Stale logical session hook")
  })
}
