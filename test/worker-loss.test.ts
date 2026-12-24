import assert from "node:assert/strict"
import { Effect, Layer, Result } from "effect"
import type { Duration } from "effect"
import { virtualTest } from "./effect-test.js"
import { explain } from "../src/explain.js"
import { IdentityError } from "../src/identity.js"
import type { Ending, RegisteredInstance } from "../src/model.js"
import { ObserversLive } from "../src/observers.js"
import { makeService } from "../src/service.js"
import { noDaemon, rexFixture } from "./rex-fixture.js"
import { observedThread, reviewer, threadServer } from "./thread-server.js"
const worker: RegisteredInstance = {
  ...reviewer,
  id: "worker",
  kind: "codex",
  address: { ...reviewer.address, blockId: "block:worker" },
  identity: { ...reviewer.identity, start: "worker-process" }
}
const replacement: RegisteredInstance = { ...worker, identity: { ...worker.identity, start: "replacement-process" } }
const elsewhere = { ...worker.address, blockId: "block:elsewhere" }
const reviewerPane = reviewer.address.blockId
const goal = { path: "/work/goal.md", revision: "agreed" }
const tick = "100 millis"
// Cheap enough for outages that last minutes.
const coarseTick = "250 millis"
// Longer than several ending checks and the longest pause between two delivery attempts.
const longEnough = Effect.sleep("1 minute")
const settle = Effect.sleep("100 millis")
const stopText = /^\[nanny worker\] Turn ended/u
const lossText = /^\[nanny worker\] The worker process exited/u
// Sent when another process holds the worker's registration, so that the reviewer leaves that process alone.
const replacedText = /^\[nanny worker\] The worker process exited\. Its registration now belongs to another agent/u
const patterns = { replaced: replacedText, loss: lossText, stop: stopText }
const kinds = (texts: readonly string[]) =>
  texts.map((text) => Object.entries(patterns).find(([, pattern]) => pattern.test(text))?.[0] ?? text)
const attempt = (action: Effect.Effect<unknown, unknown>) => Effect.result(Effect.asVoid(action))
const until = <E>(probe: Effect.Effect<boolean, E>) =>
  Effect.gen(function* () {
    for (let attempt = 0; attempt < 1200 && !(yield* probe); attempt++) yield* Effect.sleep("50 millis")
    assert.ok(yield* probe, "the awaited state never came")
  })
// A reviewer's prompt that keeps pasted text until Enter, and agents whose processes the test can end.
const setup = (receipt: Duration.Input = 0) =>
  Effect.gen(function* () {
    const control: { check: Duration.Input; travel: Duration.Input } = { check: 0, travel: 0 }
    const dead = new Map<string, Ending>()
    const broken = new Set<"verify" | "ending">()
    const pasted: string[] = []
    const submitted: string[] = []
    const prompt = { text: "", clock: 0 }
    const failed = (cause: string) => Effect.fail(new IdentityError({ cause }))
    const rex = rexFixture({
      receipt,
      latency: () => control.travel,
      verify: ({ identity }) =>
        Effect.andThen(
          Effect.suspend(() => Effect.sleep(control.check)),
          Effect.suspend(() => (broken.has("verify") || dead.has(identity.start) ? failed("no process") : Effect.void))
        ),
      ending: ({ identity }) =>
        Effect.suspend(() => (broken.has("ending") ? failed("timed out") : Effect.succeed(dead.get(identity.start)))),
      request: ({ blockId }, operation) => {
        if (blockId !== reviewerPane) return
        if (operation.type === "paste") {
          const text = operation.data.replace("\u001B[200~", "").replace("\u001B[201~", "")
          pasted.push(text)
          prompt.text += text
          rex.captures.set(reviewerPane, `❯ ${prompt.text}\n────`)
        }
        if (operation.type === "enter") {
          submitted.push(prompt.text)
          prompt.text = ""
          rex.captures.delete(reviewerPane)
        }
      }
    })
    const service = yield* rex.service
    // Changes the status without an event, as during a lost stream.
    const become = ({ address, kind }: RegisteredInstance, state: string) => {
      const app = kind === "claude" ? "claude-code" : "codex"
      const record = { state, updated_at: String(++prompt.clock).padStart(4, "0"), app, owner: { pid: 1 } }
      rex.statuses.set(address.blockId, [record])
      return record
    }
    const report = (instance: RegisteredInstance, state: string) =>
      Effect.gen(function* () {
        const { blockId } = instance.address
        const record = become(instance, state)
        const payload = { block_id: blockId, name: "program_status_changed", payload: { id: "", record } }
        for (const watcher of rex.watchers.filter((row) => row.address.blockId === blockId && !row.closed))
          watcher.receive({ payload: { event: { type: "block_event", payload } } })
        yield* settle
      })
    const turn = (instance: RegisteredInstance) => Effect.andThen(report(instance, "working"), report(instance, "done"))
    const die = (instance: RegisteredInstance, ending: Ending = "exited") =>
      Effect.sync(() => void dead.set(instance.identity.start, ending))
    become(reviewer, "idle")
    become(worker, "idle")
    for (const instance of [worker, reviewer]) yield* service.register(instance)
    yield* service.controller.attach("worker", "reviewer", goal)
    const status = service.controller.status("worker")
    const bound = Effect.map(status, ({ binding }) => binding?.target.id)
    const ended = until(Effect.map(status, (state) => state.ended !== undefined))
    // The controller has taken the loss notice and is on its way to the reviewer's prompt.
    const announcing = until(Effect.map(status, (state) => state.ended !== undefined && state.deferred === undefined))
    return {
      ...rex,
      ...{ announcing, become, bound, broken, control, dead, die, ended, pasted, report, service, status },
      ...{ submitted, turn }
    }
  })
for (const [ending, reason] of [
  ["exited", "The worker process exited"],
  ["disconnected", "The worker lost its terminal"]
] as const) {
  virtualTest(
    `a worker that is ${ending} during its turn is announced once and without a claim of success`,
    Effect.gen(function* () {
      const { die, report, service, submitted } = yield* setup()
      yield* report(worker, "working")
      yield* die(worker, ending)
      yield* longEnough
      yield* longEnough
      assert.equal(submitted.length, 1)
      const [text = ""] = submitted
      assert.ok(text.startsWith(`[nanny worker] ${reason}`), text)
      assert.match(text, /says nothing about success/u)
      assert.ok(text.includes(goal.path))
      assert.doesNotMatch(text, /Turn ended|completed|succeeded|nanny continue/u)
      assert.deepEqual(yield* service.registrations, ["reviewer"])
    }),
    tick
  )
}
for (const outage of ["identity checks", "ending checks", "the Rex stream"] as const) {
  virtualTest(
    `minutes without ${outage} are no loss, and a stop during them is announced once`,
    Effect.gen(function* () {
      const { become, bound, broken, failures, report, service, submitted, watchers } = yield* setup()
      yield* report(worker, "working")
      if (outage === "identity checks") broken.add("verify")
      if (outage === "ending checks") broken.add("ending")
      if (outage === "the Rex stream") {
        for (const operation of ["status", "capture", "process"] as const) failures.set(operation, "no Rex server")
        broken.add("verify")
        for (const watcher of watchers.filter((row) => !row.closed)) {
          watcher.closed = true
          watcher.lost()
        }
      }
      yield* Effect.sleep("4 minutes")
      assert.deepEqual(submitted, [])
      if (outage === "the Rex stream") become(worker, "done")
      else yield* report(worker, "done")
      yield* Effect.sleep("2 minutes")
      assert.deepEqual(kinds(submitted), outage === "ending checks" ? ["stop"] : [])
      assert.equal(yield* bound, "reviewer")
      assert.deepEqual([...(yield* service.registrations)].sort(), ["reviewer", "worker"])
      failures.clear()
      broken.clear()
      yield* longEnough
      assert.deepEqual(kinds(submitted), ["stop"])
      assert.equal(yield* bound, "reviewer")
    }),
    coarseTick
  )
}
for (const obstacle of ["turn", "draft"] as const) {
  virtualTest(
    `a loss notice waits for the end of the reviewer's ${obstacle} and arrives once`,
    Effect.gen(function* () {
      const { captures, die, pasted, report, submitted, turn } = yield* setup()
      yield* report(worker, "working")
      if (obstacle === "turn") yield* report(reviewer, "working")
      else captures.set(reviewerPane, "❯ human draft\n────")
      yield* die(worker)
      yield* longEnough
      assert.deepEqual(pasted, [])
      if (obstacle === "turn") yield* report(reviewer, "done")
      else captures.delete(reviewerPane)
      yield* longEnough
      yield* turn(reviewer)
      yield* longEnough
      assert.deepEqual(kinds(submitted), ["loss"])
      assert.equal(pasted.length, 1)
    }),
    tick
  )
}
for (const moment of ["before the death", "while the notice waits", "while the notice is on its way"] as const) {
  virtualTest(
    `a detach ${moment} cancels the loss notice for good`,
    Effect.gen(function* () {
      const { announcing, bound, control, die, ended, pasted, report, service, turn } = yield* setup()
      yield* report(worker, "working")
      if (moment === "while the notice waits") yield* report(reviewer, "working")
      if (moment === "while the notice is on its way") control.check = "1 second"
      if (moment !== "before the death") {
        yield* die(worker)
        yield* moment === "while the notice waits" ? ended : announcing
      }
      yield* service.controller.detach("worker")
      yield* die(worker)
      yield* longEnough
      yield* turn(reviewer)
      yield* longEnough
      assert.deepEqual(pasted, [])
      if (moment === "before the death") assert.deepEqual(yield* service.registrations, ["reviewer"])
      else assert.equal(yield* bound, undefined)
    }),
    tick
  )
}
virtualTest(
  "a death after an announced stop is announced too",
  Effect.gen(function* () {
    const { die, submitted, turn } = yield* setup()
    yield* turn(worker)
    yield* Effect.sleep("3 seconds")
    assert.deepEqual(kinds(submitted), ["stop"])
    yield* die(worker)
    yield* longEnough
    assert.deepEqual(kinds(submitted), ["stop", "loss"])
  }),
  tick
)
virtualTest(
  "a death replaces the stop that still waits for the reviewer",
  Effect.gen(function* () {
    const { die, ended, report, status, submitted, turn } = yield* setup()
    yield* report(reviewer, "working")
    yield* turn(worker)
    assert.equal((yield* status).deferred?.outcome, "unknown")
    yield* die(worker)
    yield* ended
    yield* report(reviewer, "done")
    yield* longEnough
    assert.deepEqual(kinds(submitted), ["loss"])
  }),
  tick
)
virtualTest(
  "a stop notice that waits in the prompt is completed before the loss notice follows",
  Effect.gen(function* () {
    const { control, die, ended, pasted, report, status, submitted, turn } = yield* setup()
    // Leaves time for the reviewer's own turn between the paste and Enter.
    control.check = "200 millis"
    yield* turn(worker)
    yield* until(Effect.sync(() => pasted.length > 0))
    yield* report(reviewer, "working")
    yield* until(Effect.map(status, ({ result }) => result._tag === "Withheld"))
    yield* die(worker)
    yield* ended
    yield* Effect.sleep("20 seconds")
    assert.deepEqual([kinds(pasted), submitted], [["stop"], []])
    yield* report(reviewer, "done")
    yield* until(Effect.sync(() => submitted.length > 0))
    yield* turn(reviewer)
    yield* longEnough
    assert.deepEqual(
      [kinds(pasted), kinds(submitted)],
      [
        ["stop", "loss"],
        ["stop", "loss"]
      ]
    )
  }),
  "50 millis"
)
const replacements = {
  "the same ID and pane": replacement,
  "the same pane": { ...replacement, id: "successor" },
  "the same ID in another pane": { ...replacement, address: elsewhere }
}
for (const [place, successor] of Object.entries(replacements))
  for (const known of [true, false])
    virtualTest(
      `a process that takes ${place} ${known ? "after" : "before"} the death was noticed inherits no pair and hides no loss`,
      Effect.gen(function* () {
        const { become, die, ended, report, service, submitted, turn } = yield* setup()
        yield* report(worker, "working")
        yield* report(reviewer, "working")
        yield* die(worker)
        if (known) yield* ended
        become(successor, "idle")
        yield* service.register(successor)
        assert.equal((yield* service.controller.status(successor.id)).binding, undefined)
        yield* turn(successor)
        yield* longEnough
        assert.deepEqual(submitted, [])
        yield* report(reviewer, "done")
        yield* longEnough
        yield* turn(successor)
        yield* turn(reviewer)
        yield* longEnough
        assert.deepEqual(kinds(submitted), ["replaced"])
        const { binding, ended: lost } = yield* service.controller.status(successor.id)
        assert.deepEqual([binding, lost], [undefined, undefined])
      }),
      tick
    )
virtualTest(
  "a replacement that registers while the loss notice is on its way does not cancel it",
  Effect.gen(function* () {
    const { announcing, control, die, pasted, report, service, submitted } = yield* setup()
    yield* report(worker, "working")
    control.check = "1 second"
    yield* die(worker)
    yield* announcing
    yield* service.register(replacement)
    yield* longEnough
    assert.deepEqual([kinds(pasted), kinds(submitted)], [["loss"], ["loss"]])
  }),
  tick
)
// The reviewer's turn can end at any point of the pause between two delivery attempts.
const offsets = Array.from({ length: 16 }, (_, second) => second)
virtualTest(
  "the loss of a replaced worker is announced once whenever the reviewer becomes idle",
  Effect.gen(function* () {
    const runs = yield* Effect.forEach(
      offsets,
      (offset) =>
        Effect.gen(function* () {
          const { control, die, ended, report, service, submitted } = yield* setup()
          control.check = "1 second"
          yield* report(worker, "working")
          yield* report(reviewer, "working")
          yield* die(worker)
          yield* ended
          yield* service.register(replacement)
          yield* Effect.sleep("30 seconds")
          yield* Effect.sleep(`${offset} seconds`)
          yield* report(reviewer, "done")
          yield* longEnough
          return { offset, texts: kinds(submitted) }
        }),
      { concurrency: "unbounded" }
    )
    assert.deepEqual(
      runs.filter(({ texts }) => texts.join() !== "replaced"),
      []
    )
  }),
  tick
)
virtualTest(
  "every action on an ended worker is refused with the reason and writes nothing",
  Effect.gen(function* () {
    const { die, ended, requests, service, status, turn } = yield* setup()
    yield* turn(worker)
    yield* Effect.sleep("3 seconds")
    const { review } = yield* service.reconcile("worker")
    yield* die(worker)
    yield* ended
    const { controller } = service
    const before = yield* status
    const refusals = {
      review: yield* attempt(controller.review("worker")),
      continue: yield* attempt(service.continue("worker", "reviewer", review, reviewer.identity, "gap")),
      assign: yield* attempt(service.continue("worker", "reviewer", undefined, reviewer.identity, "goal", true)),
      capture: yield* attempt(service.capture("worker")),
      reconcile: yield* attempt(service.reconcile("worker")),
      attach: yield* attempt(controller.attach("worker", "reviewer")),
      "attach as reviewer": yield* attempt(controller.attach("reviewer", "worker"))
    }
    for (const [action, result] of Object.entries(refusals)) {
      assert.ok(Result.isFailure(result), action)
      assert.match(explain(result.failure), /The worker process exited/u, action)
    }
    assert.deepEqual((yield* status).binding, before.binding)
    const written = requests.filter(
      ({ address, operation }) =>
        address.blockId === worker.address.blockId && ["paste", "enter"].includes(operation.type)
    )
    assert.deepEqual(written, [])
  }),
  tick
)
for (const lost of [false, true])
  virtualTest(
    `the death of the reviewer releases a ${lost ? "lost" : "live"} worker without a notice`,
    Effect.gen(function* () {
      const { bound, die, ended, pasted, report, service, turn } = yield* setup()
      yield* report(reviewer, "working")
      yield* report(worker, "working")
      if (lost) {
        yield* die(worker)
        yield* ended
      }
      yield* die(reviewer)
      yield* longEnough
      assert.equal(yield* bound, undefined)
      assert.deepEqual(yield* service.registrations, lost ? [] : ["worker"])
      if (!lost) yield* turn(worker)
      yield* longEnough
      assert.deepEqual(pasted, [])
    }),
    tick
  )
for (const news of ["stop", "loss"] as const)
  virtualTest(
    `a delivery that finishes late does not erase a newer ${news}`,
    Effect.gen(function* () {
      // Enter reaches the reviewer long before the terminal acknowledges it.
      const { die, ended, status, submitted, turn } = yield* setup("20 seconds")
      yield* turn(worker)
      yield* until(Effect.sync(() => submitted.length > 0))
      if (news === "stop") yield* turn(worker)
      else yield* Effect.andThen(die(worker), ended)
      assert.equal((yield* status).deferred?.outcome, news === "stop" ? "unknown" : "exited")
      yield* Effect.sleep("2 minutes")
      assert.deepEqual(kinds(submitted), ["stop", news])
    }),
    tick
  )
virtualTest(
  "a setup check that overlaps the death does not erase the loss",
  Effect.gen(function* () {
    const { become, control, die, ended, service, submitted } = yield* setup()
    // The status record of a worker that dies during its first turn stays as it was.
    become(worker, "working")
    control.travel = "8 seconds"
    const check = yield* Effect.forkScoped(Effect.exit(service.reconcile("worker")))
    yield* settle
    yield* die(worker)
    yield* ended
    assert.equal(check.pollUnsafe(), undefined)
    yield* until(Effect.sync(() => check.pollUnsafe() !== undefined))
    control.travel = 0
    yield* longEnough
    assert.deepEqual(kinds(submitted), ["loss"])
  }),
  tick
)
virtualTest(
  "minutes without the App Server are no loss of an observed thread",
  Effect.gen(function* () {
    const server = threadServer()
    const rex = rexFixture()
    const thread = observedThread("chosen")
    yield* server.begin("chosen", 1)
    const observers = ObserversLive.pipe(Layer.provide(Layer.mergeAll(server.layer, rex.layer, noDaemon)))
    const context = yield* Layer.build(Layer.merge(rex.layer, observers))
    const service = yield* Effect.provide(makeService, context)
    rex.statuses.set(reviewerPane, [{ state: "idle", updated_at: "0", app: "claude-code", owner: { pid: 1 } }])
    for (const participant of [thread, reviewer]) yield* service.register(participant)
    yield* service.controller.attach(thread.id, "reviewer")
    const notices = () =>
      rex.requests.flatMap(({ operation }) =>
        operation.type === "paste" ? [operation.data.includes("Turn ended")] : []
      )
    yield* server.down
    yield* server.end("chosen", "completed")
    yield* Effect.sleep("5 minutes")
    assert.deepEqual(notices(), [])
    const { binding, ended } = yield* service.controller.status(thread.id)
    assert.deepEqual([binding?.target.id, ended], ["reviewer", undefined])
    yield* server.up
    yield* longEnough
    assert.deepEqual(notices(), [true])
  }),
  coarseTick
)
