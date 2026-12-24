import { isDaemonThread } from "./model.js"
import type { Binding, Candidate, DeliveryResult, Ending, Participant, SourceState } from "./model.js"
export interface Claim {
  readonly state: SourceState
  readonly binding: Binding
  readonly candidate: Candidate
  readonly receiver: SourceState
  readonly key: string
  readonly leftover: Leftover | undefined
}
// Text that reached a reviewer's prompt without Enter, and the stop it announced.
// It belongs to the prompt: until it is gone, no notification of any worker can be typed there.
export interface Leftover {
  readonly text: string
  readonly registration: string
  readonly activity: number
}
export interface Model {
  readonly leftovers: Readonly<Record<string, Leftover>>
  readonly sources: Readonly<Record<string, SourceState>>
  readonly occupants: readonly string[]
  readonly serial: number
}
export function detached(state: SourceState): SourceState {
  return {
    ...state,
    generation: state.generation + 1,
    binding: undefined,
    candidate: undefined,
    deferred: undefined,
    reviewed: undefined,
    result: { _tag: "Detached" }
  }
}
// "Attached" marks an attempt in progress.
const announced = (state: SourceState) => state.deferred === undefined && state.lastAttempt?.result._tag !== "Attached"
// A worker can be replaced while its notification is on the way, which gives it another key.
export const keyOf = (model: Model, registration: string) =>
  Object.keys(model.sources).find((key) => model.sources[key]?.registration === registration)
export function withLeftover(model: Model, key: string, leftover: Leftover | undefined): Model {
  const { [key]: _, ...others } = model.leftovers
  return { ...model, leftovers: leftover === undefined ? others : { ...others, [key]: leftover } }
}
// The end of a replaced worker is still news to its reviewer, so it moves to a key of its own until it is announced.
export function removed(model: Model, id: string): Model {
  const own = lookup(model.sources, id)
  const unannounced = own?.ended !== undefined && !announced(own) ? { [own.registration]: own } : {}
  return released(
    {
      ...model,
      sources: { ...Object.fromEntries(Object.entries(model.sources).filter(([key]) => key !== id)), ...unannounced }
    },
    id
  )
}
// Detaching a worker also withdraws the unannounced end of the one that it replaced. Another reviewer's news stays.
export function dismissed(model: Model, id: string, route: (participant: Participant) => string | undefined): Model {
  const own = lookup(model.sources, id)
  if (own === undefined) return model
  const reviewer = own.binding?.target.id
  const place = route(own.instance)
  // Observed threads have no route, which does not put them in the same place.
  const samePlace = (instance: Participant) => place !== undefined && route(instance) === place
  const predecessor = ([key, { binding, instance, registration }]: readonly [string, SourceState]) =>
    key === registration &&
    (reviewer === undefined
      ? instance.id === id
      : binding?.target.id === reviewer && (instance.id === id || samePlace(instance)))
  const kept = Object.entries(model.sources).filter((entry) => !predecessor(entry))
  return replaced({ ...model, sources: Object.fromEntries(kept) }, id, detached(own))
}
// A key that is a registration belongs to a removed worker.
const announcedLeftover = (state: SourceState | undefined, id: string) => state?.registration === id && announced(state)
export const forgetLeftover =
  (id: string) =>
  (model: Model): Model =>
    announcedLeftover(lookup(model.sources, id), id)
      ? { ...model, sources: Object.fromEntries(Object.entries(model.sources).filter(([key]) => key !== id)) }
      : model
export function released(model: Model, target: string): Model {
  const sources = Object.entries(model.sources).map(([key, state]) => [
    key,
    state.binding?.target.id === target ? detached(state) : state
  ])
  return { ...model, sources: Object.fromEntries(sources) }
}
export function ended(state: SourceState, ending: Ending): SourceState {
  return {
    ...state,
    ended: ending,
    // Invalidates reviews and deliveries that were prepared for the live worker.
    activity: state.activity + 1,
    candidate: undefined,
    continuation: undefined,
    deferred: { outcome: ending },
    reviewed: undefined
  }
}
export function sourceCurrent(source: SourceState | undefined, claim: Claim): boolean {
  return (
    source !== undefined &&
    source.reviewed !== true &&
    source.registration === claim.state.registration &&
    source.generation === claim.binding.generation &&
    source.activity === claim.state.activity &&
    source.binding?.target.id === claim.binding.target.id
  )
}
// Records how a delivery ended.
export function attempted(state: SourceState, claim: Claim, result: DeliveryResult): SourceState {
  const { generation } = claim.binding
  const lastAttempt = state.lastAttempt?.generation === generation ? { generation, result } : state.lastAttempt
  // An outdated delivery says nothing about a newer stop that waits for the same reviewer.
  if (!sourceCurrent(state, claim)) return { ...state, lastAttempt }
  const waits = result._tag === "Failed" || result._tag === "Withheld"
  return { ...state, lastAttempt, result, deferred: waits ? claim.candidate : undefined }
}
export function receiverCurrent(receiver: SourceState | undefined, claim: Claim): boolean {
  return (
    receiver !== undefined &&
    receiver.registration === claim.receiver.registration &&
    // The notification itself starts a turn in a thread, and it can have to be sent again.
    (isDaemonThread(receiver.instance) || receiver.activity === claim.receiver.activity)
  )
}

export function lookup<A>(rows: Readonly<Record<string, A>>, key: string): A | undefined {
  return Object.hasOwn(rows, key) ? rows[key] : undefined
}
// Takes a pending notification and its destination, or defers it while another writer holds that destination.
export function claimed(
  model: Model,
  id: string,
  expected: Candidate,
  route: (participant: Participant) => string | undefined
): readonly [Claim | undefined, Model] {
  const state = lookup(model.sources, id)
  const binding = state?.binding
  if (state === undefined || binding === undefined || state.candidate !== expected) return [undefined, model]
  const receiver = lookup(model.sources, binding.target.id)
  const key = route(binding.target)
  if (receiver === undefined || key === undefined) return [undefined, model]
  if (model.occupants.includes(key)) {
    const result: SourceState["result"] = { _tag: "Failed", message: "Target already has a writer" }
    return [undefined, replaced(model, id, { ...state, candidate: undefined, deferred: expected, result })]
  }
  const lastAttempt: SourceState["lastAttempt"] = { generation: binding.generation, result: { _tag: "Attached" } }
  const next = replaced(model, id, { ...state, candidate: undefined, deferred: undefined, lastAttempt })
  return [
    { state, binding, candidate: expected, receiver, key, leftover: lookup(model.leftovers, key) },
    { ...next, occupants: [...model.occupants, key] }
  ]
}
function replaced(model: Model, id: string, state: SourceState): Model {
  return { ...model, sources: { ...model.sources, [id]: state } }
}
