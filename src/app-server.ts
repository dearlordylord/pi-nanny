import { lstatSync, statSync } from "node:fs"
import { Context, Effect, Layer, Option, Schema } from "effect"
import { ObservationError } from "./observation.js"
// Only calls that neither join a conversation nor change it.
export type ThreadQuery = "initialize" | "thread/read" | "thread/turns/list"
export interface AppServerConnection {
  readonly query: (method: ThreadQuery, params: object) => Effect.Effect<unknown, ObservationError>
  readonly close: () => void
}
export class AppServer extends Context.Service<
  AppServer,
  {
    readonly connect: (
      endpoint: string,
      receive: (notification: unknown) => void,
      closed: () => void
    ) => Effect.Effect<AppServerConnection, ObservationError>
  }
>()("nanny/AppServer") {}
const Reply = Schema.Struct({
  id: Schema.Number,
  method: Schema.optional(Schema.Undefined),
  result: Schema.optional(Schema.Unknown),
  error: Schema.optional(Schema.Unknown)
})
const Notification = Schema.Struct({ id: Schema.optional(Schema.Undefined), method: Schema.String })
const queryTimeout = "10 seconds"
const fail = (message: string, cause?: unknown) => Effect.fail(new ObservationError({ message, cause }))
// Codex publishes its endpoint as a link into a private directory, so both the link and its target must be ours.
export function ownSocket(endpoint: string) {
  return Effect.try({
    try: () => ({ link: lstatSync(endpoint), target: statSync(endpoint) }),
    catch: (cause) => new ObservationError({ message: `No Codex App Server socket at ${endpoint}`, cause })
  }).pipe(
    Effect.flatMap(({ link, target }) =>
      target.isSocket() && [link, target].every((entry) => entry.uid === process.getuid?.())
        ? Effect.void
        : fail(`${endpoint} is not a socket owned by this user`)
    )
  )
}
function openSocket(endpoint: string) {
  return Effect.callback<WebSocket, ObservationError>((resume) => {
    const socket = new WebSocket(`ws+unix://${endpoint}:/rpc`)
    socket.addEventListener("open", () => resume(Effect.succeed(socket)), { once: true })
    socket.addEventListener("error", () => resume(fail(`Cannot connect to ${endpoint}`)), { once: true })
    return Effect.sync(() => {
      socket.close()
    })
  }).pipe(Effect.timeoutOrElse({ duration: queryTimeout, orElse: () => fail(`Timed out connecting to ${endpoint}`) }))
}
export const AppServerLive = Layer.succeed(AppServer, {
  connect: (endpoint, receive, closed) =>
    Effect.gen(function* () {
      if (process.versions["bun"] === undefined)
        return yield* fail("Thread observation needs the packaged nanny executable")
      yield* ownSocket(endpoint)
      const socket = yield* openSocket(endpoint)
      const pending = new Map<number, (reply: typeof Reply.Type) => void>()
      let serial = 0
      socket.addEventListener("message", (event) => {
        const message = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown))(event.data)
        if (Option.isNone(message)) return
        const reply = Schema.decodeUnknownOption(Reply)(message.value)
        if (Option.isSome(reply)) pending.get(reply.value.id)?.(reply.value)
        // Server requests, such as approvals, carry an ID and belong to the conversation's own client.
        else if (Option.isSome(Schema.decodeUnknownOption(Notification)(message.value))) receive(message.value)
      })
      socket.addEventListener(
        "close",
        () => {
          for (const [id, answer] of pending) answer({ id, error: "Connection closed" })
          closed()
        },
        { once: true }
      )
      const query = (method: ThreadQuery, params: object) =>
        Effect.callback<unknown, ObservationError>((resume) => {
          const id = ++serial
          pending.set(id, (reply) =>
            resume(reply.error === undefined ? Effect.succeed(reply.result) : fail(`${method} failed`, reply.error))
          )
          socket.send(JSON.stringify({ id, method, params }))
          return Effect.sync(() => {
            pending.delete(id)
          })
        }).pipe(Effect.timeoutOrElse({ duration: queryTimeout, orElse: () => fail(`${method} timed out`) }))
      yield* query("initialize", { clientInfo: { name: "robonanny_observer", version: "0.0.0" } }).pipe(
        Effect.tapError(() => Effect.sync(() => socket.close()))
      )
      socket.send(JSON.stringify({ method: "initialized" }))
      return { query, close: () => socket.close() }
    })
})
