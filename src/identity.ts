import { randomBytes } from "node:crypto"
import { Context, Data, Effect, Layer, Schema } from "effect"
import type { RegisteredInstance, VerifiedProcessIdentity } from "./model.js"
import { Rex } from "./rex.js"
import type { RexApi } from "./rex.js"
import { command } from "./transport.js"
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
async function dockerRuntime(identity: VerifiedProcessIdentity) {
  if (identity._tag !== "Docker") throw new Error("Expected Docker identity")
  const raw = await command("docker", ["inspect", identity.containerId])
  const containers = Schema.decodeUnknownSync(Schema.fromJsonString(Container))(raw)
  if (containers.length !== 1 || containers[0]?.Id !== identity.containerId) throw new Error("Container changed")
  return Schema.decodeUnknownSync(Schema.fromJsonString(Runtime))(
    await command("docker", ["exec", identity.containerId, "python3", "-c", inspectScript, String(identity.pid)])
  )
}
export async function nativeSnapshot(pid: number) {
  const start = (await command("ps", ["-p", String(pid), "-o", "lstart="])).trim()
  const tty = (await command("ps", ["-p", String(pid), "-o", "tty="])).trim()
  const output = await command("lsof", ["-a", "-p", String(pid), "-d", "txt", "-Fn"])
  const executable = output
    .split("\n")
    .find((line) => line.startsWith("n"))
    ?.slice(1)
  if (executable === undefined) throw new Error("Native executable unavailable")
  const args = (await command("ps", ["-p", String(pid), "-o", "args="])).trim()
  return { start, tty, executable, args }
}
export async function verifyIdentity(instance: RegisteredInstance, rex: RexApi): Promise<void> {
  const { identity } = instance
  const current = identity._tag === "Docker" ? await dockerRuntime(identity) : await nativeSnapshot(identity.pid)
  qualifyAgent(instance.kind, current.executable, current.args)
  if (current.start !== identity.start || current.executable !== identity.executable || current.tty !== identity.tty)
    throw new Error("Runtime identity changed")
  if (identity._tag === "Native") await verifyNativePane(instance, rex)
  else {
    const current = await withPaneOwner(instance, rex)
    if (current.identity._tag !== "Docker" || current.identity.ownerPid !== identity.ownerPid)
      throw new Error("Outer Docker pane owner changed")
  }
}
export async function verifyNativePane(instance: RegisteredInstance, rex: RexApi) {
  if (["", "?", "??"].includes(instance.identity.tty)) throw new Error("Runtime has no terminal")
  const raw = await Effect.runPromise(rex.request(instance.address, { type: "process" }))
  const process = Schema.decodeUnknownSync(Schema.fromJsonString(Processes))(raw)
  if (process.foreground?.pid !== instance.identity.pid && process.child?.pid !== instance.identity.pid)
    throw new Error("Runtime is not in selected pane")
}

const outputScript = `import os,sys
f=os.open(sys.argv[1],os.O_WRONLY|os.O_NOCTTY)
try: os.write(f,bytes.fromhex(sys.argv[2]))
finally: os.close(f)`
async function emit(instance: RegisteredInstance, text: string) {
  if (instance.identity._tag !== "Docker") throw new Error("Expected Docker identity")
  await command("docker", [
    "exec",
    instance.identity.containerId,
    "python3",
    "-c",
    outputScript,
    instance.identity.tty,
    Buffer.from(text).toString("hex")
  ])
}
export async function attest(instance: RegisteredInstance, rex: RexApi): Promise<void> {
  await verifyIdentity(instance, rex)
  if (instance.identity._tag === "Native") return
  const nonce = randomBytes(nonceBytes).toString("base64")
  try {
    await emit(
      instance,
      `\u001b]7501;state=idle:id=nanny-attest:app=nanny:msg=${Buffer.from(nonce).toString("base64")}\u001b\\`
    )
    const raw = await Effect.runPromise(rex.request(instance.address, { type: "status" }))
    const status = Schema.decodeUnknownSync(Schema.fromJsonString(Status))(raw)
    if (!status.records.some((record) => record.id === "nanny-attest" && record.msg === nonce))
      throw new Error("Pane attestation failed")
    await verifyIdentity(instance, rex)
  } finally {
    await emit(instance, "\u001b]7501;state=clear:id=nanny-attest\u001b\\")
  }
}

function qualifyAgent(kind: string, executable: string, args: string): void {
  if (!qualifiedAgent(kind, executable, args)) throw new Error("Process is not a qualified agent executable")
}
export function qualifiedAgent(kind: string, executable: string, args: string): boolean {
  return kind === "codex"
    ? /(?:^|\/)codex$/u.test(executable)
    : kind === "claude"
      ? /(?:^|\/)claude$|\/claude\/versions\/|\/\.local\/share\/claude\/versions\//u.test(executable)
      : qualifiedPi(executable, args)
}

export async function withPaneOwner(instance: RegisteredInstance, rex: RexApi): Promise<RegisteredInstance> {
  if (instance.identity._tag !== "Docker") return instance
  const raw = await Effect.runPromise(rex.request(instance.address, { type: "process" }))
  const process = Schema.decodeUnknownSync(Schema.fromJsonString(Processes))(raw)
  const owner = [process.foreground, process.child].find((row) => row?.name === "docker-tools")
  if (owner === undefined || owner === null) throw new Error("Docker pane has no qualified outer owner")
  return { ...instance, identity: { ...instance.identity, ownerPid: owner.pid } }
}

function qualifiedPi(executable: string, args: string): boolean {
  return (
    /(?:^|\/)node$/u.test(executable) && (args === "pi" || /pi-coding-agent\/dist\/(?:bundle\/)?cli\.js/u.test(args))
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
    const attempt = <A>(run: () => Promise<A>) =>
      Effect.tryPromise({ try: run, catch: (cause) => new IdentityError({ cause }) })
    return {
      verify: (instance) => attempt(() => verifyIdentity(instance, rex)),
      attest: (instance) => attempt(() => attest(instance, rex)),
      owner: (instance) => attempt(() => withPaneOwner(instance, rex))
    } satisfies IdentityApi
  })
)
