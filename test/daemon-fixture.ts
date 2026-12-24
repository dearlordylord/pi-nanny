import { Effect, Queue, Stream } from "effect"
import { DaemonError, TurnId } from "../src/codex-daemon.js"
import type { CodexDaemon, ThreadConnection, ThreadSnapshot } from "../src/codex-daemon.js"
import type { DaemonThread } from "../src/model.js"

const recentTurnLimit = 5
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
interface Message {
  readonly turnId: string
  readonly marker: string
  readonly text: string
}
interface Conversation {
  readonly turns: readonly ThreadSnapshot["turn"][]
  readonly messages: readonly Message[]
  readonly pending: readonly Message[]
}
const lost = new DaemonError({ reason: "Lost", message: "fixture connection lost" })

export function daemonFixture() {
  const threads = new Map<string, ThreadSnapshot>()
  const connections = new Set<{ readonly threadId: string; readonly drop: () => void; readonly hint: () => void }>()
  const conversations = new Map<string, Conversation>()
  const network = { reachable: true, answering: true, cut: new Set<string>() }
  const intake = { before: Effect.void, blocked: false, refusals: 0, losesReply: false }
  const starts: { readonly threadId: string; readonly text: string }[] = []
  const open = Effect.fnUntraced(function* ({ threadId }: DaemonThread) {
    if (!network.reachable || network.cut.has(threadId)) return yield* Effect.fail(lost)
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
    const conversation = Effect.map(snapshot, () => conversationOf(threadId))
    return {
      hints: Stream.fromQueue(hints),
      snapshot,
      status: Effect.map(snapshot, ({ status }) => status),
      recentTurns: Effect.map(conversation, ({ turns }) => turns.slice(0, recentTurnLimit)),
      turnHolds: (turnId, marker) =>
        Effect.map(conversation, ({ messages }) =>
          messages.some((message) => message.turnId === turnId && message.marker === marker)
        ),
      startTurn: (text, marker) =>
        Effect.gen(function* () {
          yield* intake.before
          if (intake.refusals > 0) {
            intake.refusals -= 1
            return yield* Effect.fail(new DaemonError({ reason: "Refused", message: "Server is draining" }))
          }
          const id = yield* take(threadId, text, marker, yield* snapshot)
          if (intake.losesReply) {
            intake.losesReply = false
            yield* drop
          }
          return yield* state.lost ? Effect.fail(lost) : Effect.succeed(id)
        }),
      transcript: Effect.map(snapshot, (current) => `${current.status.type} ${current.turn.id} ${current.turn.status}`)
    } satisfies ThreadConnection
  })
  const hint = (threadId: string) =>
    Effect.sync(() => {
      for (const connection of connections) if (connection.threadId === threadId) connection.hint()
    })
  const store = (threadId: string, status: ThreadSnapshot["status"], latest: ThreadSnapshot["turn"]) =>
    Effect.sync(() => {
      threads.set(threadId, { status, turn: latest })
      const conversation = conversationOf(threadId)
      const older = conversation.turns.filter(({ id }) => id !== latest.id)
      conversations.set(threadId, { ...conversation, turns: [latest, ...older] })
    })
  const conversationOf = (threadId: string): Conversation =>
    conversations.get(threadId) ?? { turns: [], messages: [], pending: [] }
  const take = Effect.fnUntraced(function* (threadId: string, text: string, marker: string, now: ThreadSnapshot) {
    starts.push({ threadId, text })
    const joins = now.status.type === "active"
    const { id } = joins ? now.turn : turn(`n${starts.length}`, "inProgress")
    if (!joins) yield* store(threadId, active, turn(id, "inProgress"))
    const { messages, pending, turns } = conversationOf(threadId)
    const taken = intake.blocked ? [] : [{ turnId: id, marker, text }]
    conversations.set(
      threadId,
      joins
        ? { turns, messages, pending: [...pending, ...taken] }
        : { turns, messages: [...messages, ...taken], pending }
    )
    return id
  })
  const drop = Effect.sync(() => {
    for (const connection of connections) connection.drop()
  })
  return {
    intake,
    starts,
    texts: (threadId: string) => conversationOf(threadId).messages.map(({ text }) => text),
    /** Ends the running turn. Codex drops the text that waits for an interrupted one. */
    end: (threadId: string, status: "completed" | "interrupted") =>
      Effect.suspend(() => {
        const { messages, pending, turns } = conversationOf(threadId)
        const added = status === "completed" ? pending : []
        conversations.set(threadId, { turns, messages: [...messages, ...added], pending: [] })
        return store(threadId, idle, turn(turns[0]?.id ?? "none", status))
      }),
    removeNewestTurn: (threadId: string) =>
      Effect.suspend(() => {
        const { messages, pending, turns } = conversationOf(threadId)
        const [removed, latest = turn("none", "completed"), ...older] = turns
        const kept = messages.filter(({ turnId }) => turnId !== removed?.id)
        conversations.set(threadId, { turns: older, messages: kept, pending })
        return store(threadId, idle, latest)
      }),
    threads,
    codex: { open } satisfies CodexDaemon["Service"],
    connections,
    network,
    store,
    hint,
    publish: (threadId: string, status: ThreadSnapshot["status"], latest: ThreadSnapshot["turn"]) =>
      Effect.andThen(store(threadId, status, latest), hint(threadId)),
    drop
  }
}
