import assert from "node:assert/strict"
import { Effect, Fiber } from "effect"
import { CodexDaemon, CodexDaemonLive } from "../src/codex-daemon.js"
import { clientTimeout } from "../src/transport.js"
import { serveDaemon } from "./codex-server.js"
import { active, idle, turn } from "./daemon-fixture.js"
import { assertFailure, daemonTest, other, pass, settle, setup, supervisor, worker } from "./daemon-setup.js"

daemonTest(
  "two threads on one daemon each notify only for their own turns",
  Effect.gen(function* () {
    const { daemon, notifications, supervise } = yield* setup()
    yield* daemon.store(worker.threadId, active, turn("w1", "inProgress"))
    yield* daemon.store(other.threadId, active, turn("o1", "inProgress"))
    yield* supervise(worker)
    yield* supervise(other)
    yield* daemon.publish(worker.threadId, idle, turn("w1", "completed"))
    yield* settle
    assert.deepEqual(notifications(), [["worker", "completed"]])
    yield* daemon.publish(other.threadId, idle, turn("o1", "failed"))
    yield* settle
    assert.deepEqual(notifications(), [
      ["worker", "completed"],
      ["other", "failed"]
    ])
  })
)

for (const outcome of ["completed", "failed", "interrupted"] as const) {
  daemonTest(
    `a ${outcome} turn reaches the supervisor once, whatever repeats`,
    Effect.gen(function* () {
      const { daemon, enters, notifications, service, supervise } = yield* setup()
      yield* daemon.store(worker.threadId, active, turn("t1", "inProgress"))
      yield* supervise(worker)
      yield* daemon.publish(worker.threadId, idle, turn("t1", outcome))
      yield* daemon.hint(worker.threadId)
      yield* settle
      yield* daemon.hint(worker.threadId)
      yield* settle
      yield* daemon.drop
      yield* pass(1000)
      assert.equal(daemon.connections.size, 1)
      yield* daemon.hint(worker.threadId)
      yield* settle
      assert.deepEqual(notifications(), [["worker", outcome]])
      assert.equal(enters(), 1)
      assert.deepEqual((yield* service.controller.status("worker")).result, { _tag: "HandedOff", outcome })
    })
  )
}

for (const pause of ["waitingOnApproval", "waitingOnUserInput"]) {
  daemonTest(
    `${pause} never notifies and the turn's real end does`,
    Effect.gen(function* () {
      const { daemon, notifications, supervise } = yield* setup()
      yield* daemon.store(worker.threadId, active, turn("t1", "inProgress"))
      yield* supervise(worker)
      yield* daemon.publish(worker.threadId, { type: "active", activeFlags: [pause] }, turn("t1", "inProgress"))
      yield* pass(10000)
      assert.deepEqual(notifications(), [])
      yield* daemon.publish(worker.threadId, active, turn("t1", "inProgress"))
      yield* daemon.publish(worker.threadId, idle, turn("t1", "completed"))
      yield* settle
      assert.deepEqual(notifications(), [["worker", "completed"]])
    })
  )
}

daemonTest(
  "a turn that ends while disconnected notifies once after reconnecting",
  Effect.gen(function* () {
    const { daemon, notifications, supervise } = yield* setup()
    yield* daemon.store(worker.threadId, active, turn("t1", "inProgress"))
    yield* supervise(worker)
    daemon.network.reachable = false
    yield* daemon.drop
    yield* daemon.store(worker.threadId, idle, turn("t1", "completed"))
    yield* pass(20000)
    assert.deepEqual(notifications(), [])
    daemon.network.reachable = true
    yield* pass(6000)
    assert.deepEqual(notifications(), [["worker", "completed"]])
    yield* daemon.drop
    yield* pass(1000)
    assert.equal(notifications().length, 1)
  })
)

daemonTest(
  "a turn that ends after its daemon connection went silent notifies once",
  Effect.gen(function* () {
    const server = yield* serveDaemon()
    const { notifications, supervise } = yield* setup({
      codex: yield* CodexDaemon.pipe(Effect.provide(CodexDaemonLive))
    })
    server.worker.active = true
    yield* supervise(server.thread)
    yield* pass(1000)
    server.silenceCurrentClients()
    server.worker.active = false
    yield* pass(14000)
    assert.deepEqual(notifications(), [])
    yield* pass(7000)
    assert.deepEqual(notifications(), [["worker", "completed"]])
    yield* pass(30000)
    assert.equal(notifications().length, 1)
    assert.equal(server.clients.size, 1)
  })
)

daemonTest(
  "the turn already settled at enrollment never notifies and the next one does",
  Effect.gen(function* () {
    const { daemon, notifications, supervise } = yield* setup()
    yield* daemon.store(worker.threadId, idle, turn("t1", "completed"))
    yield* supervise(worker)
    yield* daemon.hint(worker.threadId)
    yield* daemon.drop
    yield* pass(1000)
    assert.deepEqual(notifications(), [])
    yield* daemon.publish(worker.threadId, idle, turn("t2", "completed"))
    yield* settle
    assert.deepEqual(notifications(), [["worker", "completed"]])
  })
)

daemonTest(
  "turns that come back when newer ones are removed never notify, and the next new turn does",
  Effect.gen(function* () {
    const { daemon, notifications, supervise } = yield* setup()
    yield* daemon.store(worker.threadId, active, turn("t1", "inProgress", null, 10))
    yield* supervise(worker)
    yield* daemon.publish(worker.threadId, idle, turn("t0", "completed", 6, 5))
    yield* settle
    assert.deepEqual(notifications(), [])
    yield* daemon.publish(worker.threadId, idle, turn("t2", "completed", 21, 20))
    yield* settle
    assert.deepEqual(notifications(), [["worker", "completed"]])
    for (const [id, startedAt] of [
      ["t1", 10],
      ["t0", 5]
    ] as const) {
      yield* daemon.publish(worker.threadId, { type: "notLoaded" }, turn(id, "completed", 11, startedAt))
      yield* daemon.publish(worker.threadId, idle, turn(id, "completed", 11, startedAt))
      yield* daemon.drop
      yield* pass(1000)
      assert.equal(notifications().length, 1)
    }
    yield* daemon.publish(worker.threadId, idle, turn("t3", "failed", 31, 30))
    yield* settle
    assert.deepEqual(notifications().at(-1), ["worker", "failed"])
    yield* daemon.publish(worker.threadId, idle, turn("undated", "completed", 41, null))
    yield* settle
    assert.equal(notifications().length, 3)
  })
)

daemonTest(
  "an unrecorded interruption waits for the turn that is still finishing",
  Effect.gen(function* () {
    const { daemon, notifications, supervise } = yield* setup()
    yield* daemon.store(worker.threadId, active, turn("t1", "inProgress"))
    yield* supervise(worker)
    yield* daemon.publish(worker.threadId, idle, turn("t1", "interrupted", null))
    yield* pass(1000)
    assert.deepEqual(notifications(), [])
    yield* daemon.store(worker.threadId, idle, turn("t1", "completed"))
    yield* pass(1000)
    assert.deepEqual(notifications(), [["worker", "completed"]])
  })
)
daemonTest(
  "an interruption that stays unrecorded, as after a daemon crash, notifies once",
  Effect.gen(function* () {
    const { daemon, notifications, supervise } = yield* setup()
    yield* daemon.store(worker.threadId, active, turn("t1", "inProgress"))
    yield* supervise(worker)
    yield* daemon.store(worker.threadId, { type: "notLoaded" }, turn("t1", "interrupted", null))
    yield* daemon.drop
    yield* pass(5000)
    assert.deepEqual(notifications(), [["worker", "interrupted"]])
    yield* daemon.publish(worker.threadId, idle, turn("t1", "interrupted", null))
    yield* pass(5000)
    assert.equal(notifications().length, 1)
  })
)
daemonTest(
  "an unrecorded turn under systemError waits for its recorded end",
  Effect.gen(function* () {
    const { daemon, notifications, supervise } = yield* setup()
    yield* daemon.store(worker.threadId, active, turn("t1", "inProgress"))
    yield* supervise(worker)
    yield* daemon.publish(worker.threadId, { type: "systemError" }, turn("t1", "interrupted", null))
    yield* pass(30000)
    assert.deepEqual(notifications(), [])
    yield* daemon.store(worker.threadId, { type: "systemError" }, turn("t1", "failed"))
    yield* pass(5000)
    assert.deepEqual(notifications(), [["worker", "failed"]])
  })
)

for (const { change, name, now } of [
  { name: "an announced resume", change: "publish", now: active },
  { name: "an unannounced resume", change: "store", now: active },
  { name: "an unannounced next turn that is already over", change: "store", now: idle }
] as const) {
  daemonTest(
    `${name} before the paste stops the delivery`,
    Effect.gen(function* () {
      let resume = Effect.void
      const { daemon, notifications, service, supervise } = yield* setup({ verify: () => Effect.suspend(() => resume) })
      yield* daemon.store(worker.threadId, active, turn("t1", "inProgress"))
      yield* supervise(worker)
      resume = daemon[change](worker.threadId, now, turn("t2", now === active ? "inProgress" : "completed"))
      yield* daemon.publish(worker.threadId, idle, turn("t1", "completed"))
      yield* settle
      assert.deepEqual(notifications(), [])
      assert.equal((yield* service.controller.status("worker")).lastAttempt?.result._tag, "Failed")
      resume = Effect.void
      yield* daemon.publish(worker.threadId, idle, turn("t2", "completed"))
      yield* settle
      assert.deepEqual(notifications(), [["worker", "completed"]])
    })
  )
}
for (const { latest, name, status } of [
  { name: "a resume", status: active, latest: turn("t2", "inProgress") },
  { name: "a next turn that is already over", status: idle, latest: turn("t2", "completed") }
]) {
  daemonTest(
    `${name} after the paste withholds Enter`,
    Effect.gen(function* () {
      let pasted = (): boolean => false
      let resume = Effect.void
      const { daemon, enters, notifications, service, supervise } = yield* setup({
        verify: () => Effect.suspend(() => (pasted() ? resume : Effect.void))
      })
      pasted = () => notifications().length > 0
      yield* daemon.store(worker.threadId, active, turn("t1", "inProgress"))
      yield* supervise(worker)
      resume = Effect.andThen(daemon.publish(worker.threadId, status, latest), settle)
      yield* daemon.publish(worker.threadId, idle, turn("t1", "completed"))
      yield* pass(500)
      assert.equal(notifications().length, 1)
      assert.equal(enters(), 0)
      assert.equal((yield* service.controller.status("worker")).lastAttempt?.result._tag, "Withheld")
    })
  )
}

for (const outage of [3000, 12000]) {
  daemonTest(
    `a ${outage} ms outage between the settled turn and the paste only delays the notice`,
    Effect.gen(function* () {
      let interrupt = Effect.void
      const { daemon, notifications, service, supervise } = yield* setup({
        verify: () => Effect.suspend(() => interrupt)
      })
      yield* daemon.store(worker.threadId, active, turn("t1", "inProgress"))
      yield* supervise(worker)
      interrupt = Effect.suspend(() => {
        interrupt = Effect.void
        daemon.network.reachable = false
        return daemon.drop
      })
      yield* daemon.publish(worker.threadId, idle, turn("t1", "completed"))
      yield* pass(outage)
      daemon.network.reachable = true
      yield* pass(20000)
      assert.equal(notifications().length, 1)
      assert.equal((yield* service.controller.status("worker")).lastAttempt?.result._tag, "HandedOff")
    })
  )
}

for (const ending of ["detach", "remove", "replace"] as const) {
  daemonTest(
    `${ending} leaves no late notification`,
    Effect.gen(function* () {
      const { daemon, notifications, service, supervise } = yield* setup()
      yield* daemon.store(worker.threadId, active, turn("t1", "inProgress"))
      yield* supervise(worker)
      const before = [...daemon.connections]
      if (ending === "detach") yield* service.controller.detach("worker")
      else if (ending === "remove") yield* service.remove("worker")
      else yield* service.register({ ...worker, id: "renamed" })
      yield* daemon.publish(worker.threadId, idle, turn("t1", "completed"))
      yield* pass(1000)
      assert.deepEqual(notifications(), [])
      assert.deepEqual(
        [...daemon.connections].filter((row) => before.includes(row)),
        ending === "detach" ? before : []
      )
      if (ending !== "detach") yield* assertFailure(service.controller.status("worker"), /Unknown registration/)
      const id = ending === "replace" ? "renamed" : "worker"
      if (ending === "remove") yield* service.register(worker)
      yield* service.controller.attach(id, "supervisor")
      yield* daemon.publish(worker.threadId, idle, turn("t2", "completed"))
      yield* settle
      assert.deepEqual(notifications(), [[id, "completed"]])
    })
  )
}
daemonTest(
  "a daemon that stays away for an hour keeps the registration, and its next stop is reported",
  Effect.gen(function* () {
    const { daemon, notifications, service, supervise } = yield* setup()
    yield* daemon.store(worker.threadId, active, turn("t1", "inProgress"))
    yield* supervise(worker)
    daemon.network.reachable = false
    yield* daemon.drop
    yield* pass(3600000, 5000)
    assert.equal((yield* service.controller.status("worker")).result._tag, "Attached")
    assert.deepEqual(notifications(), [])
    yield* daemon.store(worker.threadId, idle, turn("t1", "completed"))
    daemon.network.reachable = true
    yield* pass(20000)
    assert.equal(daemon.connections.size, 1)
    assert.deepEqual(notifications(), [["worker", "completed"]])
  })
)

daemonTest(
  "refused registrations and events leave the existing worker supervised",
  Effect.gen(function* () {
    const { daemon, notifications, service, supervise } = yield* setup()
    yield* daemon.store(worker.threadId, active, turn("t1", "inProgress"))
    yield* daemon.store(other.threadId, active, turn("o1", "inProgress"))
    yield* supervise(worker)
    yield* assertFailure(service.controller.attach("supervisor", "worker"), /cycle/)
    for (const type of ["stop", "settled"] as const)
      yield* assertFailure(service.event("worker", { type, outcome: "completed" }), /no hook events/)
    yield* assertFailure(service.register({ ...other, id: "worker" }), /another live/)
    yield* assertFailure(
      service.register({ ...supervisor, id: "worker", address: { ...supervisor.address, blockId: "block:new" } }),
      /another live/
    )
    yield* assertFailure(service.register({ ...worker, id: "supervisor" }), /another live/)
    yield* daemon.store(worker.threadId, { type: "notLoaded" }, turn("t1", "inProgress"))
    yield* assertFailure(service.register({ ...worker, id: "renamed" }), /not loaded/)
    yield* daemon.store(worker.threadId, active, turn("t1", "inProgress"))
    yield* assertFailure(
      service.register({ ...other, id: "missing", threadId: "01a2a3b9-0000-7273-8aeb-000000000003" }),
      /no rollout found/
    )
    assert.equal(daemon.connections.size, 1)
    yield* daemon.publish(worker.threadId, idle, turn("t1", "completed"))
    yield* settle
    assert.deepEqual(notifications(), [["worker", "completed"]])
  })
)

daemonTest(
  "capture rides out a reconnect, and capture and register give up within the client's limit",
  Effect.gen(function* () {
    const { daemon, rex, service } = yield* setup()
    yield* daemon.store(worker.threadId, active, turn("t1", "inProgress"))
    yield* service.register(worker)
    assert.equal(yield* service.capture("worker"), "active t1 inProgress")
    daemon.network.reachable = false
    yield* daemon.drop
    const waiting = yield* Effect.forkScoped(service.capture("worker"))
    yield* pass(3000)
    daemon.network.reachable = true
    yield* pass(4000)
    assert.equal(yield* Fiber.join(waiting), "active t1 inProgress")
    daemon.network.answering = false
    const reading = yield* Effect.forkScoped(service.capture("worker"))
    const opening = yield* Effect.forkScoped(service.register(other))
    yield* pass(clientTimeout - 500)
    assert.equal(reading.pollUnsafe()?._tag, "Failure")
    assert.equal(opening.pollUnsafe()?._tag, "Failure")
    daemon.network.answering = true
    daemon.threads.delete(worker.threadId)
    const refused = yield* Effect.forkScoped(assertFailure(service.capture("worker"), /no rollout found/))
    yield* settle
    assert.equal(refused.pollUnsafe()?._tag, "Success")
    assert.equal(rex.requests.length, 0)
  })
)
