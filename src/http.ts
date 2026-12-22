import { createServer } from "node:http"
import type { IncomingMessage } from "node:http"
import { Schema } from "effect"
import { RegisteredInstance, VerifiedProcessIdentity } from "./model.js"
import { Service } from "./service.js"
const maxBodyBytes = 16384
const requestTimeout = 10000
const Outcome = Schema.Literals(["completed", "failed", "interrupted", "unknown"])
const SourceEvent = Schema.Union([
  Schema.Struct({ type: Schema.Literals(["start", "working"]) }),
  Schema.Struct({ type: Schema.Literals(["stop", "settled"]), outcome: Outcome })
])
const Request = Schema.Union([
  Schema.Struct({ op: Schema.Literal("register"), instance: RegisteredInstance }),
  Schema.Struct({
    op: Schema.Literal("hook"),
    id: Schema.String,
    event: SourceEvent,
    origin: Schema.optional(VerifiedProcessIdentity)
  }),
  Schema.Struct({ op: Schema.Literal("attach"), id: Schema.String, target: Schema.String }),
  Schema.Struct({ op: Schema.Literals(["detach", "status", "capture"]), id: Schema.String })
])
export type Request = typeof Request.Type
async function body(request: IncomingMessage): Promise<unknown> {
  let bytes = 0
  const chunks: Buffer[] = []
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk))
    bytes += buffer.length
    if (bytes > maxBodyBytes) throw new Error("Request too large")
    chunks.push(buffer)
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"))
}
async function dispatch(service: Service, request: Request): Promise<unknown> {
  switch (request.op) {
    case "register":
      await service.register(request.instance)
      return { stored: true }
    case "hook":
      await service.event(request.id, request.event, request.origin)
      return { stored: true }
    case "attach":
      service.controller.attach(request.id, request.target)
      return { stored: true }
    case "detach":
      service.controller.detach(request.id)
      return { stored: true }
    case "status":
      return service.controller.status(request.id)
    case "capture":
      return service.capture(request.id)
  }
}
export function serve(port: number, service = new Service()) {
  const server = createServer((request, response) => {
    void (async () => {
      response.setHeader("Content-Type", "application/json")
      if (request.method !== "POST" || request.url !== "/nanny") throw new Error("Unknown operation")
      const parsed = Schema.decodeUnknownSync(Request)(await body(request))
      const result = await dispatch(service, parsed)
      response.end(JSON.stringify({ result }))
    })().catch((error: unknown) => {
      response.statusCode = 400
      response.end(JSON.stringify({ error: String(error) }))
    })
  })
  server.requestTimeout = requestTimeout
  server.headersTimeout = 5000
  server.on("close", () => service.close())
  server.listen(port, "127.0.0.1")
  return server
}
export async function client(request: Request, endpoint = process.env.NANNY_URL ?? "http://127.0.0.1:7391") {
  const url = new URL(endpoint)
  if (!["127.0.0.1", "localhost", "host.docker.internal"].includes(url.hostname) || url.protocol !== "http:")
    throw new Error("Use a loopback HTTP controller URL")
  const response = await fetch(new URL("/nanny", url), {
    method: "POST",
    body: JSON.stringify(request),
    signal: AbortSignal.timeout(requestTimeout),
    headers: { "Content-Type": "application/json" }
  })
  const text = await response.text()
  if (!response.ok) throw new Error(text)
  return text
}
