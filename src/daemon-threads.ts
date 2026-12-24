import { Context, Effect, Exit, Layer, Ref, Scope } from "effect"
import { CodexDaemon, DaemonError } from "./codex-daemon.js"
import { openThread } from "./daemon-worker.js"
import type { ThreadWatch } from "./daemon-worker.js"
import { DeliveryError } from "./delivery.js"
import type { DeliveryApi } from "./delivery.js"
import { isDaemonThread } from "./model.js"
import type { DaemonThread, Participant } from "./model.js"
import { ObservationError } from "./observation.js"
import type { ObservationApi, ObservationEvent } from "./observation.js"
interface Connection {
  readonly watch: ThreadWatch
  readonly scope: Scope.Closeable
}
// Connections to enrolled threads. Observing a thread and delivering to it share one connection.
export class DaemonThreads extends Context.Service<
  DaemonThreads,
  {
    // Connects without disturbing an earlier connection under the same ID.
    readonly open: (thread: DaemonThread) => Effect.Effect<void, DaemonError>
    readonly watchOf: (thread: DaemonThread) => Effect.Effect<ThreadWatch, DaemonError>
    // Puts the opened connection into use until the returned function runs.
    readonly follow: (
      thread: DaemonThread,
      receive: (event: ObservationEvent) => void
    ) => Effect.Effect<() => void, DaemonError>
  }
>()("nanny/DaemonThreads") {}
const unknown = new DaemonError({ reason: "Refused", message: "The thread is not connected" })
const without = (id: string) => (rows: ReadonlyMap<string, Connection>) =>
  new Map([...rows].filter(([key]) => key !== id))
export const DaemonThreadsLive = Layer.effect(
  DaemonThreads,
  Effect.gen(function* () {
    const daemon = yield* CodexDaemon
    const scope = yield* Effect.scope
    const run = Effect.runForkWith(yield* Effect.context())
    const opened = yield* Ref.make<ReadonlyMap<string, Connection>>(new Map())
    const used = yield* Ref.make<ReadonlyMap<string, Connection>>(new Map())
    const close = (connection: Connection | undefined) =>
      connection === undefined ? Effect.void : Scope.close(connection.scope, Exit.void)
    const put = (rows: typeof opened, id: string, connection: Connection) =>
      Ref.modify(rows, (all) => [all.get(id), new Map(all).set(id, connection)])
    return {
      open: (thread) =>
        Effect.uninterruptibleMask((restore) =>
          Effect.gen(function* () {
            const connection = yield* Scope.fork(scope)
            const watch = yield* restore(
              openThread(thread).pipe(Scope.provide(connection), Effect.provideService(CodexDaemon, daemon))
            ).pipe(Effect.onError(() => Scope.close(connection, Exit.void)))
            yield* close(yield* put(opened, thread.id, { watch, scope: connection }))
          })
        ),
      watchOf: ({ id }) =>
        Effect.flatMap(Ref.get(used), (rows) => {
          const connection = rows.get(id)
          return connection === undefined ? Effect.fail(unknown) : Effect.succeed(connection.watch)
        }),
      follow: ({ id }, receive) =>
        Effect.gen(function* () {
          const connection = yield* Ref.modify(opened, (rows) => [rows.get(id), without(id)(rows)])
          if (connection === undefined) return yield* Effect.fail(unknown)
          yield* close(yield* put(used, id, connection))
          yield* connection.watch
            .follow({
              working: Effect.sync(() => receive({ type: "working" })),
              settled: (outcome) => Effect.sync(() => receive({ type: "settled", outcome }))
            })
            .pipe(Effect.ignore, Effect.forkIn(connection.scope))
          return () => {
            run(
              Effect.andThen(
                Ref.update(used, (rows) => (rows.get(id) === connection ? without(id)(rows) : rows)),
                close(connection)
              )
            )
          }
        })
    }
  })
)
const states = { completed: "done", failed: "error", interrupted: "idle", inProgress: "unsettled" } as const
export const makeDaemonObservation = Effect.gen(function* () {
  const threads = yield* DaemonThreads
  const ask = <A>(participant: Participant, run: (thread: DaemonThread) => Effect.Effect<A, DaemonError>) =>
    isDaemonThread(participant)
      ? run(participant).pipe(
          Effect.mapError((cause) => new ObservationError({ message: "Codex daemon observation failed", cause }))
        )
      : Effect.fail(new ObservationError({ message: "Not a thread of a shared daemon" }))
  const watched = <A>(participant: Participant, read: (watch: ThreadWatch) => Effect.Effect<A, DaemonError>) =>
    ask(participant, (thread) => Effect.flatMap(threads.watchOf(thread), read))
  return {
    enroll: (participant) => ask(participant, (thread) => Effect.as(threads.open(thread), thread)),
    verify: (participant) => Effect.asVoid(watched(participant, ({ status }) => status)),
    resting: (participant) => watched(participant, ({ verify }) => verify),
    activity: (participant) =>
      watched(participant, ({ snapshot }) =>
        Effect.map(snapshot, ({ status, turn }) => ({
          state:
            status.type === "active"
              ? status.activeFlags.length === 0
                ? "working"
                : status.activeFlags.join(" and ")
              : states[turn.status],
          updated_at: turn.id
        }))
      ),
    // A daemon that is away can return with the same threads.
    ending: () => Effect.succeed(undefined),
    evidence: (participant) => watched(participant, ({ transcript }) => transcript),
    watch: (participant, receive) => ask(participant, (thread) => threads.follow(thread, receive)),
    access: Effect.succeed("not-probed")
  } satisfies ObservationApi
})
// Codex confirms that a text reached the conversation, so there is no prompt that could hold one without Enter.
export const makeDaemonDelivery = Effect.gen(function* () {
  const threads = yield* DaemonThreads
  const refuse = (cause: unknown) => new DeliveryError({ operation: "thread", cause })
  const watchOf = (participant: Participant) =>
    isDaemonThread(participant)
      ? threads.watchOf(participant).pipe(Effect.mapError(refuse))
      : Effect.fail(refuse("Not a thread of a shared daemon"))
  return {
    route: (participant) => (isDaemonThread(participant) ? participant.threadId : undefined),
    check: (participant) =>
      Effect.gen(function* () {
        const { type } = yield* (yield* watchOf(participant)).status.pipe(Effect.mapError(refuse))
        if (type === "active" || type === "notLoaded") return yield* refuse(`The supervising thread is ${type}`)
      }),
    submit: (participant, { confirm, started, text }) =>
      Effect.flatMap(watchOf(participant), (watch) =>
        watch
          .deliver(text, Effect.andThen(confirm, started))
          .pipe(Effect.mapError((error) => (error instanceof DaemonError ? refuse(error) : error)))
      ),
    holds: () => Effect.succeed(false),
    finish: () => Effect.fail(refuse("A thread has no prompt to complete"))
  } satisfies DeliveryApi
})
