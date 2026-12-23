import { randomUUID } from "node:crypto"
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent"
import { Config, Data, Effect, Option, Ref } from "effect"
import { enrollPi, renewPi } from "./enrollment.js"
import { client } from "./http.js"
import { piCommand } from "./pi-sdk.js"
export interface PiController {
  readonly attach: (target: string) => Effect.Effect<void, unknown>
  readonly detach: () => Effect.Effect<void, unknown>
  readonly event: (type: "start" | "settled") => Effect.Effect<void, unknown>
  readonly status: () => Effect.Effect<string, unknown>
}
interface ConnectionState {
  readonly current: PiController | undefined
  readonly lifecycle: number
}
export class PiError extends Data.TaggedError("PiError")<{ readonly message: string }> {}
const fail = (message: string) => Effect.fail(new PiError({ message }))
export const makePiConnection = () =>
  Effect.gen(function* () {
    const epoch = yield* Effect.sync(randomUUID)
    const state = yield* Ref.make<ConnectionState>({ current: undefined, lifecycle: 0 })
    const detach = (previous: PiController | undefined) =>
      previous === undefined ? Effect.void : previous.detach().pipe(Effect.ignore)
    const clear = () =>
      Effect.uninterruptible(
        Effect.gen(function* () {
          const previous = yield* Ref.modify(state, (model) => [
            model.current,
            { current: undefined, lifecycle: model.lifecycle + 1 }
          ])
          yield* detach(previous)
        })
      )
    const start = (connect: (version: number) => Effect.Effect<PiController, unknown>) =>
      Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const [previous, version] = yield* Ref.modify(state, (model) => [
            [model.current, model.lifecycle + 1] as const,
            { current: undefined, lifecycle: model.lifecycle + 1 }
          ])
          yield* detach(previous)
          if ((yield* Ref.get(state)).lifecycle !== version) return false
          const connected = yield* restore(connect(version))
          const stored = yield* Ref.modify(state, (model) =>
            model.lifecycle === version ? [true, { ...model, current: connected }] : [false, model]
          )
          if (!stored) yield* detach(connected)
          return stored
        })
      )
    return { epoch, current: Ref.get(state).pipe(Effect.map((model) => model.current)), clear, start }
  })
export type PiConnection = Effect.Success<ReturnType<typeof makePiConnection>>
export function registerNanny(
  pi: ExtensionAPI,
  connect: (version: number, epoch: string) => Effect.Effect<PiController, unknown>
) {
  const connection = Effect.runSync(makePiConnection())
  pi.on("session_start", (_event, ctx) =>
    piCommand(
      connection
        .start((version) => connect(version, connection.epoch))
        .pipe(
          Effect.flatMap((connected) =>
            Effect.sync(() => {
              if (connected) ctx.ui.setStatus("pi-nanny", "nanny: Connected")
            })
          ),
          Effect.catch((error) => Effect.sync(() => ctx.ui.notify(String(error), "error")))
        )
    )
  )
  pi.on("session_shutdown", () => piCommand(connection.clear()))
  const report = (type: "start" | "settled") =>
    piCommand(
      Effect.gen(function* () {
        const owner = yield* connection.current
        if (owner !== undefined) yield* owner.event(type)
      })
    )
  pi.on("agent_start", () => report("start"))
  pi.on("agent_settled", () => report("settled"))
  pi.registerCommand("nanny", {
    description: "attach <registered target ID>, detach, status",
    handler: (args, ctx) =>
      piCommand(
        Effect.gen(function* () {
          const owner = yield* connection.current
          if (owner === undefined) return yield* fail("Configure NANNY_INSTANCE and register with the Mac controller")
          const [command, target, extra] = args.trim().split(/\s+/)
          if (command === "detach") yield* owner.detach()
          else if (command === "attach" && target !== undefined && extra === undefined) yield* owner.attach(target)
          else if (command !== "status") return yield* fail("Usage: /nanny attach TARGET_ID | detach | status")
          ctx.ui.notify(yield* owner.status(), "info")
        }).pipe(Effect.catch((error) => Effect.sync(() => ctx.ui.notify(String(error), "error"))))
      )
  })
}
export default function extension(pi: ExtensionAPI) {
  registerNanny(pi, (version, enrollmentEpoch) =>
    Effect.gen(function* () {
      const configured = Option.getOrUndefined(yield* Config.option(Config.String("NANNY_INSTANCE")))
      const config = Option.getOrUndefined(yield* Config.option(Config.String("NANNY_CONFIG")))
      if (config === undefined && configured === undefined)
        return yield* fail("Set NANNY_INSTANCE to the registered Pi instance ID")
      const enrollment =
        config !== undefined
          ? yield* enrollPi(config, version, enrollmentEpoch)
          : configured !== undefined
            ? yield* renewPi(configured, version, enrollmentEpoch)
            : undefined
      if (enrollment === undefined) return yield* fail("Set NANNY_INSTANCE to the registered Pi instance ID")
      const { id, registration } = enrollment
      return {
        attach: (target: string) => client({ op: "attach", id, target, registration }).pipe(Effect.asVoid),
        detach: () => client({ op: "detach", id, registration }).pipe(Effect.asVoid),
        event: (type: "start" | "settled") =>
          client({
            op: "hook",
            id,
            event: type === "start" ? { type } : { type, outcome: "unknown" },
            registration
          }).pipe(Effect.asVoid),
        status: () => client({ op: "status", id, registration })
      }
    })
  )
}
