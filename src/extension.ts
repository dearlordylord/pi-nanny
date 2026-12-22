import type { ExtensionAPI } from "@earendil-works/pi-coding-agent"
import { enrollPi } from "./enrollment.js"
import { client } from "./http.js"
export interface PiController {
  readonly attach: (target: string) => Promise<void>
  readonly detach: () => Promise<void>
  readonly event: (type: "start" | "settled") => Promise<void>
  readonly status: () => Promise<string>
}
export function registerNanny(pi: ExtensionAPI, connect: () => Promise<PiController>) {
  let owner: PiController | undefined
  let lifecycle = 0
  const clear = async () => {
    lifecycle += 1
    const previous = owner
    owner = undefined
    await previous?.detach()
  }
  pi.on("session_start", async (_event, ctx) => {
    await clear()
    const version = lifecycle
    try {
      const connected = await connect()
      if (version !== lifecycle) return
      owner = connected
      ctx.ui.setStatus("pi-nanny", "nanny: Connected")
    } catch (error) {
      if (version !== lifecycle) return
      owner = undefined
      ctx.ui.notify(String(error), "error")
    }
  })
  pi.on("session_shutdown", clear)
  pi.on("agent_start", async () => {
    await owner?.event("start")
  })
  pi.on("agent_settled", async () => {
    await owner?.event("settled")
  })
  pi.registerCommand("nanny", {
    description: "attach <registered target ID>, detach, status",
    handler: async (args, ctx) => {
      try {
        if (owner === undefined) throw new Error("Configure NANNY_INSTANCE and register with the Mac controller")
        const [command, target, extra] = args.trim().split(/\s+/)
        if (command === "detach") await owner.detach()
        else if (command === "attach" && target !== undefined && extra === undefined) await owner.attach(target)
        else if (command !== "status") throw new Error("Usage: /nanny attach TARGET_ID | detach | status")
        ctx.ui.notify(await owner.status(), "info")
      } catch (error) {
        ctx.ui.notify(String(error), "error")
      }
    }
  })
}
export default function extension(pi: ExtensionAPI) {
  registerNanny(pi, async () => {
    const id =
      process.env.NANNY_CONFIG === undefined ? process.env.NANNY_INSTANCE : await enrollPi(process.env.NANNY_CONFIG)
    if (id === undefined) throw new Error("Set NANNY_INSTANCE to the registered Pi instance ID")
    await client({ op: "status", id })
    return {
      attach: async (target) => {
        await client({ op: "attach", id, target })
      },
      detach: async () => {
        await client({ op: "detach", id })
      },
      event: async (type) => {
        const event = type === "start" ? { type } : { type, outcome: "unknown" as const }
        await client({ op: "hook", id, event })
      },
      status: () => client({ op: "status", id })
    }
  })
}
