import { Effect, Schema, Option } from "effect"
import type { RegisteredInstance } from "./model.js"
import type { ObservationEvent } from "./observation.js"
import type { RexApi } from "./rex.js"

// An agent waits at its prompt in each of these states, also after a turn that failed.
export const stopped: readonly string[] = ["done", "idle", "error"]
// A turn is over while a command that it started still runs. Claude Code reports this as working, with a note.
const background = "background"
export const atPrompt: readonly string[] = [...stopped, background]
const backgroundNote = /^\d+ .+ still running$/u
const Record = Schema.Struct({
  id: Schema.optional(Schema.String),
  state: Schema.String,
  msg: Schema.optional(Schema.String),
  app: Schema.optional(Schema.String),
  effective_app: Schema.optional(Schema.String),
  owner: Schema.Struct({ pid: Schema.Number }),
  updated_at: Schema.String
})
export type StatusRecord = typeof Record.Type
const settled = (record: StatusRecord): StatusRecord =>
  record.state === "working" && backgroundNote.test(record.msg ?? "") ? { ...record, state: background } : record
const Status = Schema.Struct({ records: Schema.Array(Record) })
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
  const { records } = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Status))(raw)
  return records.filter((row) => rootRecord(instance, row)).map(settled)
})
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
const Closed = Schema.Struct({
  payload: Schema.Struct({
    event: Schema.Struct({ type: Schema.Literal("block_closed"), payload: Schema.Struct({ block_id: Schema.String }) })
  })
})
export type TerminalEvent = ObservationEvent | { readonly type: "moved" }
export function normalizeEvent(raw: unknown, instance: RegisteredInstance): TerminalEvent | undefined {
  const closed = Schema.decodeUnknownOption(Closed)(raw)
  if (Option.isSome(closed))
    return closed.value.payload.event.payload.block_id === instance.address.blockId ? { type: "moved" } : undefined
  const decoded = Schema.decodeUnknownOption(Event)(raw)
  if (Option.isNone(decoded)) return
  const envelope = decoded.value.payload.event
  const event = envelope.payload
  if (envelope.type !== "block_event" || event.block_id !== instance.address.blockId) return
  return normalizePayload(event.name, event.payload, instance)
}
function normalizePayload(name: string, payload: unknown, instance: RegisteredInstance): TerminalEvent | undefined {
  if (name === "program_status_removed") {
    const removed = Schema.decodeUnknownOption(Removed)(payload)
    return Option.isSome(removed) && removed.value.ids.includes("") ? { type: "working" } : undefined
  }
  if (name !== "program_status_changed") return
  const decodedChange = Schema.decodeUnknownOption(Changed)(payload)
  if (Option.isNone(decodedChange)) return
  const changed = decodedChange.value
  if (!changedRoot(instance, changed)) return
  const activity = settled(changed.record)
  return activity.state === "working" ? { type: "working" } : { type: "waiting", activity }
}
function changedRoot(instance: RegisteredInstance, changed: typeof Changed.Type): boolean {
  return changed.id === "" && rootRecord(instance, changed.record)
}
