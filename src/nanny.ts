import { matchesKind } from "./receiver.js"
import type { Contact, Incarnation, Kind, RexPort } from "./receiver.js"

interface Binding {
  readonly target: Contact
  readonly kind: Kind
  readonly incarnation: Incarnation
}
function sameProcess(left: Incarnation, right: Incarnation): boolean {
  return left.pid === right.pid && left.name === right.name && left.path === right.path && left.argv0 === right.argv0
}
export type DeliveryStatus =
  | { readonly _tag: "Detached" }
  | { readonly _tag: "Attached"; readonly kind: Kind; readonly blockId: string }
  | { readonly _tag: "HandedOff"; readonly eventNumber: number }
  | { readonly _tag: "Failed" | "Unknown"; readonly message: string }
function describe(result: DeliveryStatus): string {
  switch (result._tag) {
    case "Detached":
      return "Detached"
    case "Attached":
      return `Attached ${result.kind} ${result.blockId}`
    case "HandedOff":
      return `HandedOff #${result.eventNumber}; agent receipt unconfirmed`
    default:
      return `${result._tag}: ${result.message}`
  }
}
export class Nanny {
  private binding: Binding | undefined
  private generation = 0
  private eventNumber = 0
  private deliveryVersion = 0
  private controller = new AbortController()
  private result: DeliveryStatus = { _tag: "Detached" }
  get status() {
    return describe(this.result)
  }
  constructor(
    private readonly port: RexPort,
    private readonly source: Contact
  ) {}
  started() {
    this.deliveryVersion += 1
  }
  detach() {
    this.controller.abort()
    this.controller = new AbortController()
    this.generation += 1
    this.binding = undefined
    this.result = { _tag: "Detached" }
  }
  async attach(target: Contact, kind: Kind) {
    if (target.blockId === this.source.blockId) throw new Error("Cannot attach pi to itself")
    this.detach()
    const version = this.generation
    try {
      const incarnation = await this.port.inspect(target, this.controller.signal)
      if (!matchesKind(incarnation, kind)) throw new Error("Target is not the selected agent")
      if (version !== this.generation) return
      this.binding = { target, kind, incarnation }
      this.result = { _tag: "Attached", kind, blockId: target.blockId }
    } catch (error) {
      if (version === this.generation) this.result = { _tag: "Failed", message: String(error) }
    }
  }
  private ownsDelivery(version: number, delivery: number): boolean {
    return version === this.generation && delivery === this.deliveryVersion
  }
  async settled(piSessionId: string) {
    this.eventNumber += 1
    const eventNumber = this.eventNumber
    const delivery = ++this.deliveryVersion
    const current = this.binding
    if (current === undefined) return
    const version = this.generation
    const signal = this.controller.signal
    let writing = false
    try {
      const incarnation = await this.port.inspect(current.target, signal)
      if (!sameProcess(incarnation, current.incarnation)) throw new Error("Nanny process changed")
      await this.port.ready(current.target, current.kind, signal)
      if (!this.ownsDelivery(version, delivery)) return
      const data = `[pi-nanny ${piSessionId} #${eventNumber}] Pi stopped and awaits input; task success is not implied. Read: rex capture -s ${this.source.sessionId} -b ${this.source.blockId} --trim --unwrap`
      writing = true
      await this.port.write(current.target, data, signal)
      if (this.ownsDelivery(version, delivery)) this.result = { _tag: "HandedOff", eventNumber }
    } catch (error) {
      if (this.ownsDelivery(version, delivery))
        this.result = { _tag: writing ? "Unknown" : "Failed", message: String(error) }
    }
  }
}
