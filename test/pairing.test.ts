import assert from "node:assert/strict"
import { Effect, Result } from "effect"
import { virtualTest } from "./effect-test.js"
import { enroll, register } from "../src/pairing.js"
import { rexFixture } from "./rex-fixture.js"
import type { RegisteredInstance } from "../src/model.js"
const worker: RegisteredInstance = {
  id: "worker",
  kind: "codex",
  logicalSessionId: "conversation",
  address: { server: "local", sessionId: "old", blockId: "worker-block" },
  identity: { _tag: "Native", pid: 1, start: "start", executable: "codex", tty: "tty" }
}
const reviewer: RegisteredInstance = {
  ...worker,
  id: "reviewer",
  kind: "claude",
  logicalSessionId: "review",
  address: { ...worker.address, blockId: "reviewer-block" }
}
virtualTest(
  "repeat enrollment preserves binding and registration",
  Effect.gen(function* () {
    const fixture = rexFixture()
    const service = yield* fixture.service
    yield* enroll(service, worker)
    yield* enroll(service, reviewer)
    yield* service.controller.attach(worker.id, reviewer.id)
    const before = yield* service.controller.status(worker.id)
    assert.equal((yield* enroll(service, worker)).reused, true)
    assert.deepEqual(yield* service.controller.status(worker.id), before)
    assert.equal(fixture.watchers.length, 2)
  })
)
virtualTest(
  "discovery keeps the registration and binding that runtime hooks created",
  Effect.gen(function* () {
    const fixture = rexFixture()
    const service = yield* fixture.service
    yield* service.register({ ...worker, id: "hooked" })
    yield* service.register(reviewer)
    yield* service.controller.attach("hooked", reviewer.id)
    const { logicalSessionId: _session, ...discovered } = worker
    assert.deepEqual(yield* enroll(service, { ...discovered, id: "host-codex-1", stopSource: "terminal" as const }), {
      id: "hooked",
      reused: true
    })
    assert.equal((yield* service.controller.status("hooked")).binding?.target.id, reviewer.id)
    assert.ok(
      Result.isFailure(yield* Effect.result(enroll(service, { ...worker, logicalSessionId: "another conversation" })))
    )
  })
)
virtualTest(
  "reconciliation exposes an early stop without notifying a busy reviewer",
  Effect.gen(function* () {
    const fixture = rexFixture()
    fixture.statuses.set(worker.address.blockId, [
      { state: "done", owner: { pid: 1 }, app: "codex", updated_at: "2026-12-23T12:00:00Z" }
    ])
    const service = yield* fixture.service
    yield* enroll(service, worker)
    yield* enroll(service, reviewer)
    yield* service.controller.attach(worker.id, reviewer.id)
    const result = yield* service.reconcile(worker.id)
    assert.equal(result.phase, "review-required")
    assert.equal(
      fixture.requests.some((request) => request.operation.type === "paste"),
      false
    )
  })
)
for (const who of ["worker", "reviewer"]) {
  virtualTest(
    `a hook that registers the enrolled ${who} again keeps the pair`,
    Effect.gen(function* () {
      const fixture = rexFixture()
      const service = yield* fixture.service
      yield* enroll(service, { ...worker, stopSource: "terminal" })
      yield* enroll(service, reviewer)
      yield* service.controller.attach(worker.id, reviewer.id)
      yield* register(service, { ...(who === "worker" ? worker : reviewer), id: "hooked" })
      assert.deepEqual([...(yield* service.registrations)].sort(), ["reviewer", "worker"])
      assert.equal((yield* service.controller.status("worker")).binding?.target.id, "reviewer")
      assert.equal(yield* service.resolve("hooked"), who)
      yield* register(service, { ...worker, id: "hooked", logicalSessionId: "a new conversation" })
      assert.equal(yield* service.resolve("hooked"), "hooked")
    })
  )
}
