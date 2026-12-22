import { Effect } from "effect"
import assert from "node:assert/strict"
import { effectTest } from "./effect-test.js"
import { normalizeEvent, rootRecord } from "../src/runtime.js"
import { sameOrigin, waitingOutcome } from "../src/service.js"
import type { RegisteredInstance } from "../src/model.js"
const native: RegisteredInstance = {
  id: "source",
  kind: "claude",
  address: { server: "local", sessionId: "session:test", blockId: "block:test" },
  identity: { _tag: "Native", pid: 42, start: "start", executable: "/claude", tty: "tty1" }
}
const record = { state: "done", app: "claude-code", updated_at: "2026-12-22T00:00:00Z", owner: { pid: 42 } }
function event(name: string, payload: unknown) {
  return { payload: { event: { type: "block_event", payload: { block_id: "block:test", name, payload } } } }
}
void effectTest(
  "native statuses require root, agent app and registered owner",
  Effect.gen(function* () {
    assert.ok(rootRecord(native, record))
    assert.equal(rootRecord(native, { ...record, app: "codex" }), false)
    assert.equal(rootRecord(native, { ...record, owner: { pid: 99 } }), false)
    assert.equal(rootRecord(native, { ...record, id: "nanny-attest" }), false)
  })
)
void effectTest(
  "Docker root owner is distinct from inner process identity",
  Effect.gen(function* () {
    const docker: RegisteredInstance = {
      ...native,
      identity: {
        _tag: "Docker",
        pid: 100,
        ownerPid: 42,
        start: "ticks",
        executable: "/claude",
        tty: "/dev/pts/1",
        containerId: "a".repeat(64)
      }
    }
    assert.ok(rootRecord(docker, record))
    assert.equal(rootRecord(docker, { ...record, owner: { pid: 100 } }), false)
    assert.equal(rootRecord(docker, { ...record, app: "nanny" }), false)
  })
)
void effectTest(
  "attestation child reports/removals cannot invalidate or settle root",
  Effect.gen(function* () {
    assert.equal(yield* normalizeEvent(event("program_status_removed", { ids: ["nanny-attest"] }), native), undefined)
    assert.deepEqual(yield* normalizeEvent(event("program_status_removed", { ids: [""] }), native), {
      type: "invalidate"
    })
    assert.equal(
      yield* normalizeEvent(event("program_status_changed", { id: "nanny-attest", record }), native),
      undefined
    )
    assert.equal(
      yield* normalizeEvent(event("program_status_changed", { id: "", record: { ...record, app: "codex" } }), native),
      undefined
    )
  })
)
void effectTest(
  "working always invalidates and final status preserves outcomes",
  Effect.gen(function* () {
    assert.deepEqual(
      yield* normalizeEvent(
        event("program_status_changed", { id: "", record: { ...record, state: "working" } }),
        native
      ),
      { type: "invalidate" }
    )
    assert.equal(waitingOutcome("idle", false, undefined), undefined)
    assert.equal(waitingOutcome("done", true, undefined), undefined)
    assert.equal(waitingOutcome("done", true, "completed"), "completed")
    assert.equal(waitingOutcome("idle", true, undefined), "unknown")
    assert.equal(waitingOutcome("error", true, undefined), "failed")
  })
)
void effectTest(
  "late hook origin cannot mutate replacement runtime",
  Effect.gen(function* () {
    assert.ok(sameOrigin(native.identity, native.identity))
    assert.equal(sameOrigin(native.identity, { ...native.identity, start: "new-start" }), false)
    assert.equal(sameOrigin(native.identity, { ...native.identity, pid: 99 }), false)
  })
)
