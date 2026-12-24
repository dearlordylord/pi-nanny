import assert from "node:assert/strict"
import { Effect, Layer, Result } from "effect"
import { virtualTest, eventually } from "./effect-test.js"
import { Delivery, DeliveryError } from "../src/delivery.js"
import { isTerminal } from "../src/model.js"
import type { Participant, RegisteredInstance } from "../src/model.js"
import { Observation, ObservationError } from "../src/observation.js"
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
function substituteObservation() {
  const activities = new Map<string, Activity>()
  const receivers = new Map<string, (event: ObservationEvent) => void>()
  const gone = new Set<string>()
  const exists = (participant: Participant) =>
    Effect.suspend(() =>
      gone.has(participant.id) ? Effect.fail(new ObservationError({ message: "Gone" })) : Effect.void
    )
  const layer = Layer.succeed(Observation, {
    enroll: (participant) => Effect.as(exists(participant), participant),
    verify: exists,
    resting: exists,
    activity: (participant) => Effect.sync(() => activities.get(participant.id)),
    evidence: (participant) => Effect.succeed(`evidence of ${participant.id}`),
    watch: (participant, receive) =>
      Effect.sync(() => {
        receivers.set(participant.id, receive)
        return () => void receivers.delete(participant.id)
      }),
    ending: () => Effect.succeed(undefined),
    access: Effect.succeed("substitute")
  })
  const turn = (id: string, time: string) =>
    Effect.gen(function* () {
      receivers.get(id)?.({ type: "working" })
      const activity: Activity = { state: "done", updated_at: time, outcome: "completed" }
      activities.set(id, activity)
      receivers.get(id)?.({ type: "waiting", activity })
      yield* Effect.sleep("20 millis")
    })
  return { layer, turn, gone }
}
function substituteDelivery() {
  const sent: { to: string; text: string }[] = []
  const refuse = { value: false }
  const layer = Layer.succeed(Delivery, {
    route: (participant) => (isTerminal(participant) ? participant.id : undefined),
    check: () =>
      Effect.suspend(() =>
        refuse.value ? Effect.fail(new DeliveryError({ operation: "check", cause: "busy" })) : Effect.void
      ),
    submit: (participant, { confirm, started, text }) =>
      Effect.gen(function* () {
        yield* confirm
        yield* started
        sent.push({ to: participant.id, text })
      }),
    holds: () => Effect.succeed(false),
    finish: () => Effect.fail(new DeliveryError({ operation: "finish", cause: "nothing was withheld" }))
  })
  return { layer, sent, refuse }
}
const start = (services: Layer.Layer<Observation | Delivery>) =>
  Effect.gen(function* () {
    const service = yield* Effect.flatMap(Layer.build(services), (context) => Effect.provide(makeService, context))
    yield* service.register(worker)
    yield* service.register(reviewer)
    yield* service.controller.attach(worker.id, reviewer.id)
    return service
  })
virtualTest(
  "the whole workflow runs on two substitutes",
  Effect.gen(function* () {
    const observation = substituteObservation()
    const delivery = substituteDelivery()
    const service = yield* start(Layer.merge(observation.layer, delivery.layer))
    yield* observation.turn(worker.id, "1")
    yield* eventually(() => delivery.sent.length > 0)
    assert.deepEqual(
      delivery.sent.map(({ to }) => to),
      [reviewer.id]
    )
    const { review } = yield* service.reconcile(worker.id)
    yield* service.continue(worker.id, reviewer.id, review, reviewer.identity, "gap")
    assert.deepEqual(delivery.sent.at(-1), { to: worker.id, text: "gap" })
    const replay = yield* Effect.result(service.continue(worker.id, reviewer.id, review, reviewer.identity, "gap"))
    assert.ok(Result.isFailure(replay))
    assert.equal(yield* service.capture(worker.id), "evidence of worker")
  })
)
virtualTest(
  "Rex delivery works with a substitute observer",
  Effect.gen(function* () {
    const observation = substituteObservation()
    const rex = rexFixture()
    for (const [block, app] of [
      ["block:worker", "codex"],
      ["block:reviewer", "claude-code"]
    ] as const)
      rex.statuses.set(block, [{ state: "idle", updated_at: "0", app, owner: { pid: 1 } }])
    rex.captures.set(
      "block:worker",
      "› Ask Codex to do anything\ngpt-5 default · ~/work · main\n← for agents · ? for shortcuts"
    )
    const service = yield* start(Layer.merge(rex.layer, observation.layer))
    yield* observation.turn(worker.id, "1")
    yield* eventually(() => rex.requests.some((row) => row.operation.type === "enter"))
    const { review } = yield* service.reconcile(worker.id)
    const result = yield* service.continue(worker.id, reviewer.id, review, reviewer.identity, "gap")
    assert.equal(result._tag, "HandedOff")
    const pasted = rex.requests.filter((row) => row.operation.type === "paste").map((row) => row.address.blockId)
    assert.deepEqual(pasted, ["block:reviewer", "block:worker"])
    assert.equal(rex.watchers.length, 0)
  })
)
virtualTest(
  "Rex observation works with a substitute delivery and writes nothing to a terminal",
  Effect.gen(function* () {
    const delivery = substituteDelivery()
    const rex = rexFixture()
    yield* start(Layer.merge(rex.layer, delivery.layer))
    for (const [state, updated_at] of [
      ["working", "1"],
      ["done", "2"]
    ] as const) {
      const record = { state, updated_at, app: "codex", owner: { pid: 1 } }
      rex.statuses.set("block:worker", [record])
      const payload = { block_id: "block:worker", name: "program_status_changed", payload: { id: "", record } }
      rex.watchers[0]?.receive({ payload: { event: { type: "block_event", payload } } })
      yield* Effect.sleep("20 millis")
    }
    yield* eventually(() => delivery.sent.length > 0)
    assert.deepEqual(
      delivery.sent.map(({ to }) => to),
      [reviewer.id]
    )
    assert.ok(rex.requests.every((row) => !["paste", "enter"].includes(row.operation.type)))
  })
)
virtualTest(
  "a lost worker observation blocks delivery even when the route is healthy",
  Effect.gen(function* () {
    const observation = substituteObservation()
    const delivery = substituteDelivery()
    const service = yield* start(Layer.merge(observation.layer, delivery.layer))
    delivery.refuse.value = true
    yield* observation.turn(worker.id, "1")
    assert.equal(delivery.sent.length, 0)
    observation.gone.add(worker.id)
    delivery.refuse.value = false
    yield* service.controller.receiverReady(reviewer.id)
    yield* Effect.sleep("1200 millis")
    assert.equal(delivery.sent.length, 0)
  })
)
