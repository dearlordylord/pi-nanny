import { Data, Effect, Layer, Schema } from "effect"
import { Delivery, DeliveryError, terminalDelivery } from "./delivery.js"
import { Identity } from "./identity.js"
import { isTerminal } from "./model.js"
import type { Participant, RegisteredInstance } from "./model.js"
import { bracketedPaste, composerHolds, emptyComposer } from "./receiver.js"
import { Rex } from "./rex.js"
import type { RexApi } from "./rex.js"
import { atPrompt, statusRecords } from "./runtime.js"
class RouteError extends Data.TaggedError("RouteError")<{ readonly message: string }> {}
const Receipt = Schema.Struct({ bytes_written: Schema.Number })
const terminal = <A, E>(
  operation: string,
  participant: Participant,
  run: (instance: RegisteredInstance) => Effect.Effect<A, E>
): Effect.Effect<A, DeliveryError> =>
  isTerminal(participant)
    ? run(participant).pipe(Effect.mapError((cause) => new DeliveryError({ operation, cause })))
    : Effect.fail(
        new DeliveryError({ operation, cause: new RouteError({ message: "Observed thread has no terminal route" }) })
      )
const idleScreen = Effect.fn("idleScreen")(function* (instance: RegisteredInstance, rex: RexApi) {
  if (instance.kind === "pi") return yield* new RouteError({ message: "Pi is not a receiver" })
  const records = yield* statusRecords(instance, rex)
  if (records.length !== 1 || !atPrompt.includes(records[0]?.state ?? ""))
    return yield* new RouteError({ message: "Receiver is busy or has no qualified root status" })
  return { screen: yield* rex.request(instance.address, { type: "capture" }), kind: instance.kind }
})
const ready = Effect.fn("ready")(function* (instance: RegisteredInstance, rex: RexApi) {
  const { kind, screen } = yield* idleScreen(instance, rex)
  if (!emptyComposer(screen, kind))
    return yield* new RouteError({ message: "Receiver has a draft or unsupported composer" })
})
const holds = Effect.fn("holds")(function* (instance: RegisteredInstance, rex: RexApi, text: string) {
  const { kind, screen } = yield* idleScreen(instance, rex)
  if (composerHolds(screen, kind, text)) return true
  if (emptyComposer(screen, kind)) return false
  return yield* new RouteError({ message: "Receiver has a draft beside or instead of the pasted notification" })
})
const paste = Effect.fn("paste")(function* (instance: RegisteredInstance, rex: RexApi, text: string) {
  const data = yield* bracketedPaste(text)
  const raw = yield* rex.request(instance.address, { type: "paste", data })
  const receipt = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Receipt))(raw)
  if (receipt.bytes_written !== Buffer.byteLength(data)) return yield* new RouteError({ message: "Incomplete paste" })
})
export const RexDeliveryLive = Layer.effect(
  Delivery,
  Effect.gen(function* () {
    const rex = yield* Rex
    const identity = yield* Identity
    return terminalDelivery({
      route: (participant) => (isTerminal(participant) ? participant.address.blockId : undefined),
      verify: (participant) => terminal("verify", participant, identity.verify),
      ready: (participant) => terminal("ready", participant, (instance) => ready(instance, rex)),
      holds: (participant, text) => terminal("holds", participant, (instance) => holds(instance, rex, text)),
      paste: (participant, text) => terminal("paste", participant, (instance) => paste(instance, rex, text)),
      enter: (participant) =>
        terminal("enter", participant, (instance) =>
          rex.request(instance.address, { type: "enter" }).pipe(Effect.asVoid)
        )
    })
  })
)
