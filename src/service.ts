import { randomUUID } from "node:crypto"
import { Controller } from "./controller.js"
import type { ControllerPort, SourceEvent } from "./controller.js"
import { Effect } from "effect"
import { Identity } from "./identity.js"
import { Rex } from "./rex.js"
import type { Outcome, RegisteredInstance, SourceState, VerifiedProcessIdentity } from "./model.js"
import { paneKey } from "./model.js"
import { receiverPort, statusRecords, subscribe } from "./runtime.js"
import type { StatusRecord, TerminalEvent } from "./runtime.js"
const lastRecord = -1
interface Listener {
  readonly instance: RegisteredInstance
  close: () => void
  active: boolean
  storingCandidates: number
  floor: string
}
interface ServiceIO {
  readonly delivery: ControllerPort
  readonly attest: (instance: RegisteredInstance) => Promise<void>
  readonly verify: (instance: RegisteredInstance) => Promise<void>
  readonly owner: (instance: RegisteredInstance) => Promise<RegisteredInstance>
  readonly statuses: (instance: RegisteredInstance) => Promise<readonly StatusRecord[]>
  readonly subscribe: (
    instance: RegisteredInstance,
    receive: (event: TerminalEvent) => void,
    failed: () => void
  ) => Promise<() => void>
  readonly capture: (instance: RegisteredInstance) => Promise<string>
}
export class Service {
  readonly controller: Controller
  constructor(private readonly io: ServiceIO) {
    this.controller = new Controller(io.delivery, randomUUID())
  }
  private readonly listeners = new Map<string, Listener>()
  private readonly registering = new Set<string>()
  async register(candidate: RegisteredInstance): Promise<void> {
    const key = paneKey(candidate.address)
    if (this.registering.has(key) || this.registering.has(candidate.id))
      throw new Error("Registration already in progress")
    this.registering.add(key)
    this.registering.add(candidate.id)
    try {
      const existing = this.listeners.get(candidate.id)?.instance
      if (olderEnrollment(candidate, existing)) throw new Error("Stale Pi session enrollment")
      await this.rejectLiveIdCollision(candidate)
      const instance = await this.io.owner(candidate)
      await this.io.attest(instance)
      this.remove(instance.id)
      for (const [id, entry] of this.listeners) if (paneKey(entry.instance.address) === key) this.remove(id)
      this.controller.register(instance)
      const entry: Listener = { instance, close: () => {}, active: false, storingCandidates: 0, floor: "" }
      this.listeners.set(instance.id, entry)
      entry.close = await this.io.subscribe(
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
      await this.io.verify(existing.instance)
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
    validateHook(entry.instance, event, origin)
    this.controller.event(id, event)
    if (event.type === "start" || event.type === "working") {
      entry.active = true
      return
    }
    if (event.type !== "stop") return
    entry.storingCandidates += 1
    try {
      await this.storeFloor(id, entry)
    } finally {
      entry.storingCandidates -= 1
    }
  }
  private async storeFloor(id: string, entry: Listener) {
    const before = this.controller.status(id)
    const records = await this.io.statuses(entry.instance)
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
    if (entry.storingCandidates !== 0 || event.record.updated_at <= entry.floor) return
    const before = this.controller.status(instance.id)
    const outcome = waitingOutcome(event.record.state, entry.active, before.candidate?.outcome)
    if (outcome === undefined) return
    await this.confirmTerminal(entry, event.record, before, outcome)
  }
  private async confirmTerminal(entry: Listener, record: StatusRecord, before: SourceState, outcome: Outcome) {
    const { instance } = entry
    await this.io.verify(instance)
    const records = await this.io.statuses(instance)
    if (!records.some((row) => row.state === record.state && row.updated_at === record.updated_at)) return
    if (
      !this.current(entry, before.activity, before.generation) ||
      entry.storingCandidates !== 0 ||
      record.updated_at <= entry.floor
    )
      return
    entry.active = false
    entry.floor = record.updated_at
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
    await this.io.verify(instance)
    return this.io.capture(instance)
  }
}
export function waitingOutcome(state: string, active: boolean, candidate: Outcome | undefined): Outcome | undefined {
  if (state === "done" && candidate !== undefined) return candidate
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

function olderEnrollment(candidate: RegisteredInstance, existing: RegisteredInstance | undefined): boolean {
  if (existing === undefined || candidate.enrollmentRevision === undefined || existing.enrollmentRevision === undefined)
    return false
  return (
    candidate.enrollmentEpoch === existing.enrollmentEpoch &&
    sameOrigin(candidate.identity, existing.identity) &&
    candidate.enrollmentRevision < existing.enrollmentRevision
  )
}

export const makeService = Effect.gen(function* () {
  const rex = yield* Rex
  const identity = yield* Identity
  const verify = (instance: RegisteredInstance) => Effect.runPromise(identity.verify(instance))
  return new Service({
    delivery: receiverPort(rex, verify),
    verify,
    attest: (instance) => Effect.runPromise(identity.attest(instance)),
    owner: (instance) => Effect.runPromise(identity.owner(instance)),
    statuses: (instance) => statusRecords(instance, rex),
    subscribe: (instance, receive, failed) => subscribe(instance, receive, failed, rex),
    capture: (instance) => Effect.runPromise(rex.request(instance.address, { type: "capture" }))
  })
})

function validateHook(instance: RegisteredInstance, event: SourceEvent, origin: VerifiedProcessIdentity | undefined) {
  if (origin !== undefined && !sameOrigin(origin, instance.identity)) throw new Error("Stale runtime hook origin")
  if (
    event.attribution !== undefined &&
    instance.logicalSessionId !== undefined &&
    event.attribution.sessionId !== instance.logicalSessionId
  )
    throw new Error("Stale logical session hook")
}
