import type { ExtensionAPI } from "@earendil-works/pi-coding-agent"
import { Nanny } from "./nanny.js"
import { rex, resolveSourceContact } from "./receiver.js"
import type { Contact, Kind, RexPort } from "./receiver.js"

const id = /^(session|block):[a-zA-Z0-9-]+$/
function validContact(sessionId: string, blockId: string): boolean {
  return id.test(sessionId) && sessionId.startsWith("session:") && id.test(blockId) && blockId.startsWith("block:")
}
function parseAttach(args: string): { target: Contact; kind: Kind } {
  const [command, sessionId, blockId, kind, extra] = args.trim().split(/\s+/)
  if (command !== "attach" || sessionId === undefined || blockId === undefined || extra !== undefined)
    throw new Error("Usage: /nanny attach <session:...> <block:...> <codex|claude>")
  if (!validContact(sessionId, blockId)) throw new Error("Use full explicit Rex IDs")
  if (kind !== "codex" && kind !== "claude") throw new Error("Choose codex or claude")
  return { target: { sessionId, blockId }, kind }
}
function sourceFromEnvironment(): Promise<Contact> {
  return resolveSourceContact(process.env.REX_BLOCK)
}
export function registerNanny(
  pi: ExtensionAPI,
  port: RexPort,
  source: () => Contact | undefined | Promise<Contact | undefined>
) {
  let nanny: Nanny | undefined
  let lifecycle = 0
  const clear = () => {
    lifecycle += 1
    nanny?.detach()
    nanny = undefined
  }
  pi.on("session_start", async (_event, ctx) => {
    clear()
    const version = lifecycle
    try {
      const contact = await source()
      if (version !== lifecycle) return
      nanny = contact === undefined ? undefined : new Nanny(port, contact)
      ctx.ui.setStatus("pi-nanny", "nanny: Detached")
    } catch (error) {
      if (version !== lifecycle) return
      ctx.ui.setStatus("pi-nanny", "nanny: Source unavailable")
      ctx.ui.notify(String(error), "error")
    }
  })
  pi.on("session_shutdown", clear)
  pi.on("agent_start", () => nanny?.started())
  pi.registerCommand("nanny", {
    description: "attach <session> <block> <codex|claude>, detach, status",
    handler: async (args, ctx) => {
      try {
        if (nanny === undefined) throw new Error("Pi has no explicit Rex source contact")
        if (args.trim() === "detach") nanny.detach()
        else if (args.trim() !== "status") {
          const { kind, target } = parseAttach(args)
          await nanny.attach(target, kind)
        }
        ctx.ui.setStatus("pi-nanny", `nanny: ${nanny.status}`)
        ctx.ui.notify(nanny.status, "info")
      } catch (error) {
        ctx.ui.notify(String(error), "error")
      }
    }
  })
  pi.on("agent_settled", async (_event, ctx) => {
    await nanny?.settled(ctx.sessionManager.getSessionId())
    ctx.ui.setStatus("pi-nanny", `nanny: ${nanny?.status ?? "Detached"}`)
  })
}

export default function extension(pi: ExtensionAPI) {
  registerNanny(pi, rex, sourceFromEnvironment)
}
