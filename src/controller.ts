import type {
  AgentKind,
  Attribution,
  Binding,
  DeliveryResult,
  Outcome,
  RegisteredInstance,
  SourceState
} from "./model.js"
import { paneKey } from "./model.js"

export interface ControllerPort {
  readonly verify: (instance: RegisteredInstance) => Promise<void>
  readonly ready: (instance: RegisteredInstance) => Promise<void>
  readonly paste: (instance: RegisteredInstance, text: string) => Promise<void>
  readonly enter: (instance: RegisteredInstance) => Promise<void>
}
export type SourceEvent = (
  | { readonly type: "start" | "working" }
  | { readonly type: "stop"; readonly outcome: Outcome }
  | { readonly type: "settled"; readonly outcome: Outcome }
) & { readonly attribution?: Attribution | undefined }
export class Controller {
  private readonly sources = new Map<string, SourceState>()
  private readonly occupants = new Set<string>()
  private serial = 0
  constructor(
    private readonly port: ControllerPort,
    private readonly epoch = "fixture"
  ) {}
  register(instance: RegisteredInstance): void {
    for (const [id, state] of this.sources) {
      if (paneKey(state.instance.address) === paneKey(instance.address) || id === instance.id) this.remove(id)
    }
    this.sources.set(instance.id, {
      attribution: undefined,
      registration: `${this.epoch}:${++this.serial}`,
      instance,
      activity: 0,
      generation: 0,
      binding: undefined,
      candidate: undefined,
      lastAttempt: undefined,
      result: { _tag: "Detached" }
    })
  }
  remove(id: string): void {
    this.detach(id)
    this.sources.delete(id)
    for (const [source, state] of this.sources) if (state.binding?.target.id === id) this.detach(source)
  }
  status(id: string): SourceState {
    const state = this.sources.get(id)
    if (state === undefined) throw new Error("Unknown registration; register again after controller restart")
    return structuredClone(state)
  }
  private source(id: string): SourceState {
    const state = this.sources.get(id)
    if (state === undefined) throw new Error("Unknown registration")
    return state
  }
  detach(id: string): void {
    const state = this.sources.get(id)
    if (state === undefined) return
    state.generation += 1
    state.binding = undefined
    state.candidate = undefined
    state.result = { _tag: "Detached" }
  }
  attach(source: string, target: string): void {
    const state = this.source(source)
    const receiver = this.source(target).instance
    if (receiver.kind === "pi") throw new Error("Pi is not a receiver")
    const visited = new Set([source])
    let cursor: string | undefined = target
    while (cursor !== undefined) {
      if (visited.has(cursor)) throw new Error("Self-binding or subscription cycle")
      visited.add(cursor)
      cursor = this.source(cursor).binding?.target.id
    }
    this.detach(source)
    state.binding = { target: receiver, generation: state.generation }
    state.result = { _tag: "Attached" }
  }
  event(id: string, event: SourceEvent): void {
    const state = this.source(id)
    if (event.attribution !== undefined) state.attribution = event.attribution
    if (event.type === "start" || event.type === "working") {
      state.activity += 1
      state.candidate = undefined
      return
    }
    if (event.type === "settled" && state.instance.kind !== "pi")
      throw new Error("Only Pi has authoritative settled events")
    if (!("outcome" in event)) return
    state.candidate = { activity: state.activity, outcome: event.outcome }
    if (event.type === "settled") void this.deliver(id)
  }
  /** Called only after a fresh, owner-filtered terminal event and current identity/status verification. */
  async confirm(id: string, kind: AgentKind, outcome: Outcome): Promise<void> {
    const state = this.source(id)
    if (state.instance.kind !== kind || kind === "pi" || state.candidate === undefined) return
    if (state.candidate.outcome !== outcome) return
    await this.deliver(id)
  }
  private async deliver(id: string): Promise<void> {
    const state = this.source(id)
    const { activity, binding, candidate } = state
    if (binding === undefined || candidate === undefined) return
    state.candidate = undefined
    const key = paneKey(binding.target.address)
    if (this.occupants.has(key)) {
      state.result = { _tag: "Failed", message: "Target already has a writer" }
      return
    }
    this.occupants.add(key)
    try {
      await this.handoff(id, state, binding, activity, candidate.outcome, this.source(binding.target.id).activity)
    } finally {
      this.occupants.delete(key)
    }
  }
  private async handoff(
    id: string,
    state: SourceState,
    binding: Binding,
    activity: number,
    outcome: Outcome,
    receiverActivity: number
  ) {
    const current = () => this.current(id, state, binding, activity, receiverActivity)
    const attempt: { generation: number; result: DeliveryResult } = {
      generation: binding.generation,
      result: { _tag: "Attached" }
    }
    state.lastAttempt = attempt
    let writing = false
    try {
      await this.prepare(state.instance, binding.target)
      if (!current()) return
      writing = true
      await this.port.paste(binding.target, notification(state.instance.id, outcome))
      if (!current()) throw new Error("Source or binding changed after paste")
      await this.port.verify(binding.target)
      if (!current()) throw new Error("Source or binding changed before Enter")
      await this.port.enter(binding.target)
      attempt.result = { _tag: "HandedOff", outcome }
      if (current()) state.result = attempt.result
    } catch (error) {
      attempt.result = { _tag: writing ? "Unknown" : "Failed", message: String(error) }
      if (current()) state.result = attempt.result
    }
  }
  private current(
    id: string,
    state: SourceState,
    binding: Binding,
    activity: number,
    receiverActivity: number
  ): boolean {
    return (
      this.sources.get(id) === state &&
      state.binding === binding &&
      state.activity === activity &&
      this.sources.get(binding.target.id)?.instance === binding.target &&
      this.sources.get(binding.target.id)?.activity === receiverActivity
    )
  }
  private async prepare(source: RegisteredInstance, target: RegisteredInstance): Promise<void> {
    await this.port.verify(source)
    await this.port.verify(target)
    await this.port.ready(target)
    await this.port.verify(source)
    await this.port.verify(target)
  }
}
function notification(source: string, outcome: Outcome): string {
  return `[nanny ${source}] Source stopped (${outcome}); task success is not implied. Read: nanny capture ${source}`
}
