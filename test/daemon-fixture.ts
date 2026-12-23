import { Effect, Queue, Stream } from "effect"
import { DaemonError, TurnId } from "../src/codex-daemon.js"
import type { CodexDaemon, ThreadSnapshot } from "../src/codex-daemon.js"
import type { DaemonThread } from "../src/model.js"

export type TurnStatus = ThreadSnapshot["turn"]["status"]
export const idle: ThreadSnapshot["status"] = { type: "idle" }
export const active: ThreadSnapshot["status"] = { type: "active", activeFlags: [] }
export function turn(
  id: string,
  status: TurnStatus,
  completedAt: number | null = 1,
  startedAt: number | null = 1
): ThreadSnapshot["turn"] {
  return {
    id: TurnId.make(id),
    status,
    startedAt,
    completedAt: status === "inProgress" ? null : completedAt,
    error: null
  }
}
const lost = new DaemonError({ reason: "Lost", message: "fixture connection lost" })

export function daemonFixture() {
  const threads = new Map<string, ThreadSnapshot>()
  const connections = new Set<{ readonly threadId: string; readonly drop: () => void; readonly hint: () => void }>()
  const network = { reachable: true, answering: true }
  const open = Effect.fnUntraced(function* ({ threadId }: DaemonThread) {
    if (!network.reachable) return yield* Effect.fail(lost)
    const hints = yield* Queue.unbounded<void, DaemonError>()
    const state = { lost: false }
    yield* Effect.acquireRelease(
      Effect.sync(() => {
        const connection = {
          threadId,
          drop: () => {
            state.lost = true
            Effect.runSync(Queue.fail(hints, lost))
          },
          hint: () => {
            Queue.offerUnsafe(hints, undefined)
          }
        }
        connections.add(connection)
        return connection
      }),
      (connection) => Effect.sync(() => connections.delete(connection))
    )
    const snapshot = Effect.suspend(() => {
      const current = threads.get(threadId)
      if (state.lost) return Effect.fail(lost)
      if (!network.answering) return Effect.never
      return current === undefined
        ? Effect.fail(new DaemonError({ reason: "Refused", message: `no rollout found for thread id ${threadId}` }))
        : Effect.succeed(current)
    })
    return {
      hints: Stream.fromQueue(hints),
      snapshot,
      transcript: Effect.map(snapshot, (current) => `${current.status.type} ${current.turn.id} ${current.turn.status}`)
    }
  })
  const hint = (threadId: string) =>
    Effect.sync(() => {
      for (const connection of connections) if (connection.threadId === threadId) connection.hint()
    })
  const store = (threadId: string, status: ThreadSnapshot["status"], latest: ThreadSnapshot["turn"]) =>
    Effect.sync(() => {
      threads.set(threadId, { status, turn: latest })
    })
  return {
    threads,
    codex: { open } satisfies CodexDaemon["Service"],
    connections,
    network,
    store,
    hint,
    publish: (threadId: string, status: ThreadSnapshot["status"], latest: ThreadSnapshot["turn"]) =>
      Effect.andThen(store(threadId, status, latest), hint(threadId)),
    drop: Effect.sync(() => {
      for (const connection of connections) connection.drop()
    })
  }
}
