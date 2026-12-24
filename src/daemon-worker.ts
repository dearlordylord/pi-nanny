import { randomUUID } from "node:crypto"
import { Effect, Ref, Result, Schedule, ScopedRef, Stream } from "effect"
import { CodexDaemon, DaemonError } from "./codex-daemon.js"
import type { ThreadConnection, ThreadSnapshot, TurnId } from "./codex-daemon.js"
import type { DaemonThread, Outcome } from "./model.js"
import { clientTimeout } from "./transport.js"

const replyMargin = 1000
const answerTimeout = clientTimeout - replyMargin
const retryInterval = "100 millis"
// However long a daemon stays away, its threads can come back.
const reconnect = Schedule.min([Schedule.exponential("200 millis"), Schedule.spaced("5 seconds")])
const recheckStep = 250
const recheckMaximum = 5000
const recheckLimit = 4
const pollMaximum = 2000
const poll = Schedule.min([Schedule.exponential("100 millis"), Schedule.spaced(pollMaximum)])
const sendLimit = 3
const refusalLimit = 12
const refusalInterval = "5 seconds"

type Rest =
  | { readonly _tag: "Working" }
  | { readonly _tag: "Settled"; readonly outcome: Outcome }
  | { readonly _tag: "Unrecorded" }
type Turn = ThreadSnapshot["turn"]
type FinishedTurn = Turn & { readonly status: Exclude<Turn["status"], "inProgress"> }
function isOver(turn: Turn): turn is FinishedTurn {
  // Codex relabels any unfinished turn of an inactive thread as interrupted; only a recorded end has a completion time.
  return turn.status !== "inProgress" && (turn.status !== "interrupted" || turn.completedAt !== null)
}
function rest({ status, turn }: ThreadSnapshot): Rest {
  if (status.type === "active") return { _tag: "Working" }
  return isOver(turn) ? { _tag: "Settled", outcome: turn.status } : { _tag: "Unrecorded" }
}

interface Latest {
  readonly turn: Turn
  readonly settled: boolean
}
// Editing an earlier prompt removes the newest turns, so an older turn can become the latest one again.
// The IDs do not show the order, because some turns have random ones.
function isNews(turn: Turn, known: Latest | undefined): boolean {
  if (known === undefined) return true
  if (turn.id === known.turn.id) return !known.settled
  return turn.startedAt === null || known.turn.startedAt === null || turn.startedAt >= known.turn.startedAt
}

interface Report {
  readonly working: Effect.Effect<void>
  readonly settled: (outcome: Outcome) => Effect.Effect<void>
}
export interface ThreadWatch {
  readonly status: Effect.Effect<ThreadSnapshot["status"], DaemonError>
  readonly snapshot: Effect.Effect<ThreadSnapshot, DaemonError>
  readonly verify: Effect.Effect<void, DaemonError>
  readonly transcript: Effect.Effect<string, DaemonError>
  readonly deliver: <E>(text: string, prepare: Effect.Effect<void, E>) => Effect.Effect<void, DaemonError | E>
  readonly follow: (report: Report) => Effect.Effect<never, DaemonError>
}

const lost = new DaemonError({ reason: "Lost", message: "The Codex daemon did not answer in time" })
const refuse = (message: string) => Effect.fail(new DaemonError({ reason: "Refused", message }))
const isLost = (error: DaemonError) => error.reason === "Lost"

export const openThread = Effect.fnUntraced(function* (thread: DaemonThread) {
  const daemon = yield* CodexDaemon
  const known = yield* Ref.make<Latest | undefined>(undefined)
  const connect = (accept: (snapshot: ThreadSnapshot) => Effect.Effect<void, DaemonError>) =>
    daemon.open(thread).pipe(
      Effect.tap((opened) => Effect.flatMap(opened.snapshot, accept)),
      Effect.timeoutOrElse({ duration: answerTimeout, orElse: () => Effect.fail(lost) }),
      Effect.interruptible
    )
  const connection = yield* ScopedRef.fromAcquire(
    connect((snapshot) => {
      if (snapshot.status.type === "notLoaded") return refuse("The thread is not loaded in this Codex daemon")
      return Ref.set(known, { turn: snapshot.turn, settled: isOver(snapshot.turn) })
    })
  )
  const persist = <A>(ask: (current: ThreadConnection) => Effect.Effect<A, DaemonError>) =>
    ScopedRef.get(connection).pipe(
      Effect.flatMap(ask),
      Effect.retry({ while: isLost, schedule: Schedule.spaced(retryInterval) })
    )
  const read = <A>(ask: (current: ThreadConnection) => Effect.Effect<A, DaemonError>) =>
    persist(ask).pipe(Effect.timeoutOrElse({ duration: answerTimeout, orElse: () => Effect.fail(lost) }))
  const reconcile = Effect.fnUntraced(function* (current: ThreadConnection, report: Report) {
    for (let rechecks = 0; ; rechecks += 1) {
      const snapshot = yield* current.snapshot
      const now = rest(snapshot)
      if (now._tag === "Working") return yield* report.working
      if (!isNews(snapshot.turn, yield* Ref.get(known))) return
      // Under systemError the agent may still be running, so only a recorded end counts.
      if (now._tag === "Settled" || (snapshot.status.type !== "systemError" && rechecks >= recheckLimit)) {
        yield* report.working
        yield* Ref.set(known, { turn: snapshot.turn, settled: true })
        return yield* report.settled(now._tag === "Settled" ? now.outcome : "interrupted")
      }
      yield* Effect.sleep(Math.min(recheckStep * (rechecks + 1), recheckMaximum))
    }
  })
  const free = persist((current) => current.status).pipe(
    // A daemon restart unloads its threads until a client resumes them.
    Effect.repeat({ until: ({ type }) => type !== "active" && type !== "notLoaded", schedule: poll })
  )
  const look = (marker: string, sent: TurnId | undefined) =>
    persist((current) =>
      Effect.gen(function* () {
        // Read in this order, a marker that is missing from a turn that was already over stays missing.
        const { type } = yield* current.status
        const turns = (yield* current.recentTurns).filter(({ id }) => sent === undefined || id === sent)
        for (const { id } of turns) if (yield* current.turnHolds(id, marker)) return "Arrived"
        if (sent !== undefined && turns.length === 0) return "Removed"
        if (sent !== undefined && turns.every(isOver)) return "Dropped"
        return type === "active" ? "Pending" : "Unrecorded"
      })
    )
  const arrives = Effect.fnUntraced(function* (marker: string, sent: TurnId | undefined) {
    for (let looks = 1, misses = 0; ; looks += 1) {
      const seen = yield* look(marker, sent)
      if (seen === "Arrived") return true
      misses = seen === "Pending" ? 0 : misses + 1
      if (misses > (seen === "Dropped" ? 1 : recheckLimit))
        return seen === "Removed" ? yield* refuse("The turn that took the notice was removed") : false
      yield* Effect.sleep(Math.min(recheckStep * looks, pollMaximum))
    }
  })
  return {
    deliver: Effect.fnUntraced(function* (text, prepare) {
      const marker = randomUUID()
      for (let sends = 0, refusals = 0; sends < sendLimit;) {
        yield* free
        yield* prepare
        const sent = yield* Effect.result(
          Effect.flatMap(ScopedRef.get(connection), (current) => current.startTurn(text, marker))
        )
        if (yield* arrives(marker, Result.isSuccess(sent) ? sent.success : undefined)) return
        if (Result.isSuccess(sent) || isLost(sent.failure)) {
          sends += 1
          continue
        }
        // Codex also refuses for a while, for example when it drains before a restart.
        refusals += 1
        if (refusals === refusalLimit) return yield* Effect.fail(sent.failure)
        yield* Effect.sleep(refusalInterval)
      }
      return yield* refuse(`Codex took the notice ${sendLimit} times, but it never reached the conversation`)
    }),
    verify: Effect.gen(function* () {
      const snapshot = yield* read((current) => current.snapshot)
      const last = yield* Ref.get(known)
      if (rest(snapshot)._tag === "Working" || last?.settled !== true || snapshot.turn.id !== last.turn.id)
        return yield* refuse("The worker has resumed")
    }),
    status: read((current) => current.status),
    snapshot: read((current) => current.snapshot),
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
