import type { Binding, Candidate, Outcome, Participant, SourceState } from "./model.js"
export interface Claim {
  readonly state: SourceState
  readonly binding: Binding
  readonly candidate: Candidate
  readonly receiver: SourceState
  readonly key: string
}
export interface Model {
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
    withheld: undefined,
    result: { _tag: "Detached" }
  }
}
export function removed(model: Model, id: string): Model {
  return {
    ...model,
    sources: Object.fromEntries(
      Object.entries(model.sources)
        .filter(([key]) => key !== id)
        .map(([key, state]) => [key, state.binding?.target.id === id ? detached(state) : state])
    )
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
export function receiverCurrent(receiver: SourceState | undefined, claim: Claim): boolean {
  return (
    receiver !== undefined &&
    receiver.registration === claim.receiver.registration &&
    receiver.activity === claim.receiver.activity
  )
}
export function notification(source: string, outcome: Outcome): string {
  return `[nanny ${source}] Source stopped (${outcome}); task success is not implied. Read: nanny capture ${source}`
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
    { state, binding, candidate: expected, receiver, key },
    { ...next, occupants: [...model.occupants, key] }
  ]
}
function replaced(model: Model, id: string, state: SourceState): Model {
  return { ...model, sources: { ...model.sources, [id]: state } }
}
