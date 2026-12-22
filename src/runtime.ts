import { Effect, Schema, Option } from "effect"
import type { ControllerPort } from "./controller.js"
import type { RegisteredInstance } from "./model.js"
import { bracketedPaste, emptyComposer } from "./receiver.js"
import type { RexApi } from "./rex.js"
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
export function rootRecord(instance: RegisteredInstance, record: StatusRecord): boolean {
  return (
    (record.id === undefined || record.id === "") &&
    record.app !== "nanny" &&
    record.owner.pid === (instance.identity._tag === "Docker" ? instance.identity.ownerPid : instance.identity.pid) &&
    (record.effective_app ?? record.app) === (instance.kind === "claude" ? "claude-code" : instance.kind)
  )
}
export const statusRecords = Effect.fn("statusRecords")(function* (instance: RegisteredInstance, rex: RexApi) {
  const raw = yield* rex.request(instance.address, { type: "status" })
  return (yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Status))(raw)).records.filter((row) =>
    rootRecord(instance, row)
  )
})
export function receiverPort(rex: RexApi, verify: ControllerPort["verify"]): ControllerPort {
  return {
    verify,
    ready: Effect.fn("receiver.ready")(function* (instance) {
      if (instance.kind === "pi") return yield* Effect.fail(new Error("Pi is not a receiver"))
      const records = yield* statusRecords(instance, rex)
      if (records.length !== 1 || !["done", "idle"].includes(records[0]?.state ?? ""))
        return yield* Effect.fail(new Error("Receiver is busy or has no qualified root status"))
      const screen = yield* rex.request(instance.address, { type: "capture" })
      if (!emptyComposer(screen, instance.kind))
        return yield* Effect.fail(new Error("Receiver has a draft or unsupported composer"))
    }),
    paste: Effect.fn("receiver.paste")(function* (instance, text) {
      const data = yield* bracketedPaste(text)
      const raw = yield* rex.request(instance.address, { type: "paste", data })
      const receipt = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Receipt))(raw)
      if (receipt.bytes_written !== Buffer.byteLength(data)) return yield* Effect.fail(new Error("Incomplete paste"))
    }),
    enter: (instance) => rex.request(instance.address, { type: "enter" }).pipe(Effect.asVoid)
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
export function normalizeEvent(raw: unknown, instance: RegisteredInstance): TerminalEvent | undefined {
  const decoded = Schema.decodeUnknownOption(Event)(raw)
  if (Option.isNone(decoded)) return
  const envelope = decoded.value.payload.event
  const event = envelope.payload
  if (envelope.type !== "block_event" || event.block_id !== instance.address.blockId) return
  if (event.name === "program_status_removed") {
    const removed = Schema.decodeUnknownOption(Removed)(event.payload)
    if (Option.isSome(removed) && removed.value.ids.includes("")) return { type: "invalidate" }
  }
  if (event.name !== "program_status_changed") return
  const decodedChange = Schema.decodeUnknownOption(Changed)(event.payload)
  if (Option.isNone(decodedChange)) return
  const changed = decodedChange.value
  if (changed.id !== "" || !rootRecord(instance, changed.record)) return
  return changed.record.state === "working" ? { type: "invalidate" } : { type: "status", record: changed.record }
}
export function subscribe(
  instance: RegisteredInstance,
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
