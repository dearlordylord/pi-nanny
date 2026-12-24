import { Effect, Option, Queue, Ref, Schedule, Schema } from "effect"
import { AppServer } from "./app-server.js"
import type { AppServerConnection } from "./app-server.js"
import { isObservedThread } from "./model.js"
import type { ObservedThread, Outcome, Participant } from "./model.js"
import { ObservationError } from "./observation.js"
import type { Activity, ObservationApi, ObservationEvent } from "./observation.js"
const Status = Schema.Struct({ type: Schema.String, activeFlags: Schema.optional(Schema.Array(Schema.String)) })
const ThreadRead = Schema.Struct({ thread: Schema.Struct({ id: Schema.String, status: Status }) })
const Turn = Schema.Struct({
  id: Schema.String,
  status: Schema.String,
  startedAt: Schema.optional(Schema.NullOr(Schema.Number))
})
const TurnPage = Schema.Struct({ data: Schema.Array(Turn) })
const StatusChanged = Schema.Struct({
  method: Schema.Literal("thread/status/changed"),
  params: Schema.Struct({ threadId: Schema.String })
})
const finished = new Map<string, { readonly state: string; readonly outcome: Outcome }>([
  ["completed", { state: "done", outcome: "completed" }],
  ["failed", { state: "error", outcome: "failed" }],
  ["interrupted", { state: "idle", outcome: "interrupted" }]
])
const timestampDigits = 12
const millisecondsPerSecond = 1000
const maximumEvidence = 16000
const unsettled = "unsettled"
const recordPause = "1 second"
const reconnectPause = "2 seconds"
const invalid = (cause: unknown) => new ObservationError({ message: "Unexpected Codex App Server response", cause })
// Codex can omit the start time. Its turn IDs are UUIDv7, which begin with their creation time.
const created = /^([0-9a-f]{8})-([0-9a-f]{4})-7/u
function startedAt(turn: typeof Turn.Type) {
  if (turn.startedAt !== null && turn.startedAt !== undefined) return turn.startedAt
  const [, high, low] = created.exec(turn.id) ?? []
  return Math.floor(Number(`0x${high ?? "0"}${low ?? "0"}`) / millisecondsPerSecond)
}
const version = (turn: typeof Turn.Type) => `${String(startedAt(turn)).padStart(timestampDigits, "0")}:${turn.id}`
export function threadActivity(status: typeof Status.Type, turn: typeof Turn.Type | undefined): Activity {
  const updated_at = turn === undefined ? "" : version(turn)
  const waits = status.activeFlags ?? []
  if (status.type === "active") return { state: waits.length === 0 ? "working" : waits.join(" and "), updated_at }
  if (turn === undefined) return { state: "idle", updated_at }
  // The status and the turn are read separately, so an open turn on an inactive thread is not a stop.
  return { ...(finished.get(turn.status) ?? { state: unsettled }), updated_at }
}
export const makeThreadObservation = Effect.gen(function* () {
  const server = yield* AppServer
  const scope = yield* Effect.scope
  const page = (connection: AppServerConnection, thread: ObservedThread["thread"], itemsView: string) =>
    connection.query("thread/turns/list", { threadId: thread.threadId, limit: 1, sortDirection: "desc", itemsView })
  const read = (connection: AppServerConnection, { thread }: ObservedThread) =>
    Effect.gen(function* () {
      const raw = yield* connection.query("thread/read", { threadId: thread.threadId, includeTurns: false })
      const found = (yield* Schema.decodeUnknownEffect(ThreadRead)(raw).pipe(Effect.mapError(invalid))).thread
      if (found.id !== thread.threadId)
        return yield* new ObservationError({ message: "App Server returned another thread" })
      const turns = yield* Schema.decodeUnknownEffect(TurnPage)(yield* page(connection, thread, "notLoaded")).pipe(
        Effect.mapError(invalid)
      )
      return threadActivity(found.status, turns.data[0])
    })
  const once = <A>(
    participant: Participant,
    run: (connection: AppServerConnection, thread: ObservedThread) => Effect.Effect<A, ObservationError>
  ) =>
    !isObservedThread(participant)
      ? Effect.fail(new ObservationError({ message: "Not an observed thread" }))
      : Effect.scoped(
          Effect.acquireRelease(
            server.connect(
              participant.thread.endpoint,
              () => {},
              () => {}
            ),
            (connection) => Effect.sync(connection.close)
          ).pipe(Effect.flatMap((connection) => run(connection, participant)))
        )
  const activity = (participant: Participant) => once(participant, read)
  const follow = (participant: ObservedThread, receive: (event: ObservationEvent) => void) =>
    Effect.gen(function* () {
      const initial = yield* activity(participant)
      // Turns that ended before enrollment are history, not news.
      const history = initial.outcome === undefined ? "" : initial.updated_at
      const working = yield* Ref.make("")
      const report = (current: Activity) =>
        Effect.gen(function* () {
          if (current.updated_at <= history) return
          if ((yield* Ref.getAndSet(working, current.updated_at)) !== current.updated_at)
            yield* Effect.sync(() => receive({ type: "working" }))
          if (current.outcome !== undefined) yield* Effect.sync(() => receive({ type: "waiting", activity: current }))
        })
      const session = Effect.scoped(
        Effect.gen(function* () {
          const signals = yield* Queue.unbounded<"changed" | "closed">()
          const connection = yield* Effect.acquireRelease(
            server.connect(
              participant.thread.endpoint,
              (message) => {
                const event = Schema.decodeUnknownOption(StatusChanged)(message)
                if (Option.isSome(event) && event.value.params.threadId === participant.thread.threadId)
                  Queue.offerUnsafe(signals, "changed")
              },
              () => {
                Queue.offerUnsafe(signals, "closed")
              }
            ),
            (open) => Effect.sync(open.close)
          )
          let signal: "changed" | "closed" = "changed"
          while (signal === "changed") {
            const current = yield* read(connection, participant)
            yield* report(current)
            const next = Queue.take(signals)
            // Codex can announce an idle thread before it records the end of the turn, and announces nothing after that.
            const again = Effect.as(Effect.sleep(recordPause), "changed" as const)
            signal = yield* current.state === unsettled ? Effect.raceFirst(next, again) : next
          }
          return yield* new ObservationError({ message: "App Server connection closed" })
        })
      )
      return yield* Effect.forkIn(session.pipe(Effect.retry(Schedule.spaced(reconnectPause))), scope)
    })
  return {
    enroll: (participant) => Effect.as(activity(participant), participant),
    verify: (participant) => Effect.asVoid(activity(participant)),
    resting: (participant) => Effect.asVoid(activity(participant)),
    activity,
    // A thread outlives its server and its clients.
    ending: () => Effect.succeed(undefined),
    evidence: (participant) =>
      once(participant, (connection, { thread }) =>
        Effect.map(page(connection, thread, "summary"), (turns) => JSON.stringify(turns).slice(0, maximumEvidence))
      ),
    watch: (participant, receive) =>
      !isObservedThread(participant)
        ? Effect.fail(new ObservationError({ message: "Not an observed thread" }))
        : Effect.map(follow(participant, receive), (fiber) => () => {
            fiber.interruptUnsafe()
          }),
    access: Effect.succeed("not-probed")
  } satisfies ObservationApi
})
