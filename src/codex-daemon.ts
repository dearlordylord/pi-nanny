import { spawn } from "node:child_process"
import { mkdtempSync, rmSync } from "node:fs"
import { createConnection, createServer } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Readable, Writable } from "node:stream"
import { stripVTControlCharacters } from "node:util"
import { Context, Data, Deferred, Effect, HashMap, Layer, Option, Queue, Ref, Schema, Stream } from "effect"
import type { Scope } from "effect"
import { Socket } from "effect/socket"
import WebSocket from "ws"
import type { DaemonEndpoint, DaemonThread } from "./model.js"

export class DaemonError extends Data.TaggedError("DaemonError")<{
  readonly reason: "Lost" | "Refused" | "Unsupported"
  readonly message: string
}> {}

const Status = Schema.Union([
  Schema.Struct({ type: Schema.Literals(["notLoaded", "idle", "systemError"]) }),
  Schema.Struct({ type: Schema.Literal("active"), activeFlags: Schema.Array(Schema.String) })
])
const Thread = Schema.Struct({ thread: Schema.Struct({ status: Status }) })
export const TurnId = Schema.String.pipe(Schema.brand("TurnId"))
export type TurnId = typeof TurnId.Type
const Turn = Schema.Struct({
  id: TurnId,
  status: Schema.Literals(["inProgress", "completed", "failed", "interrupted"]),
  startedAt: Schema.NullOr(Schema.Number),
  completedAt: Schema.NullOr(Schema.Number),
  error: Schema.NullOr(Schema.Struct({ message: Schema.String }))
})
const Turns = Schema.Struct({ data: Schema.Array(Turn) })
const Item = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("commandExecution"),
    command: Schema.String,
    status: Schema.String,
    exitCode: Schema.NullOr(Schema.Number),
    aggregatedOutput: Schema.NullOr(Schema.String)
  }),
  Schema.Struct({
    type: Schema.Literal("userMessage"),
    content: Schema.Array(Schema.Struct({ type: Schema.String, text: Schema.optional(Schema.String) }))
  }),
  Schema.Struct({ type: Schema.Literals(["agentMessage", "plan"]), text: Schema.String }),
  Schema.Struct({ type: Schema.String })
])
const Items = Schema.Struct({ data: Schema.Array(Schema.Struct({ item: Item })) })
const TurnItems = Schema.Struct({ data: Schema.Array(Schema.Struct({ items: Schema.Array(Item) })) })
const Marker = Schema.Struct({ clientId: Schema.optional(Schema.NullOr(Schema.String)) })
const MarkerPage = Schema.Struct({
  data: Schema.Array(Schema.Struct({ item: Marker })),
  nextCursor: Schema.optional(Schema.NullOr(Schema.String))
})
const MarkedTurns = Schema.Struct({ data: Schema.Array(Schema.Struct({ id: TurnId, items: Schema.Array(Marker) })) })
const Started = Schema.Struct({ turn: Schema.Struct({ id: TurnId }) })
const Frame = Schema.fromJsonString(
  Schema.Union([
    Schema.Struct({ id: Schema.Number, result: Schema.Unknown }),
    Schema.Struct({ id: Schema.Number, error: Schema.Struct({ code: Schema.Number, message: Schema.String }) }),
    Schema.Struct({
      method: Schema.Literal("thread/status/changed"),
      params: Schema.Struct({ threadId: Schema.String })
    })
  ])
)

export interface ThreadSnapshot {
  readonly status: typeof Status.Type
  readonly turn: typeof Turn.Type
}
export interface ThreadConnection {
  readonly hints: Stream.Stream<void, DaemonError>
  readonly status: Effect.Effect<ThreadSnapshot["status"], DaemonError>
  readonly snapshot: Effect.Effect<ThreadSnapshot, DaemonError>
  readonly recentTurns: Effect.Effect<readonly ThreadSnapshot["turn"][], DaemonError>
  /** Codex answers before the text reaches the conversation. On a busy thread the text joins the running turn. */
  readonly startTurn: (text: string, marker: string) => Effect.Effect<TurnId, DaemonError>
  readonly turnHolds: (turnId: TurnId, marker: string) => Effect.Effect<boolean, DaemonError>
  readonly transcript: Effect.Effect<string, DaemonError>
}
export class CodexDaemon extends Context.Service<
  CodexDaemon,
  { readonly open: (thread: DaemonThread) => Effect.Effect<ThreadConnection, DaemonError, Scope.Scope> }
>()("nanny/CodexDaemon") {}

const requestTimeout = "5 seconds"
const probeInterval = "15 seconds"
const methodNotFound = -32601
const itemLimit = 50
const recentTurnLimit = 5
const itemCharacters = 4000
const transcriptCharacters = 32000

// The compiled executable runs under Bun, whose WebSocket takes the path of a socket but no stream.
const plainPath = /^[^\s:?#%]+$/u
const reach = ({ containerId, socketPath }: DaemonEndpoint) =>
  containerId === undefined && plainPath.test(socketPath)
    ? Effect.succeed(socketPath)
    : bridge(() => (containerId === undefined ? localStream(socketPath) : proxy(containerId, socketPath)))
const dial = (path: string) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const socket = new WebSocket(`ws+unix://${path}:/rpc`, { perMessageDeflate: false })
      socket.on("error", () => {})
      return socket
    }),
    (socket) => Effect.sync(() => socket.terminate())
  )
interface Peer {
  readonly input: Writable
  readonly output: Readable
  readonly close: () => void
}
function localStream(socketPath: string): Peer {
  const stream = createConnection(socketPath)
  return { input: stream, output: stream, close: () => stream.destroy() }
}
function proxy(containerId: string, socketPath: string): Peer {
  const child = spawn("docker", ["exec", "-i", containerId, "codex", "app-server", "proxy", "--sock", socketPath], {
    stdio: ["pipe", "pipe", "ignore"]
  })
  child.on("error", () => child.stdout.destroy())
  return { input: child.stdin, output: child.stdout, close: () => child.kill() }
}
// A private socket in front of a daemon that no path leads to.
const bridge = (connect: () => Peer) =>
  Effect.acquireRelease(
    Effect.callback<{ readonly path: string; readonly close: () => void }, DaemonError>((resume) => {
      const directory = mkdtempSync(join(tmpdir(), "nanny-"))
      const path = join(directory, "s")
      const peers: Peer[] = []
      const server = createServer((near) => {
        const peer = connect()
        peers.push(peer)
        const end = () => {
          near.destroy()
          peer.close()
        }
        for (const stream of [near, peer.input, peer.output]) stream.on("error", end).on("close", end)
        near.pipe(peer.input)
        peer.output.pipe(near)
      })
      const close = () => {
        server.close()
        for (const peer of peers) peer.close()
        rmSync(directory, { recursive: true, force: true })
      }
      server.once("error", ({ message }) => {
        close()
        resume(Effect.fail(new DaemonError({ reason: "Lost", message })))
      })
      server.listen(path, () => resume(Effect.succeed({ path, close })))
    }),
    ({ close }) => Effect.sync(close)
  ).pipe(Effect.map(({ path }) => path))

const open = Effect.fnUntraced(function* ({ daemon, threadId }: DaemonThread) {
  const lost = new DaemonError({
    reason: "Lost",
    message: `No connection to the Codex daemon at ${daemon.socketPath}${
      daemon.containerId === undefined ? "" : ` in container ${daemon.containerId}`
    }`
  })
  const closed = yield* Deferred.make<never, DaemonError>()
  const hints = yield* Queue.sliding<void, DaemonError>(1)
  const replies = yield* Ref.make(HashMap.empty<number, Deferred.Deferred<unknown, DaemonError>>())
  const serial = yield* Ref.make(0)
  const socket = yield* Socket.fromWebSocket(dial(yield* reach(daemon)))
  const pull = yield* Socket.readerString(socket).pipe(Effect.mapError(() => lost))
  const writer = yield* socket.writer
  const send = (message: object) => writer.write(JSON.stringify(message)).pipe(Effect.mapError(() => lost))

  const receive = Effect.fnUntraced(function* (text: string) {
    const frame = Option.getOrUndefined(Schema.decodeUnknownOption(Frame)(text))
    if (frame === undefined) return
    if ("method" in frame) {
      if (frame.params.threadId === threadId) yield* Queue.offer(hints, undefined)
      return
    }
    const reply = HashMap.get(yield* Ref.get(replies), frame.id)
    if (Option.isNone(reply)) return
    if ("result" in frame) yield* Deferred.succeed(reply.value, frame.result)
    else
      yield* Deferred.fail(
        reply.value,
        new DaemonError({
          reason: frame.error.code === methodNotFound ? "Unsupported" : "Refused",
          message: frame.error.message
        })
      )
  })
  const callUntilClosed = <A>(method: string, params: object, result: Schema.Codec<A, unknown>) =>
    Effect.gen(function* () {
      const id = yield* Ref.updateAndGet(serial, (n) => n + 1)
      const reply = yield* Deferred.make<unknown, DaemonError>()
      yield* Ref.update(replies, HashMap.set(id, reply))
      return yield* send({ id, method, params }).pipe(
        Effect.andThen(Deferred.await(reply)),
        Effect.raceFirst(Deferred.await(closed)),
        Effect.ensuring(Ref.update(replies, HashMap.remove(id)))
      )
    }).pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(result)),
      Effect.catchTag("SchemaError", (error) =>
        Effect.fail(new DaemonError({ reason: "Refused", message: `Unrecognized ${method} reply: ${error.message}` }))
      )
    )
  const request = <A>(method: string, params: object, result: Schema.Codec<A, unknown>) =>
    callUntilClosed(method, params, result).pipe(
      Effect.timeoutOrElse({ duration: requestTimeout, orElse: () => Effect.fail(lost) })
    )

  // `codex app-server proxy` outlives its daemon until something is written to it.
  // This read leaves out the turns, because listing them can replay the whole history.
  const probe = request("thread/read", { threadId }, Schema.Unknown).pipe(Effect.delay(probeInterval), Effect.forever)
  yield* pull.pipe(
    Effect.flatMap(Effect.forEach(receive, { discard: true })),
    Effect.forever,
    Effect.raceFirst(probe),
    Effect.ensuring(Effect.andThen(Deferred.fail(closed, lost), Queue.fail(hints, lost))),
    Effect.ignore,
    Effect.forkScoped
  )

  yield* request(
    "initialize",
    // Codex adopts an ordinary client's name as the identity of the whole daemon.
    { clientInfo: { name: "codex_app_server_daemon", title: "RoboNanny", version: "0" } },
    Schema.Unknown
  )
  yield* send({ method: "initialized" })

  const newestTurns = (limit: number) =>
    request("thread/turns/list", { threadId, limit, itemsView: "notLoaded" }, Turns).pipe(
      Effect.map(({ data }) => data)
    )
  const latestTurn = newestTurns(1).pipe(
    Effect.flatMap(([turn]) =>
      turn === undefined
        ? Effect.fail(new DaemonError({ reason: "Refused", message: "The thread has no turn yet" }))
        : Effect.succeed(turn)
    )
  )
  const status = request("thread/read", { threadId }, Thread).pipe(Effect.map(({ thread }) => thread.status))
  const withNewerStatus = (turn: typeof Turn.Type) => Effect.map(status, (newer) => ({ status: newer, turn }))
  const snapshot = Effect.flatMap(latestTurn, withNewerStatus)
  const items = (turnId: TurnId) =>
    request("thread/items/list", { threadId, turnId, limit: itemLimit, sortDirection: "desc" }, Items).pipe(
      Effect.map(({ data }) => data.map(({ item }) => item).reverse()),
      Effect.catchIf(
        (error) => error.reason === "Unsupported",
        () =>
          request("thread/turns/list", { threadId, limit: 1, itemsView: "full" }, TurnItems).pipe(
            Effect.map(({ data }) => data.flatMap((turn) => turn.items).slice(-itemLimit))
          )
      )
    )
  const pagesHold = (turnId: TurnId, marker: string, cursor?: string): Effect.Effect<boolean, DaemonError> =>
    request("thread/items/list", { threadId, turnId, cursor, limit: itemLimit, sortDirection: "asc" }, MarkerPage).pipe(
      Effect.flatMap(({ data, nextCursor }) => {
        if (data.some(({ item }) => item.clientId === marker)) return Effect.succeed(true)
        return typeof nextCursor === "string" ? pagesHold(turnId, marker, nextCursor) : Effect.succeed(false)
      })
    )
  return {
    hints: Stream.fromQueue(hints),
    status,
    snapshot,
    recentTurns: newestTurns(recentTurnLimit),
    startTurn: (text, marker) =>
      callUntilClosed(
        "turn/start",
        { threadId, input: [{ type: "text", text }], clientUserMessageId: marker },
        Started
      ).pipe(Effect.map(({ turn }) => turn.id)),
    turnHolds: (turnId, marker) =>
      pagesHold(turnId, marker).pipe(
        Effect.catchIf(
          (error) => error.reason === "Unsupported",
          () =>
            request("thread/turns/list", { threadId, limit: recentTurnLimit, itemsView: "full" }, MarkedTurns).pipe(
              Effect.map(({ data }) =>
                data.some((turn) => turn.id === turnId && turn.items.some((item) => item.clientId === marker))
              )
            )
        )
      ),
    transcript: Effect.gen(function* () {
      const latest = yield* snapshot
      return transcript(threadId, latest, yield* items(latest.turn.id))
    })
  } satisfies ThreadConnection
})
export const CodexDaemonLive = Layer.succeed(CodexDaemon, { open })

function transcript(threadId: string, { status, turn }: ThreadSnapshot, items: readonly (typeof Item.Type)[]): string {
  const flags = status.type === "active" && status.activeFlags.length > 0 ? ` (${status.activeFlags.join(", ")})` : ""
  const error = turn.error === null ? "" : `\nerror: ${tail(turn.error.message, itemCharacters)}`
  return stripVTControlCharacters(
    `thread ${threadId}: ${status.type}${flags}\nturn ${turn.id}: ${turn.status}${error}\n\n${tail(
      items.map(describe).join("\n\n"),
      transcriptCharacters
    )}\n`
  )
}
function describe(item: typeof Item.Type): string {
  if ("command" in item) {
    const exit = item.exitCode === null ? "" : `, exit ${item.exitCode}`
    return `$ ${tail(item.command, itemCharacters)}\n${tail(item.aggregatedOutput ?? "", itemCharacters)}\n[${item.status}${exit}]`
  }
  if ("text" in item) return `${item.type}: ${tail(item.text, itemCharacters)}`
  if ("content" in item)
    return `${item.type}: ${tail(item.content.map((part) => part.text ?? `[${part.type}]`).join("\n"), itemCharacters)}`
  return `[${item.type}]`
}
function tail(text: string, limit: number): string {
  return text.length <= limit ? text : `[${text.length - limit} earlier characters omitted]\n${text.slice(-limit)}`
}
