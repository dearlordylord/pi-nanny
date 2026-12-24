import { Cause, Data, Effect, Ref, Schedule } from "effect"
import type {
  AgentKind,
  Attribution,
  Binding,
  Candidate,
  DaemonThread,
  DeliveryResult,
  Outcome,
  RegisteredInstance,
  SourceState,
  TerminalInstance
} from "./model.js"
import { isDaemonThread, occupantKey } from "./model.js"
export class ControllerError extends Data.TaggedError("ControllerError")<{ readonly message: string }> {}
export class DeliveryError extends Data.TaggedError("DeliveryError")<{
  readonly operation: string
  readonly cause: unknown
}> {}
export interface ControllerPort {
  readonly verify: (instance: RegisteredInstance) => Effect.Effect<void, DeliveryError>
  readonly ready: (instance: TerminalInstance) => Effect.Effect<void, DeliveryError>
  readonly paste: (instance: TerminalInstance, text: string) => Effect.Effect<void, DeliveryError>
  readonly enter: (instance: TerminalInstance) => Effect.Effect<void, DeliveryError>
  readonly deliver: (
    source: RegisteredInstance,
    target: DaemonThread,
    text: string,
    permit: Effect.Effect<void>
  ) => Effect.Effect<void, DeliveryError>
}
const cancellationInterval = "250 millis"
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
  readonly serial: number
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
function sourceCurrent(source: SourceState | undefined, claim: Claim): boolean {
  return (
    source !== undefined &&
    source.registration === claim.state.registration &&
    source.generation === claim.binding.generation &&
    source.activity === claim.state.activity &&
    source.lastAttempt?.serial === claim.serial &&
    source.binding?.target.id === claim.binding.target.id
  )
}
function receiverCurrent(receiver: SourceState | undefined, claim: Claim): boolean {
  return (
    receiver !== undefined &&
    receiver.registration === claim.receiver.registration &&
    (isDaemonThread(receiver.instance) || receiver.activity === claim.receiver.activity)
  )
}
/** Codex merges texts that reach one thread together, so only a pane needs a single writer. */
function occupied(model: Model, target: RegisteredInstance): boolean {
  return !isDaemonThread(target) && model.occupants.includes(occupantKey(target))
}
function attempted(state: SourceState, { generation, target }: Binding, serial: number): SourceState {
  const claimed = { ...state, candidate: undefined }
  if (!isDaemonThread(target)) return { ...claimed, lastAttempt: { serial, generation, result: { _tag: "Attached" } } }
  const result: DeliveryResult = { _tag: "Waiting" }
  return { ...claimed, lastAttempt: { serial, generation, result }, result }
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
    const deliver = (id: string, expected: Candidate) =>
      Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const claim = yield* Ref.modify(ref, (model): readonly [Claim | undefined, Model] => {
            const state = lookup(model.sources, id),
              binding = state?.binding,
              candidate = state?.candidate
            if (state === undefined || binding === undefined || candidate !== expected) return [undefined, model]
            const receiver = lookup(model.sources, binding.target.id),
              key = occupantKey(binding.target)
            if (receiver === undefined) return [undefined, model]
            if (occupied(model, binding.target))
              return [
                undefined,
                {
                  ...model,
                  sources: {
                    ...model.sources,
                    [id]: {
                      ...state,
                      candidate: undefined,
                      result: { _tag: "Failed", message: "Target already has a writer" }
                    }
                  }
                }
              ]
            const serial = model.serial + 1
            return [
              { state, binding, candidate, receiver, key, serial },
              {
                ...model,
                serial,
                occupants: [...model.occupants, key],
                sources: { ...model.sources, [id]: attempted(state, binding, serial) }
              }
            ]
          })
          if (claim === undefined) return
          const { binding, candidate, key, serial, state } = claim
          const { target } = binding
          const current = Effect.map(Ref.get(ref), (m) => {
            const s = lookup(m.sources, id),
              r = lookup(m.sources, binding.target.id)
            return sourceCurrent(s, claim) && receiverCurrent(r, claim)
          })
          const write = yield* Ref.make(false)
          const requireCurrent = Effect.flatMap(current, (yes) =>
            yes ? Effect.void : Effect.fail(new ControllerError({ message: "Source or binding changed" }))
          )
          const record = (result: DeliveryResult) =>
            Effect.flatMap(current, (valid) =>
              update(id, (s) =>
                s.registration !== state.registration || s.lastAttempt?.serial !== serial
                  ? s
                  : {
                      ...s,
                      lastAttempt: { ...s.lastAttempt, result },
                      result: valid || s.result._tag === "Waiting" ? result : s.result
                    }
              )
            )
          const text = notification(state.instance.id, candidate.outcome)
          const typeInto = Effect.fnUntraced(function* (pane: TerminalInstance) {
            yield* port.verify(state.instance)
            yield* port.verify(pane)
            yield* port.ready(pane)
            yield* port.verify(state.instance)
            yield* port.verify(pane)
            if (!(yield* current)) return
            yield* Ref.set(write, true)
            yield* port.paste(pane, text)
            yield* requireCurrent
            yield* port.verify(pane)
            yield* requireCurrent
            yield* port.enter(pane)
            yield* record({ _tag: "HandedOff", outcome: candidate.outcome })
          })
          const cancelled = current.pipe(
            Effect.repeat({ until: (valid) => !valid, schedule: Schedule.spaced(cancellationInterval) }),
            Effect.andThen(Ref.get(write)),
            Effect.flatMap((sent) =>
              sent
                ? Effect.fail(new ControllerError({ message: "Source or binding changed" }))
                : record({ _tag: "Attached" })
            )
          )
          const permit = Effect.flatMap(current, (valid) => (valid ? Ref.set(write, true) : Effect.never))
          const send = (thread: DaemonThread) =>
            port
              .deliver(state.instance, thread, text, permit)
              .pipe(
                Effect.andThen(record({ _tag: "HandedOff", outcome: candidate.outcome })),
                Effect.raceFirst(cancelled)
              )
          yield* restore(isDaemonThread(target) ? send(target) : typeInto(target)).pipe(
            Effect.onExit((exit) =>
              exit._tag === "Success"
                ? Effect.void
                : Effect.flatMap(Ref.get(write), (writing) =>
                    record({ _tag: writing ? "Unknown" : "Failed", message: String(exit.cause) })
                  )
            ),
            Effect.catchCause((cause) => (Cause.hasInterrupts(cause) ? Effect.interrupt : Effect.void)),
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
              id === instance.id || occupantKey(s.instance) === occupantKey(instance) ? removed(m, id) : m,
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
          const { instance } = yield* status(target)
          if (instance.kind === "pi")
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
            return { ...next, binding: { target: instance, generation: next.generation }, result: { _tag: "Attached" } }
          })
        }),
      event: (id, event) =>
        Effect.gen(function* () {
          const state = yield* status(id)
          if (event.type === "settled" && state.instance.kind !== "pi" && !isDaemonThread(state.instance))
            return yield* Effect.fail(
              new ControllerError({ message: "Only Pi and daemon threads have authoritative settled events" })
            )
          const candidate = "outcome" in event ? { outcome: event.outcome } : undefined
          yield* update(id, (s) => ({
            ...s,
            attribution: event.attribution ?? s.attribution,
            ...("outcome" in event ? { candidate } : { activity: s.activity + 1, candidate: undefined })
          }))
          if (event.type === "settled" && candidate !== undefined) yield* Effect.forkIn(deliver(id, candidate), scope)
        }),
      confirm: (id, kind, outcome) =>
        Effect.gen(function* () {
          const s = yield* status(id)
          if (kind !== "pi" && s.instance.kind === kind && s.candidate?.outcome === outcome)
            yield* deliver(id, s.candidate)
        })
    } satisfies Controller
  })
function notification(source: string, outcome: Outcome): string {
  return `[nanny ${source}] Source stopped (${outcome}); task success is not implied. Read: nanny capture ${source}`
}

function lookup<A>(rows: Readonly<Record<string, A>>, key: string): A | undefined {
  return Object.hasOwn(rows, key) ? rows[key] : undefined
}
