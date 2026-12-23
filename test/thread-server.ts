import { Effect, Layer } from "effect"
import { AppServer } from "../src/app-server.js"
import type { ThreadQuery } from "../src/app-server.js"
import type { ObservedThread, RegisteredInstance } from "../src/model.js"
import { ObservationError } from "../src/observation.js"
export interface FakeThread {
  status: { type: string; activeFlags?: readonly string[] }
  turns: { id: string; status: string; startedAt: number | null }[]
}
export const endpoint = "/private/owner/codex.sock"
export const observedThread = (threadId: string): ObservedThread => ({
  id: `codex-thread-${threadId}`,
  kind: "codex",
  thread: { endpoint, threadId }
})
export const reviewer: RegisteredInstance = {
  id: "reviewer",
  kind: "claude",
  stopSource: "terminal",
  address: { server: "local", sessionId: "session:one", blockId: "block:reviewer" },
  identity: { _tag: "Native", pid: 1, start: "start", executable: "/claude", tty: "tty1" }
}
export function threadServer() {
  const threads = new Map<string, FakeThread>()
  const connections = new Set<{ receive: (event: unknown) => void; closed: () => void }>()
  const queries: { method: ThreadQuery; threadId: string }[] = []
  const control = { up: true }
  const layer = Layer.succeed(AppServer, {
    connect: (_endpoint, receive, closed) =>
      Effect.suspend(() => {
        if (!control.up) return Effect.fail(new ObservationError({ message: "Endpoint is down" }))
        const connection = { receive, closed }
        connections.add(connection)
        return Effect.succeed({
          close: () => void connections.delete(connection),
          query: (method: ThreadQuery, params: object) =>
            Effect.suspend(() => {
              const threadId = "threadId" in params ? String(params.threadId) : ""
              queries.push({ method, threadId })
              const thread = threads.get(threadId)
              if (!connections.has(connection) || thread === undefined)
                return Effect.fail(new ObservationError({ message: "Unavailable" }))
              return Effect.succeed(
                method === "thread/read"
                  ? { thread: { id: threadId, status: thread.status } }
                  : { data: thread.turns.slice(thread.turns.length - 1) }
              )
            })
        })
      })
  })
  const settle = Effect.sleep("20 millis")
  // Broadcasts to every connection, as the App Server does.
  const changed = (threadId: string) =>
    Effect.andThen(
      Effect.sync(() => {
        for (const { receive } of connections) receive({ method: "thread/status/changed", params: { threadId } })
      }),
      settle
    )
  const begin = (threadId: string, id: number) => {
    threads.set(threadId, {
      status: { type: "active" },
      turns: [...(threads.get(threadId)?.turns ?? []), { id: `turn-${id}`, status: "inProgress", startedAt: id }]
    })
    return changed(threadId)
  }
  const end = (threadId: string, status: string) => {
    const thread = threads.get(threadId)
    const last = thread?.turns[thread.turns.length - 1]
    if (thread !== undefined && last !== undefined) last.status = status
    threads.set(threadId, { status: { type: "idle" }, turns: thread?.turns ?? [] })
    return changed(threadId)
  }
  const down = Effect.sync(() => {
    control.up = false
    for (const connection of connections) {
      connections.delete(connection)
      connection.closed()
    }
  })
  const up = Effect.sync(() => {
    control.up = true
  })
  return { control, layer, threads, connections, queries, begin, end, changed, down, up }
}
