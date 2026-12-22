import { readFile, readlink } from "node:fs/promises"
import { Schema } from "effect"
import { client } from "./http.js"
import { AgentKind, InstanceId, RexAddress } from "./model.js"
import type { VerifiedProcessIdentity } from "./model.js"
import { nativeSnapshot } from "./identity.js"
import { command } from "./transport.js"
const Config = Schema.Struct({
  id: InstanceId,
  kind: AgentKind,
  address: RexAddress,
  containerId: Schema.optional(Schema.String)
})
const Hook = Schema.Struct({
  hook_event_name: Schema.String,
  session_id: InstanceId,
  turn_id: Schema.optional(Schema.String),
  prompt_id: Schema.optional(Schema.String),
  transcript_path: Schema.String
})
export async function nativeIdentity(pid: number): Promise<VerifiedProcessIdentity> {
  const current = await nativeSnapshot(pid)
  return { _tag: "Native", pid, start: current.start, executable: current.executable, tty: current.tty }
}
async function ancestor(kind: string): Promise<number> {
  let pid = process.ppid
  const seen = new Set<number>()
  while (pid > 1 && !seen.has(pid)) {
    seen.add(pid)
    const args = (await command("ps", ["-p", String(pid), "-o", "args="])).trim()
    if (/(?:^|\s)app-server(?:\s|$)|(?:^|\s)--remote(?:=|\s|$)/u.test(args))
      throw new Error("Shared Codex daemon hooks are unsupported")
    if (
      new RegExp(`(?:^|[/\\s])${kind}(?:\\s|$)`, "u").test(args) ||
      (kind === "claude" && /\/claude\/versions\//u.test(args))
    )
      return pid
    pid = Number((await command("ps", ["-p", String(pid), "-o", "ppid="])).trim())
  }
  throw new Error("No qualified agent ancestor")
}
export async function runtimeHook(configPath: string, raw: unknown): Promise<void> {
  const config = Schema.decodeUnknownSync(Schema.fromJsonString(Config))(await readFile(configPath, "utf8"))
  const hook = Schema.decodeUnknownSync(Hook)(raw)
  const attribution = {
    sessionId: hook.session_id,
    transcriptPath: hook.transcript_path,
    runId: hook.turn_id ?? hook.prompt_id
  }
  const identity = await runtimeIdentity(await ancestor(config.kind), config.containerId)
  if (hook.hook_event_name === "SessionStart") {
    await client({
      op: "register",
      instance: { ...config, identity, logicalSessionId: hook.session_id, transcriptPath: hook.transcript_path }
    })
    return
  }
  if (hook.hook_event_name === "UserPromptSubmit") {
    await client({ op: "hook", id: config.id, origin: identity, event: { type: "start", attribution } })
    return
  }
  if (hook.hook_event_name === "Stop" || hook.hook_event_name === "StopFailure") {
    await client({
      op: "hook",
      id: config.id,
      origin: identity,
      event: { type: "stop", attribution, outcome: hook.hook_event_name === "StopFailure" ? "failed" : "completed" }
    })
    return
  }
  throw new Error("Unsupported runtime hook")
}
const startTickIndex = 19
async function runtimeIdentity(pid: number, containerId: string | undefined): Promise<VerifiedProcessIdentity> {
  if (containerId === undefined) return nativeIdentity(pid)
  const stat = await readFile(`/proc/${pid}/stat`, "utf8")
  const start = stat
    .slice(stat.lastIndexOf(")") + 1)
    .trim()
    .split(/\s+/)[startTickIndex]
  if (start === undefined) throw new Error("Malformed process stat")
  return {
    _tag: "Docker",
    containerId,
    pid,
    start,
    executable: await readlink(`/proc/${pid}/exe`),
    tty: await readlink(`/proc/${pid}/fd/0`)
  }
}
export async function enrollPi(path: string, enrollmentRevision: number, enrollmentEpoch: string): Promise<string> {
  const config = Schema.decodeUnknownSync(Schema.fromJsonString(Config))(await readFile(path, "utf8"))
  if (config.kind !== "pi") throw new Error("Pi config must select kind pi")
  const identity = await runtimeIdentity(process.pid, config.containerId)
  await client({
    op: "register",
    instance: { id: config.id, kind: "pi", address: config.address, identity, enrollmentRevision, enrollmentEpoch }
  })
  return config.id
}
