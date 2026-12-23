#!/usr/bin/env node
import { daemonWorker, runtimeHook } from "./enrollment.js"
import { readFile as readFileCallback } from "node:fs"
import { Data, Effect, Layer, Schema } from "effect"
import { CodexDaemonLive } from "./codex-daemon.js"
import { IdentityLive } from "./identity.js"
import { RexLive } from "./rex.js"
import { makeService } from "./service.js"
import { client, serve } from "./http.js"
import type { Request } from "./http.js"
import { RegisteredInstance } from "./model.js"
class CliError extends Data.TaggedError("CliError")<{ readonly message: string }> {}

const maximumPort = 65535
const argumentOffset = 2
const readFile = (path: string, _encoding: string) =>
  Effect.callback<string, Error>((resume) => {
    readFileCallback(path, "utf8", (error, text) => resume(error === null ? Effect.succeed(text) : Effect.fail(error)))
  })
function hook(id: string, args: readonly string[]): Effect.Effect<Request, unknown> {
  return Effect.gen(function* () {
    const type = args[2]
    if (type === "start" || type === "working") return { op: "hook" as const, id, event: { type } }
    if (type !== "stop" && type !== "settled")
      return yield* Effect.fail(new CliError({ message: "Unknown hook event" }))
    const outcome = yield* Schema.decodeUnknownEffect(
      Schema.Literals(["completed", "failed", "interrupted", "unknown"])
    )(args[3])
    return { op: "hook" as const, id, event: { type, outcome } }
  })
}
function request(args: readonly string[]): Effect.Effect<Request, unknown> {
  return Effect.gen(function* () {
    const [operation, id, target] = args
    if (id === undefined)
      return yield* Effect.fail(new CliError({ message: "Provide explicit registration ID or file" }))
    switch (operation) {
      case "register":
        return {
          op: "register",
          instance: yield* Schema.decodeUnknownEffect(Schema.fromJsonString(RegisteredInstance))(
            yield* readFile(id, "utf8")
          )
        }
      case "enroll":
        return { op: "register", instance: yield* daemonWorker(id) }
      case "attach":
        if (target === undefined) return yield* Effect.fail(new CliError({ message: "Provide target registration ID" }))
        return { op: "attach", id, target }

      case "hook":
        return yield* hook(id, args)
      default:
        return {
          op: yield* Schema.decodeUnknownEffect(Schema.Literals(["detach", "remove", "status", "capture"]))(operation),
          id
        }
    }
  })
}
function main(args: readonly string[]) {
  return Effect.gen(function* () {
    if (args[0] === "runtime-hook" && args[1] !== undefined) {
      yield* runtimeHook(
        args[1],
        yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown))(yield* readFile("/dev/stdin", "utf8"))
      )
      return
    }
    if (args[0] !== "serve") {
      const response = yield* client(yield* request(args))
      yield* printResponse(args[0], response, (value) => {
        process.stdout.write(value)
      })
      return
    }
    const port = Number(args[1] ?? "7391")
    if (!Number.isInteger(port) || port < 1 || port > maximumPort)
      return yield* Effect.fail(new CliError({ message: "Invalid port" }))
    yield* startServer(port)
  })
}
function printResponse(operation: string | undefined, response: string, write: (value: string) => void) {
  return Effect.gen(function* () {
    const result =
      operation === "capture"
        ? (yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Struct({ result: Schema.String })))(response))
            .result
        : response
    write(result)
  })
}
function startServer(port: number) {
  return Effect.gen(function* () {
    const service = yield* makeService
    const server = yield* serve(port, service)
    yield* Effect.callback<void>((resume) => {
      const close = () => {
        server.close()
        resume(Effect.void)
      }
      process.once("SIGINT", close).once("SIGTERM", close)
      return Effect.sync(() => {
        process.off("SIGINT", close).off("SIGTERM", close)
      })
    })
  }).pipe(Effect.provide(Layer.merge(CodexDaemonLive, Layer.provideMerge(IdentityLive, RexLive))))
}
Effect.runFork(
  Effect.scoped(main(process.argv.slice(argumentOffset))).pipe(
    Effect.catch((error) =>
      Effect.sync(() => {
        process.stderr.write(`${String(error)}\n`)
        process.exitCode = 1
      })
    )
  )
)
