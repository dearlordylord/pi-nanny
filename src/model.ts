import { Schema } from "effect"

export const InstanceId = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9:_.-]{0,127}$/u))
const Pid = Schema.Number.check(Schema.isInt(), Schema.isGreaterThan(0))
export const RexAddress = Schema.Struct({ server: Schema.String, sessionId: Schema.String, blockId: Schema.String })
export type RexAddress = typeof RexAddress.Type
const ContainerId = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u))
const NativeIdentity = Schema.Struct({
  _tag: Schema.Literal("Native"),
  pid: Pid,
  start: Schema.String,
  executable: Schema.String,
  tty: Schema.String
})
const DockerIdentity = Schema.Struct({
  _tag: Schema.Literal("Docker"),
  containerId: ContainerId,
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
export const TerminalInstance = Schema.Struct({
  id: InstanceId,
  kind: AgentKind,
  address: RexAddress,
  logicalSessionId: Schema.optional(Schema.String),
  transcriptPath: Schema.optional(Schema.String),
  enrollmentEpoch: Schema.optional(Schema.String),
  enrollmentRevision: Schema.optional(Schema.Number.check(Schema.isInt(), Schema.isGreaterThan(0))),
  identity: VerifiedProcessIdentity
})
export type TerminalInstance = typeof TerminalInstance.Type
export const DaemonEndpoint = Schema.Struct({
  socketPath: Schema.String.check(Schema.isPattern(/^\//u)),
  containerId: Schema.optional(ContainerId)
})
export type DaemonEndpoint = typeof DaemonEndpoint.Type
export const DaemonThread = Schema.Struct({
  id: InstanceId,
  kind: Schema.Literal("codex"),
  daemon: DaemonEndpoint,
  threadId: Schema.String.check(Schema.isPattern(/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u))
})
export type DaemonThread = typeof DaemonThread.Type
export const RegisteredInstance = Schema.Union([TerminalInstance, DaemonThread])
export type RegisteredInstance = typeof RegisteredInstance.Type
export function isDaemonThread(instance: RegisteredInstance): instance is DaemonThread {
  return "daemon" in instance
}
export const Attribution = Schema.Struct({
  sessionId: Schema.String,
  transcriptPath: Schema.String,
  runId: Schema.optional(Schema.String)
})
export type Attribution = typeof Attribution.Type
export type Outcome = "completed" | "failed" | "interrupted" | "unknown"
export type DeliveryResult =
  | { readonly _tag: "Detached" | "Attached" | "Waiting" }
  | { readonly _tag: "HandedOff"; readonly outcome: Outcome }
  | { readonly _tag: "Failed" | "Unknown"; readonly message: string }
export interface Candidate {
  readonly outcome: Outcome
}
export interface Binding {
  readonly target: RegisteredInstance
  readonly generation: number
}
export interface Attempt {
  readonly serial: number
  readonly generation: number
  readonly result: DeliveryResult
}
export interface SourceState {
  readonly attribution: Attribution | undefined
  readonly registration: string
  readonly instance: RegisteredInstance
  readonly activity: number
  readonly generation: number
  readonly binding: Binding | undefined
  readonly candidate: Candidate | undefined
  readonly lastAttempt: Attempt | undefined
  readonly result: DeliveryResult
}
export function occupantKey(instance: RegisteredInstance): string {
  return isDaemonThread(instance) ? instance.threadId : instance.address.blockId
}
