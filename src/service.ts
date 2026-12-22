import { Controller } from "./controller.js"
import type { SourceEvent } from "./controller.js"
import { attest, verifyIdentity } from "./identity.js"
import type { RegisteredInstance } from "./model.js"
import { paneKey } from "./model.js"
import { runtimePort, statusRecords, subscribe } from "./runtime.js"
import type { TerminalEvent } from "./runtime.js"
import { rexCall } from "./transport.js"
export class Service {
  readonly controller = new Controller(runtimePort)
  private readonly listeners = new Map<string, () => void>()
  private readonly registering = new Set<string>()
  async register(instance: RegisteredInstance): Promise<void> {
    const key = paneKey(instance.address)
    if (this.registering.has(key)) throw new Error("Registration already in progress")
    this.registering.add(key)
    try {
      await attest(instance)
      this.listeners.get(instance.id)?.()
      this.controller.register(instance)
      const close = subscribe(
        instance,
        (event) => {
          void this.terminal(instance, event).catch(() => this.remove(instance.id))
        },
        () => this.remove(instance.id)
      )
      this.listeners.set(instance.id, close)
    } finally {
      this.registering.delete(key)
    }
  }
  remove(id: string): void {
    const close = this.listeners.get(id)
    this.listeners.delete(id)
    close?.()
    this.controller.remove(id)
  }
  close(): void {
    for (const id of this.listeners.keys()) this.remove(id)
  }
  event(id: string, event: SourceEvent): void {
    this.controller.event(id, event)
  }
  private async terminal(instance: RegisteredInstance, event: TerminalEvent): Promise<void> {
    const before = this.controller.status(instance.id)
    if (before.instance.identity.start !== instance.identity.start) return
    if (event.type === "invalidate") {
      this.event(instance.id, { type: "working" })
      return
    }
    if (before.candidate === undefined) return
    const expected = terminalState(before.candidate.outcome)
    if (event.record.state !== expected) return
    await verifyIdentity(instance)
    const records = await statusRecords(instance)
    const fresh = records.some((row) => row.state === expected && row.updated_at === event.record.updated_at)
    const current = this.controller.status(instance.id)
    if (!fresh || current.activity !== before.activity || current.generation !== before.generation) return
    await this.controller.confirm(instance.id, instance.kind, before.candidate.outcome)
  }
  async capture(id: string): Promise<string> {
    const { instance } = this.controller.status(id)
    await verifyIdentity(instance)
    return rexCall(instance.address, ["capture", "--trim", "--unwrap"])
  }
}

function terminalState(outcome: string): string {
  if (outcome === "completed") return "done"
  if (outcome === "failed") return "error"
  return "idle"
}
