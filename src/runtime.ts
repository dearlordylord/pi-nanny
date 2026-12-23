import { Data, Effect, Schema, Option } from "effect"
import type { ControllerPort } from "./controller.js"
import { DeliveryError } from "./controller.js"
import type { RegisteredInstance, TerminalInstance } from "./model.js"
import { bracketedPaste, emptyComposer } from "./receiver.js"
import type { RexApi } from "./rex.js"
class RuntimeError extends Data.TaggedError("RuntimeError")<{ readonly message: string }> {}

const Record = Schema.Struct({
  id: Schema.optional(Schema.String),
  state: Schema.String,
  app: Schema.optional(Schema.String),
  effective_app: Schema.optional(Schema.String),
  owner: Schema.Struct({ pid: Schema.Number }),
  updated_at: Schema.String
})
export type StatusRecord = typeof Record.Type
const Status = Schema.Struct({ records: Schema.Array(Record) })
const Receipt = Schema.Struct({ bytes_written: Schema.Number })
export function rootRecord(instance: TerminalInstance, record: StatusRecord): boolean {
  return (
    (record.id === undefined || record.id === "") &&
    record.app !== "nanny" &&
    record.owner.pid === (instance.identity._tag === "Docker" ? instance.identity.ownerPid : instance.identity.pid) &&
    (record.effective_app ?? record.app) === (instance.kind === "claude" ? "claude-code" : instance.kind)
  )
}
export const statusRecords = Effect.fn("statusRecords")(function* (instance: TerminalInstance, rex: RexApi) {
  const raw = yield* rex.request(instance.address, { type: "status" })
  return (yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Status))(raw)).records.filter((row) =>
    rootRecord(instance, row)
  )
})
const delivery = <A, E>(operation: string, effect: Effect.Effect<A, E>) =>
  effect.pipe(Effect.mapError((cause) => new DeliveryError({ operation, cause })))
export function receiverPort<E, F>(
  rex: RexApi,
  verify: (instance: RegisteredInstance) => Effect.Effect<void, E>,
  deliver: (...args: Parameters<ControllerPort["deliver"]>) => Effect.Effect<void, F>
): ControllerPort {
  return {
    deliver: (...args) => delivery("deliver", deliver(...args)),
    verify: (instance) => delivery("verify", verify(instance)),
    ready: (instance) =>
      delivery(
        "ready",
        Effect.gen(function* () {
          if (instance.kind === "pi") return yield* Effect.fail(new RuntimeError({ message: "Pi is not a receiver" }))
          const records = yield* statusRecords(instance, rex)
          if (records.length !== 1 || !["done", "idle"].includes(records[0]?.state ?? ""))
            return yield* Effect.fail(new RuntimeError({ message: "Receiver is busy or has no qualified root status" }))
          const screen = yield* rex.request(instance.address, { type: "capture" })
          if (!emptyComposer(screen, instance.kind))
            return yield* Effect.fail(new RuntimeError({ message: "Receiver has a draft or unsupported composer" }))
        })
      ),
    paste: (instance, text) =>
      delivery(
        "paste",
        Effect.gen(function* () {
          const data = yield* bracketedPaste(text)
          const raw = yield* rex.request(instance.address, { type: "paste", data })
          const receipt = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Receipt))(raw)
          if (receipt.bytes_written !== Buffer.byteLength(data))
            return yield* Effect.fail(new RuntimeError({ message: "Incomplete paste" }))
        })
      ),
    enter: (instance) => delivery("enter", rex.request(instance.address, { type: "enter" }).pipe(Effect.asVoid))
  }
}
const Event = Schema.Struct({
  payload: Schema.Struct({
    event: Schema.Struct({
      type: Schema.String,
      payload: Schema.Struct({ block_id: Schema.String, name: Schema.String, payload: Schema.Unknown })
    })
  })
})
const Changed = Schema.Struct({ id: Schema.String, record: Record })
const Removed = Schema.Struct({ ids: Schema.Array(Schema.String) })
export type TerminalEvent = { readonly type: "invalidate" } | { readonly type: "status"; readonly record: StatusRecord }
export function normalizeEvent(raw: unknown, instance: TerminalInstance): TerminalEvent | undefined {
  const decoded = Schema.decodeUnknownOption(Event)(raw)
  if (Option.isNone(decoded)) return
  const envelope = decoded.value.payload.event
  const event = envelope.payload
  if (envelope.type !== "block_event" || event.block_id !== instance.address.blockId) return
  return normalizePayload(event.name, event.payload, instance)
}
function normalizePayload(name: string, payload: unknown, instance: TerminalInstance): TerminalEvent | undefined {
  if (name === "program_status_removed") {
    const removed = Schema.decodeUnknownOption(Removed)(payload)
    return Option.isSome(removed) && removed.value.ids.includes("") ? { type: "invalidate" } : undefined
  }
  if (name !== "program_status_changed") return
  const decodedChange = Schema.decodeUnknownOption(Changed)(payload)
  if (Option.isNone(decodedChange)) return
  const changed = decodedChange.value
  if (!changedRoot(instance, changed)) return
  return changed.record.state === "working" ? { type: "invalidate" } : { type: "status", record: changed.record }
}
function changedRoot(instance: TerminalInstance, changed: typeof Changed.Type): boolean {
  return changed.id === "" && rootRecord(instance, changed.record)
}

export function subscribe(
  instance: TerminalInstance,
  receive: (event: TerminalEvent) => void,
  failed: () => void,
  rex: RexApi
) {
  return rex.watch(
    instance.address,
    (raw) => {
      const event = normalizeEvent(raw, instance)
      if (event !== undefined) receive(event)
    },
    failed
  )
}
