import assert from "node:assert/strict"
import { Effect } from "effect"
import type { DaemonThread, Outcome, RegisteredInstance } from "../src/model.js"
import { notification } from "../src/notification.js"
import { active, idle, turn } from "./daemon-fixture.js"
import { assertFailure, daemonTest, other, pass, settle, setup, supervisor, worker } from "./daemon-setup.js"

const chief: DaemonThread = { ...worker, id: "chief", threadId: "01a2a3b9-0000-7273-8aeb-000000000009" }
const notice = (worker: string, outcome: Outcome = "completed") =>
  notification({ worker, outcome, goal: undefined, continues: false })

const supervised = Effect.gen(function* () {
  const { daemon, rex, service } = yield* setup()
  yield* daemon.store(chief.threadId, idle, turn("c1", "completed"))
  yield* service.register(chief)
  for (const thread of [worker, other]) {
    yield* daemon.store(thread.threadId, active, turn("w1", "inProgress"))
    yield* service.register(thread)
    yield* service.controller.attach(thread.id, "chief")
  }
  const status = (id = "worker") => service.controller.status(id)
  return {
    daemon,
    service,
    status,
    result: Effect.map(status(), ({ result }) => result),
    // Deferred while the thread is busy, or sent and not yet seen in the conversation.
    waiting: Effect.map(status(), (now) => now.deferred !== undefined || now.lastAttempt?.result._tag === "Attached"),
    attempt: Effect.map(status(), ({ lastAttempt }) => lastAttempt?.result),
    texts: () => daemon.texts(chief.threadId),
    stop: (thread = worker, id = "w1") =>
      Effect.andThen(daemon.publish(thread.threadId, idle, turn(id, "completed")), settle),
    busy: (activeFlags: readonly string[] = []) =>
      daemon.store(chief.threadId, { type: "active", activeFlags }, turn("c2", "inProgress")),
    // Codex announces the end of a turn to every client.
    end: (status: "completed" | "interrupted") =>
      Effect.andThen(daemon.end(chief.threadId, status), daemon.hint(chief.threadId)),
    terminalWrites: () => rex.requests.length
  }
})
const handedOff = { _tag: "HandedOff", outcome: "completed" }

daemonTest(
  "an idle supervisor thread gets the notice once, as a turn of its own",
  Effect.gen(function* () {
    const { daemon, end, result, stop, terminalWrites, texts } = yield* supervised
    yield* stop()
    yield* pass(1000)
    assert.deepEqual(texts(), [notice("worker")])
    assert.deepEqual(yield* result, handedOff)
    yield* end("completed")
    yield* daemon.drop
    yield* pass(10000)
    assert.equal(daemon.starts.length, 1)
    assert.equal(terminalWrites(), 0)
  })
)

for (const { flags, name } of [
  { name: "a turn longer than an hour", flags: [] },
  { name: "an approval", flags: ["waitingOnApproval"] }
]) {
  daemonTest(
    `a notice waits through ${name} and then arrives once`,
    Effect.gen(function* () {
      const { busy, daemon, end, result, stop, texts, waiting } = yield* supervised
      yield* busy(flags)
      yield* stop()
      yield* pass(4000000, 2000)
      assert.ok(yield* waiting)
      assert.equal(daemon.starts.length, 0)
      yield* end("completed")
      yield* pass(3000)
      assert.deepEqual(texts(), [notice("worker")])
      assert.deepEqual(yield* result, handedOff)
    })
  )
}

for (const ending of ["completed", "interrupted"] as const) {
  daemonTest(
    `a notice that joined a turn which then ${ending} arrives once`,
    Effect.gen(function* () {
      const { busy, daemon, end, result, stop, texts, waiting } = yield* supervised
      daemon.intake.before = busy()
      yield* stop()
      yield* pass(60000, 500)
      assert.equal(daemon.starts.length, 1)
      assert.deepEqual(texts(), [])
      assert.ok(yield* waiting)
      daemon.intake.before = Effect.void
      yield* end(ending)
      yield* pass(10000)
      assert.deepEqual(texts(), [notice("worker")])
      assert.equal(daemon.starts.length, ending === "completed" ? 1 : 2)
      assert.deepEqual(yield* result, handedOff)
      yield* end("completed")
      yield* pass(30000, 500)
      assert.equal(daemon.starts.length, ending === "completed" ? 1 : 2)
    })
  )
}

for (const { arrived, blocked, name } of [
  { name: "is not sent again when it arrived", blocked: false, arrived: 1 },
  { name: "is sent again when it did not arrive", blocked: true, arrived: 2 }
]) {
  daemonTest(
    `a notice whose reply was lost ${name}`,
    Effect.gen(function* () {
      const { daemon, end, result, stop, texts, waiting } = yield* supervised
      daemon.intake.losesReply = true
      daemon.intake.blocked = blocked
      yield* stop()
      daemon.network.cut.add(chief.threadId)
      yield* pass(30000, 100)
      assert.ok(yield* waiting)
      daemon.network.cut.clear()
      daemon.intake.blocked = false
      yield* end("completed")
      yield* pass(15000)
      assert.deepEqual(texts(), [notice("worker")])
      assert.equal(daemon.starts.length, arrived)
      assert.deepEqual(yield* result, handedOff)
    })
  )
}

daemonTest(
  "a notice whose reply was lost is not sent again while the turn it may have joined runs",
  Effect.gen(function* () {
    const { busy, daemon, end, stop, texts } = yield* supervised
    daemon.intake.before = busy()
    daemon.intake.losesReply = true
    yield* stop()
    yield* pass(30000, 500)
    assert.equal(daemon.starts.length, 1)
    yield* end("completed")
    yield* pass(10000)
    assert.deepEqual(texts(), [notice("worker")])
    assert.equal(daemon.starts.length, 1)
  })
)

for (const cut of ["both threads", "the supervisor", "the worker"]) {
  daemonTest(
    `a waiting notice survives a long outage of ${cut}`,
    Effect.gen(function* () {
      const { busy, daemon, end, result, stop, texts, waiting } = yield* supervised
      yield* busy()
      yield* stop()
      if (cut !== "the worker") daemon.network.cut.add(chief.threadId)
      if (cut !== "the supervisor") daemon.network.cut.add(worker.threadId)
      yield* daemon.drop
      yield* end("completed")
      yield* pass(60000, 100)
      assert.deepEqual(texts(), [])
      assert.ok(yield* waiting)
      daemon.network.cut.clear()
      yield* pass(10000)
      assert.deepEqual(texts(), [notice("worker")])
      assert.deepEqual(yield* result, handedOff)
    })
  )
}

for (const state of ["idle", "busy"]) {
  daemonTest(
    `two workers that stop together both reach ${state === "idle" ? "an idle" : "a busy"} supervisor`,
    Effect.gen(function* () {
      const { busy, daemon, end, status, stop, texts } = yield* supervised
      if (state === "busy") yield* busy()
      yield* daemon.publish(other.threadId, idle, turn("w1", "completed"))
      yield* stop()
      yield* end("completed")
      yield* pass(3000)
      yield* end("completed")
      yield* pass(3000)
      assert.deepEqual([...texts()].sort(), [notice("other"), notice("worker")])
      assert.equal(daemon.starts.length, 2)
      for (const id of ["worker", "other"]) assert.deepEqual((yield* status(id)).result, handedOff)
    })
  )
}

for (const change of ["resume", "detach", "remove", "re-register", "supervisor remove", "supervisor re-register"]) {
  daemonTest(
    `${change} cancels a waiting notice`,
    Effect.gen(function* () {
      const { busy, daemon, end, result, service, status, stop, texts } = yield* supervised
      yield* busy()
      yield* stop()
      yield* pass(3000)
      if (change === "resume") yield* daemon.publish(worker.threadId, active, turn("w2", "inProgress"))
      else if (change === "detach") yield* service.controller.detach("worker")
      else if (change === "remove") yield* service.remove("worker")
      else if (change === "re-register") yield* service.register(worker)
      else if (change === "supervisor remove") yield* service.remove("chief")
      else yield* service.register(chief)
      yield* pass(1000)
      if (change === "remove") yield* assertFailure(result, /Unknown registration/)
      else {
        const now = yield* status()
        assert.equal(now.deferred, undefined)
        if (change !== "resume") assert.equal(now.result._tag, "Detached")
      }
      yield* end("completed")
      yield* pass(10000)
      assert.deepEqual(daemon.starts, [])
      if (change === "remove") yield* service.register(worker)
      if (change === "supervisor remove") yield* service.register(chief)
      yield* service.controller.attach("worker", "chief")
      yield* daemon.publish(worker.threadId, active, turn("w3", "inProgress"))
      yield* settle
      yield* stop(worker, "w3")
      yield* pass(3000)
      assert.deepEqual(texts(), [notice("worker")])
    })
  )
}
daemonTest(
  "a new stop replaces the waiting notice of an older one",
  Effect.gen(function* () {
    const { busy, daemon, end, result, service, stop, texts, waiting } = yield* supervised
    yield* busy()
    yield* stop()
    yield* service.controller.event("worker", { type: "settled", outcome: "failed" })
    yield* pass(3000)
    assert.ok(yield* waiting)
    yield* end("completed")
    yield* pass(10000)
    assert.deepEqual(texts(), [notice("worker", "failed")])
    assert.equal(daemon.starts.length, 1)
    assert.deepEqual(yield* result, { _tag: "HandedOff", outcome: "failed" })
  })
)
daemonTest(
  "a worker that resumes after its notice was sent leaves the arrival unknown",
  Effect.gen(function* () {
    const { attempt, busy, daemon, end, stop } = yield* supervised
    daemon.intake.before = busy()
    yield* stop()
    yield* daemon.publish(worker.threadId, active, turn("w2", "inProgress"))
    yield* pass(1000)
    yield* end("interrupted")
    yield* pass(10000)
    assert.equal((yield* attempt)?._tag, "Unknown")
    assert.equal(daemon.starts.length, 1)
  })
)

daemonTest(
  "a supervisor that never lets the text in gets it three times, and the failure shows",
  Effect.gen(function* () {
    const { daemon, end, result, stop, texts } = yield* supervised
    daemon.intake.blocked = true
    yield* stop()
    for (let turns = 0; turns < 6; turns += 1) {
      yield* end("completed")
      yield* pass(5000)
    }
    assert.equal(daemon.starts.length, 3)
    assert.deepEqual(texts(), [])
    const failure = yield* result
    assert.ok(failure._tag === "Unknown")
    assert.match(failure.message, /took the notice 3 times/)
  })
)
daemonTest(
  "a notice whose turn the user removed is not sent again",
  Effect.gen(function* () {
    const { busy, daemon, result, stop } = yield* supervised
    daemon.intake.before = busy()
    yield* stop()
    yield* daemon.removeNewestTurn(chief.threadId)
    yield* pass(20000)
    assert.equal(daemon.starts.length, 1)
    const failure = yield* result
    assert.ok(failure._tag === "Unknown")
    assert.match(failure.message, /turn that took the notice was removed/)
  })
)
daemonTest(
  "a notice waits for a supervisor thread that is not loaded",
  Effect.gen(function* () {
    const { daemon, end, result, stop, texts, waiting } = yield* supervised
    yield* daemon.store(chief.threadId, { type: "notLoaded" }, turn("c1", "completed"))
    yield* stop()
    yield* pass(30000)
    assert.ok(yield* waiting)
    assert.deepEqual(daemon.starts, [])
    yield* daemon.store(chief.threadId, idle, turn("c1", "completed"))
    // Loading a thread is not announced, so the next look at it has to notice.
    yield* pass(16000)
    yield* end("completed")
    yield* pass(3000)
    assert.equal((yield* result)._tag, "HandedOff")
    assert.equal(texts().length, 1)
  })
)

for (const { arrives, refusals } of [
  { refusals: 5, arrives: true },
  { refusals: Infinity, arrives: false }
]) {
  daemonTest(
    `a notice that Codex refuses ${refusals} times ${arrives ? "arrives once" : "ends with its reason"}`,
    Effect.gen(function* () {
      const { daemon, end, result, stop, texts, waiting } = yield* supervised
      daemon.intake.refusals = refusals
      yield* stop()
      yield* pass(20000)
      assert.ok(yield* waiting)
      yield* pass(100000)
      if (arrives) yield* end("completed")
      const last = yield* result
      assert.equal(texts().length, arrives ? 1 : 0)
      if (arrives) assert.deepEqual(last, handedOff)
      else {
        assert.ok(last._tag === "Unknown")
        assert.match(last.message, /draining/)
      }
    })
  )
}

daemonTest(
  "a supervisor thread can have a supervisor of its own, but no cycle",
  Effect.gen(function* () {
    const { daemon, end, service, stop, texts } = yield* supervised
    yield* assertFailure(service.controller.attach("chief", "worker"), /cycle/)
    yield* assertFailure(service.controller.attach("chief", "chief"), /cycle/)
    const top: DaemonThread = { ...worker, id: "top", threadId: "01a2a3b9-0000-7273-8aeb-00000000000a" }
    yield* daemon.store(top.threadId, idle, turn("t1", "completed"))
    yield* service.register(top)
    yield* service.controller.attach("chief", "top")
    yield* stop()
    yield* daemon.hint(chief.threadId)
    yield* pass(1000)
    yield* end("completed")
    yield* daemon.hint(chief.threadId)
    yield* pass(1000)
    assert.deepEqual(texts(), [notice("worker")])
    assert.deepEqual(daemon.texts(top.threadId), [notice("chief")])
  })
)
for (const detaches of [false, true]) {
  daemonTest(
    detaches
      ? "a terminal worker detached just before its supervisor thread is free sends nothing"
      : "a worker in a terminal pane reaches a busy supervisor thread once it is free",
    Effect.gen(function* () {
      const { busy, daemon, end, service, terminalWrites, texts } = yield* supervised
      const pane: RegisteredInstance = {
        ...supervisor,
        id: "pane",
        address: { ...supervisor.address, blockId: "block:pane" }
      }
      yield* service.register(pane)
      yield* service.controller.attach("pane", "chief")
      yield* busy()
      yield* service.controller.event("pane", { type: "stop", outcome: "completed" })
      yield* service.controller.confirm("pane", "claude", "completed")
      assert.equal((yield* service.controller.status("pane")).deferred?.outcome, "completed")
      if (detaches) yield* service.controller.detach("pane")
      yield* end("completed")
      yield* pass(3000)
      assert.deepEqual(texts(), detaches ? [] : [notice("pane")])
      assert.equal(daemon.starts.length, detaches ? 0 : 1)
      assert.equal(terminalWrites(), 0)
    })
  )
}
