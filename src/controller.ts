import { Cause, Data, Effect, Ref } from "effect"
import type { AgentKind, Attribution, Candidate, DeliveryResult, Outcome, Participant, SourceState } from "./model.js"
import { claimed, detached, lookup, notification, receiverCurrent, removed, sourceCurrent } from "./controller-state.js"
import type { Model } from "./controller-state.js"
import type { DeliveryError, WithheldError } from "./delivery.js"
import { explain } from "./explain.js"
import { failure, handoff, pendingResult } from "./handoff.js"
import type { HandoffServices } from "./handoff.js"
import type { ObservationError } from "./observation.js"
export class ControllerError extends Data.TaggedError("ControllerError")<{ readonly message: string }> {}
export type SourceEvent = (
  | { readonly type: "start" | "working" }
  | { readonly type: "stop" | "settled"; readonly outcome: Outcome }
) & { readonly attribution?: Attribution | undefined }
export interface Controller {
  readonly observeStop: (id: string) => Effect.Effect<string, ControllerError>
  readonly assign: (id: string, reviewer: string, text: string) => Effect.Effect<DeliveryResult, WriteError>
  readonly review: (id: string) => Effect.Effect<string, ControllerError>
  readonly receiverReady: (id: string) => Effect.Effect<void>
  readonly continue: (
    id: string,
    reviewer: string,
    review: string,
    text: string
  ) => Effect.Effect<DeliveryResult, WriteError>
  readonly register: (participant: Participant) => Effect.Effect<void>
  // Replaces what is known about the same live agent and keeps its bindings.
  readonly describe: (participant: Participant) => Effect.Effect<void>
  readonly remove: (id: string) => Effect.Effect<void>
  readonly detach: (id: string) => Effect.Effect<void>
  readonly status: (id: string) => Effect.Effect<SourceState, ControllerError>
  readonly attach: (source: string, target: string) => Effect.Effect<void, ControllerError>
  readonly event: (id: string, event: SourceEvent) => Effect.Effect<void, ControllerError>
  readonly confirm: (id: string, kind: AgentKind, outcome: Outcome) => Effect.Effect<void, ControllerError>
}
type WriteError = ControllerError | DeliveryError | WithheldError | ObservationError
const redeliveryPause = 1000
const longestRedeliveryPause = 15000
export const makeController = (services: HandoffServices, epoch = "fixture") =>
  Effect.gen(function* () {
    const { delivery, observation } = services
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
    const reviews = yield* Ref.make<Readonly<Record<string, string>>>({})
    const currentReview = (id: string) =>
      Effect.gen(function* () {
        const state = yield* status(id)
        const token = `${state.registration}:${state.generation}:${state.activity}`
        if (lookup(yield* Ref.get(reviews), id) !== token)
          return yield* Effect.fail(new ControllerError({ message: "No current confirmed review" }))
        return token
      })
    // Reading the review makes a pending notification about the same stop redundant.
    const review = (id: string) =>
      Effect.tap(currentReview(id), () => update(id, (state) => ({ ...state, deferred: undefined, reviewed: true })))
    const acknowledgeStop = (id: string) =>
      Effect.gen(function* () {
        const state = yield* status(id)
        if (state.continuation !== undefined)
          return yield* Effect.fail(
            new ControllerError({ message: "Await fresh worker activity before another review" })
          )
        const token = `${state.registration}:${state.generation}:${state.activity}`
        yield* Ref.update(reviews, (all) => (lookup(all, id) === `consumed:${token}` ? all : { ...all, [id]: token }))
      })
    const continueWork = (id: string, reviewer: string, token: string, text: string) =>
      Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const source = yield* status(id)
          const caller = yield* status(reviewer)
          if (source.binding?.target.id !== reviewer || (yield* currentReview(id)) !== token)
            return yield* Effect.fail(new ControllerError({ message: "Stale review or reviewer binding" }))
          const key = delivery.route(source.instance)
          if (key === undefined)
            return yield* Effect.fail(
              new ControllerError({ message: "Worker is observation-only; no verified delivery route exists" })
            )
          const acquired = yield* Ref.modify(ref, (model) =>
            model.occupants.includes(key) ? [false, model] : [true, { ...model, occupants: [...model.occupants, key] }]
          )
          if (!acquired) return yield* Effect.fail(new ControllerError({ message: "Target already has a writer" }))
          const current = Effect.gen(function* () {
            const now = yield* status(id)
            const receiver = yield* status(reviewer)
            if (
              now.registration !== source.registration ||
              now.generation !== source.generation ||
              now.activity !== source.activity ||
              receiver.registration !== caller.registration
            )
              return yield* Effect.fail(new ControllerError({ message: "Review changed during delivery" }))
          })
          const writing = yield* Ref.make(false)
          // The worker can start its turn before the input receipt returns. Then there is no activity left to await.
          const submitted = (continuation: DeliveryResult) =>
            update(id, (state) =>
              state.registration === source.registration && state.activity === source.activity
                ? { ...state, continuation }
                : state
            )
          const started = Effect.gen(function* () {
            if ((yield* currentReview(id)) !== token)
              return yield* Effect.fail(new ControllerError({ message: "Review already consumed" }))
            yield* Ref.update(reviews, (all) => ({ ...all, [id]: `consumed:${token}` }))
            yield* Ref.set(writing, true)
          })
          return yield* restore(
            Effect.gen(function* () {
              yield* observation.verify(caller.instance)
              yield* delivery.submit(source.instance, { text, confirm: current, started })
              return { _tag: "HandedOff", outcome: "unknown" } satisfies DeliveryResult
            })
          ).pipe(
            Effect.catch((error) =>
              Effect.flatMap(Ref.get(writing), (wrote) =>
                wrote
                  ? Effect.succeed({ _tag: "Unknown", message: explain(error) } satisfies DeliveryResult)
                  : Effect.fail(error)
              )
            ),
            Effect.tap(submitted),
            Effect.onExit((exit) =>
              exit._tag === "Failure"
                ? Effect.flatMap(Ref.get(writing), (wrote) =>
                    wrote ? submitted({ _tag: "Unknown", message: "Interrupted delivery; never replay" }) : Effect.void
                  )
                : Effect.void
            ),
            Effect.ensuring(
              Ref.update(ref, (model) => ({ ...model, occupants: model.occupants.filter((value) => value !== key) }))
            )
          )
        })
      )
    const deliver = (id: string, expected: Candidate) =>
      Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const claim = yield* Ref.modify(ref, (model) => claimed(model, id, expected, delivery.route))
          if (claim === undefined) return yield* Effect.asVoid(Effect.forkIn(redeliver(id), scope))
          const { binding, candidate, key, state } = claim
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
            Effect.map(Ref.get(ref), (m) => sourceCurrent(lookup(m.sources, id), claim)).pipe(
              Effect.flatMap((valid) =>
                update(id, (s) =>
                  s.registration !== state.registration
                    ? s
                    : {
                        ...s,
                        lastAttempt:
                          s.lastAttempt?.generation === binding.generation
                            ? { generation: binding.generation, result }
                            : s.lastAttempt,
                        deferred: valid && pendingResult(result) ? candidate : undefined,
                        withheld: nextWithheld(s, result),
                        result: valid ? result : s.result
                      }
                )
              )
            )
          const text = notification(state.instance.id, candidate.outcome)
          // Text left in the prompt outlives its stop, until it is submitted or found missing.
          const nextWithheld = (now: SourceState, { _tag }: DeliveryResult) =>
            _tag === "Withheld" && now.generation === binding.generation
              ? { text, activity: state.activity }
              : _tag === "Failed"
                ? now.withheld
                : undefined
          const sent = Effect.andThen(
            handoff(services, claim, { text, confirm: requireCurrent, started: Ref.set(write, true) }),
            record({ _tag: "HandedOff", outcome: candidate.outcome })
          )
          yield* restore(sent).pipe(
            Effect.onExit((exit) =>
              exit._tag === "Success"
                ? Effect.void
                : Effect.flatMap(Ref.get(write), (writing) => record(failure(Cause.squash(exit.cause), writing)))
            ),
            Effect.catchCause((cause) => (Cause.hasInterrupts(cause) ? Effect.interrupt : Effect.void)),
            Effect.ensuring(Ref.update(ref, (m) => ({ ...m, occupants: m.occupants.filter((k) => k !== key) })))
          )
          yield* Effect.forkIn(redeliver(id), scope)
        })
      )
    // Only a notification refused before any terminal write is deferred. An uncertain write never is.
    const retry = (id: string): Effect.Effect<boolean> =>
      Effect.gen(function* () {
        const pending = Effect.map(Ref.get(ref), (model) => lookup(model.sources, id))
        const state = yield* pending
        if (state?.deferred === undefined || state.binding === undefined) return false
        const { binding, deferred } = state
        const ready = yield* Effect.exit(
          state.withheld === undefined
            ? Effect.andThen(delivery.check(binding.target), observation.verify(state.instance))
            : Effect.void
        )
        if (ready._tag === "Success") {
          yield* update(id, (now) =>
            now.deferred === deferred ? { ...now, candidate: deferred, deferred: undefined } : now
          )
          yield* deliver(id, deferred)
        }
        return (yield* pending)?.deferred !== undefined
      })
    const retrying = yield* Ref.make<readonly string[]>([])
    // A cleared draft or a recovered connection emits no event, so a deferred notification is also polled.
    const redeliver = (id: string): Effect.Effect<void> =>
      Effect.gen(function* () {
        const first = yield* Ref.modify(retrying, (all) => (all.includes(id) ? [false, all] : [true, [...all, id]]))
        if (!first) return
        yield* Effect.gen(function* () {
          let pause = redeliveryPause
          do {
            yield* Effect.sleep(pause)
            pause = Math.min(pause + pause, longestRedeliveryPause)
          } while (yield* retry(id))
        }).pipe(Effect.ensuring(Ref.update(retrying, (all) => all.filter((value) => value !== id))))
      })
    return {
      status,
      review,
      observeStop: (id) => Effect.andThen(acknowledgeStop(id), review(id)),
      continue: continueWork,
      assign: (id, reviewer, text) =>
        Effect.gen(function* () {
          const state = yield* status(id)
          if (state.activity !== 0 || state.candidate !== undefined || state.result._tag !== "Attached")
            return yield* Effect.fail(
              new ControllerError({ message: "Worker has prior activity; first assignment refused" })
            )
          yield* acknowledgeStop(id)
          return yield* continueWork(id, reviewer, yield* review(id), text)
        }),
      receiverReady: (id) =>
        Effect.gen(function* () {
          for (const [source, state] of Object.entries((yield* Ref.get(ref)).sources))
            if (state.binding?.target.id === id && state.deferred !== undefined)
              yield* Effect.forkIn(Effect.andThen(Effect.sleep(redeliveryPause), retry(source)), scope)
        }),
      register: (instance) =>
        Ref.update(ref, (model): Model => {
          const route = delivery.route(instance)
          const clean = Object.entries(model.sources).reduce(
            (m, [id, s]) =>
              id === instance.id || (route !== undefined && delivery.route(s.instance) === route) ? removed(m, id) : m,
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
      describe: (instance) => update(instance.id, (state) => ({ ...state, instance })),
      remove: (id) => Ref.update(ref, (m) => removed(m, id)),
      detach: (id) => update(id, detached),
      attach: (source, target) =>
        Effect.gen(function* () {
          yield* status(source)
          const receiver = yield* status(target)
          if (delivery.route(receiver.instance) === undefined)
            return yield* Effect.fail(new ControllerError({ message: "An observed thread cannot be a reviewer" }))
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
              continuation: undefined,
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
          const candidate = "outcome" in event ? { outcome: event.outcome } : undefined
          yield* update(id, (s) => ({
            ...s,
            attribution: event.attribution ?? s.attribution,
            ...("outcome" in event
              ? { candidate, deferred: undefined, reviewed: undefined }
              : {
                  activity: s.activity + 1,
                  candidate: undefined,
                  deferred: undefined,
                  reviewed: undefined,
                  continuation: undefined
                })
          }))
          if (event.type === "settled" && candidate !== undefined) {
            yield* acknowledgeStop(id)
            yield* Effect.forkIn(deliver(id, candidate), scope)
          }
        }),
      confirm: (id, kind, outcome) =>
        Effect.gen(function* () {
          const s = yield* status(id)
          if (kind !== "pi" && s.instance.kind === kind && s.candidate?.outcome === outcome) {
            yield* acknowledgeStop(id)
            yield* deliver(id, s.candidate)
          }
        })
    } satisfies Controller
  })
