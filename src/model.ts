import { Schema } from "effect"

export const RexAddress = Schema.Struct({ server: Schema.String, sessionId: Schema.String, blockId: Schema.String })
export type RexAddress = typeof RexAddress.Type
const NativeIdentity = Schema.Struct({
  _tag: Schema.Literal("Native"),
  pid: Schema.Number,
  start: Schema.String,
  executable: Schema.String,
  tty: Schema.String
})
const DockerIdentity = Schema.Struct({
  _tag: Schema.Literal("Docker"),
  containerId: Schema.String,
  ownerPid: Schema.optional(Schema.Number),
  pid: Schema.Number,
  start: Schema.String,
  executable: Schema.String,
  tty: Schema.String
})
export const VerifiedProcessIdentity = Schema.Union([NativeIdentity, DockerIdentity])
export type VerifiedProcessIdentity = typeof VerifiedProcessIdentity.Type
export const AgentKind = Schema.Literals(["pi", "codex", "claude"])
export type AgentKind = typeof AgentKind.Type
export const RegisteredInstance = Schema.Struct({
  id: Schema.String,
  kind: AgentKind,
  address: RexAddress,
  identity: VerifiedProcessIdentity
})
export type RegisteredInstance = typeof RegisteredInstance.Type
export type Outcome = "completed" | "failed" | "interrupted" | "unknown"
export type DeliveryResult =
  | { readonly _tag: "Detached" | "Attached" }
  | { readonly _tag: "HandedOff"; readonly outcome: Outcome }
  | { readonly _tag: "Failed" | "Unknown"; readonly message: string }
export interface Candidate {
  readonly activity: number
  readonly outcome: Outcome
}
export interface Binding {
  readonly target: RegisteredInstance
  readonly generation: number
}
export interface SourceState {
  readonly instance: RegisteredInstance
  activity: number
  generation: number
  binding: Binding | undefined
  candidate: Candidate | undefined
  lastAttempt: { readonly generation: number; result: DeliveryResult } | undefined
  result: DeliveryResult
}
export function paneKey(address: RexAddress): string {
  return JSON.stringify([address.server, address.blockId])
}
