import { Data, Effect, Ref } from "effect"
import type {
  AgentKind,
  Attribution,
  Binding,
  Candidate,
  DeliveryResult,
  Outcome,
  RegisteredInstance,
  SourceState
} from "./model.js"
import { paneKey } from "./model.js"
export class ControllerError extends Data.TaggedError("ControllerError")<{ readonly message: string }> {}
export interface ControllerPort {
  readonly verify: (instance: RegisteredInstance) => Effect.Effect<void, unknown>
  readonly ready: (instance: RegisteredInstance) => Effect.Effect<void, unknown>
  readonly paste: (instance: RegisteredInstance, text: string) => Effect.Effect<void, unknown>
  readonly enter: (instance: RegisteredInstance) => Effect.Effect<void, unknown>
}
export type SourceEvent = (
  | { readonly type: "start" | "working" }
  | { readonly type: "stop" | "settled"; readonly outcome: Outcome }
) & { readonly attribution?: Attribution | undefined }
export interface Controller {
  readonly register: (instance: RegisteredInstance) => Effect.Effect<void>
  readonly remove: (id: string) => Effect.Effect<void>
  readonly detach: (id: string) => Effect.Effect<void>
  readonly status: (id: string) => Effect.Effect<SourceState, ControllerError>
  readonly attach: (source: string, target: string) => Effect.Effect<void, ControllerError>
  readonly event: (id: string, event: SourceEvent) => Effect.Effect<void, ControllerError>
  readonly confirm: (id: string, kind: AgentKind, outcome: Outcome) => Effect.Effect<void, ControllerError>
}
interface Claim {
  readonly state: SourceState
  readonly binding: Binding
  readonly candidate: Candidate
  readonly receiver: SourceState
  readonly key: string
}
interface Model {
  readonly sources: Readonly<Record<string, SourceState>>
  readonly occupants: readonly string[]
  readonly serial: number
}
function detached(state: SourceState): SourceState {
  return {
    ...state,
    generation: state.generation + 1,
    binding: undefined,
    candidate: undefined,
    result: { _tag: "Detached" }
  }
}
function removed(model: Model, id: string): Model {
  return {
    ...model,
    sources: Object.fromEntries(
      Object.entries(model.sources)
        .filter(([key]) => key !== id)
        .map(([key, state]) => [key, state.binding?.target.id === id ? detached(state) : state])
    )
  }
}
export const makeController = (port: ControllerPort, epoch = "fixture") =>
  Effect.gen(function* () {
    const scope = yield* Effect.scope
    const ref = yield* Ref.make<Model>({ sources: {}, occupants: [], serial: 0 })
    const status = (id: string) =>
      Effect.flatMap(Ref.get(ref), (model) => {
        const state = lookup(model.sources, id)
        return state === undefined
          ? Effect.fail(new ControllerError({ message: "Unknown registration" }))
          : Effect.succeed(state)
      })
    const update = (id: string, f: (state: SourceState) => SourceState) =>
      Ref.update(ref, (model) => {
        const state = lookup(model.sources, id)
        return state === undefined ? model : { ...model, sources: { ...model.sources, [id]: f(state) } }
      })
    const deliver = (id: string) =>
      Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const claim = yield* Ref.modify(ref, (model): readonly [Claim | undefined, Model] => {
            const state = lookup(model.sources, id),
              binding = state?.binding,
              candidate = state?.candidate
            if (state === undefined || binding === undefined || candidate === undefined) return [undefined, model]
            const receiver = lookup(model.sources, binding.target.id),
              key = paneKey(binding.target.address)
            if (receiver === undefined) return [undefined, model]
            const next = { ...state, candidate: undefined }
            if (model.occupants.includes(key))
              return [
                undefined,
                {
                  ...model,
                  sources: {
                    ...model.sources,
                    [id]: { ...next, result: { _tag: "Failed", message: "Target already has a writer" } }
                  }
                }
              ]
            return [
              { state, binding, candidate, receiver, key },
              {
                ...model,
                occupants: [...model.occupants, key],
                sources: {
                  ...model.sources,
                  [id]: { ...next, lastAttempt: { generation: binding.generation, result: { _tag: "Attached" } } }
                }
              }
            ]
          })
          if (claim === undefined) return
          const { binding, candidate, key, receiver, state } = claim
          const current = Effect.map(Ref.get(ref), (m) => {
            const s = lookup(m.sources, id),
              r = lookup(m.sources, binding.target.id)
            return (
              s !== undefined &&
              r !== undefined &&
              s.registration === state.registration &&
              s.generation === binding.generation &&
              s.activity === state.activity &&
              s.binding?.target.id === binding.target.id &&
              r?.registration === receiver.registration &&
              r.activity === receiver.activity
            )
          })
          const write = yield* Ref.make(false)
          const requireCurrent = Effect.flatMap(current, (yes) =>
            yes ? Effect.void : Effect.fail(new ControllerError({ message: "Source or binding changed" }))
          )
          const record = (result: DeliveryResult) =>
            Effect.flatMap(current, (valid) =>
              update(id, (s) =>
                s.registration !== state.registration
                  ? s
                  : {
                      ...s,
                      lastAttempt:
                        s.lastAttempt?.generation === binding.generation
                          ? { generation: binding.generation, result }
                          : s.lastAttempt,
                      result: valid ? result : s.result
                    }
              )
            )
          const handoff = Effect.gen(function* () {
            yield* port.verify(state.instance)
            yield* port.verify(binding.target)
            yield* port.ready(binding.target)
            yield* port.verify(state.instance)
            yield* port.verify(binding.target)
            if (!(yield* current)) return
            yield* Ref.set(write, true)
            yield* port.paste(binding.target, notification(state.instance.id, candidate.outcome))
            yield* requireCurrent
            yield* port.verify(binding.target)
            yield* requireCurrent
            yield* port.enter(binding.target)
            yield* record({ _tag: "HandedOff", outcome: candidate.outcome })
          }).pipe(
            Effect.catchCause((cause) =>
              Effect.flatMap(Ref.get(write), (writing) =>
                record({ _tag: writing ? "Unknown" : "Failed", message: String(cause) })
              )
            )
          )
          yield* restore(handoff).pipe(
            Effect.ensuring(Ref.update(ref, (m) => ({ ...m, occupants: m.occupants.filter((k) => k !== key) })))
          )
        })
      )
    return {
      status,
      register: (instance) =>
        Ref.update(ref, (model): Model => {
          const clean = Object.entries(model.sources).reduce(
            (m, [id, s]) =>
              id === instance.id || paneKey(s.instance.address) === paneKey(instance.address) ? removed(m, id) : m,
            model
          )
          return {
            ...clean,
            serial: clean.serial + 1,
            sources: {
              ...clean.sources,
              [instance.id]: {
                instance,
                registration: `${epoch}:${clean.serial + 1}`,
                attribution: undefined,
                activity: 0,
                generation: 0,
                binding: undefined,
                candidate: undefined,
                lastAttempt: undefined,
                result: { _tag: "Detached" }
              }
            }
          }
        }),
      remove: (id) => Ref.update(ref, (m) => removed(m, id)),
      detach: (id) => update(id, detached),
      attach: (source, target) =>
        Effect.gen(function* () {
          yield* status(source)
          const receiver = yield* status(target)
          if (receiver.instance.kind === "pi")
            return yield* Effect.fail(new ControllerError({ message: "Pi is not a receiver" }))
          const model = yield* Ref.get(ref)
          const cycle = (cursor: string | undefined, seen: readonly string[]): boolean =>
            cursor === undefined
              ? false
              : seen.includes(cursor) || cycle(lookup(model.sources, cursor)?.binding?.target.id, [...seen, cursor])
          if (cycle(target, [source]))
            return yield* Effect.fail(new ControllerError({ message: "Self-binding or subscription cycle" }))
          yield* update(source, (s) => {
            const next = detached(s)
            return {
              ...next,
              binding: { target: receiver.instance, generation: next.generation },
              result: { _tag: "Attached" }
            }
          })
        }),
      event: (id, event) =>
        Effect.gen(function* () {
          const state = yield* status(id)
          if (event.type === "settled" && state.instance.kind !== "pi")
            return yield* Effect.fail(new ControllerError({ message: "Only Pi has authoritative settled events" }))
          yield* update(id, (s) => ({
            ...s,
            attribution: event.attribution ?? s.attribution,
            ...("outcome" in event
              ? { candidate: { activity: s.activity, outcome: event.outcome } }
              : { activity: s.activity + 1, candidate: undefined })
          }))
          if (event.type === "settled") yield* Effect.forkIn(deliver(id), scope)
        }),
      confirm: (id, kind, outcome) =>
        Effect.gen(function* () {
          const s = yield* status(id)
          if (kind !== "pi" && s.instance.kind === kind && s.candidate?.outcome === outcome) yield* deliver(id)
        })
    } satisfies Controller
  })
function notification(source: string, outcome: Outcome): string {
  return `[nanny ${source}] Source stopped (${outcome}); task success is not implied. Read: nanny capture ${source}`
}

function lookup<A>(rows: Readonly<Record<string, A>>, key: string): A | undefined {
  return Object.hasOwn(rows, key) ? rows[key] : undefined
}
