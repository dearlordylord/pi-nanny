#!/usr/bin/env node
import { runtimeHook } from "./enrollment.js"
import { readFile } from "node:fs/promises"
import { Layer, ManagedRuntime, Schema } from "effect"
import { IdentityLive } from "./identity.js"
import { RexLive } from "./rex.js"
import { makeService } from "./service.js"
import { client, serve } from "./http.js"
import type { Request } from "./http.js"
import { RegisteredInstance } from "./model.js"
const maximumPort = 65535
const argumentOffset = 2
function hook(id: string, args: readonly string[]): Request {
  const type = args[2]
  if (type === "start" || type === "working") return { op: "hook", id, event: { type } }
  if (type !== "stop" && type !== "settled") throw new Error("Unknown hook event")
  const outcome = Schema.decodeUnknownSync(Schema.Literals(["completed", "failed", "interrupted", "unknown"]))(args[3])
  return { op: "hook", id, event: { type, outcome } }
}
async function request(args: readonly string[]): Promise<Request> {
  const [operation, id, target] = args
  if (id === undefined) throw new Error("Provide explicit registration ID or file")
  switch (operation) {
    case "register":
      return {
        op: "register",
        instance: Schema.decodeUnknownSync(Schema.fromJsonString(RegisteredInstance))(await readFile(id, "utf8"))
      }
    case "attach":
      if (target === undefined) throw new Error("Provide target registration ID")
      return { op: "attach", id, target }

    case "hook":
      return hook(id, args)
    default:
      return { op: Schema.decodeUnknownSync(Schema.Literals(["detach", "status", "capture"]))(operation), id }
  }
}
async function main(args: readonly string[]): Promise<void> {
  if (args[0] === "runtime-hook" && args[1] !== undefined) {
    await runtimeHook(args[1], JSON.parse(await readFile("/dev/stdin", "utf8")))
    return
  }
  if (args[0] !== "serve") {
    const response = await client(await request(args))
    printResponse(args[0], response)
    return
  }
  const port = Number(args[1] ?? "7391")
  if (!Number.isInteger(port) || port < 1 || port > maximumPort) throw new Error("Invalid port")
  await startServer(port)
}
function printResponse(operation: string | undefined, response: string): void {
  const result =
    operation === "capture"
      ? Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({ result: Schema.String })))(response).result
      : response
  process.stdout.write(result)
}
async function startServer(port: number) {
  const runtime = ManagedRuntime.make(Layer.provideMerge(IdentityLive, RexLive))
  const service = await runtime.runPromise(makeService)
  const server = serve(port, service)
  server.on("close", () => {
    void runtime.dispose()
  })
  for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => server.close())
}
void main(process.argv.slice(argumentOffset)).catch((error: unknown) => {
  process.stderr.write(`${String(error)}\n`)
  process.exitCode = 1
})
