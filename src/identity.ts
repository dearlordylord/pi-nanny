import { processExists, processGone, processSnapshot, processStart } from "./container-helper.js"
import { randomBytes } from "node:crypto"
import { Config, Context, Data, Effect, Layer, Schema } from "effect"
import type { Ending, RegisteredInstance, VerifiedProcessIdentity } from "./model.js"
import { Rex } from "./rex.js"
import type { RexApi } from "./rex.js"
import { command, CommandError, decodeOutput, processCommand } from "./transport.js"
export class IdentityFailure extends Data.TaggedError("IdentityFailure")<{ readonly message: string }> {}

const nonceBytes = 32
const Container = Schema.Array(Schema.Struct({ Id: Schema.String }))
const Runtime = Schema.Struct({
  protocol: Schema.Literal(1),
  alive: Schema.Literal(true),
  start: Schema.String,
  executable: Schema.String,
  tty: Schema.String,
  args: Schema.String
})
// The start time still tells a hidden process from the worker whose number it reuses.
const Hidden = Schema.Struct({ protocol: Schema.Literal(1), alive: Schema.Literal(true), start: Schema.String })
const Exited = Schema.Struct({ protocol: Schema.Literal(1), alive: Schema.Literal(false) })
const Status = Schema.Struct({
  records: Schema.Array(Schema.Struct({ id: Schema.optional(Schema.String), msg: Schema.optional(Schema.String) }))
})
const Processes = Schema.Struct({
  foreground: Schema.NullOr(Schema.Struct({ pid: Schema.Number, name: Schema.String })),
  child: Schema.NullOr(Schema.Struct({ pid: Schema.Number, name: Schema.String }))
})
export const helperPath = Config.String("NANNY_CONTAINER_EXECUTABLE").pipe(
  Config.withDefault("/opt/robonanny/nanny"),
  Effect.flatMap((path) =>
    path.startsWith("/")
      ? Effect.succeed(path)
      : Effect.fail(new IdentityFailure({ message: "Container executable must be absolute" }))
  )
)
const containerProcess = Effect.fn("containerProcess")(function* (containerId: string, pid: number) {
  const inspect = ["exec", containerId, yield* helperPath, "container-helper", "inspect", String(pid)]
  return yield* decodeOutput(
    "the container helper",
    Schema.Union([Runtime, Hidden, Exited])
  )(yield* command("docker", inspect))
})
const dockerRuntime = Effect.fn("dockerRuntime")(function* (identity: VerifiedProcessIdentity) {
  if (identity._tag !== "Docker")
    return yield* Effect.fail(new IdentityFailure({ message: "Expected Docker identity" }))
  const raw = yield* command("docker", ["inspect", identity.containerId])
  const containers = yield* decodeOutput("docker inspect", Container)(raw)
  if (containers.length !== 1 || containers[0]?.Id !== identity.containerId)
    return yield* Effect.fail(new IdentityFailure({ message: "Container changed" }))
  const current = yield* containerProcess(identity.containerId, identity.pid)
  if (!current.alive) return yield* new IdentityFailure({ message: "Process exited" })
  if (!("executable" in current)) return yield* new IdentityFailure({ message: "Process cannot be inspected" })
  return current
})
export const processField = (pid: number, name: string) =>
  Effect.map(processCommand("ps", ["-p", String(pid), "-o", `${name}=`]), (output) => output.trim())
// The kernel's path of the running file. The first word of ps args breaks on spaces and can be set by the process.
export const nativeExecutable = Effect.fn("nativeExecutable")(function* (pid: number) {
  const output = yield* processCommand("lsof", ["-a", "-p", String(pid), "-d", "txt", "-Fn"])
  const line = output.split("\n").find((row) => row.startsWith("n"))
  if (line === undefined) return yield* new IdentityFailure({ message: "Native executable unavailable" })
  return line.slice(1)
})
export const nativeSnapshot = Effect.fn("nativeSnapshot")(function* (pid: number) {
  if (process.platform === "linux") return yield* linuxSnapshot(pid)
  const field = (name: string) => processField(pid, name)
  const [start, tty, executable, args] = yield* Effect.all(
    [field("lstart"), field("tty"), nativeExecutable(pid), field("args")],
    { concurrency: "unbounded" }
  )
  return { start, tty, executable, args }
})
export const verifyIdentity = Effect.fn("verifyIdentity")(function* (instance: RegisteredInstance, rex: RexApi) {
  const { identity } = instance
  const current = identity._tag === "Docker" ? yield* dockerRuntime(identity) : yield* nativeSnapshot(identity.pid)
  yield* qualifyAgent(instance.kind, current.executable, current.args)
  if (current.start !== identity.start || current.executable !== identity.executable || current.tty !== identity.tty)
    return yield* Effect.fail(new IdentityFailure({ message: "Runtime identity changed" }))
  if (identity._tag === "Native") yield* verifyNativePane(instance, rex)
  else {
    const current = yield* withPaneOwner(instance, rex)
    if (current.identity._tag !== "Docker" || current.identity.ownerPid !== identity.ownerPid)
      return yield* Effect.fail(new IdentityFailure({ message: "Outer Docker pane owner changed" }))
  }
})
const otherStart = (actual: string | undefined, expected: string | undefined) =>
  expected !== undefined && actual !== expected
const nativeExited = Effect.fn("nativeExited")(function* (pid: number, start: string | undefined) {
  if (!(yield* processExists(pid))) return true
  if (process.platform === "linux") return (yield* processGone(pid)) || otherStart(yield* processStart(pid), start)
  const state = yield* processField(pid, "stat")
  // Another start time means that the kernel gave the number to a new process.
  return state.startsWith("Z") || otherStart(yield* processField(pid, "lstart"), start)
})
// Docker names the container in these answers, so an unreachable or slow daemon cannot be mistaken for them.
function containerAnswer(error: unknown, containerId: string): "stopped" | "missing" | undefined {
  const text = error instanceof CommandError ? String(error.cause) : ""
  if (new RegExp(`container ${containerId} is (?:not running|restarting)`, "iu").test(text)) return "stopped"
  return new RegExp(`no such container: ${containerId}`, "iu").test(text) ? "missing" : undefined
}
export const ending = Effect.fn("ending")(function* ({ identity }: RegisteredInstance) {
  if (identity._tag === "Native")
    return (yield* nativeExited(identity.pid, identity.start)) ? ("exited" satisfies Ending) : undefined
  const { containerId, ownerPid, ownerStart, pid, start } = identity
  // Whether the client is gone matters only for a process that may still run, so a failed check decides nothing.
  const clientGone = ownerPid === undefined ? Effect.succeed(false) : nativeExited(ownerPid, ownerStart)
  const disconnected: Ending | undefined = (yield* Effect.orElseSucceed(clientGone, () => false))
    ? "disconnected"
    : undefined
  return yield* containerProcess(containerId, pid).pipe(
    Effect.map((current): Ending | undefined => (current.alive && current.start === start ? disconnected : "exited")),
    Effect.catch((error) => {
      const answer = containerAnswer(error, containerId)
      if (answer === "stopped") return Effect.succeed<Ending | undefined>("exited")
      // Another Docker context does not know the container either, so its processes may still run.
      return answer === "missing" && disconnected !== undefined ? Effect.succeed(disconnected) : Effect.fail(error)
    })
  )
})
export const verifyNativePane = Effect.fn("verifyNativePane")(function* (instance: RegisteredInstance, rex: RexApi) {
  if (["", "?", "??"].includes(instance.identity.tty))
    return yield* Effect.fail(new IdentityFailure({ message: "Runtime has no terminal" }))
  const raw = yield* rex.request(instance.address, { type: "process" })
  const process = yield* decodeOutput("rex pane process", Processes)(raw)
  if (process.foreground?.pid !== instance.identity.pid && process.child?.pid !== instance.identity.pid)
    return yield* Effect.fail(new IdentityFailure({ message: "Runtime is not in selected pane" }))
})
const emit = Effect.fn("emit")(function* (instance: RegisteredInstance, nonce?: string) {
  if (instance.identity._tag !== "Docker")
    return yield* Effect.fail(new IdentityFailure({ message: "Expected Docker identity" }))
  yield* command("docker", [
    "exec",
    instance.identity.containerId,
    yield* helperPath,
    "container-helper",
    nonce === undefined ? "clear" : "mark",
    instance.identity.tty,
    ...(nonce === undefined ? [] : [nonce])
  ])
})
export const attest = Effect.fn("attest")(function* (instance: RegisteredInstance, rex: RexApi) {
  yield* verifyIdentity(instance, rex)
  if (instance.identity._tag === "Native") return
  const nonce = randomBytes(nonceBytes).toString("base64")
  const challenge = Effect.gen(function* () {
    yield* emit(instance, nonce)
    const raw = yield* rex.request(instance.address, { type: "status" })
    const status = yield* decodeOutput("rex pane status", Status)(raw)
    if (!status.records.some((record) => record.id === "nanny-attest" && record.msg === nonce))
      return yield* Effect.fail(new IdentityFailure({ message: "Pane attestation failed" }))
    yield* verifyIdentity(instance, rex)
  })
  yield* Effect.uninterruptibleMask((restore) =>
    Effect.gen(function* () {
      const result = yield* Effect.exit(restore(challenge))
      yield* emit(instance)
      return yield* result
    })
  )
})
export const qualifyAgent = Effect.fn("qualifyAgent")(function* (kind: string, executable: string, args: string) {
  if (!qualifiedAgent(kind, executable, args))
    return yield* Effect.fail(new IdentityFailure({ message: `Not a qualified ${kind} executable: ${executable}` }))
})
export function qualifiedAgent(kind: string, executable: string, args: string): boolean {
  return kind === "codex"
    ? /(?:^|\/)codex$/u.test(executable)
    : kind === "claude"
      ? qualifiedClaude(executable)
      : qualifiedPi(executable, args)
}
export function dockerClient(name: string): boolean {
  return name === "docker-tools" || name === "docker"
}
export const withPaneOwner = Effect.fn("withPaneOwner")(function* (instance: RegisteredInstance, rex: RexApi) {
  if (instance.identity._tag !== "Docker") return instance
  const raw = yield* rex.request(instance.address, { type: "process" })
  const process = yield* decodeOutput("rex pane process", Processes)(raw)
  const owner = [process.foreground, process.child].find((row) => row !== null && dockerClient(row.name))
  if (owner === undefined || owner === null)
    return yield* Effect.fail(new IdentityFailure({ message: "Docker pane has no qualified outer owner" }))
  return { ...instance, identity: { ...instance.identity, ownerPid: owner.pid } }
})
const withOwnerStart = Effect.fn("withOwnerStart")(function* (instance: RegisteredInstance) {
  const { identity } = instance
  if (identity._tag !== "Docker" || identity.ownerPid === undefined) return instance
  const { ownerPid } = identity
  const ownerStart =
    process.platform === "linux" ? yield* processStart(ownerPid) : yield* processField(ownerPid, "lstart")
  return { ...instance, identity: { ...identity, ownerStart } }
})
function qualifiedClaude(executable: string): boolean {
  return (
    /(?:^|\/)claude$|\/claude\/versions\//u.test(executable) ||
    executable.endsWith("/node_modules/@anthropic-ai/claude-code/bin/claude.exe")
  )
}
function qualifiedPi(executable: string, args: string): boolean {
  return (
    /(?:^|\/)node$/u.test(executable) &&
    (args.trim() === "pi" || /pi-coding-agent\/dist\/(?:bundle\/)?cli\.js/u.test(args))
  )
}
export class IdentityError extends Data.TaggedError("IdentityError")<{ readonly cause: unknown }> {}
export interface IdentityApi {
  readonly verify: (instance: RegisteredInstance) => Effect.Effect<void, IdentityError>
  // Fails when the evidence is inconclusive.
  readonly ending: (instance: RegisteredInstance) => Effect.Effect<Ending | undefined, IdentityError>
  readonly attest: (instance: RegisteredInstance) => Effect.Effect<void, IdentityError>
  readonly owner: (instance: RegisteredInstance) => Effect.Effect<RegisteredInstance, IdentityError>
}
export class Identity extends Context.Service<Identity, IdentityApi>()("nanny/Identity") {}
export const IdentityLive = Layer.effect(
  Identity,
  Effect.gen(function* () {
    const rex = yield* Rex
    return {
      verify: (instance) =>
        verifyIdentity(instance, rex).pipe(Effect.mapError((cause) => new IdentityError({ cause }))),
      ending: (instance) => ending(instance).pipe(Effect.mapError((cause) => new IdentityError({ cause }))),
      attest: (instance) => attest(instance, rex).pipe(Effect.mapError((cause) => new IdentityError({ cause }))),
      owner: (instance) =>
        withPaneOwner(instance, rex).pipe(
          Effect.flatMap(withOwnerStart),
          Effect.mapError((cause) => new IdentityError({ cause }))
        )
    } satisfies IdentityApi
  })
)

export const linuxSnapshot = Effect.fn("linuxSnapshot")(function* (pid: number) {
  const snapshot = yield* processSnapshot(String(pid))
  if (!snapshot.alive || snapshot.start === undefined)
    return yield* Effect.fail(new IdentityFailure({ message: "Linux process is not alive" }))
  return { start: snapshot.start, tty: snapshot.tty, executable: snapshot.executable, args: snapshot.args }
})
