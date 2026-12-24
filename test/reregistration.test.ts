import assert from "node:assert/strict"
import { Effect, Result } from "effect"
import { virtualTest, eventually } from "./effect-test.js"
import { IdentityError } from "../src/identity.js"
import type { RegisteredInstance } from "../src/model.js"
import { register } from "../src/pairing.js"
import { rexFixture } from "./rex-fixture.js"
const settle = Effect.sleep("30 millis")
const redelivery = Effect.sleep("1300 millis")
const process = { _tag: "Docker", containerId: "c".repeat(64), pid: 20, start: "100", tty: "/dev/pts/1" } as const
const worker: RegisteredInstance = {
  id: "worker",
  kind: "codex",
  logicalSessionId: "worker-conversation",
  address: { server: "local", sessionId: "session:one", blockId: "block:worker" },
  identity: { ...process, executable: "/usr/local/bin/codex" }
}
const reviewer: RegisteredInstance = {
  id: "reviewer",
  kind: "claude",
  logicalSessionId: "reviewer-conversation",
  address: { ...worker.address, blockId: "block:reviewer" },
  identity: { ...process, pid: 30, tty: "/dev/pts/2", executable: "/usr/local/bin/claude" }
}
const roles = { worker, reviewer }
const setup = Effect.gen(function* () {
  const gone = new Set<string>()
  const rex = rexFixture({
    verify: ({ address }) =>
      gone.has(address.blockId) ? Effect.fail(new IdentityError({ cause: "process exited" })) : Effect.void
  })
  const service = yield* rex.service
  const report = (instance: RegisteredInstance, state: string, updated_at: string) => {
    const app = instance.kind === "claude" ? "claude-code" : "codex"
    const row = { state, updated_at, app, owner: { pid: 1 } }
    const { blockId } = instance.address
    rex.statuses.set(blockId, [row])
    const payload = { block_id: blockId, name: "program_status_changed", payload: { id: "", record: row } }
    for (const watcher of rex.watchers)
      if (watcher.address.blockId === blockId && !watcher.closed)
        watcher.receive({ payload: { event: { type: "block_event", payload } } })
    return settle
  }
  // The turn of a worker with hooks: the prompt, the Stop hook, then the finished terminal status.
  const work = (instance: RegisteredInstance, start: string, end: string) =>
    Effect.gen(function* () {
      yield* service.event(instance.id, { type: "start" }, instance.identity)
      yield* report(instance, "working", start)
      yield* service.event(instance.id, { type: "stop", outcome: "completed" }, instance.identity)
      yield* report(instance, "done", end)
    })
  const pasted = (kind: string) =>
    rex.requests.filter(({ operation }) => operation.type === "paste" && operation.data.includes(kind)).length
  const notices = () => pasted("Turn ended")
  const replaced = () => pasted("took this worker's place")
  yield* report(reviewer, "idle", "0")
  yield* register(service, worker)
  yield* register(service, reviewer)
  yield* service.controller.attach("worker", "reviewer")
  const bound = Effect.map(service.controller.status("worker"), (state) => state.binding?.target.id)
  return { service, report, work, notices, replaced, bound, gone }
})
for (const role of ["worker", "reviewer"] as const) {
  virtualTest(
    `a repeated SessionStart of the ${role} keeps supervision through the next stop`,
    Effect.gen(function* () {
      const { bound, notices, service, work } = yield* setup
      const { registration } = yield* service.controller.status(role)
      yield* register(service, roles[role])
      yield* register(service, roles[role])
      assert.equal(yield* bound, "reviewer")
      assert.equal((yield* service.controller.status(role)).registration, registration)
      yield* work(worker, "1", "2")
      yield* eventually(() => notices() > 0)
      yield* register(service, roles[role])
      yield* redelivery
      assert.equal(notices(), 1)
    })
  )
  virtualTest(
    `a repeated SessionStart of the ${role} keeps a stop that waits for a busy reviewer`,
    Effect.gen(function* () {
      const { notices, report, service, work } = yield* setup
      yield* report(reviewer, "working", "1")
      yield* work(worker, "2", "3")
      yield* register(service, roles[role])
      assert.equal(notices(), 0)
      assert.equal((yield* service.controller.status("worker")).deferred?.outcome, "completed")
      yield* report(reviewer, "done", "4")
      yield* redelivery
      yield* redelivery
      assert.equal(notices(), 1)
    })
  )
  const original = roles[role]
  const replacements: Readonly<Record<string, RegisteredInstance>> = {
    "replacement process": { ...original, identity: { ...original.identity, pid: 99, start: "200" } },
    "different block": { ...original, address: { ...original.address, blockId: "block:elsewhere" } },
    "changed conversation": { ...original, logicalSessionId: "another-conversation" }
  }
  for (const [change, replacement] of Object.entries(replacements)) {
    virtualTest(
      `a ${change} under the ${role}'s ID inherits neither the pair nor a waiting stop`,
      Effect.gen(function* () {
        const { bound, gone, notices, replaced, report, service, work } = yield* setup
        yield* report(reviewer, "working", "1")
        yield* work(worker, "2", "3")
        if (replacement.address !== original.address) {
          assert.ok(Result.isFailure(yield* Effect.result(register(service, replacement))))
          assert.equal(yield* bound, "reviewer")
          gone.add(original.address.blockId)
        }
        yield* register(service, replacement)
        assert.equal(yield* bound, undefined)
        const pair = { worker, reviewer, [role]: replacement }
        yield* report(pair.reviewer, "done", "4")
        yield* work(pair.worker, "5", "6")
        yield* redelivery
        assert.equal(notices(), 0)
        // The reviewer learns once that its supervision is over. A replaced reviewer is nobody's supervisor.
        assert.equal(replaced(), role === "worker" ? 1 : 0)
        // The same agents do notify once somebody attaches them.
        yield* service.controller.attach("worker", "reviewer")
        yield* work(pair.worker, "7", "8")
        yield* eventually(() => notices() > 0)
        assert.equal(notices(), 1)
      })
    )
  }
  virtualTest(
    `a repeated SessionStart of the ${role} does not undo a detach`,
    Effect.gen(function* () {
      const { bound, notices, service, work } = yield* setup
      yield* service.controller.detach("worker")
      yield* register(service, roles[role])
      assert.equal(yield* bound, undefined)
      yield* work(worker, "1", "2")
      yield* redelivery
      assert.equal(notices(), 0)
      yield* service.controller.attach("worker", "reviewer")
      yield* work(worker, "3", "4")
      yield* eventually(() => notices() > 0)
      assert.equal(notices(), 1)
    })
  )
}
virtualTest(
  "a worker enrolled by setup and then by its own hooks reports one stop once",
  Effect.gen(function* () {
    const { bound, notices, report, service } = yield* setup
    yield* register(service, { ...worker, id: "hooked" })
    assert.equal(yield* bound, "reviewer")
    const hook = (event: Parameters<typeof service.event>[1]) =>
      Effect.flatMap(service.resolve("hooked"), (id) => service.event(id, event, worker.identity))
    yield* hook({ type: "start" })
    yield* report(worker, "working", "1")
    yield* hook({ type: "stop", outcome: "completed" })
    yield* report(worker, "done", "2")
    yield* eventually(() => notices() > 0)
    yield* redelivery
    assert.equal(notices(), 1)
  })
)
