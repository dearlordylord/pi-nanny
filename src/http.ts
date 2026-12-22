import { createServer, request as httpRequest } from "node:http"
import type { IncomingMessage } from "node:http"
import { Data, Effect, Schema } from "effect"
import { Attribution, InstanceId, RegisteredInstance, VerifiedProcessIdentity } from "./model.js"
import type { Service } from "./service.js"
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
export class HttpError extends Data.TaggedError("HttpError")<{ readonly message: string }> {}
function body(request: IncomingMessage) {
  return Effect.callback<string, HttpError>((resume) => {
    const chunks: Buffer[] = []
    request.on("data", (chunk: Buffer) => {
      chunks.push(chunk)
      if (chunks.reduce((n, part) => n + part.length, 0) > maxBodyBytes) {
        resume(Effect.fail(new HttpError({ message: "Request too large" })))
        request.destroy()
      }
    })
    request.once("end", () => resume(Effect.succeed(Buffer.concat(chunks).toString("utf8"))))
    request.once("error", (error) => resume(Effect.fail(new HttpError({ message: String(error) }))))
  }).pipe(Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(Request))))
}
function dispatch(service: Service, request: Request) {
  return Effect.gen(function* () {
    if (
      "registration" in request &&
      request.registration !== undefined &&
      (yield* service.controller.status(request.id)).registration !== request.registration
    )
      return yield* Effect.fail(new HttpError({ message: "Stale controller registration" }))
    switch (request.op) {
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
    const scope = yield* Effect.scope
    const server = createServer((request, response) => {
      const handle = Effect.gen(function* () {
        response.setHeader("Content-Type", "application/json")
        if (request.method !== "POST" || request.url !== "/nanny")
          return yield* Effect.fail(new HttpError({ message: "Unknown operation" }))
        if (request.headers["content-type"] !== "application/json" || request.headers.origin !== undefined)
          return yield* Effect.fail(new HttpError({ message: "Use a native JSON client" }))
        response.end(JSON.stringify({ result: yield* dispatch(service, yield* body(request)) }))
      }).pipe(
        Effect.catch((error) =>
          Effect.sync(() => {
            response.statusCode = 400
            response.end(JSON.stringify({ error: String(error) }))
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
export function client(request: Request, endpoint = process.env.NANNY_URL ?? "http://127.0.0.1:7391") {
  return Effect.gen(function* () {
    const url = yield* Effect.try({
      try: () => new URL(endpoint),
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
            resume(response.statusCode === 200 ? Effect.succeed(text) : Effect.fail(new HttpError({ message: text })))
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
  })
}
