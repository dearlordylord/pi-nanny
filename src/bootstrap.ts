import { spawn } from "node:child_process"
import { closeSync, mkdirSync, openSync } from "node:fs"
import { isAbsolute, join } from "node:path"
import { Config, Context, Data, Effect, Layer, Option, Schema } from "effect"
import { doctor } from "./discovery.js"
const privateFileMode = 0o600
class BootstrapError extends Data.TaggedError("BootstrapError")<{
  readonly message: string
  readonly cause?: unknown
}> {}
export class ControllerHost extends Context.Service<
  ControllerHost,
  {
    readonly probe: Effect.Effect<unknown, unknown>
    readonly launch: (directory: string, port: number) => Effect.Effect<void, BootstrapError>
  }
>()("nanny/ControllerHost") {}
export function refusedConnection(error: unknown): boolean {
  const value = Schema.decodeUnknownOption(
    Schema.Struct({ code: Schema.optional(Schema.String), cause: Schema.optional(Schema.Unknown) })
  )(error)
  return (
    Option.isSome(value) &&
    (value.value.code === "ECONNREFUSED" || (value.value.cause !== undefined && refusedConnection(value.value.cause)))
  )
}
export const ControllerHostLive = Layer.succeed(ControllerHost, {
  probe: doctor,
  launch: (directory, port) =>
    Effect.try({
      try: () => {
        mkdirSync(directory, { recursive: true, mode: 0o700 })
        const log = openSync(join(directory, "controller.log"), "a", privateFileMode)
        try {
          const executable = process.argv[1]
          const args =
            process.versions.bun === undefined ? [executable ?? "", "serve", String(port)] : ["serve", String(port)]
          const child = spawn(process.execPath, args, { detached: true, stdio: ["ignore", log, log] })
          child.on("error", () => {})
          child.unref()
        } finally {
          closeSync(log)
        }
      },
      catch: (cause) => new BootstrapError({ message: `Controller launch failed; inspect ${directory}`, cause })
    })
})
export function ensureController(directory: string) {
  return Effect.gen(function* () {
    const host = yield* ControllerHost
    const existing = yield* Effect.result(host.probe)
    if (existing._tag === "Success") return { reused: true, health: existing.success }
    if (!refusedConnection(existing.failure))
      return yield* Effect.fail(
        new BootstrapError({
          message: "Controller discovery failed; refusing to launch a duplicate",
          cause: existing.failure
        })
      )
    const endpoint = new URL(yield* Config.String("NANNY_URL").pipe(Config.withDefault("http://127.0.0.1:7391")))
    if (!localEndpoint(endpoint))
      return yield* Effect.fail(new BootstrapError({ message: "Start the controller on its Rex host" }))
    if (!isAbsolute(directory))
      return yield* Effect.fail(new BootstrapError({ message: "Use an absolute task-owned controller directory" }))
    yield* host.launch(directory, Number(endpoint.port || "80"))
    const attempts = 40
    const pause = "250 millis"
    for (let attempt = 0; attempt < attempts; attempt++) {
      const result = yield* Effect.result(host.probe)
      if (result._tag === "Success") return { reused: false, health: result.success }
      yield* Effect.sleep(pause)
    }
    return yield* Effect.fail(
      new BootstrapError({ message: `Controller did not become healthy; inspect ${join(directory, "controller.log")}` })
    )
  })
}

function localEndpoint(endpoint: URL) {
  return endpoint.protocol === "http:" && ["127.0.0.1", "localhost"].includes(endpoint.hostname)
}
