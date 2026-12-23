import { mkdir, readdir, readFile, rename, writeFile } from "node:fs"
import { homedir } from "node:os"
import { dirname, join, resolve } from "node:path"
import type { Scope } from "effect"
import { Config, Context, Effect, Layer, Option, Schema } from "effect"
import { ControllerHostLive, ensureController } from "./bootstrap.js"
import { explain } from "./explain.js"
import { Goal, revisionOf } from "./goal.js"
import { client } from "./http.js"
import type { Request } from "./http.js"
import { reviewSteps } from "./notification.js"
import { holdLock } from "./setup-lock.js"
import { SetupError } from "./setup-error.js"
import { RegisteredInstance } from "./model.js"
import type { ObservedThread, Participant } from "./model.js"
export { SetupError }
const io = <A>(run: (done: (error: NodeJS.ErrnoException | null, value: A) => void) => void) =>
  Effect.callback<A, SetupError>((resume) =>
    run((cause, value) =>
      resume(cause ? Effect.fail(new SetupError({ message: "Setup storage failed", cause })) : Effect.succeed(value))
    )
  )
export class SetupFiles extends Context.Service<
  SetupFiles,
  {
    readonly read: (path: string) => Effect.Effect<string, SetupError>
    readonly list: (directory: string) => Effect.Effect<readonly string[], SetupError>
    readonly save: (path: string, text: string) => Effect.Effect<void, SetupError>
    // Held until the scope closes. Setup reads and then rewrites recovery records.
    readonly lock: (path: string) => Effect.Effect<void, SetupError, Scope.Scope>
  }
>()("nanny/SetupFiles") {}
export const SetupFilesLive = Layer.succeed(SetupFiles, {
  lock: holdLock,
  read: (path) => io<string>((done) => readFile(path, "utf8", done)),
  list: (directory) => io<string[]>((done) => readdir(directory, done)),
  save: (path, text) =>
    Effect.gen(function* () {
      yield* io<void>((done) =>
        mkdir(dirname(path), { recursive: true, mode: 0o700 }, (error) => done(error, undefined))
      )
      const temporary = `${path}.${process.pid}.tmp`
      yield* io<void>((done) => writeFile(temporary, text, { mode: 0o600 }, (error) => done(error, undefined)))
      yield* io<void>((done) => rename(temporary, path, (error) => done(error, undefined)))
    })
})
export class SetupController extends Context.Service<
  SetupController,
  {
    readonly request: (request: Request) => Effect.Effect<string, SetupError>
    readonly ensure: (directory: string) => Effect.Effect<{ readonly reused: boolean }, SetupError>
  }
>()("nanny/SetupController") {}
export const SetupControllerLive = Layer.succeed(SetupController, {
  ensure: (directory) =>
    ensureController(directory).pipe(
      Effect.provide(ControllerHostLive),
      Effect.mapError((cause) => new SetupError({ message: "Controller unavailable", cause }))
    ),
  request: (request) =>
    client(request).pipe(
      Effect.mapError(
        (cause) =>
          new SetupError({ message: `Controller rejected ${request.op}`, cause, refused: cause.refused === true })
      )
    )
})
export const stateDirectory = Effect.gen(function* () {
  const fallback = join(homedir(), ".local", "state")
  return join(yield* Config.String("XDG_STATE_HOME").pipe(Config.withDefault(fallback)), "robonanny")
})
export const RecoveryIntent = Schema.Struct({
  version: Schema.Literal(1),
  worker: Schema.String,
  reviewer: Schema.String,
  // A resumed conversation keeps its session, and a running process can learn its session later.
  workerSession: Schema.optional(Schema.String),
  workerProcess: Schema.String,
  pane: Schema.String,
  reviewerSession: Schema.String,
  goal: Schema.String,
  revision: Schema.String,
  assigned: Schema.Boolean,
  disposition: Schema.Literals(["rebind-required", "attached", "detached", "uncertain"])
})
type RecoveryIntent = typeof RecoveryIntent.Type
const decodeIntent = Schema.decodeUnknownEffect(Schema.fromJsonString(RecoveryIntent))
export interface SuperviseInput {
  readonly worker: RegisteredInstance
  readonly reviewer: RegisteredInstance
  readonly goal: string
  readonly state: string
  readonly start: boolean
  readonly rebind: boolean
}
// Connects both agents through a running controller and records the pair. It sends neither of them anything.
const connect = Effect.fn("connect")(function* (input: SuperviseInput) {
  const files = yield* SetupFiles
  const controller = yield* SetupController
  const goalText = yield* files.read(resolve(input.goal))
  yield* files.lock(lockPath(input.state))
  const { path, recorded } = yield* prepareIntent(input, goalText)
  const { reused } = yield* controller.ensure(join(input.state, "controller"))
  const reviewer = yield* enroll(input.reviewer)
  const worker = yield* enroll(input.worker)
  yield* bind(worker, reviewer.id, input.rebind, { path: recorded.goal, revision: recorded.revision })
  const intent = { ...recorded, worker: worker.id, reviewer: reviewer.id }
  yield* files.save(path, JSON.stringify(intent))
  return { goalText, intent, path, reused, reviewer, worker }
})
const attachedIntent = (intent: RecoveryIntent, assigned: boolean) =>
  JSON.stringify({ ...intent, assigned: intent.assigned || assigned, disposition: "attached" })
export const pair = Effect.fn("pair")(function* (input: SuperviseInput) {
  const files = yield* SetupFiles
  const { intent, path, worker } = yield* connect(input)
  yield* files.save(path, attachedIntent(intent, false))
  return { worker }
}, Effect.scoped)
export const supervise = Effect.fn("supervise")(function* (input: SuperviseInput) {
  const files = yield* SetupFiles
  const { goalText, intent, path, reused, reviewer, worker } = yield* connect(input)
  const observed = yield* reconcile(worker.id)
  const { assignment, turn } = yield* assign(input, intent, observed.phase, goalText, path)
  if (assignment !== "uncertain") yield* files.save(path, attachedIntent(intent, assignment === "handed-off"))
  return {
    controller: reused ? "reused" : "started",
    worker: worker.id,
    reviewer: reviewer.id,
    attached: true,
    ...describePhase(observed, assignment),
    assignment,
    ...(turn === undefined ? {} : { turn }),
    firstReview: "not-observed",
    next: nextStep(worker.id, intent.goal, observed.phase, assignment, turn),
    guard: `nanny guard ${worker.id}`,
    goal: { path: intent.goal, revision: intent.revision }
  }
}, Effect.scoped)
// The setup command can find a worker already stopped. No notification follows then, so it says what one would say.
function nextStep(worker: string, goal: string, phase: string, assignment: Assignment, turn?: string): string {
  if (assignment === "uncertain")
    return `The assignment may have arrived. Do not send it again. Look at nanny capture ${worker} and report what you see.`
  if (assignment === "handed-off" && turn !== "started")
    return `The goal was typed, but no turn was seen. Do not send it again. Run nanny reconcile ${worker} until it reports a turn, or report what nanny capture ${worker} shows.`
  if (assignment === "handed-off" || phase === "working") return "The worker's next stop will reach you as a message."
  if (phase === "review-required") return reviewSteps({ worker, outcome: "unknown", goal, continues: true })
  return `The worker is not ready for review. Look at nanny capture ${worker} and report what it waits for.`
}
type Observation = (typeof Observed.Type)["result"]
// An assignment consumes the stop that preceded it, so its review token is no longer usable.
function describePhase({ message, phase, review }: Observation, assignment: Assignment) {
  if (assignment === "handed-off" || assignment === "uncertain") return { phase: "awaiting-activity" }
  return { phase, ...(review === undefined ? {} : { review }), ...(message === undefined ? {} : { message }) }
}
function makeIntent(input: SuperviseInput, goalText: string): RecoveryIntent {
  return {
    version: 1,
    worker: input.worker.id,
    reviewer: input.reviewer.id,
    ...(input.worker.logicalSessionId === undefined ? {} : { workerSession: input.worker.logicalSessionId }),
    workerProcess: processOf(input.worker),
    pane: input.worker.address.blockId,
    reviewerSession: processOf(input.reviewer),
    goal: resolve(input.goal),
    revision: revisionOf(goalText),
    assigned: false,
    disposition: "rebind-required"
  }
}
function processOf(instance: RegisteredInstance): string {
  const { identity } = instance
  const place = identity._tag === "Docker" ? identity.containerId : "host"
  return `${place}:${identity.pid}:${identity.start}`
}
const nameLength = 16
export function intentPath(state: string, worker: RegisteredInstance): string {
  return join(state, "intents", `${revisionOf(worker.logicalSessionId ?? processOf(worker)).slice(0, nameLength)}.json`)
}
const missingFile = Schema.Struct({ code: Schema.Literal("ENOENT") })
const unlessMissing = <A>(effect: Effect.Effect<A, SetupError>) =>
  effect.pipe(
    Effect.map((value): A | undefined => value),
    Effect.catch((error) =>
      Option.isSome(Schema.decodeUnknownOption(missingFile)(error.cause))
        ? Effect.succeed(undefined)
        : Effect.fail(error)
    )
  )
const lockPath = (state: string) => join(state, "setup.lock")
interface SavedIntent {
  readonly path: string
  readonly intent: RecoveryIntent
}
function readIntents(state: string) {
  return Effect.gen(function* () {
    const files = yield* SetupFiles
    const directory = join(state, "intents")
    const names = ((yield* unlessMissing(files.list(directory))) ?? []).filter((name) => name.endsWith(".json"))
    return yield* Effect.forEach(names, (name) =>
      Effect.gen(function* () {
        const path = join(directory, name)
        const intent = yield* decodeIntent(yield* files.read(path)).pipe(
          Effect.mapError((cause) => new SetupError({ message: `Unreadable intent ${path}: ${explain(cause)}` }))
        )
        return { path, intent } satisfies SavedIntent
      })
    )
  })
}
function prepareIntent(input: SuperviseInput, goalText: string) {
  return Effect.gen(function* () {
    const wanted = makeIntent(input, goalText)
    const saved = yield* readIntents(input.state)
    const own = saved.find(({ intent }) => sameWorker(intent, wanted))
    if (!input.rebind) yield* refuseConflict(own?.intent, saved, wanted)
    const assigned = !input.rebind && own?.intent.assigned === true
    return {
      path: own?.path ?? intentPath(input.state, input.worker),
      recorded: { ...own?.intent, ...wanted, assigned }
    }
  })
}
type Identified = Pick<RecoveryIntent, "workerSession" | "workerProcess">
function sameWorker(left: Identified, right: Identified): boolean {
  return left.workerSession !== undefined && right.workerSession !== undefined
    ? left.workerSession === right.workerSession
    : left.workerProcess === right.workerProcess
}
function refuseConflict(own: RecoveryIntent | undefined, saved: readonly SavedIntent[], wanted: RecoveryIntent) {
  const conflict = own === undefined ? paneConflict(saved, wanted) : intentConflict(own, wanted)
  return conflict === undefined
    ? Effect.void
    : Effect.fail(
        new SetupError({
          message: `${conflict}. Nothing was sent. Check the worker, then repeat with --rebind to confirm`,
          conflict: true
        })
      )
}
// A conversation that started without a known ID cannot be matched after it is resumed by that ID.
function paneConflict(saved: readonly SavedIntent[], wanted: RecoveryIntent): string | undefined {
  const earlier = saved.some(
    ({ intent }) =>
      intent.pane === wanted.pane &&
      intent.goal === wanted.goal &&
      intent.revision === wanted.revision &&
      (intent.assigned || intent.disposition === "uncertain")
  )
  return earlier ? "This goal was already given to an earlier agent process in the same pane" : undefined
}
function intentConflict(previous: RecoveryIntent, wanted: RecoveryIntent): string | undefined {
  if (previous.disposition === "detached") return "This worker was detached"
  if (previous.disposition === "uncertain") return "The first assignment has an unknown outcome"
  if (previous.reviewerSession !== wanted.reviewerSession) return "This worker was paired with another reviewer process"
  if (previous.goal !== wanted.goal) return `This worker was paired with goal ${previous.goal}`
  if (previous.revision !== wanted.revision) return "The goal changed since pairing"
  return undefined
}
const result = <S extends Schema.Constraint>(schema: S) => Schema.fromJsonString(Schema.Struct({ result: schema }))
const Enrolled = result(Schema.Struct({ id: Schema.String, reused: Schema.Boolean }))
const Bound = result(
  Schema.Struct({
    binding: Schema.optional(
      Schema.Struct({ target: Schema.Struct({ id: Schema.String }), goal: Schema.optional(Goal) })
    )
  })
)
const Observed = result(
  Schema.Struct({
    phase: Schema.String,
    message: Schema.optional(Schema.String),
    review: Schema.optional(Schema.String)
  })
)
const Delivered = result(Schema.Struct({ _tag: Schema.String, turn: Schema.optional(Schema.String) }))
function enroll(instance: Participant) {
  return Effect.gen(function* () {
    const controller = yield* SetupController
    return (yield* Schema.decodeUnknownEffect(Enrolled)(yield* controller.request({ op: "enroll", instance }))).result
  })
}
function reconcile(id: string) {
  return Effect.gen(function* () {
    const controller = yield* SetupController
    return (yield* Schema.decodeUnknownEffect(Observed)(yield* controller.request({ op: "reconcile", id }))).result
  })
}
const sameGoal = (left: Goal | undefined, right: Goal | undefined) =>
  left?.path === right?.path && left?.revision === right?.revision
function bind(worker: { readonly id: string }, reviewer: string, rebind: boolean, goal?: Goal) {
  return Effect.gen(function* () {
    const controller = yield* SetupController
    const { binding } = (yield* Schema.decodeUnknownEffect(Bound)(
      yield* controller.request({ op: "status", id: worker.id })
    )).result
    if (binding !== undefined && !rebind) {
      if (binding.target.id === reviewer && sameGoal(binding.goal, goal)) return
      if (binding.target.id !== reviewer)
        return yield* new SetupError({
          message: `Worker already reports to ${binding.target.id}. Repeat with --rebind to replace it`
        })
    }
    yield* controller.request({ op: "attach", id: worker.id, target: reviewer, goal })
  })
}
type Assignment = "not-requested" | "already-working" | "already-assigned" | "not-ready" | "handed-off" | "uncertain"
function assign(input: SuperviseInput, intent: RecoveryIntent, phase: string, goal: string, path: string) {
  return Effect.gen(function* () {
    const skipped = skipAssignment(input.start, intent.assigned, phase)
    if (skipped !== undefined) return { assignment: skipped }
    const files = yield* SetupFiles
    const controller = yield* SetupController
    // Persist uncertainty first: a crash after input must never look like an unsent assignment.
    yield* files.save(path, JSON.stringify({ ...intent, disposition: "uncertain" }))
    const response = yield* controller
      .request({
        op: "assign",
        id: intent.worker,
        reviewer: intent.reviewer,
        origin: input.reviewer.identity,
        text: `Work toward this goal. Choose the plan and methods yourself.\n\n${goal}`
      })
      .pipe(
        Effect.tapError((error) => (error.refused === true ? files.save(path, JSON.stringify(intent)) : Effect.void))
      )
    const delivered = (yield* Schema.decodeUnknownEffect(Delivered)(response)).result
    return {
      assignment: delivered._tag === "HandedOff" ? ("handed-off" as const) : ("uncertain" as const),
      turn: delivered.turn
    }
  })
}
function skipAssignment(start: boolean, assigned: boolean, phase: string): Assignment | undefined {
  if (!start) return "not-requested"
  if (phase === "working") return "already-working"
  if (assigned) return "already-assigned"
  return phase === "review-required" ? undefined : "not-ready"
}
const Described = result(Schema.Struct({ instance: RegisteredInstance }))
export const detachWorker = Effect.fn("detachWorker")(function* (state: string, id: string) {
  const files = yield* SetupFiles
  const controller = yield* SetupController
  yield* files.lock(lockPath(state))
  // IDs contain a process ID, which another conversation can reuse. Without a controller the ID is all there is.
  const live = yield* controller.request({ op: "status", id }).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(Described)),
    Effect.map(({ result: { instance } }) => ({
      workerSession: instance.logicalSessionId,
      workerProcess: processOf(instance)
    })),
    Effect.option
  )
  for (const { intent, path } of yield* readIntents(state))
    if (Option.isSome(live) ? sameWorker(intent, live.value) : intent.worker === id)
      yield* files.save(path, JSON.stringify({ ...intent, disposition: "detached" }))
  return yield* controller.request({ op: "detach", id })
}, Effect.scoped)
export interface ObserveInput {
  readonly thread: ObservedThread
  readonly reviewer: RegisteredInstance | undefined
  readonly state: string
}
// Observation grants no input route, so there is no assignment, continuation or recovery intent to persist.
export const observeThread = Effect.fn("observeThread")(function* (input: ObserveInput) {
  const controller = yield* SetupController
  yield* controller.ensure(join(input.state, "controller"))
  const worker = yield* enroll(input.thread)
  const summary = { worker: worker.id, mode: "observation-only", continuation: "unavailable" }
  if (input.reviewer === undefined) return { ...summary, attached: false }
  const reviewer = yield* enroll(input.reviewer)
  yield* bind(worker, reviewer.id, false)
  const observed = yield* reconcile(worker.id)
  const next =
    observed.phase === "review-required"
      ? reviewSteps({ worker: worker.id, outcome: "unknown", goal: undefined, continues: false })
      : "The thread's next stop will reach you as a message."
  return { ...summary, attached: true, reviewer: reviewer.id, ...describePhase(observed, "not-requested"), next }
})
