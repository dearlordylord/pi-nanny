import { randomUUID } from "node:crypto"
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent"
import { enrollPi, renewPi } from "./enrollment.js"
import { client } from "./http.js"
export interface PiController {
  readonly attach: (target: string) => Promise<void>
  readonly detach: () => Promise<void>
  readonly event: (type: "start" | "settled") => Promise<void>
  readonly status: () => Promise<string>
}
export class PiConnection {
  current: PiController | undefined
  private lifecycle = 0
  async clear(): Promise<void> {
    this.lifecycle += 1
    const previous = this.current
    this.current = undefined
    try {
      await previous?.detach()
    } catch {}
  }
  async start(connect: (version: number) => Promise<PiController>): Promise<boolean> {
    const version = this.lifecycle + 1
    await this.clear()
    if (version !== this.lifecycle) return false
    const connected = await connect(version)
    if (version !== this.lifecycle) {
      try {
        await connected.detach()
      } catch {}
      return false
    }
    this.current = connected
    return true
  }
}
export function registerNanny(pi: ExtensionAPI, connect: (version: number) => Promise<PiController>) {
  const connection = new PiConnection()
  pi.on("session_start", async (_event, ctx) => {
    try {
      if (await connection.start(connect)) ctx.ui.setStatus("pi-nanny", "nanny: Connected")
    } catch (error) {
      ctx.ui.notify(String(error), "error")
    }
  })
  pi.on("session_shutdown", () => connection.clear())
  pi.on("agent_start", async () => {
    await connection.current?.event("start")
  })
  pi.on("agent_settled", async () => {
    await connection.current?.event("settled")
  })
  pi.registerCommand("nanny", {
    description: "attach <registered target ID>, detach, status",
    handler: async (args, ctx) => {
      try {
        const owner = connection.current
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
  const enrollmentEpoch = randomUUID()
  registerNanny(pi, async (version) => {
    const configured = process.env.NANNY_INSTANCE
    const enrollment =
      process.env.NANNY_CONFIG === undefined
        ? configured === undefined
          ? undefined
          : await renewPi(configured, version, enrollmentEpoch)
        : await enrollPi(process.env.NANNY_CONFIG, version, enrollmentEpoch)
    if (enrollment === undefined) throw new Error("Set NANNY_INSTANCE to the registered Pi instance ID")
    const { id, registration } = enrollment
    return {
      attach: async (target) => {
        await client({ op: "attach", id, target, registration })
      },
      detach: async () => {
        await client({ op: "detach", id, registration })
      },
      event: async (type) => {
        const event = type === "start" ? { type } : { type, outcome: "unknown" as const }
        await client({ op: "hook", id, event, registration })
      },
      status: () => client({ op: "status", id, registration })
    }
  })
}
