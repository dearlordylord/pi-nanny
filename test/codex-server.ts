import { mkdtempSync, rmSync } from "node:fs"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Effect, Schema } from "effect"
import { WebSocketServer } from "ws"
import type { WebSocket } from "ws"
import type { DaemonThread } from "../src/model.js"

export const threadId = "01a2a3b9-0000-7273-8aeb-000000000001"
const Message = Schema.fromJsonString(
  Schema.Struct({
    id: Schema.optional(Schema.Number),
    method: Schema.String,
    params: Schema.optional(Schema.Record(Schema.String, Schema.Unknown))
  })
)
type Message = typeof Message.Type
export type Answer = (message: Message, client: WebSocket) => unknown
export const refusal = (code: number, message: string) => ({ error: { code, message } })
export const turn = { id: "t1", items: [], status: "completed", completedAt: 7, startedAt: 6, error: null }
export const serveDaemon = (overrides: Readonly<Record<string, Answer>> = {}) =>
  Effect.gen(function* () {
    const received: Message[] = []
    const silent = new Set<WebSocket>()
    const worker = { active: false }
    const answers: Readonly<Record<string, Answer>> = {
      initialize: () => ({ result: { userAgent: "fixture" } }),
      "thread/turns/list": () => ({
        result: { data: [worker.active ? { ...turn, status: "inProgress", completedAt: null } : turn] }
      }),
      "thread/read": () => ({
        result: { thread: { status: worker.active ? { type: "active", activeFlags: [] } : { type: "idle" } } }
      }),
      "thread/items/list": () => ({ result: { data: [] } }),
      ...overrides
    }
    const directory = yield* Effect.acquireRelease(
      Effect.sync(() => mkdtempSync(join(tmpdir(), "nanny-"))),
      (path) => Effect.sync(() => rmSync(path, { recursive: true, force: true }))
    )
    const socketPath = join(directory, "s")
    const http = createServer()
    const sockets = new WebSocketServer({ server: http })
    sockets.on("connection", (client) => {
      client.addEventListener("message", ({ data }) => {
        const message = Effect.runSync(Schema.decodeUnknownEffect(Message)(data))
        received.push(message)
        const reply = silent.has(client) ? undefined : answers[message.method]?.(message, client)
        if (reply !== undefined) client.send(JSON.stringify({ id: message.id, ...Object(reply) }))
      })
    })
    yield* Effect.acquireRelease(
      Effect.callback<void>((resume) => {
        http.listen(socketPath, () => resume(Effect.void))
      }),
      () =>
        Effect.sync(() => {
          for (const client of sockets.clients) client.terminate()
          http.close()
        })
    )
    return {
      received,
      worker,
      clients: sockets.clients,
      silenceCurrentClients: () => {
        for (const client of sockets.clients) silent.add(client)
      },
      say: (message: unknown) => {
        for (const client of sockets.clients)
          client.send(typeof message === "string" ? message : JSON.stringify(message))
      },
      thread: { id: "worker", kind: "codex", daemon: { socketPath }, threadId } satisfies DaemonThread
    }
  })
export const statusChanged = (thread: string) => ({
  method: "thread/status/changed",
  params: { threadId: thread, status: { type: "idle" } }
})
