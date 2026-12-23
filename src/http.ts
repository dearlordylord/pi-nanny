import { randomUUID } from "node:crypto"
import { createServer, request as httpRequest } from "node:http"
import type { IncomingMessage } from "node:http"
import { Cause, Config, Data, Effect, Schema } from "effect"
import { Attribution, InstanceId, RegisteredInstance, VerifiedProcessIdentity } from "./model.js"
import type { Service } from "./service.js"
const successStatus = 200
const serverFailureStatus = 500
const maxBodyBytes = 16384
const requestTimeout = 10000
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
  Schema.Struct({ op: Schema.Literal("register"), instance: RegisteredInstance }),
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
    registration: Schema.optional(Schema.String)
  }),
  Schema.Struct({
    op: Schema.Literals(["detach", "status", "capture"]),
    id: InstanceId,
    registration: Schema.optional(Schema.String)
  })
])
export type Request = typeof Request.Type
export class HttpError extends Data.TaggedError("HttpError")<{ readonly message: string; readonly cause?: unknown }> {}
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
function dispatch(service: Service, request: Request) {
  return Effect.gen(function* () {
    yield* validateRegistration(service, request)
    switch (request.op) {
      case "doctor":
        return {
          service: "robonanny",
          protocol: 1,
          version: "0.0.0",
          registrations: yield* service.registrations,
          rexAccess: "not-probed"
        }
      case "register":
        yield* service.register(request.instance)
        return { stored: true, registration: (yield* service.controller.status(request.instance.id)).registration }
      case "hook":
        yield* service.event(request.id, request.event, request.origin)
        return { stored: true }
      case "attach":
        yield* service.controller.attach(request.id, request.target)
        return { stored: true }
      case "detach":
        yield* service.controller.detach(request.id)
        return { stored: true }
      case "status":
        return yield* service.controller.status(request.id)
      case "capture":
        return yield* service.capture(request.id)
    }
  })
}
export function serve(port: number, service: Service) {
  return Effect.gen(function* () {
    const instanceId = randomUUID()
    const scope = yield* Effect.scope
    const server = createServer((request, response) => {
      const handle = Effect.gen(function* () {
        response.setHeader("Content-Type", "application/json")
        if (request.method !== "POST" || request.url !== "/nanny")
          return yield* Effect.fail(new HttpError({ message: "Unknown operation" }))
        if (request.headers["content-type"] !== "application/json" || request.headers.origin !== undefined)
          return yield* Effect.fail(new HttpError({ message: "Use a native JSON client" }))
        const operation = yield* body(request)
        const result = yield* dispatch(service, operation)
        response.end(
          JSON.stringify({
            result:
              operation.op === "doctor"
                ? {
                    service: "robonanny",
                    protocol: 1,
                    version: "0.0.0",
                    registrations: yield* service.registrations,
                    rexAccess: "not-probed",
                    instanceId
                  }
                : result
          })
        )
      }).pipe(
        Effect.catch((error) =>
          Effect.sync(() => {
            if (response.destroyed || response.writableEnded) return
            response.statusCode = 400
            response.end(JSON.stringify({ error: String(error) }))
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
      Effect.runFork(Effect.forkIn(handle, scope))
    })
    server.requestTimeout = requestTimeout
    server.headersTimeout = 5000
    yield* Effect.acquireRelease(
      Effect.callback<void, HttpError>((resume) => {
        server.once("error", (error) => resume(Effect.fail(new HttpError({ message: String(error) }))))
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
      catch: (error) => new HttpError({ message: String(error) })
    })
    if (!["127.0.0.1", "localhost", "host.docker.internal"].includes(url.hostname) || url.protocol !== "http:")
      return yield* Effect.fail(new HttpError({ message: "Use a loopback HTTP controller URL" }))
    return yield* Effect.callback<string, HttpError>((resume) => {
      const outgoing = httpRequest(
        new URL("/nanny", url),
        { method: "POST", timeout: requestTimeout, headers: { "Content-Type": "application/json" } },
        (response) => {
          const chunks: Buffer[] = []
          response.on("data", (chunk: Buffer) => chunks.push(chunk))
          response.once("end", () => {
            const text = Buffer.concat(chunks).toString("utf8")
            resume(
              response.statusCode === successStatus
                ? Effect.succeed(text)
                : Effect.fail(new HttpError({ message: text }))
            )
          })
          response.once("error", (error) => resume(Effect.fail(new HttpError({ message: String(error) }))))
        }
      )
      outgoing.once("error", (error) => resume(Effect.fail(new HttpError({ message: String(error) }))))
      outgoing.once("timeout", () => {
        outgoing.destroy()
        resume(Effect.fail(new HttpError({ message: "Controller timed out" })))
      })
      outgoing.end(JSON.stringify(request))
      return Effect.sync(() => outgoing.destroy())
    })
  }).pipe(
    Effect.mapError((cause) =>
      cause instanceof HttpError ? cause : new HttpError({ message: "Cannot read controller configuration", cause })
    )
  )
}
