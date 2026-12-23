import { join, resolve } from "node:path"
import { Effect, Schema } from "effect"
import { refusedConnection } from "./bootstrap.js"
import { explain } from "./explain.js"
import { Goal } from "./goal.js"
import { RegisteredInstance } from "./model.js"
import type { Ending } from "./model.js"
import { notification } from "./notification.js"
import { pair, SetupController } from "./setup.js"
import { SetupError } from "./setup-error.js"
// What the guard knows about the pair, in case the controller forgets it.
export const Pairing = Schema.Struct({
  instance: Schema.Unknown,
  target: Schema.optional(Schema.Unknown),
  goal: Schema.optional(Goal),
  ended: Schema.optional(Schema.String),
  // The latest stop that the reviewer has received or read.
  handled: Schema.optional(Schema.String)
})
const Answer = Schema.fromJsonString(Schema.Struct({ result: Pairing }))
interface Pair {
  readonly worker: RegisteredInstance
  readonly reviewer: RegisteredInstance
  readonly goal: string
  readonly handled: string | undefined
}
const look = "1 second"
const over = (message: string) => ({ over: true as const, message })
const read = Effect.fn("readPairing")(function* (id: string) {
  const controller = yield* SetupController
  return (yield* Schema.decodeUnknownEffect(Answer)(yield* controller.request({ op: "pairing", id }))).result
})
const isTerminal = Schema.is(RegisteredInstance)
const forgotten = (error: unknown) => refusedConnection(error) || explain(error).includes("Unknown registration")
const pairOf = (
  { goal, handled, instance, target }: typeof Pairing.Type,
  before: string | undefined
): Pair | undefined =>
  isTerminal(instance) && isTerminal(target) && goal !== undefined
    ? { worker: instance, reviewer: target, goal: goal.path, handled: handled ?? before }
    : undefined
export interface GuardOptions {
  readonly worker: string
  // The agent process that runs the guard as its own child.
  readonly caller: number
  readonly state: string
  readonly alive: (pid: number) => Effect.Effect<boolean>
  readonly ending: (worker: RegisteredInstance) => Effect.Effect<Ending | undefined, unknown>
}
// Restores a pair after its controller died. It lives in the reviewer's shell and ends with the supervision.
export const guard = Effect.fn("guard")(function* (options: GuardOptions) {
  const { alive, caller, worker: id } = options
  const first = pairOf(yield* read(id), undefined)
  if (first === undefined)
    return yield* new SetupError({ message: `${id} has no reviewer and goal to guard. Run nanny supervise first` })
  if (first.reviewer.identity.pid !== caller)
    return yield* new SetupError({ message: "Run the guard in the shell of the reviewer that supervises this worker" })
  let known = first
  // Undefined means that supervision goes on.
  const check = Effect.gen(function* () {
    const seen = yield* Effect.result(read(id))
    if (seen._tag === "Failure") return forgotten(seen.failure) ? yield* restore(known, options) : undefined
    if (seen.success.ended !== undefined) return over(`Supervision of ${id} is over: ${seen.success.ended}.`)
    const now = pairOf(seen.success, known.handled)
    if (now?.reviewer.identity.pid !== caller) return over(`${id} no longer reports to this reviewer.`)
    known = now
    return undefined
  })
  while (yield* alive(caller)) {
    const result = yield* check
    if (result !== undefined) return result.message
    yield* Effect.sleep(look)
  }
  return "The reviewer exited."
})
const restore = Effect.fn("restore")(function* (
  { goal, handled, reviewer, worker }: Pair,
  { ending, state }: GuardOptions
) {
  const controller = yield* SetupController
  const lost = yield* Effect.orElseSucceed(ending(worker), () => undefined)
  if (lost !== undefined) return over(notification({ worker: worker.id, outcome: lost, goal, continues: false }))
  const restored = yield* Effect.result(
    Effect.gen(function* () {
      const { worker: current } = yield* pair({
        worker,
        reviewer,
        goal: resolve(goal),
        state,
        start: false,
        rebind: false
      })
      yield* controller.request({
        op: "announce",
        id: current.id,
        ...(handled === undefined ? {} : { after: handled })
      })
      return current.id
    })
  )
  if (restored._tag === "Success") return undefined
  const { failure } = restored
  // Setup refuses to guess what the user wants. Anything else, such as a slow machine, is tried again.
  return failure instanceof SetupError && failure.conflict === true
    ? over(
        `The controller stopped and supervision was not restored: ${failure.message}. See ${join(state, "controller")}.`
      )
    : undefined
})
