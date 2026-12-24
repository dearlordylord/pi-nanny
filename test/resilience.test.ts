import assert from "node:assert/strict"
import { Effect, Layer } from "effect"
import { virtualTest, eventually } from "./effect-test.js"
import { IdentityError } from "../src/identity.js"
import type { RegisteredInstance } from "../src/model.js"
import { notification } from "../src/notification.js"
import { Observation } from "../src/observation.js"
import type { Activity, ObservationEvent } from "../src/observation.js"
import { makeService } from "../src/service.js"
import { rexFixture } from "./rex-fixture.js"
import { reviewer } from "./thread-server.js"
const worker: RegisteredInstance = {
  ...reviewer,
  id: "worker",
  kind: "codex",
  address: { ...reviewer.address, blockId: "block:worker" }
}
const second: RegisteredInstance = { ...worker, id: "second", address: { ...worker.address, blockId: "block:second" } }
const composer = (text: string) => `› ${text}\ngpt-5 default · ~/work · main\n← for agents · ? for shortcuts`
const record = (state: string, updated_at: string, app = "codex") => ({ state, updated_at, app, owner: { pid: 1 } })
const setup = (hooks: Parameters<typeof rexFixture>[0] = {}) =>
  Effect.gen(function* () {
    const rex = rexFixture(hooks)
    const service = yield* rex.service
    rex.statuses.set("block:reviewer", [record("idle", "0", "claude-code")])
    rex.captures.set("block:worker", composer("Ask Codex to do anything"))
    for (const instance of [worker, reviewer]) yield* service.register(instance)
    yield* service.controller.attach("worker", "reviewer")
    const live = (instance: RegisteredInstance) =>
      rex.watchers.filter((watcher) => watcher.address.blockId === instance.address.blockId && !watcher.closed)
    const emit = (instance: RegisteredInstance, state: string, time: string) => {
      const row = record(state, time, instance.kind === "claude" ? "claude-code" : "codex")
      rex.statuses.set(instance.address.blockId, [row])
      const payload = {
        block_id: instance.address.blockId,
        name: "program_status_changed",
        payload: { id: "", record: row }
      }
      for (const watcher of live(instance)) watcher.receive({ payload: { event: { type: "block_event", payload } } })
    }
    const report = (instance: RegisteredInstance, state: string, time: string) =>
      Effect.andThen(
        Effect.sync(() => emit(instance, state, time)),
        Effect.sleep("30 millis")
      )
    const notices = () =>
      rex.requests.filter((row) => row.operation.type === "paste" && row.address.blockId === "block:reviewer").length
    const noticed = (count: number) => eventually(() => notices() >= count)
    return { ...rex, service, emit, live, report, noticed, notices }
  })
const failingOnce = () => {
  const control = { fail: false }
  const verify = () =>
    Effect.suspend(() => {
      if (!control.fail) return Effect.void
      control.fail = false
      return Effect.fail(new IdentityError({ cause: "ps timed out" }))
    })
  return { control, verify }
}
const slowable = () => {
  const control = { slow: false }
  return { control, verify: () => Effect.suspend(() => (control.slow ? Effect.sleep("100 millis") : Effect.void)) }
}
for (const instance of [worker, reviewer]) {
  virtualTest(
    `one failed check at the ${instance.id}'s stop keeps the pair and its notice`,
    Effect.gen(function* () {
      const { control, verify } = failingOnce()
      const { noticed, notices, report, service } = yield* setup({ verify })
      yield* report(instance, "working", "1")
      control.fail = true
      yield* report(instance, "done", "2")
      if (instance === reviewer) {
        yield* report(worker, "working", "3")
        yield* report(worker, "done", "4")
      }
      yield* noticed(1)
      assert.equal(notices(), 1)
      assert.equal((yield* service.registrations).length, 2)
    })
  )
}
virtualTest(
  "a reviewer turn that starts during the handoff only delays the notice",
  Effect.gen(function* () {
    const { control, verify } = slowable()
    const { noticed, notices, report } = yield* setup({ verify })
    yield* report(worker, "working", "1")
    control.slow = true
    yield* report(worker, "done", "2")
    yield* Effect.sleep("100 millis")
    yield* report(reviewer, "working", "3")
    yield* Effect.sleep("500 millis")
    assert.equal(notices(), 0)
    yield* report(reviewer, "done", "4")
    yield* noticed(1)
    yield* noticed(1)
    assert.equal(notices(), 1)
  })
)
virtualTest(
  "a stop reviewed while its notice was in flight is not announced later",
  Effect.gen(function* () {
    const { control, verify } = slowable()
    const { notices, report, service } = yield* setup({ verify })
    yield* report(reviewer, "working", "1")
    yield* report(worker, "working", "2")
    control.slow = true
    yield* report(worker, "done", "3")
    yield* Effect.sleep("150 millis")
    yield* service.controller.review("worker")
    yield* Effect.sleep("400 millis")
    yield* report(reviewer, "done", "4")
    yield* Effect.sleep("2500 millis")
    assert.equal(notices(), 0)
  })
)
virtualTest(
  "a notice refused because of a draft arrives after the draft is gone",
  Effect.gen(function* () {
    const { captures, noticed, notices, report } = yield* setup()
    captures.set("block:reviewer", "❯ human draft\n────")
    yield* report(worker, "working", "1")
    yield* report(worker, "done", "2")
    yield* Effect.sleep("3200 millis")
    assert.equal(notices(), 0)
    captures.delete("block:reviewer")
    yield* noticed(1)
    yield* noticed(1)
    yield* noticed(1)
    assert.equal(notices(), 1)
  })
)
virtualTest(
  "two workers that stop together both reach their reviewer",
  Effect.gen(function* () {
    const { control, verify } = slowable()
    const { noticed, notices, report, service } = yield* setup({ verify })
    yield* service.register(second)
    yield* service.controller.attach("second", "reviewer")
    yield* report(worker, "working", "1")
    yield* report(second, "working", "1")
    control.slow = true
    yield* report(worker, "done", "2")
    yield* report(second, "done", "2")
    yield* noticed(2)
    yield* noticed(2)
    assert.equal(notices(), 2)
  })
)
virtualTest(
  "a short Rex outage and repeated stream exits keep a quiet worker",
  Effect.gen(function* () {
    const { failures, live, service, statuses } = yield* setup()
    statuses.set("block:worker", [record("idle", "0")])
    failures.set("status", "restarting")
    for (const watcher of live(worker)) watcher.lost()
    yield* Effect.sleep("50 millis")
    failures.delete("status")
    for (let exit = 0; exit < 3; exit++) {
      yield* eventually(() => live(worker).length > 0)
      yield* eventually(() => live(worker).length > 0)
      assert.equal(live(worker).length, 1)
      for (const watcher of live(worker)) {
        watcher.closed = true
        watcher.lost()
      }
    }
    assert.equal((yield* service.registrations).length, 2)
  })
)
for (const ran of [true, false]) {
  virtualTest(
    `a stream gap after a continuation ${ran ? "reports the turn it hid" : "without a turn stays quiet"}`,
    Effect.gen(function* () {
      const { live, noticed, notices, report, service, statuses } = yield* setup()
      yield* report(worker, "working", "1")
      yield* report(worker, "done", "2")
      yield* noticed(1)
      const { review } = yield* service.reconcile("worker")
      yield* service.continue("worker", "reviewer", review, reviewer.identity, "gap")
      if (ran) statuses.set("block:worker", [record("done", "9")])
      for (const watcher of live(worker)) watcher.lost()
      if (ran) yield* noticed(2)
      else yield* Effect.sleep("500 millis")
      assert.equal(notices(), ran ? 2 : 1)
      assert.equal((yield* service.reconcile("worker")).phase, ran ? "review-required" : "awaiting-activity")
    })
  )
}
virtualTest(
  "a draft typed during the last identity check is preserved",
  Effect.gen(function* () {
    let captured = false
    let type = () => {}
    const { captures, report, requests, service } = yield* setup({
      request: (address, operation) => {
        captured ||= address.blockId === "block:worker" && operation.type === "capture"
      },
      verify: () => Effect.sync(() => type())
    })
    type = () => {
      if (captured) captures.set("block:worker", composer("human draft"))
    }
    yield* report(worker, "done", "2")
    const { review } = yield* service.reconcile("worker")
    const sent = yield* Effect.exit(service.continue("worker", "reviewer", review, reviewer.identity, "goal", true))
    assert.equal(sent._tag, "Failure")
    assert.ok(requests.every((row) => row.operation.type !== "paste"))
  })
)
virtualTest(
  "a stop that overtakes a slower working reply is still reported",
  Effect.gen(function* () {
    const rex = rexFixture()
    let current: Activity = { state: "working", updated_at: "1" }
    let receive: (event: ObservationEvent) => void = () => {}
    const observation = Layer.succeed(Observation, {
      enroll: (participant) => Effect.succeed(participant),
      verify: () => Effect.void,
      resting: () => Effect.void,
      evidence: () => Effect.succeed(""),
      ending: () => Effect.succeed(undefined),
      access: Effect.succeed("substitute"),
      activity: () =>
        Effect.suspend(() => {
          const reply = current
          return Effect.delay(Effect.succeed(reply), "50 millis")
        }),
      watch: (participant, listener) =>
        Effect.sync(() => {
          if (participant.id === "worker") receive = listener
          return () => {}
        })
    })
    const context = yield* Layer.build(Layer.merge(rex.layer, observation))
    const service = yield* Effect.provide(makeService, context)
    rex.statuses.set("block:reviewer", [record("idle", "0", "claude-code")])
    for (const instance of [worker, reviewer]) yield* service.register(instance)
    yield* service.controller.attach("worker", "reviewer")
    const stop = Effect.gen(function* () {
      yield* Effect.sleep("20 millis")
      current = { state: "done", updated_at: "2" }
      receive({ type: "waiting", activity: current })
    })
    yield* Effect.all([service.reconcile("worker"), stop], { concurrency: "unbounded" })
    const pastes = () => rex.requests.filter((row) => row.operation.type === "paste").length
    yield* eventually(() => pastes() > 0)
    assert.equal(pastes(), 1)
  })
)
const notice = notification({ worker: "worker", outcome: "unknown", goal: undefined, continues: true })
const wrapped = (notice.match(/.{1,60}/gu) ?? []).join("\n  ")
// The reviewer starts a turn after the last look at its prompt and before the paste, so the text waits in the prompt.
const overtaken = Effect.gen(function* () {
  let arrive = () => {}
  const lab = yield* setup({
    request: (address, operation) => {
      if (address.blockId === "block:reviewer" && operation.type === "paste") arrive()
    },
    verify: () => Effect.sleep("5 millis")
  })
  const enters = () =>
    lab.requests.filter((row) => row.operation.type === "enter" && row.address.blockId === "block:reviewer").length
  arrive = () => {
    arrive = () => {}
    lab.captures.set("block:reviewer", `❯ ${wrapped}\n────`)
    lab.emit(reviewer, "working", "3")
  }
  yield* lab.report(worker, "working", "1")
  yield* lab.report(worker, "done", "2")
  yield* lab.noticed(1)
  yield* Effect.sleep("50 millis")
  assert.equal(enters(), 0)
  const { deferred, result } = yield* lab.service.controller.status("worker")
  assert.equal(result._tag, "Withheld")
  assert.equal(deferred?.outcome, "unknown")
  const status = lab.service.controller.status("worker")
  return { ...lab, enters, status }
})
const retried = Effect.sleep("3500 millis")
virtualTest(
  "a pasted notice whose Enter was withheld is submitted once when the reviewer is idle again",
  Effect.gen(function* () {
    const { captures, enters, notices, report, status } = yield* overtaken
    yield* retried
    assert.equal(enters(), 0)
    yield* report(reviewer, "done", "4")
    yield* eventually(() => enters() > 0)
    captures.delete("block:reviewer")
    yield* retried
    assert.deepEqual([notices(), enters()], [1, 1])
    assert.equal((yield* status).result._tag, "HandedOff")
    // The next stop is an ordinary notice again.
    yield* report(worker, "working", "5")
    yield* report(worker, "done", "6")
    yield* eventually(() => enters() > 1)
    assert.deepEqual([notices(), enters()], [2, 2])
  })
)
for (const [change, screen] of [
  ["edited", `❯ ${wrapped} and more\n────`],
  ["replaced", "❯ human draft\n────"],
  ["submitted or deleted", "❯\n────"]
] as const) {
  virtualTest(
    `a withheld notice that a person has ${change} is neither submitted nor sent again`,
    Effect.gen(function* () {
      const { captures, enters, notices, report, status } = yield* overtaken
      captures.set("block:reviewer", screen)
      yield* report(reviewer, "done", "4")
      yield* retried
      assert.deepEqual([notices(), enters()], [1, 0])
      const { deferred, result } = yield* status
      assert.equal(result._tag, change === "submitted or deleted" ? "Unknown" : "Failed")
      assert.equal(deferred === undefined, change === "submitted or deleted")
      captures.delete("block:reviewer")
      yield* report(worker, "working", "5")
      yield* report(worker, "done", "6")
      yield* eventually(() => enters() > 0)
      assert.deepEqual([notices(), enters()], [2, 1])
    })
  )
}
for (const change of ["resume", "detach", "review"] as const) {
  virtualTest(
    `${change} cancels a withheld notice`,
    Effect.gen(function* () {
      const { enters, notices, report, service } = yield* overtaken
      if (change === "resume") yield* report(worker, "working", "5")
      else if (change === "detach") yield* service.controller.detach("worker")
      else yield* service.controller.review("worker")
      yield* report(reviewer, "done", "6")
      yield* retried
      assert.deepEqual([notices(), enters()], [1, 0])
    })
  )
}
