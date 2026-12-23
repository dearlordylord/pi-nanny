import { Schema } from "effect"

export const InstanceId = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9:_.-]{0,127}$/u))
const Pid = Schema.Number.check(Schema.isInt(), Schema.isGreaterThan(0))
export const RexAddress = Schema.Struct({ server: Schema.String, sessionId: Schema.String, blockId: Schema.String })
export type RexAddress = typeof RexAddress.Type
const NativeIdentity = Schema.Struct({
  _tag: Schema.Literal("Native"),
  pid: Pid,
  start: Schema.String,
  executable: Schema.String,
  tty: Schema.String
})
const DockerIdentity = Schema.Struct({
  _tag: Schema.Literal("Docker"),
  containerId: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u)),
  ownerPid: Schema.optional(Pid),
  pid: Pid,
  start: Schema.String,
  executable: Schema.String,
  tty: Schema.String
})
export const VerifiedProcessIdentity = Schema.Union([NativeIdentity, DockerIdentity])
export type VerifiedProcessIdentity = typeof VerifiedProcessIdentity.Type
export const AgentKind = Schema.Literals(["pi", "codex", "claude"])
export type AgentKind = typeof AgentKind.Type
export const RegisteredInstance = Schema.Struct({
  id: InstanceId,
  kind: AgentKind,
  address: RexAddress,
  logicalSessionId: Schema.optional(Schema.String),
  stopSource: Schema.optional(Schema.Literals(["hooks", "terminal"])),
  transcriptPath: Schema.optional(Schema.String),
  enrollmentEpoch: Schema.optional(Schema.String),
  enrollmentRevision: Schema.optional(Schema.Number.check(Schema.isInt(), Schema.isGreaterThan(0))),
  identity: VerifiedProcessIdentity
})
export type RegisteredInstance = typeof RegisteredInstance.Type
// A conversation observed through its own server. It has no process or terminal that could receive input.
export const ObservedThread = Schema.Struct({
  id: InstanceId,
  kind: Schema.Literal("codex"),
  thread: Schema.Struct({
    endpoint: Schema.String.check(Schema.isPattern(/^\/[^\s:?#%]+$/u)),
    threadId: Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{1,128}$/u))
  })
})
export type ObservedThread = typeof ObservedThread.Type
export type Participant = RegisteredInstance | ObservedThread
export function isTerminal(participant: Participant): participant is RegisteredInstance {
  return "address" in participant
}
export const Attribution = Schema.Struct({
  sessionId: Schema.String,
  transcriptPath: Schema.String,
  runId: Schema.optional(Schema.String)
})
export type Attribution = typeof Attribution.Type
export type Outcome = "completed" | "failed" | "interrupted" | "unknown"
export type DeliveryResult =
  | { readonly _tag: "Detached" | "Attached" }
  | { readonly _tag: "HandedOff"; readonly outcome: Outcome }
  | { readonly _tag: "Failed" | "Withheld" | "Unknown"; readonly message: string }
export interface Candidate {
  readonly outcome: Outcome
}
export interface Binding {
  readonly target: Participant
  readonly generation: number
}
export interface SourceState {
  readonly continuation?: DeliveryResult | undefined
  readonly deferred?: Candidate | undefined
  // Text that reached the reviewer's prompt without Enter, and the stop it announced.
  readonly withheld?: { readonly text: string; readonly activity: number } | undefined
  // The reviewer has already read the review of the current stop.
  readonly reviewed?: boolean | undefined
  readonly attribution: Attribution | undefined
  readonly registration: string
  readonly instance: Participant
  readonly activity: number
  readonly generation: number
  readonly binding: Binding | undefined
  readonly candidate: Candidate | undefined
  readonly lastAttempt: { readonly generation: number; readonly result: DeliveryResult } | undefined
  readonly result: DeliveryResult
}
export function paneKey(address: RexAddress): string {
  return address.blockId
}
