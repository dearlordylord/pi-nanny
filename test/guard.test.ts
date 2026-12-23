import assert from "node:assert/strict"
import { Effect, Exit, Fiber, Layer, Scope } from "effect"
import { virtualTest } from "./effect-test.js"
import { guard } from "../src/guard.js"
import { revisionOf } from "../src/goal.js"
import type { Request } from "../src/http.js"
import type { Ending, RegisteredInstance } from "../src/model.js"
import { enroll } from "../src/pairing.js"
import type { Service } from "../src/service.js"
import { SetupController, SetupError, SetupFiles, supervise } from "../src/setup.js"
import { rexFixture } from "./rex-fixture.js"
import { notification } from "../src/notification.js"
import { reviewer } from "./thread-server.js"
const worker: RegisteredInstance = {
  ...reviewer,
  id: "worker",
  kind: "codex",
  address: { ...reviewer.address, blockId: "block:worker" },
  identity: { ...reviewer.identity, pid: 20 }
}
const pane = "block:reviewer"
const goal = "/work/goal.md"
const input = { worker, reviewer, goal, state: "/state", start: false, rebind: false }
const refused = new SetupError({ message: "Controller rejected", cause: { code: "ECONNREFUSED" } })
// One terminal world, and controllers that can be killed. A new one knows nothing.
const lab = Effect.gen(function* () {
  const prompt = { draft: "", withheld: false }
  const submitted: string[] = []
  const rex = rexFixture({
    request: ({ blockId }, { type, ...operation }) => {
      if (blockId !== pane) return
      if (type === "paste" && "data" in operation) {
        prompt.draft = operation.data.replace("\u001B[200~", "").replace("\u001B[201~", "")
        rex.captures.set(pane, `❯ ${prompt.draft}\n────`)
      }
      if (type === "enter") {
        submitted.push(prompt.draft)
        rex.captures.delete(pane)
      }
    }
  })
  const files = new Map([[goal, "Verify the page."]])
  const controller: { service: Service | undefined; scope: Scope.Closeable | undefined; starts: number } = {
    service: undefined,
    scope: undefined,
    starts: 0
  }
  const start = Effect.gen(function* () {
    const scope = yield* Scope.make()
    controller.service = yield* Effect.provideService(rex.service, Scope.Scope, scope)
    controller.scope = scope
    controller.starts++
  })
  const kill = Effect.gen(function* () {
    if (controller.scope !== undefined) yield* Scope.close(controller.scope, Exit.void)
    controller.service = undefined
  })
  const answer = (service: Service, request: Request): Effect.Effect<unknown, unknown> => {
    switch (request.op) {
      case "enroll":
        return enroll(service, request.instance)
      case "status":
        return service.controller.status(request.id)
      case "attach":
        return service.controller.attach(request.id, request.target, request.goal)
      case "reconcile":
        return service.reconcile(request.id)
      case "pairing":
        return service.pairing(request.id)
      case "announce":
        return service.announce(request.id, request.after)
      default:
        return Effect.fail(new SetupError({ message: `Unexpected ${request.op}` }))
    }
  }
  const layer = Layer.merge(
    Layer.succeed(SetupController, {
      ensure: () =>
        controller.service === undefined ? Effect.as(start, { reused: false }) : Effect.succeed({ reused: true }),
      request: (request) =>
        Effect.suspend(() =>
          controller.service === undefined
            ? Effect.fail(refused)
            : answer(controller.service, request).pipe(
                Effect.map((result) => JSON.stringify({ result: result ?? {} })),
                Effect.mapError((cause) => new SetupError({ message: "Controller rejected", cause }))
              )
        )
    }),
    Layer.succeed(SetupFiles, {
      lock: () => Effect.void,
      list: () => Effect.sync(() => [...files.keys()].flatMap((path) => path.split("/state/intents/").slice(1))),
      read: (path) =>
        Effect.suspend(() => {
          const text = files.get(path)
          return text === undefined
            ? Effect.fail(new SetupError({ message: "missing", cause: { code: "ENOENT" } }))
            : Effect.succeed(text)
        }),
      save: (path, text) => Effect.sync(() => void files.set(path, text))
    })
  )
  const clock = { value: 0 }
  const emit = (instance: RegisteredInstance, state: string) => {
    const { blockId } = instance.address
    const app = instance.kind === "claude" ? "claude-code" : "codex"
    const record = {
      state,
      updated_at: String(++clock.value).padStart(4, "0"),
      app,
      owner: { pid: instance.identity.pid }
    }
    rex.statuses.set(blockId, [record])
    const payload = { block_id: blockId, name: "program_status_changed", payload: { id: "", record } }
    for (const watcher of rex.watchers.filter((row) => row.address.blockId === blockId && !row.closed))
      watcher.receive({ payload: { event: { type: "block_event", payload } } })
  }
  emit(reviewer, "idle")
  emit(worker, "working")
  yield* supervise(input).pipe(Effect.provide(layer))
  const world: { alive: boolean; ending: Ending | undefined } = { alive: true, ending: undefined }
  const watched = guard({
    worker: "worker",
    caller: reviewer.identity.pid,
    state: "/state",
    alive: () => Effect.sync(() => world.alive),
    ending: () => Effect.sync(() => world.ending)
  }).pipe(Effect.provide(layer))
  return { controller, emit, files, kill, layer, prompt, rex, start, submitted, watched, world }
})
const settle = Effect.sleep("12 seconds")
const tick = "50 millis"
virtualTest(
  "a killed controller comes back and announces the stop it missed once, without anyone asking",
  Effect.gen(function* () {
    const { controller, emit, kill, submitted, watched } = yield* lab
    const fiber = yield* Effect.forkScoped(watched)
    yield* settle
    yield* kill
    emit(worker, "done")
    yield* settle
    assert.equal(controller.starts, 2)
    assert.equal(submitted.length, 1)
    assert.match(submitted[0] ?? "", /Turn ended \(unknown\)\. Review now against the goal in \/work\/goal\.md/u)
    yield* settle
    assert.equal(submitted.length, 1)
    yield* controller.service?.controller.detach("worker") ?? Effect.void
    assert.match(yield* Fiber.join(fiber), /no longer reports to this reviewer/u)
  }),
  tick
)
virtualTest(
  "a worker that keeps working through the outage is announced at its next stop",
  Effect.gen(function* () {
    const { emit, kill, submitted, watched } = yield* lab
    yield* Effect.forkScoped(watched)
    yield* settle
    yield* kill
    yield* settle
    assert.equal(submitted.length, 0)
    emit(worker, "done")
    yield* settle
    assert.equal(submitted.length, 1)
  }),
  tick
)
virtualTest(
  "a stop that the reviewer already received is not announced again, even after several crashes",
  Effect.gen(function* () {
    const { controller, emit, kill, submitted, watched } = yield* lab
    yield* Effect.forkScoped(watched)
    emit(worker, "done")
    yield* settle
    assert.equal(submitted.length, 1)
    for (let crash = 0; crash < 3; crash++) {
      yield* kill
      yield* settle
    }
    assert.equal(controller.starts, 4)
    assert.equal(submitted.length, 1)
    emit(worker, "working")
    yield* Effect.sleep("1 second")
    emit(worker, "done")
    yield* settle
    assert.equal(submitted.length, 2)
  }),
  tick
)
virtualTest(
  "text that a dying controller left without Enter is submitted once and not pasted again",
  Effect.gen(function* () {
    const { emit, kill, rex, submitted, watched } = yield* lab
    yield* Effect.forkScoped(watched)
    yield* settle
    emit(reviewer, "working")
    emit(worker, "done")
    yield* settle
    yield* kill
    const text = notification({ worker: "worker", outcome: "unknown", goal, continues: true })
    rex.captures.set(pane, `❯ ${text}\n────`)
    yield* settle
    emit(reviewer, "done")
    yield* Effect.sleep("20 seconds")
    const pastes = rex.requests.filter((row) => row.operation.type === "paste").length
    assert.deepEqual([pastes, submitted.length], [0, 1])
  }),
  tick
)
virtualTest(
  "the guard never revives a detached worker and reports what it may not decide",
  Effect.gen(function* () {
    for (const [change, message] of [
      ["detached", /This worker was detached\. Nothing was sent/u],
      ["edited goal", /The goal changed since pairing/u]
    ] as const) {
      const { controller, emit, files, kill, submitted, watched } = yield* lab
      const fiber = yield* Effect.forkScoped(watched)
      yield* settle
      yield* kill
      if (change === "edited goal") files.set(goal, "Something easier.")
      for (const [path, text] of files)
        if (change === "detached" && path.includes("intents"))
          files.set(path, text.replace('"disposition":"attached"', '"disposition":"detached"'))
      emit(worker, "done")
      assert.match(yield* Fiber.join(fiber), message)
      assert.equal(controller.starts, 1)
      assert.equal(submitted.length, 0)
    }
    assert.notEqual(revisionOf("Something easier."), revisionOf("Verify the page."))
  }),
  tick
)
virtualTest(
  "the guard ends with its reviewer, and tells of a worker that died together with the controller",
  Effect.gen(function* () {
    const first = yield* lab
    const orphan = yield* Effect.forkScoped(first.watched)
    yield* settle
    first.world.alive = false
    assert.equal(yield* Fiber.join(orphan), "The reviewer exited.")
    const second = yield* lab
    const fiber = yield* Effect.forkScoped(second.watched)
    yield* settle
    second.world.ending = "exited"
    yield* second.kill
    assert.match(yield* Fiber.join(fiber), /The worker process exited\. .*Review what it left/u)
    assert.equal(second.controller.starts, 1)
  }),
  tick
)
