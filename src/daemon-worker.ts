import { Effect, Ref, Schedule, ScopedRef, Stream } from "effect"
import { CodexDaemon, DaemonError } from "./codex-daemon.js"
import type { ThreadConnection, ThreadSnapshot, TurnId } from "./codex-daemon.js"
import type { DaemonThread, Outcome } from "./model.js"
import { clientTimeout } from "./transport.js"

const replyMargin = 1000
const answerTimeout = clientTimeout - replyMargin
const retryInterval = "100 millis"
const reconnect = Schedule.min([Schedule.exponential("200 millis"), Schedule.spaced("5 seconds")]).pipe(
  Schedule.upTo({ duration: "10 minutes" })
)
const recheckStep = 250
const recheckMaximum = 5000
const recheckLimit = 4

type Rest =
  | { readonly _tag: "Working" }
  | { readonly _tag: "Settled"; readonly turnId: TurnId; readonly outcome: Outcome }
  | { readonly _tag: "Unrecorded"; readonly turnId: TurnId }
function rest({ status, turn }: ThreadSnapshot): Rest {
  if (status.type === "active") return { _tag: "Working" }
  // Codex relabels any unfinished turn of an inactive thread as interrupted; only a recorded end has a completion time.
  if (turn.status === "inProgress" || (turn.status === "interrupted" && turn.completedAt === null))
    return { _tag: "Unrecorded", turnId: turn.id }
  return { _tag: "Settled", turnId: turn.id, outcome: turn.status }
}

interface Report {
  readonly working: Effect.Effect<void>
  readonly settled: (outcome: Outcome) => Effect.Effect<void>
}
export interface ThreadWatch {
  readonly verify: Effect.Effect<void, DaemonError>
  readonly transcript: Effect.Effect<string, DaemonError>
  readonly follow: (report: Report) => Effect.Effect<never, DaemonError>
}

const lost = new DaemonError({ reason: "Lost", message: "The Codex daemon did not answer in time" })
const refuse = (message: string) => Effect.fail(new DaemonError({ reason: "Refused", message }))

export const openThread = Effect.fnUntraced(function* (thread: DaemonThread) {
  const daemon = yield* CodexDaemon
  const settled = yield* Ref.make<TurnId | undefined>(undefined)
  const connect = (accept: (snapshot: ThreadSnapshot) => Effect.Effect<void, DaemonError>) =>
    daemon.open(thread).pipe(
      Effect.tap((opened) => Effect.flatMap(opened.snapshot, accept)),
      Effect.timeoutOrElse({ duration: answerTimeout, orElse: () => Effect.fail(lost) }),
      Effect.interruptible
    )
  const connection = yield* ScopedRef.fromAcquire(
    connect((snapshot) => {
      if (snapshot.status.type === "notLoaded") return refuse("The thread is not loaded in this Codex daemon")
      const now = rest(snapshot)
      return now._tag === "Settled" ? Ref.set(settled, now.turnId) : Effect.void
    })
  )
  const read = <A>(ask: (current: ThreadConnection) => Effect.Effect<A, DaemonError>) =>
    ScopedRef.get(connection).pipe(
      Effect.flatMap(ask),
      Effect.retry({ while: (error) => error.reason === "Lost", schedule: Schedule.spaced(retryInterval) }),
      Effect.timeoutOrElse({ duration: answerTimeout, orElse: () => Effect.fail(lost) })
    )
  const reconcile = Effect.fnUntraced(function* (current: ThreadConnection, report: Report) {
    for (let rechecks = 0; ; rechecks += 1) {
      const snapshot = yield* current.snapshot
      const now = rest(snapshot)
      if (now._tag === "Working") return yield* report.working
      if (now.turnId === (yield* Ref.get(settled))) return
      // Under systemError the agent may still be running, so only a recorded end counts.
      if (now._tag === "Settled" || (snapshot.status.type !== "systemError" && rechecks >= recheckLimit)) {
        yield* report.working
        yield* Ref.set(settled, now.turnId)
        return yield* report.settled(now._tag === "Settled" ? now.outcome : "interrupted")
      }
      yield* Effect.sleep(Math.min(recheckStep * (rechecks + 1), recheckMaximum))
    }
  })
  return {
    verify: Effect.gen(function* () {
      const now = rest(yield* read((current) => current.snapshot))
      if (now._tag === "Working" || now.turnId !== (yield* Ref.get(settled)))
        return yield* refuse("The worker has resumed")
    }),
    transcript: read((current) => current.transcript),
    follow: (report) =>
      ScopedRef.get(connection).pipe(
        Effect.flatMap((current) =>
          current.hints.pipe(
            Stream.prepend([undefined]),
            Stream.runForEach(() => reconcile(current, report))
          )
        ),
        Effect.catch(() =>
          ScopedRef.set(
            connection,
            connect(() => Effect.void)
          ).pipe(Effect.delay(retryInterval), Effect.retry(reconnect))
        ),
        Effect.forever
      )
  } satisfies ThreadWatch
})
