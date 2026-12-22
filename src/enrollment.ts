import { readFile } from "node:fs/promises"
import { Schema } from "effect"
import { client } from "./http.js"
import { AgentKind, RexAddress } from "./model.js"
import type { VerifiedProcessIdentity } from "./model.js"
import { command } from "./transport.js"
const Config = Schema.Struct({ id: Schema.String, kind: AgentKind, address: RexAddress })
const Hook = Schema.Struct({
  hook_event_name: Schema.String,
  session_id: Schema.String,
  transcript_path: Schema.String
})
export async function nativeIdentity(pid: number): Promise<VerifiedProcessIdentity> {
  const field = async (name: string) => (await command("ps", ["-p", String(pid), "-o", `${name}=`])).trim()
  return { _tag: "Native", pid, start: await field("lstart"), executable: await field("comm"), tty: await field("tty") }
}
async function ancestor(kind: string): Promise<number> {
  let pid = process.ppid
  const seen = new Set<number>()
  while (pid > 1 && !seen.has(pid)) {
    seen.add(pid)
    const args = (await command("ps", ["-p", String(pid), "-o", "args="])).trim()
    if (/app-server|--remote(?:=|\s|$)/u.test(args)) throw new Error("Shared Codex daemon hooks are unsupported")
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
  const identity = await nativeIdentity(await ancestor(config.kind))
  if (hook.hook_event_name === "SessionStart") {
    await client({ op: "register", instance: { ...config, identity } })
    return
  }
  if (hook.hook_event_name === "UserPromptSubmit") {
    await client({ op: "hook", id: config.id, event: { type: "start" } })
    return
  }
  if (hook.hook_event_name === "Stop" || hook.hook_event_name === "StopFailure") {
    await client({
      op: "hook",
      id: config.id,
      event: { type: "stop", outcome: hook.hook_event_name === "StopFailure" ? "failed" : "completed" }
    })
    return
  }
  throw new Error("Unsupported runtime hook")
}
