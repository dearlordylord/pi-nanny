import { Effect, Option, Schema } from "effect"
import type { Scope } from "effect"
import type { Duplex } from "node:stream"
import { WebSocket } from "ws"
import { ProbeError, eventually, fail } from "./check.js"
import type { Step } from "./fixture.js"

const Frame = Schema.fromJsonString(Schema.Unknown)
const Reply = Schema.Struct({
  id: Schema.String,
  result: Schema.optional(Schema.Unknown),
  error: Schema.optional(Schema.Unknown)
})
const Started = Schema.Struct({
  thread: Schema.Struct({ id: Schema.String }),
  modelProvider: Schema.Literal("fixture")
})
const Turn = Schema.Struct({ turn: Schema.Struct({ id: Schema.String, status: Schema.String }) })
const TurnCompleted = Schema.Struct({ method: Schema.Literal("turn/completed"), params: Turn })
const Turns = Schema.Struct({ data: Schema.Array(Turn.fields.turn) })
const Question = Schema.Struct({
  id: Schema.Number,
  method: Schema.String,
  params: Schema.Struct({ turnId: Schema.String })
})
const Initialized = Schema.Struct({ userAgent: Schema.String })

/** Codex's own client role: it starts and answers turns, and shares no code with the observer under test. */
export const connectOwner = Effect.fn("connectOwner")(function* (
  open: Effect.Effect<Duplex, never, Scope.Scope>,
  name: string
) {
  const duplex = yield* open
  const frames: unknown[] = []
  const socket = yield* Effect.acquireRelease(
    Effect.sync(
      () => new WebSocket("ws://localhost/rpc", { perMessageDeflate: false, createConnection: () => duplex })
    ),
    (opened) => Effect.sync(() => opened.terminate())
  )
  socket.on("message", (data) => {
    const frame = Schema.decodeUnknownOption(Frame)(Buffer.isBuffer(data) ? data.toString("utf8") : undefined)
    if (Option.isSome(frame)) frames.push(frame.value)
  })
  yield* Effect.callback<void, ProbeError>((resume) => {
    socket.once("open", () => resume(Effect.void))
    socket.on("error", (error) => resume(Effect.fail(new ProbeError({ message: `Owner connection: ${error}` }))))
  })
  const received = <S extends Schema.Codec<unknown, unknown>>(
    what: string,
    schema: S,
    matches: (frame: S["Type"]) => boolean
  ) =>
    eventually(
      what,
      Effect.sync(() =>
        frames
          .flatMap((frame) => Option.toArray(Schema.decodeUnknownOption(schema)(frame)))
          .find((frame) => matches(frame))
      )
    )
  const send = (frame: object) => Effect.sync(() => socket.send(JSON.stringify(frame)))
  let sent = 0
  const request = <S extends Schema.Codec<unknown, unknown>>(method: string, params: object, result: S) =>
    Effect.gen(function* () {
      const id = `owner-${(sent += 1)}`
      yield* send({ id, method, params })
      const reply = yield* received(`reply to ${method}`, Reply, (frame) => frame.id === id)
      if (reply.error !== undefined) return yield* fail(`${method}: ${JSON.stringify(reply.error)}`)
      return yield* Schema.decodeUnknownEffect(result)(reply.result)
    })
  const { userAgent } = yield* request(
    "initialize",
    { clientInfo: { name, version: "0" }, capabilities: { experimentalApi: true } },
    Initialized
  )
  yield* send({ method: "initialized" })
  return {
    userAgent,
    startThread: (cwd: string, config: object = {}) =>
      request(
        "thread/start",
        {
          cwd,
          model: "fixture",
          modelProvider: "fixture",
          approvalPolicy: "never",
          sandbox: "danger-full-access",
          config
        },
        Started
      ).pipe(Effect.map((started) => started.thread.id)),
    startTurn: (threadId: string, step: Step, overrides: object = {}) =>
      request(
        "turn/start",
        { threadId, input: [{ type: "text", text: JSON.stringify(step) }], ...overrides },
        Turn
      ).pipe(Effect.map((started) => started.turn.id)),
    latestTurn: (threadId: string) =>
      request("thread/turns/list", { threadId, limit: 1, itemsView: "notLoaded" }, Turns).pipe(
        Effect.map(({ data: [turn] }) => turn)
      ),
    turnEnd: (turnId: string) =>
      received("turn end", TurnCompleted, (frame) => frame.params.turn.id === turnId).pipe(
        Effect.map((frame) => frame.params.turn.status)
      ),
    question: (turnId: string) => received("question", Question, (frame) => frame.params.turnId === turnId),
    answer: (id: number, result: object) => send({ id, result }),
    interrupt: (threadId: string, turnId: string) => request("turn/interrupt", { threadId, turnId }, Schema.Unknown),
    revert: (threadId: string, beforeTurnId: string) =>
      request("thread/revert", { threadId, beforeTurnId }, Schema.Unknown),
    resume: (threadId: string) => request("thread/resume", { threadId }, Schema.Unknown)
  }
})
