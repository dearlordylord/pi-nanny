import { randomUUID } from "node:crypto"
import { createServer, request as httpRequest } from "node:http"
import type { IncomingMessage } from "node:http"
import { Cause, Config, Data, Effect, Schema } from "effect"
import {
  Attribution,
  DaemonThread,
  InstanceId,
  isTerminal,
  ObservedThread,
  RegisteredInstance,
  VerifiedProcessIdentity
} from "./model.js"
import { verifyCaller } from "./caller.js"
import { explain } from "./explain.js"
import { describeGoal, Goal } from "./goal.js"
import { enroll, register } from "./pairing.js"
import type { Service } from "./service.js"
const successStatus = 200
const refusalStatus = 400
const serverFailureStatus = 500
const maxBodyBytes = 16384
const requestTimeout = 10000
// Identity checks before terminal input run several bounded subprocesses.
const operationTimeout = 120000
const version = "0.0.0"
const Outcome = Schema.Literals(["completed", "failed", "interrupted", "unknown"])
const SourceEvent = Schema.Union([
  Schema.Struct({ type: Schema.Literals(["start", "working"]), attribution: Schema.optional(Attribution) }),
  Schema.Struct({
    type: Schema.Literals(["stop", "settled"]),
    outcome: Outcome,
    attribution: Schema.optional(Attribution)
  })
])
const Request = Schema.Union([
  Schema.Struct({ op: Schema.Literal("doctor") }),
  Schema.Struct({ op: Schema.Literal("review"), id: InstanceId }),
  Schema.Struct({ op: Schema.Literal("reconcile"), id: InstanceId }),
  Schema.Struct({
    op: Schema.Literal("enroll"),
    instance: Schema.Union([RegisteredInstance, ObservedThread, DaemonThread])
  }),
  Schema.Struct({
    op: Schema.Literals(["continue", "assign"]),
    id: InstanceId,
    reviewer: InstanceId,
    review: Schema.optional(Schema.String),
    origin: VerifiedProcessIdentity,
    text: Schema.String.check(Schema.isNonEmpty())
  }),
  Schema.Struct({ op: Schema.Literal("register"), instance: Schema.Union([RegisteredInstance, DaemonThread]) }),
  Schema.Struct({
    op: Schema.Literal("hook"),
    id: InstanceId,
    event: SourceEvent,
    registration: Schema.optional(Schema.String),
    origin: Schema.optional(VerifiedProcessIdentity)
  }),
  Schema.Struct({
    op: Schema.Literal("attach"),
    id: InstanceId,
    target: InstanceId,
    goal: Schema.optional(Goal),
    registration: Schema.optional(Schema.String)
  }),
  Schema.Struct({ op: Schema.Literal("announce"), id: InstanceId, after: Schema.optional(Schema.String) }),
  Schema.Struct({
    op: Schema.Literals(["detach", "remove", "status", "capture", "pairing"]),
    id: InstanceId,
    registration: Schema.optional(Schema.String)
  })
])
export type Request = typeof Request.Type
export class HttpError extends Data.TaggedError("HttpError")<{
  readonly message: string
  readonly cause?: unknown
  readonly refused?: boolean
}> {}
function body(request: IncomingMessage) {
  return Effect.callback<string, HttpError>((resume) => {
    const chunks: Buffer[] = []
    const data = (chunk: Buffer) => {
      if (chunks.reduce((n, part) => n + part.length, chunk.length) > maxBodyBytes) {
        resume(Effect.fail(new HttpError({ message: "Request too large" })))
        request.destroy()
      } else chunks.push(chunk)
    }
    const end = () => resume(Effect.succeed(Buffer.concat(chunks).toString("utf8")))
    const error = (cause: Error) => resume(Effect.fail(new HttpError({ message: String(cause) })))
    const aborted = () => resume(Effect.fail(new HttpError({ message: "Request aborted" })))
    const closed = () => {
      if (!request.complete) aborted()
    }
    request.on("data", data).once("end", end).once("error", error).once("aborted", aborted).once("close", closed)
    return Effect.sync(() => {
      request.off("data", data).off("end", end).off("error", error).off("aborted", aborted).off("close", closed)
    })
  }).pipe(Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(Request))))
}
function named(service: Service, request: Request): Effect.Effect<Request> {
  return Effect.gen(function* () {
    if (!("id" in request)) return request
    const id = yield* service.resolve(request.id)
    if ("reviewer" in request) return { ...request, id, reviewer: yield* service.resolve(request.reviewer) }
    if ("target" in request) return { ...request, id, target: yield* service.resolve(request.target) }
    return { ...request, id }
  })
}
function verifyReviewer(service: Service, request: IncomingMessage, id: string) {
  return Effect.gen(function* () {
    const { instance } = yield* service.controller.status(id)
    if (!isTerminal(instance)) return yield* new HttpError({ message: "The reviewer needs a verified terminal" })
    yield* verifyCaller(request, instance.identity)
  })
}
function validateRegistration(service: Service, request: Request) {
  return Effect.gen(function* () {
    if (
      "registration" in request &&
      request.registration !== undefined &&
      (yield* service.controller.status(request.id)).registration !== request.registration
    )
      return yield* Effect.fail(new HttpError({ message: "Stale controller registration" }))
  })
}
type CoreRequest = Exclude<
  Request,
  { readonly op: "review" | "continue" | "assign" | "enroll" | "reconcile" | "pairing" | "announce" | "remove" }
>
const goalOf = (service: Service, id: string) =>
  Effect.flatMap(service.controller.status(id), ({ binding }) =>
    binding?.goal === undefined ? Effect.succeed(undefined) : describeGoal(binding.goal)
  )
function describe(service: Service, id: string) {
  return Effect.gen(function* () {
    const state = yield* service.controller.status(id)
    // A failed enrollment leaves an earlier registration under the same ID in place.
    const live = yield* Effect.exit(state.ended === undefined ? service.verify(state.instance) : Effect.void)
    return {
      ...state,
      goal: yield* goalOf(service, id),
      identity:
        state.ended !== undefined
          ? state.ended
          : live._tag === "Success"
            ? "verified"
            : `unverified: ${explain(Cause.squash(live.cause))}`,
      mode: service.route(state.instance) === undefined ? "observation-only" : "observation-and-delivery"
    }
  })
}
function attachVerified(service: Service, source: string, target: string, goal: Goal | undefined) {
  return Effect.gen(function* () {
    for (const id of [source, target]) yield* service.verify((yield* service.controller.status(id)).instance)
    yield* service.controller.attach(source, target, goal)
  })
}
function dispatchCore(service: Service, request: CoreRequest, instanceId: string) {
  return Effect.gen(function* () {
    yield* validateRegistration(service, request)
    switch (request.op) {
      case "doctor":
        return {
          service: "robonanny",
          protocol: 1,
          version,
          instanceId,
          registrations: yield* service.registrations,
          rexAccess: yield* service.rexAccess
        }
      case "register":
        yield* register(service, request.instance)
        return {
          stored: true,
          registration: (yield* service.controller.status(yield* service.resolve(request.instance.id))).registration
        }
      case "hook":
        yield* service.event(request.id, request.event, request.origin)
        return { stored: true }
      case "attach":
        yield* attachVerified(service, request.id, request.target, request.goal)
        return { stored: true }
      case "detach":
        yield* service.controller.detach(request.id)
        return { stored: true }
      case "status":
        return yield* describe(service, request.id)
      case "capture":
        return yield* service.capture(request.id)
    }
  })
}
function dispatch(service: Service, request: Request, instanceId: string) {
  return Effect.gen(function* () {
    if (request.op === "remove") {
      yield* service.controller.status(request.id)
      return yield* Effect.as(service.remove(request.id), { stored: true })
    }
    if (request.op === "pairing") return yield* service.pairing(request.id)
    if (request.op === "announce")
      return yield* Effect.as(service.announce(request.id, request.after), { stored: true })
    if (request.op === "reconcile") return yield* service.reconcile(request.id)
    if (request.op === "enroll") return yield* enroll(service, request.instance)
    if (request.op === "review")
      return { review: yield* service.controller.review(request.id), goal: yield* goalOf(service, request.id) }
    if ("reviewer" in request)
      return yield* service.continue(
        request.id,
        request.reviewer,
        request.review,
        request.origin,
        request.text,
        request.op === "assign"
      )
    return yield* dispatchCore(service, request, instanceId)
  })
}
export function serve(port: number, service: Service) {
  return Effect.gen(function* () {
    const instanceId = randomUUID()
    const scope = yield* Effect.scope
    const run = Effect.runForkWith(yield* Effect.context())
    const server = createServer((request, response) => {
      const handle = Effect.gen(function* () {
        response.setHeader("Content-Type", "application/json")
        if (request.method !== "POST" || request.url !== "/nanny")
          return yield* Effect.fail(new HttpError({ message: "Unknown operation" }))
        if (request.headers["content-type"] !== "application/json" || request.headers.origin !== undefined)
          return yield* Effect.fail(new HttpError({ message: "Use a native JSON client" }))
        const operation = yield* named(service, yield* body(request))
        if ("reviewer" in operation) yield* verifyReviewer(service, request, operation.reviewer)
        response.end(JSON.stringify({ result: yield* dispatch(service, operation, instanceId) }))
      }).pipe(
        Effect.catch((error) =>
          Effect.sync(() => {
            if (response.destroyed || response.writableEnded) return
            response.statusCode = refusalStatus
            response.end(JSON.stringify({ error: explain(error) }))
          })
        ),
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.interrupt
            : Effect.sync(() => {
                if (response.destroyed || response.writableEnded) return
                response.statusCode = serverFailureStatus
                response.end(JSON.stringify({ error: "Controller failed" }))
              })
        )
      )
      run(Effect.forkIn(handle, scope))
    })
    server.requestTimeout = requestTimeout
    server.headersTimeout = 5000
    yield* Effect.acquireRelease(
      Effect.callback<void, HttpError>((resume) => {
        server.once("error", (error) => resume(Effect.fail(new HttpError({ message: String(error), cause: error }))))
        server.listen(port, "127.0.0.1", () => resume(Effect.void))
      }),
      () =>
        Effect.callback<void>((resume) => {
          server.close(() => resume(Effect.void))
          server.closeAllConnections()
        })
    )
    return server
  })
}
export function client(request: Request, endpoint?: string): Effect.Effect<string, HttpError> {
  return Effect.gen(function* () {
    const controllerUrl =
      endpoint ?? (yield* Config.String("NANNY_URL").pipe(Config.withDefault("http://127.0.0.1:7391")))
    const url = yield* Effect.try({
      try: () => new URL(controllerUrl),
      catch: (error) => new HttpError({ message: String(error), cause: error })
    })
    if (!["127.0.0.1", "localhost", "host.docker.internal"].includes(url.hostname) || url.protocol !== "http:")
      return yield* Effect.fail(new HttpError({ message: "Use a loopback HTTP controller URL" }))
    const payload = JSON.stringify(request)
    if (Buffer.byteLength(payload) > maxBodyBytes)
      return yield* new HttpError({ message: `Request exceeds ${maxBodyBytes} bytes; nothing was sent`, refused: true })
    return yield* Effect.callback<string, HttpError>((resume) => {
      const outgoing = httpRequest(
        new URL("/nanny", url),
        { method: "POST", timeout: operationTimeout, headers: { "Content-Type": "application/json" } },
        (response) => {
          const chunks: Buffer[] = []
          response.on("data", (chunk: Buffer) => chunks.push(chunk))
          response.once("end", () => {
            const text = Buffer.concat(chunks).toString("utf8")
            resume(
              response.statusCode === successStatus
                ? Effect.succeed(text)
                : Effect.fail(new HttpError({ message: text, refused: response.statusCode === refusalStatus }))
            )
          })
          response.once("error", (error) =>
            resume(Effect.fail(new HttpError({ message: String(error), cause: error })))
          )
        }
      )
      outgoing.once("error", (error) => resume(Effect.fail(new HttpError({ message: String(error), cause: error }))))
      outgoing.once("timeout", () => {
        outgoing.destroy()
        resume(Effect.fail(new HttpError({ message: "Controller timed out" })))
      })
      outgoing.end(payload)
      return Effect.sync(() => outgoing.destroy())
    })
  }).pipe(
    Effect.mapError((cause) =>
      cause instanceof HttpError ? cause : new HttpError({ message: "Cannot read controller configuration", cause })
    )
  )
}
