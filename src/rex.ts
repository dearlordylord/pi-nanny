import { Config, Context, Data, Effect, Layer, Option, Ref, Schema } from "effect"
import type { Readable } from "node:stream"
import { spawn } from "node:child_process"
import { createInterface } from "node:readline"
import type { RexAddress } from "./model.js"
import { command } from "./transport.js"
export const rexServer = Config.String("REX_SERVER").pipe(Config.withDefault("local"))
export type RexOperation =
  | { readonly type: "process" | "status" | "capture" | "enter" }
  | { readonly type: "paste"; readonly data: string }
export class RexError extends Data.TaggedError("RexError")<{ readonly operation: string; readonly cause: unknown }> {}
export interface RexApi {
  readonly probe?: Effect.Effect<string, RexError>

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
  // Rex accepts a block ID as a session, which still resolves after the block moves to another session.
  const route = ["-s", address.blockId, "-b", address.blockId]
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
export interface WatchProcess {
  readonly stdout: Readable
  readonly on: (event: "error" | "exit", receive: () => void) => void
  readonly kill: () => void
}
export const makeRexLayer = (openWatch: (address: RexAddress) => WatchProcess) =>
  Layer.effect(
    Rex,
    Effect.gen(function* () {
      const watchers = yield* Effect.acquireRelease(Ref.make<readonly (() => void)[]>([]), (all) =>
        Effect.flatMap(Ref.getAndSet(all, []), (callbacks) =>
          Effect.sync(() => {
            for (const close of callbacks) close()
          })
        )
      )
      return {
        probe: rexServer.pipe(
          Effect.flatMap((server) => command("rex", ["--autostart=false", "--server", server, "ls", "--json"])),
          Effect.mapError((cause) => new RexError({ operation: "discovery", cause }))
        ),
        request: (address, operation) =>
          command("rex", args(address, operation)).pipe(
            Effect.mapError((cause) => new RexError({ operation: operation.type, cause }))
          ),
        watch: (address, receive, lost) =>
          Effect.try({
            try: () => startWatch(openWatch(address), receive, lost, watchers),
            catch: (cause) => new RexError({ operation: "watch", cause })
          })
      } satisfies RexApi
    })
  )
function startWatch(
  child: WatchProcess,
  receive: (event: unknown) => void,
  lost: () => void,
  watchers: Ref.Ref<readonly (() => void)[]>
) {
  const lines = createInterface({ input: child.stdout })
  const closed = Effect.runSync(Ref.make(false))
  const release = () => {
    if (Effect.runSync(Ref.getAndSet(closed, true))) return false
    Effect.runSync(Ref.update(watchers, (all) => all.filter((callback) => callback !== close)))
    lines.close()
    child.kill()
    return true
  }
  const close = () => {
    release()
  }
  const failed = () => {
    if (release()) lost()
  }
  lines.on("line", (line) => {
    if (Effect.runSync(Ref.get(closed))) return
    const value = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown))(line)
    if (Option.isSome(value)) receive(value.value)
  })
  child.on("error", failed)
  child.on("exit", failed)
  lines.on("error", failed)
  child.stdout.on("error", failed)
  Effect.runSync(Ref.update(watchers, (all) => [...all, close]))
  return close
}

export const RexLive = makeRexLayer((address) =>
  spawn("rex", ["--server", address.server, "events", "-s", address.blockId, "--json"], {
    stdio: ["ignore", "pipe", "ignore"]
  })
)
