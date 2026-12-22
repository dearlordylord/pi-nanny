import { Schema } from "effect"
import { spawn } from "node:child_process"
import { createInterface } from "node:readline"
import type { ControllerPort } from "./controller.js"
import type { RegisteredInstance } from "./model.js"
import { verifyIdentity } from "./identity.js"
import { bracketedPaste, emptyComposer } from "./receiver.js"
import { rexCall } from "./transport.js"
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
export async function statusRecords(instance: RegisteredInstance) {
  const raw = await rexCall(instance.address, ["block", "call", "program_status", "{}"])
  return Schema.decodeUnknownSync(Schema.fromJsonString(Status))(raw).records.filter((row) => rootRecord(instance, row))
}
export const runtimePort: ControllerPort = {
  verify: verifyIdentity,
  ready: async (instance) => {
    if (instance.kind === "pi") throw new Error("Pi is not a receiver")
    const records = await statusRecords(instance)
    if (records.length !== 1 || !["done", "idle"].includes(records[0]?.state ?? ""))
      throw new Error("Receiver is busy or has no qualified root status")
    const screen = await rexCall(instance.address, ["capture", "--trim", "--unwrap"])
    if (!emptyComposer(screen, instance.kind)) throw new Error("Receiver has a draft or unsupported composer")
  },
  paste: async (instance, text) => {
    const data = bracketedPaste(text)
    const raw = await rexCall(instance.address, ["block", "call", "write", JSON.stringify({ data })])
    const receipt = Schema.decodeUnknownSync(Schema.fromJsonString(Receipt))(raw)
    if (receipt.bytes_written !== Buffer.byteLength(data)) throw new Error("Incomplete paste")
  },
  enter: async (instance) => {
    await rexCall(instance.address, ["send-key", "enter"])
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
  const envelope = Schema.decodeUnknownSync(Event)(raw).payload.event
  const event = envelope.payload
  if (envelope.type !== "block_event" || event.block_id !== instance.address.blockId) return
  return normalizePayload(event.name, event.payload, instance)
}
function normalizePayload(name: string, payload: unknown, instance: RegisteredInstance): TerminalEvent | undefined {
  if (name === "program_status_removed") {
    if (Schema.decodeUnknownSync(Removed)(payload).ids.includes("")) return { type: "invalidate" }
  }
  if (name !== "program_status_changed") return
  const changed = Schema.decodeUnknownSync(Changed)(payload)
  if (changed.id !== "" || !rootRecord(instance, changed.record)) return
  return changed.record.state === "working" ? { type: "invalidate" } : { type: "status", record: changed.record }
}
export function subscribe(instance: RegisteredInstance, receive: (event: TerminalEvent) => void, failed: () => void) {
  const child = spawn(
    "rex",
    ["--server", instance.address.server, "events", "-s", instance.address.sessionId, "--json"],
    { stdio: ["ignore", "pipe", "ignore"] }
  )
  const lines = createInterface({ input: child.stdout })
  lines.on("line", (line) => {
    try {
      const event = normalizeEvent(JSON.parse(line), instance)
      if (event !== undefined) receive(event)
    } catch {
      /* Unrelated Rex event envelopes are outside this adapter. */
    }
  })
  child.on("error", failed)
  child.on("exit", failed)
  return () => {
    lines.close()
    child.kill()
  }
}
