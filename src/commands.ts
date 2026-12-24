import { readFile as readFileCallback } from "node:fs"
import { Config, Data, Effect, Layer, Option, Schema } from "effect"
import { Argument, Command, Flag } from "effect/cli"
import { AppServerLive } from "./app-server.js"
import { listAgents, printProcess, processExists, writeMarker } from "./container-helper.js"
import { doctor } from "./discovery.js"
import { daemonWorker, nativeIdentity, runtimeHook } from "./enrollment.js"
import { ancestorKinds, findAncestor, inspectProcess } from "./process-tree.js"
import { guard } from "./guard.js"
import { prepareHooks } from "./hooks.js"
import { client, serve } from "./http.js"
import type { Request } from "./http.js"
import { ending, IdentityLive } from "./identity.js"
import { ObservedThread, RegisteredInstance } from "./model.js"
import { ObserversLive } from "./observers.js"
import { CodexDaemonLive } from "./codex-daemon.js"
import { DaemonThreadsLive } from "./daemon-threads.js"
import { DeliveriesLive } from "./deliveries.js"
import { RexLive, rexServer } from "./rex.js"
import { makeService } from "./service.js"
import { detachWorker, observeThread, SetupControllerLive, SetupFilesLive, stateDirectory, supervise } from "./setup.js"
import { listAgentPanes, resolveSelf, resolveWorker } from "./targets.js"

export class CommandError extends Data.TaggedError("CommandError")<{ readonly message: string }> {}
const version = "0.0.0"
const defaultPort = 7391
const maximumPort = 65535
const readFile = (path: string) =>
  Effect.callback<string, Error>((resume) => {
    readFileCallback(path, "utf8", (error, text) => resume(error === null ? Effect.succeed(text) : Effect.fail(error)))
  })
const readInput = readFile("/dev/stdin")
const write = (text: string) =>
  Effect.sync(() => {
    process.stdout.write(text)
  })
const printJson = (value: unknown) => write(`${JSON.stringify(value)}\n`)
const send = (request: Request) => client(request).pipe(Effect.flatMap(write))
const setupLayer = Layer.mergeAll(SetupFilesLive, SetupControllerLive, RexLive)

const required = (name: string, description: string) =>
  Argument.String(name).pipe(Argument.withSchema(Schema.NonEmptyString), Argument.withDescription(description))
// The CLI module keeps the first of several values unless the count is bounded.
const valueFlag = (name: string, metavar: string, description: string, minimum: number) =>
  Flag.String(name).pipe(
    Flag.withSchema(Schema.NonEmptyString),
    Flag.withMetavar(metavar),
    Flag.withDescription(description),
    Flag.between(minimum, 1)
  )
const requiredFlag = (name: string, metavar: string, description: string) =>
  valueFlag(name, metavar, description, 1).pipe(Flag.map((values) => values.join("")))
const optionalFlag = (name: string, metavar: string, description: string) =>
  valueFlag(name, metavar, description, 0).pipe(Flag.map((values) => values[0]))
const toggle = (name: string, description: string) =>
  Flag.Boolean(name).pipe(Flag.withDefault(false), Flag.withDescription(description))
const worker = required("worker", "Registration ID of the worker")

const doctorCommand = Command.make("doctor", {}, () => doctor.pipe(Effect.flatMap(printJson))).pipe(
  Command.withDescription("Check the controller, Rex and this agent's identity")
)
const targetsCommand = Command.make("targets", {}, () =>
  rexServer.pipe(Effect.flatMap(listAgentPanes), Effect.provide(RexLive), Effect.flatMap(printJson))
).pipe(Command.withDescription("List the agent panes that can be supervised"))

export const superviseFlags = {
  worker: requiredFlag("worker", "PANE", "Session, pane or container name, or block ID"),
  goal: requiredFlag("goal", "FILE", "Goal file"),
  conversation: optionalFlag("conversation", "ID", "Conversation ID of the worker"),
  start: toggle("start", "Hand the goal to an idle worker once"),
  rebind: toggle("rebind", "Replace a recorded goal, reviewer or worker")
}
const superviseCommand = Command.make("supervise", superviseFlags, (flags) =>
  Effect.gen(function* () {
    const server = yield* rexServer
    const reviewer = yield* resolveSelf(server)
    const target = yield* resolveWorker(server, flags.worker, flags.conversation)
    const result = yield* supervise({
      worker: target.instance,
      reviewer,
      goal: flags.goal,
      state: yield* stateDirectory,
      start: flags.start,
      rebind: flags.rebind
    })
    yield* printJson({ pane: target.label, ...result })
  }).pipe(Effect.provide(setupLayer))
).pipe(Command.withDescription("Review a worker from this agent pane"))

const guardEnds = "2 seconds"
const guardCommand = Command.make("guard", { worker }, ({ worker: id }) =>
  Effect.gen(function* () {
    const caller = yield* findAncestor(ancestorKinds, process.ppid, inspectProcess)
    yield* write(
      yield* guard({ worker: id, caller: caller.pid, state: yield* stateDirectory, alive: processExists, ending })
    )
  }).pipe(Effect.provide(setupLayer))
).pipe(Command.withDescription("Restore supervision if the controller stops, until it ends. Run it in the background"))
const observeFlags = {
  endpoint: requiredFlag("endpoint", "SOCKET", "Absolute path of the Codex App Server socket"),
  thread: optionalFlag("thread", "ID", "Codex thread. The worker's own thread is the default"),
  offer: toggle("offer", "Offer this worker's thread without attaching a reviewer")
}
const observeCommand = Command.make("observe", observeFlags, (flags) =>
  Effect.gen(function* () {
    const threadId =
      flags.thread ??
      (yield* Config.String("CODEX_THREAD_ID").pipe(
        Effect.mapError(
          () => new CommandError({ message: "Pass --thread, or run nanny observe --offer in the worker" })
        )
      ))
    const thread = yield* Schema.decodeUnknownEffect(ObservedThread)({
      id: `codex-thread-${threadId}`,
      kind: "codex",
      thread: { endpoint: flags.endpoint, threadId }
    }).pipe(Effect.mapError(() => new CommandError({ message: "Use an absolute socket path and a plain thread ID" })))
    const reviewer = flags.offer ? undefined : yield* resolveSelf(yield* rexServer)
    yield* printJson(yield* observeThread({ thread, reviewer, state: yield* stateDirectory }))
  }).pipe(Effect.provide(setupLayer))
).pipe(Command.withDescription("Observe a daemon-backed Codex thread without sending it input"))

const captureCommand = Command.make("capture", { worker }, ({ worker: id }) =>
  client({ op: "capture", id }).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Struct({ result: Schema.String })))),
    Effect.flatMap(({ result }) => write(result))
  )
).pipe(Command.withDescription("Print the worker's evidence"))
const reviewCommand = Command.make("review", { worker }, ({ worker: id }) => send({ op: "review", id })).pipe(
  Command.withDescription("Claim the current stop and print its review token")
)
const reconcileCommand = Command.make("reconcile", { worker }, ({ worker: id }) => send({ op: "reconcile", id })).pipe(
  Command.withDescription("Compare the recorded state with the live worker")
)
const statusCommand = Command.make("status", { worker }, ({ worker: id }) => send({ op: "status", id })).pipe(
  Command.withDescription("Print the worker's registration and reviewer")
)
const Bound = Schema.Struct({
  result: Schema.Struct({ binding: Schema.optional(Schema.Struct({ target: Schema.Struct({ id: Schema.String }) })) })
})
const continueCommand = Command.make(
  "continue",
  { worker, review: required("review", "Token printed by nanny review") },
  ({ review, worker: id }) =>
    Effect.gen(function* () {
      const status = yield* client({ op: "status", id })
      const { binding } = (yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Bound))(status)).result
      if (binding === undefined) return yield* new CommandError({ message: `${id} has no reviewer` })
      const caller = yield* findAncestor(ancestorKinds, process.ppid, inspectProcess)
      yield* send({
        op: "continue",
        id,
        reviewer: binding.target.id,
        review,
        origin: yield* nativeIdentity(caller.pid),
        text: yield* readInput
      })
    })
).pipe(Command.withDescription("Send the evidence gap on stdin to a reviewed worker"))
const detachCommand = Command.make("detach", { worker }, ({ worker: id }) =>
  Effect.gen(function* () {
    const answer = yield* detachWorker(yield* stateDirectory, id)
    // The end of a background command starts a new turn in some agents. A guard that ends before this command
    // returns is part of the turn that detaches.
    yield* Effect.sleep(guardEnds)
    yield* write(answer)
  }).pipe(Effect.provide(setupLayer))
).pipe(Command.withDescription("Stop reviewing a worker"))

const prepareHooksCommand = Command.make(
  "prepare-hooks",
  {
    config: required("config", "Instance file for the hook to read"),
    executable: required("executable", "Nanny executable as the agent sees it"),
    directory: required("directory", "New directory for the generated hook files")
  },
  ({ config, directory, executable }) =>
    prepareHooks(config, executable, directory).pipe(Effect.provide(SetupFilesLive), Effect.flatMap(printJson))
).pipe(Command.withDescription("Generate hook files for manual setup"))
const runtimeHookCommand = Command.make("runtime-hook", { config: required("config", "Instance file") }, ({ config }) =>
  readInput.pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown))),
    Effect.flatMap((event) => runtimeHook(config, event))
  )
).pipe(Command.withDescription("Report the agent hook event on stdin"))
const registerCommand = Command.make(
  "register",
  { descriptor: required("descriptor", "Instance file") },
  ({ descriptor }) =>
    readFile(descriptor).pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(RegisteredInstance))),
      Effect.flatMap((instance) => send({ op: "register", instance }))
    )
).pipe(Command.withDescription("Register an instance from a file"))
const enrollCommand = Command.make(
  "enroll",
  { config: required("config", "File with the ID and the daemon's socket") },
  ({ config }) => Effect.flatMap(daemonWorker(config), (instance) => send({ op: "register", instance }))
).pipe(Command.withDescription("Register the shared-daemon Codex thread that runs this command"))
const removeCommand = Command.make("remove", { worker }, ({ worker: id }) => send({ op: "remove", id })).pipe(
  Command.withDescription("Delete a registration")
)
const attachCommand = Command.make(
  "attach",
  { worker, reviewer: required("reviewer", "Registration ID of the reviewer") },
  ({ reviewer, worker: id }) => send({ op: "attach", id, target: reviewer })
).pipe(Command.withDescription("Attach a registered reviewer to a worker"))
const hookCommand = Command.make(
  "hook",
  {
    id: required("id", "Registration ID"),
    type: Argument.Literals("event", ["start", "working", "stop", "settled"]),
    outcome: Argument.Literals("outcome", ["completed", "failed", "interrupted", "unknown"]).pipe(Argument.optional)
  },
  ({ id, outcome, type }) =>
    Effect.gen(function* () {
      if (type === "start" || type === "working") return yield* send({ op: "hook", id, event: { type } })
      if (Option.isNone(outcome)) return yield* new CommandError({ message: `Give the outcome of ${type}` })
      yield* send({ op: "hook", id, event: { type, outcome: outcome.value } })
    })
).pipe(Command.withDescription("Report one lifecycle event"))

const services = Layer.merge(ObserversLive, DeliveriesLive).pipe(
  Layer.provide(DaemonThreadsLive),
  Layer.provide(Layer.mergeAll(Layer.provideMerge(IdentityLive, RexLive), AppServerLive, CodexDaemonLive))
)
const port = Argument.Int("port").pipe(
  Argument.withSchema(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: maximumPort }))),
  Argument.withDefault(defaultPort)
)
const serveCommand = Command.make("serve", { port }, (input) =>
  Effect.gen(function* () {
    const server = yield* serve(input.port, yield* makeService)
    yield* Effect.callback<void>((resume) => {
      const close = () => {
        server.close()
        resume(Effect.void)
      }
      process.once("SIGINT", close).once("SIGTERM", close)
      return Effect.sync(() => {
        process.off("SIGINT", close).off("SIGTERM", close)
      })
    })
  }).pipe(Effect.scoped, Effect.provide(services))
).pipe(Command.withDescription("Run the controller"))

const tty = required("tty", "Terminal device")
const helperCommand = Command.make("container-helper").pipe(
  Command.withDescription("Inspect agents from inside a container"),
  Command.withSubcommands([
    Command.make("agents", {}, () => listAgents().pipe(Effect.flatMap((agents) => write(JSON.stringify(agents))))),
    Command.make("inspect", { pid: Argument.Int("pid") }, ({ pid }) => printProcess(pid)),
    Command.make("mark", { tty, nonce: required("nonce", "Attestation nonce") }, (input) =>
      writeMarker(input.tty, input.nonce)
    ),
    Command.make("clear", { tty }, (input) => writeMarker(input.tty))
  ])
)
const nanny = Command.make("nanny").pipe(
  Command.withDescription("Supervise one coding agent from another"),
  Command.withSubcommands([
    doctorCommand,
    targetsCommand,
    superviseCommand,
    guardCommand,
    captureCommand,
    reviewCommand,
    continueCommand,
    reconcileCommand,
    statusCommand,
    detachCommand,
    observeCommand,
    prepareHooksCommand,
    runtimeHookCommand,
    registerCommand,
    enrollCommand,
    removeCommand,
    attachCommand,
    hookCommand,
    serveCommand,
    helperCommand
  ])
)
export const runNanny: (args: readonly string[]) => Effect.Effect<void, unknown, Command.Environment> = Command.runWith(
  nanny,
  { version }
)
