import { randomUUID } from "node:crypto"
import { Data, Effect, Exit, Ref, Scope } from "effect"
import { CodexDaemon } from "./codex-daemon.js"
import { makeController } from "./controller.js"
import type { ControllerPort, SourceEvent } from "./controller.js"
import { openThread } from "./daemon-worker.js"
import type { ThreadWatch } from "./daemon-worker.js"
import { Identity } from "./identity.js"
import { Rex } from "./rex.js"
import type {
  DaemonThread,
  Outcome,
  RegisteredInstance,
  SourceState,
  TerminalInstance,
  VerifiedProcessIdentity
} from "./model.js"
import { isDaemonThread, occupantKey } from "./model.js"
import { receiverPort, statusRecords, subscribe } from "./runtime.js"
import type { StatusRecord, TerminalEvent } from "./runtime.js"
export class ServiceError extends Data.TaggedError("ServiceError")<{ readonly message: string }> {}
interface Listener {
  readonly _tag: "Pane"
  readonly instance: TerminalInstance
  readonly token: number
  readonly close: Effect.Effect<void>
  readonly active: boolean
  readonly storing: number
  readonly floor: string
}
interface Follower {
  readonly _tag: "Thread"
  readonly instance: DaemonThread
  readonly token: number
  readonly close: Effect.Effect<void>
  readonly watch: ThreadWatch
}
type Entry = Listener | Follower
const lastRecord = -1
const fail = (message: string) => Effect.fail(new ServiceError({ message }))
export const makeService = Effect.gen(function* () {
  const rex = yield* Rex
  const identity = yield* Identity
  const daemon = yield* CodexDaemon
  const scope = yield* Effect.scope
  const entries = yield* Ref.make<Readonly<Record<string, Entry>>>({})
  const locks = yield* Ref.make<readonly string[]>([])
  const serial = yield* Ref.make(0)
  const get = (id: string) => Ref.get(entries).pipe(Effect.map((rows) => lookup(rows, id)))
  const watchOf = (id: string) =>
    Effect.flatMap(get(id), (entry) =>
      entry?._tag === "Thread" ? Effect.succeed(entry.watch) : fail("Unknown registration")
    )
  const verify = (instance: RegisteredInstance) =>
    Effect.gen(function* () {
      if (isDaemonThread(instance)) yield* (yield* watchOf(instance.id)).verify
      else yield* identity.verify(instance)
    })
  const deliver = (...[source, target, text, permit]: Parameters<ControllerPort["deliver"]>) => {
    const stopped = verify(source).pipe(
      Effect.retry({ while: (error) => error._tag === "DaemonError" && error.reason === "Lost" })
    )
    return Effect.flatMap(watchOf(target.id), (watch) => watch.deliver(text, Effect.andThen(stopped, permit)))
  }
  const controller = yield* makeController(receiverPort(rex, verify, deliver), randomUUID())
  const current = (entry: Listener) =>
    Effect.map(get(entry.instance.id), (row) => (row?._tag === "Pane" && row.token === entry.token ? row : undefined))
  const update = (entry: Listener, f: (row: Listener) => Listener) =>
    Ref.update(entries, (rows) => {
      const row = lookup(rows, entry.instance.id)
      return row?._tag === "Pane" && row.token === entry.token ? { ...rows, [entry.instance.id]: f(row) } : rows
    })
  const remove = (id: string) =>
    Effect.gen(function* () {
      const previous = yield* Ref.modify(entries, (rows) => [
        lookup(rows, id),
        Object.fromEntries(Object.entries(rows).filter(([key]) => key !== id))
      ])
      if (previous) yield* previous.close
      yield* controller.remove(id)
    })
  const removeCurrent = (entry: Entry) =>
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
      const latest = yield* current(entry)
      if (latest === undefined || latest.storing !== 0 || record.updated_at <= latest.floor) return
      const now = yield* controller.status(entry.instance.id)
      if (now.activity !== before.activity || now.generation !== before.generation) return
      yield* update(entry, (r) => ({ ...r, active: false, floor: record.updated_at }))
      yield* controller.event(entry.instance.id, { type: "stop", outcome })
      yield* controller.confirm(entry.instance.id, entry.instance.kind, outcome)
    })
  const terminal = (entry: Listener, event: TerminalEvent) =>
    Effect.gen(function* () {
      const row = yield* current(entry)
      if (row === undefined) return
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
  const live = (entry: Entry) =>
    entry._tag === "Thread"
      ? Effect.succeed(true)
      : identity.verify(entry.instance).pipe(Effect.match({ onFailure: () => false, onSuccess: () => true }))
  const install = Effect.fnUntraced(function* <E extends Entry>(make: (token: number) => E) {
    const entry = make(yield* Ref.updateAndGet(serial, (n) => n + 1))
    const { instance } = entry
    yield* remove(instance.id)
    for (const [id, row] of Object.entries(yield* Ref.get(entries)))
      if (occupantKey(row.instance) === occupantKey(instance)) yield* remove(id)
    yield* controller.register(instance)
    yield* Ref.update(entries, (rows) => ({ ...rows, [instance.id]: entry }))
    return entry
  })
  const registerPane = (candidate: TerminalInstance) =>
    Effect.gen(function* () {
      const instance = yield* identity.owner(candidate)
      yield* identity.attest(instance)
      yield* Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const entry = yield* install(
            (token): Listener => ({
              _tag: "Pane",
              instance,
              token,
              close: Effect.void,
              active: false,
              storing: 0,
              floor: ""
            })
          )
          const unsubscribe = yield* restore(
            subscribe(
              instance,
              (event) => launch(terminal(entry, event).pipe(Effect.catchCause(() => removeCurrent(entry)))),
              () => launch(removeCurrent(entry)),
              rex
            )
          ).pipe(Effect.onExit((exit) => (exit._tag === "Failure" ? removeCurrent(entry) : Effect.void)))
          if ((yield* get(instance.id))?.token === entry.token)
            yield* update(entry, (r) => ({ ...r, close: Effect.sync(unsubscribe) }))
          else yield* Effect.sync(unsubscribe)
        })
      )
    })
  const registerThread = (instance: DaemonThread) =>
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const connection = yield* Scope.fork(scope)
        const close = Scope.close(connection, Exit.void)
        const watch = yield* restore(
          openThread(instance).pipe(Scope.provide(connection), Effect.provideService(CodexDaemon, daemon))
        ).pipe(Effect.onError(() => close))
        const entry = yield* install((token): Follower => ({ _tag: "Thread", instance, token, close, watch }))
        const report = (event: SourceEvent) => controller.event(instance.id, event).pipe(Effect.ignore)
        yield* watch
          .follow({ working: report({ type: "working" }), settled: (outcome) => report({ type: "settled", outcome }) })
          .pipe(Effect.ensuring(Effect.forkIn(removeCurrent(entry), scope)), Effect.forkIn(connection))
      })
    )
  const register = (candidate: RegisteredInstance) =>
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const key = occupantKey(candidate)
        const acquired = yield* Ref.modify(locks, (all) =>
          all.includes(key) || all.includes(candidate.id) ? [false, all] : [true, [...all, key, candidate.id]]
        )
        if (!acquired) return yield* fail("Registration already in progress")
        yield* restore(
          Effect.gen(function* () {
            const existing = yield* get(candidate.id)
            if (olderEnrollment(candidate, existing?.instance)) return yield* fail("Stale Pi session enrollment")
            if (existing && occupantKey(existing.instance) !== key) {
              if (yield* live(existing)) return yield* fail("Registration ID belongs to another live pane or thread")
              yield* removeCurrent(existing)
            }
            yield* isDaemonThread(candidate) ? registerThread(candidate) : registerPane(candidate)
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
      if (entry._tag === "Thread") return yield* fail("A daemon thread takes no hook events")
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
      if (isDaemonThread(instance)) return yield* (yield* watchOf(id)).transcript
      yield* identity.verify(instance)
      return yield* rex.request(instance.address, { type: "capture" })
    })
  return { controller, register, remove, close, event, capture }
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
  if (existing === undefined || isDaemonThread(candidate) || isDaemonThread(existing)) return false
  if (candidate.enrollmentRevision === undefined || existing.enrollmentRevision === undefined) return false
  return (
    candidate.enrollmentEpoch === existing.enrollmentEpoch &&
    sameOrigin(candidate.identity, existing.identity) &&
    candidate.enrollmentRevision < existing.enrollmentRevision
  )
}

function lookup<A>(rows: Readonly<Record<string, A>>, key: string): A | undefined {
  return Object.hasOwn(rows, key) ? rows[key] : undefined
}

function validateHook(instance: TerminalInstance, input: SourceEvent, origin: VerifiedProcessIdentity | undefined) {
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
