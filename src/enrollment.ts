import { readFile as readFileCallback, readlink as readlinkCallback } from "node:fs"
import { Config, Data, Effect, Schema } from "effect"
import { client } from "./http.js"
import { AgentKind, DaemonThread, InstanceId, RexAddress, RegisteredInstance } from "./model.js"
import { nativeSnapshot } from "./identity.js"
import { findAncestor, inspectProcess } from "./process-tree.js"
class EnrollmentError extends Data.TaggedError("EnrollmentError")<{ readonly message: string }> {}

const readFile = (path: string, encoding: "utf8") =>
  Effect.callback<string, Error>((resume) => {
    readFileCallback(path, encoding, (error, value) => resume(error ? Effect.fail(error) : Effect.succeed(value)))
  })
const readlink = (path: string) =>
  Effect.callback<string, Error>((resume) => {
    readlinkCallback(path, (error, value) => resume(error ? Effect.fail(error) : Effect.succeed(value)))
  })

const PaneConfig = Schema.Struct({
  id: InstanceId,
  kind: AgentKind,
  address: RexAddress,
  containerId: Schema.optional(Schema.String),
  logicalSessionId: Schema.optional(Schema.String)
})
const Hook = Schema.Struct({
  hook_event_name: Schema.String,
  session_id: InstanceId,
  turn_id: Schema.optional(Schema.String),
  prompt_id: Schema.optional(Schema.String),
  transcript_path: Schema.String
})
export const nativeIdentity = Effect.fn("nativeIdentity")(function* (pid: number) {
  const current = yield* nativeSnapshot(pid)
  return { _tag: "Native" as const, pid, start: current.start, executable: current.executable, tty: current.tty }
})
export const ancestor = Effect.fn("ancestor")(function* (kind: string, parentPid: number) {
  return (yield* findAncestor([kind], parentPid, inspectProcess)).pid
})
export const runtimeHook = Effect.fn("runtimeHook")(function* (configPath: string, raw: unknown) {
  const config = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(PaneConfig))(
    yield* readFile(configPath, "utf8")
  )
  const hook = yield* Schema.decodeUnknownEffect(Hook)(raw)
  if (!selectedSession(config.logicalSessionId, hook.session_id)) return
  const identity = yield* runtimeIdentity(yield* ancestor(config.kind, process.ppid), config.containerId)
  yield* reportHook(
    { ...config, identity, logicalSessionId: hook.session_id, transcriptPath: hook.transcript_path },
    hook
  )
})
const outcomes: Readonly<Record<string, "completed" | "failed">> = { Stop: "completed", StopFailure: "failed" }
export const reportHook = Effect.fn("reportHook")(function* (instance: RegisteredInstance, hook: typeof Hook.Type) {
  const { hook_event_name: name } = hook
  const register = client({ op: "register", instance })
  if (name === "SessionStart") return yield* Effect.asVoid(register)
  const outcome = outcomes[name]
  if (outcome === undefined && name !== "UserPromptSubmit")
    return yield* new EnrollmentError({ message: "Unsupported runtime hook" })
  const attribution = {
    sessionId: hook.session_id,
    transcriptPath: hook.transcript_path,
    runId: hook.turn_id ?? hook.prompt_id
  }
  const report = client({
    op: "hook",
    id: instance.id,
    origin: instance.identity,
    event: outcome === undefined ? { type: "start", attribution } : { type: "stop", outcome, attribution }
  })
  // A restarted controller knows nobody. Every hook identifies its agent as fully as SessionStart does.
  yield* report.pipe(
    Effect.catchIf(
      ({ message }) => message.includes("Unknown registration"),
      () => Effect.andThen(register, report)
    )
  )
})
const startTickIndex = 19
const runtimeIdentity = Effect.fn("runtimeIdentity")(function* (pid: number, containerId: string | undefined) {
  if (containerId === undefined) return yield* nativeIdentity(pid)
  const stat = yield* readFile(`/proc/${pid}/stat`, "utf8")
  const start = stat
    .slice(stat.lastIndexOf(")") + 1)
    .trim()
    .split(/\s+/)[startTickIndex]
  if (start === undefined) return yield* Effect.fail(new EnrollmentError({ message: "Malformed process stat" }))
  return {
    _tag: "Docker" as const,
    containerId,
    pid,
    start,
    executable: yield* readlink(`/proc/${pid}/exe`),
    tty: yield* readlink(`/proc/${pid}/fd/0`)
  }
})
export const daemonWorker = Effect.fn("daemonWorker")(function* (path: string) {
  const threadId = yield* Config.String("CODEX_THREAD_ID").pipe(
    Effect.mapError(
      () => new EnrollmentError({ message: "CODEX_THREAD_ID is not set. Run nanny enroll inside the Codex worker" })
    )
  )
  const file = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)))(
    yield* readFile(path, "utf8")
  )
  return yield* Schema.decodeUnknownEffect(DaemonThread)({ ...file, threadId })
})
export const PiEnrollment = Schema.Struct({
  id: InstanceId.pipe(Schema.brand("InstanceId")),
  registration: Schema.String.check(Schema.isNonEmpty()).pipe(Schema.brand("ControllerRegistration"))
})
export type PiEnrollment = typeof PiEnrollment.Type
const enrollPiInstance = Effect.fn("enrollPiInstance")(function* (
  instance: RegisteredInstance,
  enrollmentRevision: number,
  enrollmentEpoch: string
) {
  if (instance.kind !== "pi")
    return yield* Effect.fail(new EnrollmentError({ message: "Pi config must select kind pi" }))
  const response = yield* client({ op: "register", instance: { ...instance, enrollmentRevision, enrollmentEpoch } })
  const registration = (yield* Schema.decodeUnknownEffect(
    Schema.fromJsonString(Schema.Struct({ result: Schema.Struct({ registration: Schema.String }) }))
  )(response)).result.registration
  return yield* Schema.decodeUnknownEffect(PiEnrollment)({ id: instance.id, registration })
})
export const enrollPi = Effect.fn("enrollPi")(function* (
  path: string,
  enrollmentRevision: number,
  enrollmentEpoch: string
) {
  const config = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(PaneConfig))(yield* readFile(path, "utf8"))
  const identity = yield* runtimeIdentity(process.pid, config.containerId)
  return yield* enrollPiInstance(
    { id: config.id, kind: config.kind, address: config.address, identity },
    enrollmentRevision,
    enrollmentEpoch
  )
})
export const renewPi = Effect.fn("renewPi")(function* (
  id: string,
  enrollmentRevision: number,
  enrollmentEpoch: string
) {
  const response = yield* client({ op: "status", id })
  const instance = (yield* Schema.decodeUnknownEffect(
    Schema.fromJsonString(Schema.Struct({ result: Schema.Struct({ instance: RegisteredInstance }) }))
  )(response)).result.instance
  return yield* enrollPiInstance(instance, enrollmentRevision, enrollmentEpoch)
})

export function selectedSession(expected: string | undefined, actual: string) {
  return expected === undefined || expected === actual
}
