import { Controller } from "./controller.js"
import type { SourceEvent } from "./controller.js"
import { attest, verifyIdentity, withPaneOwner } from "./identity.js"
import type { Outcome, RegisteredInstance, VerifiedProcessIdentity } from "./model.js"
import { paneKey } from "./model.js"
import { runtimePort, statusRecords, subscribe } from "./runtime.js"
import type { TerminalEvent } from "./runtime.js"
import { rexCall } from "./transport.js"
const lastRecord = -1
interface Listener {
  readonly instance: RegisteredInstance
  close: () => void
  active: boolean
  floor: string
}
export class Service {
  readonly controller = new Controller(runtimePort)
  private readonly listeners = new Map<string, Listener>()
  private readonly registering = new Set<string>()
  async register(candidate: RegisteredInstance): Promise<void> {
    const key = paneKey(candidate.address)
    if (this.registering.has(key) || this.registering.has(candidate.id))
      throw new Error("Registration already in progress")
    this.registering.add(key)
    this.registering.add(candidate.id)
    try {
      await this.rejectLiveIdCollision(candidate)
      const instance = await withPaneOwner(candidate)
      await attest(instance)
      this.remove(instance.id)
      for (const [id, entry] of this.listeners) if (paneKey(entry.instance.address) === key) this.remove(id)
      this.controller.register(instance)
      const entry: Listener = { instance, close: () => {}, active: false, floor: "" }
      this.listeners.set(instance.id, entry)
      entry.close = subscribe(
        instance,
        (event) => {
          void this.terminal(entry, event).catch(() => this.removeCurrent(entry))
        },
        () => this.removeCurrent(entry)
      )
    } finally {
      this.registering.delete(key)
      this.registering.delete(candidate.id)
    }
  }
  private async rejectLiveIdCollision(candidate: RegisteredInstance) {
    const existing = this.listeners.get(candidate.id)
    if (existing === undefined || paneKey(existing.instance.address) === paneKey(candidate.address)) return
    try {
      await verifyIdentity(existing.instance)
    } catch {
      this.removeCurrent(existing)
      return
    }
    throw new Error("Registration ID belongs to another live pane")
  }
  private removeCurrent(entry: Listener): void {
    if (this.listeners.get(entry.instance.id) === entry) this.remove(entry.instance.id)
  }
  remove(id: string): void {
    const entry = this.listeners.get(id)
    this.listeners.delete(id)
    entry?.close()
    this.controller.remove(id)
  }
  close(): void {
    for (const id of this.listeners.keys()) this.remove(id)
  }
  async event(id: string, event: SourceEvent, origin?: VerifiedProcessIdentity): Promise<void> {
    const entry = this.listeners.get(id)
    if (entry === undefined) throw new Error("Unknown registration")
    if (origin !== undefined && !sameOrigin(origin, entry.instance.identity))
      throw new Error("Stale runtime hook origin")
    this.controller.event(id, event)
    if (event.type === "start" || event.type === "working") {
      entry.active = true
      return
    }
    if (event.type !== "stop") return
    await this.storeFloor(id, entry)
  }
  private async storeFloor(id: string, entry: Listener) {
    const before = this.controller.status(id)
    const records = await statusRecords(entry.instance)
    if (this.listeners.get(id) !== entry) return
    const current = this.controller.status(id)
    if (current.activity === before.activity && current.generation === before.generation)
      entry.floor =
        records
          .map((row) => row.updated_at)
          .sort()
          .at(lastRecord) ?? entry.floor
  }
  private async terminal(entry: Listener, event: TerminalEvent): Promise<void> {
    const { instance } = entry
    if (this.listeners.get(instance.id) !== entry) return
    if (event.type === "invalidate") {
      entry.active = true
      this.controller.event(instance.id, { type: "working" })
      return
    }
    if (event.record.updated_at <= entry.floor) return
    const before = this.controller.status(instance.id)
    const outcome = waitingOutcome(event.record.state, entry.active, before.candidate?.outcome)
    if (outcome === undefined) return
    await verifyIdentity(instance)
    const records = await statusRecords(instance)
    if (!records.some((row) => row.state === event.record.state && row.updated_at === event.record.updated_at)) return
    if (!this.current(entry, before.activity, before.generation)) return
    entry.active = false
    entry.floor = event.record.updated_at
    this.controller.event(instance.id, { type: "stop", outcome })
    await this.controller.confirm(instance.id, instance.kind, outcome)
  }
  private current(entry: Listener, activity: number, generation: number): boolean {
    if (this.listeners.get(entry.instance.id) !== entry) return false
    const current = this.controller.status(entry.instance.id)
    return current.activity === activity && current.generation === generation
  }
  async capture(id: string): Promise<string> {
    const { instance } = this.controller.status(id)
    await verifyIdentity(instance)
    return rexCall(instance.address, ["capture", "--trim", "--unwrap"])
  }
}
export function waitingOutcome(state: string, active: boolean, candidate: Outcome | undefined): Outcome | undefined {
  if (state === "done" && candidate !== undefined) return "completed"
  if (!active) return
  if (state === "error") return "failed"
  if (state === "idle") return candidate === "interrupted" ? "interrupted" : "unknown"
}

export function sameOrigin(left: VerifiedProcessIdentity, right: VerifiedProcessIdentity): boolean {
  return (
    left._tag === right._tag &&
    left.pid === right.pid &&
    left.start === right.start &&
    left.executable === right.executable &&
    left.tty === right.tty &&
    sameContainer(left, right)
  )
}
function sameContainer(left: VerifiedProcessIdentity, right: VerifiedProcessIdentity): boolean {
  if (left._tag !== "Docker") return true
  return right._tag === "Docker" && left.containerId === right.containerId
}
