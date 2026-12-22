import { Context, Data, Effect, Layer, Option, Schema } from "effect"
import { spawn } from "node:child_process"
import { createInterface } from "node:readline"
import type { RexAddress } from "./model.js"
import { command } from "./transport.js"
export type RexOperation =
  | { readonly type: "process" | "status" | "capture" | "enter" }
  | { readonly type: "paste"; readonly data: string }
export class RexError extends Data.TaggedError("RexError")<{ readonly operation: string; readonly cause: unknown }> {}
export interface RexApi {
  readonly request: (address: RexAddress, operation: RexOperation) => Effect.Effect<string, RexError>
  readonly watch: (
    address: RexAddress,
    receive: (event: unknown) => void,
    lost: () => void
  ) => Effect.Effect<() => void, RexError>
}
export class Rex extends Context.Service<Rex, RexApi>()("nanny/Rex") {}
function args(address: RexAddress, operation: RexOperation): readonly string[] {
  const server = ["--server", address.server]
  const route = ["-s", address.sessionId, "-b", address.blockId]
  switch (operation.type) {
    case "process":
      return [...server, "block", "call", ...route, "process", "{}"]
    case "status":
      return [...server, "block", "call", ...route, "program_status", "{}"]
    case "capture":
      return [...server, "capture", ...route, "--trim", "--unwrap"]
    case "enter":
      return [...server, "send-key", ...route, "enter"]
    case "paste":
      return [...server, "block", "call", ...route, "write", JSON.stringify({ data: operation.data })]
  }
}
export const RexLive = Layer.effect(
  Rex,
  Effect.gen(function* () {
    const watchers = yield* Effect.acquireRelease(
      Effect.sync(() => new Set<() => void>()),
      (all) =>
        Effect.sync(() => {
          for (const close of all) close()
        })
    )
    return {
      request: (address, operation) =>
        command("rex", args(address, operation)).pipe(
          Effect.mapError((cause) => new RexError({ operation: operation.type, cause }))
        ),
      watch: (address, receive, lost) =>
        Effect.try({
          try: () => startWatch(address, receive, lost, watchers),
          catch: (cause) => new RexError({ operation: "watch", cause })
        })
    } satisfies RexApi
  })
)
function startWatch(
  address: RexAddress,
  receive: (event: unknown) => void,
  lost: () => void,
  watchers: Set<() => void>
) {
  const child = spawn("rex", ["--server", address.server, "events", "-s", address.sessionId, "--json"], {
    stdio: ["ignore", "pipe", "ignore"]
  })
  const lines = createInterface({ input: child.stdout })
  let closed = false
  const close = () => {
    if (closed) return
    closed = true
    watchers.delete(close)
    lines.close()
    child.kill()
  }
  const failed = () => {
    if (!closed) lost()
    close()
  }
  lines.on("line", (line) => {
    const value = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown))(line)
    if (Option.isSome(value)) receive(value.value)
  })
  child.on("error", failed)
  child.on("exit", failed)
  watchers.add(close)
  return close
}
