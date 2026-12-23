import { randomBytes } from "node:crypto"
import { Context, Data, Effect, Layer, Schema } from "effect"
import type { RegisteredInstance, VerifiedProcessIdentity } from "./model.js"
import { Rex } from "./rex.js"
import type { RexApi } from "./rex.js"
import { command } from "./transport.js"
export class IdentityFailure extends Data.TaggedError("IdentityFailure")<{ readonly message: string }> {}

const nonceBytes = 32
const Container = Schema.Array(Schema.Struct({ Id: Schema.String }))
const Runtime = Schema.Struct({
  start: Schema.String,
  executable: Schema.String,
  tty: Schema.String,
  args: Schema.String
})
const Status = Schema.Struct({
  records: Schema.Array(Schema.Struct({ id: Schema.optional(Schema.String), msg: Schema.optional(Schema.String) }))
})
const Processes = Schema.Struct({
  foreground: Schema.NullOr(Schema.Struct({ pid: Schema.Number, name: Schema.String })),
  child: Schema.NullOr(Schema.Struct({ pid: Schema.Number, name: Schema.String }))
})
const inspectScript = `import os,sys,json
p=sys.argv[1]
s=open('/proc/'+p+'/stat').read().rsplit(')',1)[1].split()
if s[0]=='Z': raise RuntimeError('exited process')
print(json.dumps(dict(start=s[19],executable=os.readlink('/proc/'+p+'/exe'),tty=os.readlink('/proc/'+p+'/fd/0'),args=open('/proc/'+p+'/cmdline').read().replace(chr(0),' '))))`
const dockerRuntime = Effect.fn("dockerRuntime")(function* (identity: VerifiedProcessIdentity) {
  if (identity._tag !== "Docker")
    return yield* Effect.fail(new IdentityFailure({ message: "Expected Docker identity" }))
  const raw = yield* command("docker", ["inspect", identity.containerId])
  const containers = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Container))(raw)
  if (containers.length !== 1 || containers[0]?.Id !== identity.containerId)
    return yield* Effect.fail(new IdentityFailure({ message: "Container changed" }))
  return yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Runtime))(
    yield* command("docker", ["exec", identity.containerId, "python3", "-c", inspectScript, String(identity.pid)])
  )
})
export const nativeSnapshot = Effect.fn("nativeSnapshot")(function* (pid: number) {
  const start = (yield* command("ps", ["-p", String(pid), "-o", "lstart="])).trim()
  const tty = (yield* command("ps", ["-p", String(pid), "-o", "tty="])).trim()
  const output = yield* command("lsof", ["-a", "-p", String(pid), "-d", "txt", "-Fn"])
  const executable = output
    .split("\n")
    .find((line) => line.startsWith("n"))
    ?.slice(1)
  if (executable === undefined)
    return yield* Effect.fail(new IdentityFailure({ message: "Native executable unavailable" }))
  const args = (yield* command("ps", ["-p", String(pid), "-o", "args="])).trim()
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
export const verifyNativePane = Effect.fn("verifyNativePane")(function* (instance: RegisteredInstance, rex: RexApi) {
  if (["", "?", "??"].includes(instance.identity.tty))
    return yield* Effect.fail(new IdentityFailure({ message: "Runtime has no terminal" }))
  const raw = yield* rex.request(instance.address, { type: "process" })
  const process = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Processes))(raw)
  if (process.foreground?.pid !== instance.identity.pid && process.child?.pid !== instance.identity.pid)
    return yield* Effect.fail(new IdentityFailure({ message: "Runtime is not in selected pane" }))
})
const outputScript = `import os,sys
f=os.open(sys.argv[1],os.O_WRONLY|os.O_NOCTTY)
try: os.write(f,bytes.fromhex(sys.argv[2]))
finally: os.close(f)`
const emit = Effect.fn("emit")(function* (instance: RegisteredInstance, text: string) {
  if (instance.identity._tag !== "Docker")
    return yield* Effect.fail(new IdentityFailure({ message: "Expected Docker identity" }))
  yield* command("docker", [
    "exec",
    instance.identity.containerId,
    "python3",
    "-c",
    outputScript,
    instance.identity.tty,
    Buffer.from(text).toString("hex")
  ])
})
export const attest = Effect.fn("attest")(function* (instance: RegisteredInstance, rex: RexApi) {
  yield* verifyIdentity(instance, rex)
  if (instance.identity._tag === "Native") return
  const nonce = randomBytes(nonceBytes).toString("base64")
  const challenge = Effect.gen(function* () {
    yield* emit(
      instance,
      `\u001b]7501;state=idle:id=nanny-attest:app=nanny:msg=${Buffer.from(nonce).toString("base64")}\u001b\\`
    )
    const raw = yield* rex.request(instance.address, { type: "status" })
    const status = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Status))(raw)
    if (!status.records.some((record) => record.id === "nanny-attest" && record.msg === nonce))
      return yield* Effect.fail(new IdentityFailure({ message: "Pane attestation failed" }))
    yield* verifyIdentity(instance, rex)
  })
  yield* Effect.uninterruptibleMask((restore) =>
    Effect.gen(function* () {
      const result = yield* Effect.exit(restore(challenge))
      yield* emit(instance, "\u001b]7501;state=clear:id=nanny-attest\u001b\\")
      return yield* result
    })
  )
})
const qualifyAgent = Effect.fn("qualifyAgent")(function* (kind: string, executable: string, args: string) {
  if (!qualifiedAgent(kind, executable, args))
    return yield* Effect.fail(new IdentityFailure({ message: "Process is not a qualified agent executable" }))
})
export function qualifiedAgent(kind: string, executable: string, args: string): boolean {
  return kind === "codex"
    ? /(?:^|\/)codex$/u.test(executable)
    : kind === "claude"
      ? /(?:^|\/)claude$|\/claude\/versions\/|\/\.local\/share\/claude\/versions\//u.test(executable)
      : qualifiedPi(executable, args)
}
export const withPaneOwner = Effect.fn("withPaneOwner")(function* (instance: RegisteredInstance, rex: RexApi) {
  if (instance.identity._tag !== "Docker") return instance
  const raw = yield* rex.request(instance.address, { type: "process" })
  const process = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Processes))(raw)
  const owner = [process.foreground, process.child].find((row) => row?.name === "docker-tools")
  if (owner === undefined || owner === null)
    return yield* Effect.fail(new IdentityFailure({ message: "Docker pane has no qualified outer owner" }))
  return { ...instance, identity: { ...instance.identity, ownerPid: owner.pid } }
})
function qualifiedPi(executable: string, args: string): boolean {
  return (
    /(?:^|\/)node$/u.test(executable) &&
    (args.trim() === "pi" || /pi-coding-agent\/dist\/(?:bundle\/)?cli\.js/u.test(args))
  )
}
export class IdentityError extends Data.TaggedError("IdentityError")<{ readonly cause: unknown }> {}
export interface IdentityApi {
  readonly verify: (instance: RegisteredInstance) => Effect.Effect<void, IdentityError>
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
      attest: (instance) => attest(instance, rex).pipe(Effect.mapError((cause) => new IdentityError({ cause }))),
      owner: (instance) => withPaneOwner(instance, rex).pipe(Effect.mapError((cause) => new IdentityError({ cause })))
    } satisfies IdentityApi
  })
)
