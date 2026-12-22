import assert from "node:assert/strict"
import { test } from "node:test"
import { Effect } from "effect"
import { makeService } from "../src/service.js"
import type { RegisteredInstance } from "../src/model.js"
import { rexFixture } from "./rex-fixture.js"
const instance: RegisteredInstance = {
  id: "source",
  kind: "codex",
  address: { server: "local", sessionId: "session:test", blockId: "block:source" },
  identity: { _tag: "Native", pid: 1, start: "start", executable: "/codex", tty: "tty1" }
}
async function setup() {
  const fixture = rexFixture()
  const service = await Effect.runPromise(Effect.provide(makeService, fixture.layer))
  const report = async (state: string, updated_at: string) => {
    const record = { state, updated_at, app: "codex", owner: { pid: 1 } }
    fixture.statuses.set("block:source", [record])
    fixture.watchers[0]?.receive({
      payload: {
        event: {
          type: "block_event",
          payload: { block_id: "block:source", name: "program_status_changed", payload: { id: "", record } }
        }
      }
    })
    await new Promise<void>((resolve) => setImmediate(resolve))
  }
  fixture.statuses.set("block:target", [{ state: "idle", updated_at: "0", app: "claude-code", owner: { pid: 1 } }])
  return { ...fixture, service, report }
}
void test("old watcher exit cannot remove a replacement registration", async () => {
  const { service, watchers } = await setup()
  await service.register(instance)
  const before = service.controller.status("source").registration
  await service.register(instance)
  assert.equal(watchers.length, 2)
  watchers[0]?.lost()
  assert.notEqual(service.controller.status("source").registration, before)
  service.close()
})
void test("runtime origin and same-id live-pane collision reject", async () => {
  const { service } = await setup()
  await service.register({ ...instance, logicalSessionId: "current-session" })
  await assert.rejects(
    service.event("source", { type: "start", attribution: { sessionId: "old-session", transcriptPath: "/old" } }),
    /logical session/
  )
  await assert.rejects(service.event("source", { type: "start" }, { ...instance.identity, start: "old" }), /Stale/)
  await assert.rejects(
    service.register({ ...instance, address: { ...instance.address, blockId: "block:other" } }),
    /live pane/
  )
  service.close()
})
for (const terminal of ["idle", "error", "done"] as const) {
  void test(`fresh ${terminal} after working preserves stop outcome`, async () => {
    const { report, requests, service } = await setup()
    await service.register(instance)
    await service.register({
      ...instance,
      id: "target",
      kind: "claude",
      address: { ...instance.address, blockId: "block:target" }
    })
    service.controller.attach("source", "target")
    await report("idle", "2026-12-22T00:00:00Z")
    assert.equal(requests.filter((row) => row.operation.type === "paste").length, 0)
    await report("working", "2026-12-22T00:00:01Z")
    if (terminal === "done") await service.event("source", { type: "stop", outcome: "completed" })
    await report(terminal, "2026-12-22T00:00:02Z")
    const pasted = requests.filter((row) => row.operation.type === "paste")
    assert.equal(pasted.length, 1)
    assert.equal(service.controller.status("source").result._tag, "HandedOff")
    service.close()
  })
}
void test("continued work and queued input invalidate candidates without relying on IDs", async () => {
  const { report, requests, service } = await setup()
  await service.register(instance)
  await service.register({
    ...instance,
    id: "target",
    kind: "claude",
    address: { ...instance.address, blockId: "block:target" }
  })
  service.controller.attach("source", "target")
  await report("working", "1")
  await service.event("source", { type: "stop", outcome: "completed" })
  await service.event("source", { type: "start" })
  await report("done", "2")
  assert.equal(
    requests.some((row) => row.operation.type === "paste"),
    false
  )
  await service.event("source", { type: "stop", outcome: "completed" })
  await report("done", "2")
  assert.equal(
    requests.some((row) => row.operation.type === "paste"),
    false
  )
  await report("done", "3")
  assert.equal(requests.filter((row) => row.operation.type === "paste").length, 1)
  service.close()
})
void test("test Layer injects draft refusal and ambiguous Enter without replay", async () => {
  const { captures, failures, report, requests, service } = await setup()
  await service.register(instance)
  await service.register({
    ...instance,
    id: "target",
    kind: "claude",
    address: { ...instance.address, blockId: "block:target" }
  })
  service.controller.attach("source", "target")
  captures.set("block:target", "❯ human draft\n────")
  await report("working", "1")
  await service.event("source", { type: "stop", outcome: "completed" })
  await report("done", "2")
  assert.equal(service.controller.status("source").result._tag, "Failed")
  assert.equal(
    requests.some((row) => row.operation.type === "paste"),
    false
  )
  captures.delete("block:target")
  failures.set("enter", "lost receipt")
  await report("working", "3")
  await service.event("source", { type: "stop", outcome: "completed" })
  await report("done", "4")
  assert.equal(service.controller.status("source").lastAttempt?.result._tag, "Unknown")
  await report("done", "4")
  assert.equal(requests.filter((row) => row.operation.type === "paste").length, 1)
  service.close()
})

void test("routing aliases replace one physical pane and close its old watch", async () => {
  const { service, watchers } = await setup()
  await service.register(instance)
  await service.register({
    ...instance,
    id: "alias",
    address: { ...instance.address, server: "localhost", sessionId: "another-route" }
  })
  assert.equal(watchers[0]?.closed, true)
  assert.equal(watchers[1]?.closed, false)
  assert.throws(() => service.controller.status("source"), /Unknown registration/)
  assert.throws(() => service.controller.attach("alias", "alias"), /self/i)
  watchers[0]?.lost()
  assert.equal(service.controller.status("alias").instance.id, "alias")
  service.close()
  assert.equal(watchers[1]?.closed, true)
})
void test("target alias replacement releases bindings to the old pane owner", async () => {
  const { service, watchers } = await setup()
  await service.register(instance)
  const target = { ...instance, id: "target", address: { ...instance.address, blockId: "block:target" } }
  await service.register(target)
  service.controller.attach("source", "target")
  await service.register({ ...target, id: "alias", address: { ...target.address, server: "localhost" } })
  assert.equal(watchers[1]?.closed, true)
  assert.equal(service.controller.status("source").binding, undefined)
  assert.throws(() => service.controller.status("target"), /Unknown registration/)
  service.controller.attach("source", "alias")
  assert.equal(service.controller.status("source").binding?.target.id, "alias")
  service.close()
})
