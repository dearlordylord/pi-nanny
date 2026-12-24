import { Schema } from "effect"
import type { Goal } from "./goal.js"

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
  // The Docker client in the pane. Its start time tells it from a later process with the same number.
  ownerPid: Schema.optional(Pid),
  ownerStart: Schema.optional(Schema.String),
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
export const isObservedThread = (participant: Participant): participant is ObservedThread => "thread" in participant
export const DaemonEndpoint = Schema.Struct({
  socketPath: Schema.String.check(Schema.isPattern(/^\//u)),
  containerId: Schema.optional(ContainerId)
})
export type DaemonEndpoint = typeof DaemonEndpoint.Type
// A thread that enrolled itself from a shared Codex daemon. As a reviewer it receives notifications through the daemon.
export const DaemonThread = Schema.Struct({
  id: InstanceId,
  kind: Schema.Literal("codex"),
  daemon: DaemonEndpoint,
  threadId: Schema.String.check(Schema.isPattern(/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u))
})
export type DaemonThread = typeof DaemonThread.Type
export type Participant = RegisteredInstance | ObservedThread | DaemonThread
export function isDaemonThread(participant: Participant): participant is DaemonThread {
  return "daemon" in participant
}
export function isTerminal(participant: Participant): participant is RegisteredInstance {
  return "address" in participant
}
// The prompt of Pi is not qualified. Threads have none, and RoboNanny starts no turns in a worker's thread.
export const acceptsInput = (participant: Participant) => isTerminal(participant) && participant.kind !== "pi"
export const Attribution = Schema.Struct({
  sessionId: Schema.String,
  transcriptPath: Schema.String,
  runId: Schema.optional(Schema.String)
})
export type Attribution = typeof Attribution.Type
// A blocked turn has not ended: it waits for an approval, a login or an answer.
// A turn in the background has ended, but a command that it started still runs.
export type Outcome = "completed" | "failed" | "interrupted" | "unknown" | "blocked" | "background"
// How supervision of a worker ends for good. A disconnected worker lost its terminal, but its process still runs.
// A replaced worker lost its registration to another process or conversation, whatever became of itself.
export type Ending = "exited" | "disconnected" | "replaced"
export const isEnding = (outcome: Outcome | Ending | undefined): outcome is Ending =>
  outcome === "exited" || outcome === "disconnected" || outcome === "replaced"
export type DeliveryResult =
  | { readonly _tag: "Detached" | "Attached" }
  | { readonly _tag: "HandedOff"; readonly outcome: Outcome | Ending }
  | { readonly _tag: "Failed" | "Withheld" | "Unknown"; readonly message: string }
export interface Candidate {
  readonly outcome: Outcome | Ending
}
export interface Binding {
  readonly target: Participant
  readonly generation: number
  readonly goal?: Goal | undefined
}
export interface SourceState {
  // Set once, from positive evidence. A failed check never sets it.
  readonly ended?: Ending | undefined
  readonly continuation?: DeliveryResult | undefined
  readonly deferred?: Candidate | undefined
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
