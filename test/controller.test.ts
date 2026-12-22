import assert from "node:assert/strict"
import test from "node:test"
import { Controller } from "../src/controller.js"
import type { ControllerPort } from "../src/controller.js"
import type { RegisteredInstance } from "../src/model.js"
function instance(id: string, kind: RegisteredInstance["kind"] = "codex"): RegisteredInstance {
  return {
    id,
    kind,
    address: { server: "local", sessionId: "session:test", blockId: `block:${id}` },
    identity: { _tag: "Native", pid: 1, start: "start", executable: "codex", tty: "ttys1" }
  }
}
function setup(ready: ControllerPort["ready"] = async () => {}) {
  const writes: string[] = []
  const controller = new Controller({
    verify: async () => {},
    ready,
    paste: async (_instance, text) => {
      writes.push(text)
    },
    enter: async () => {
      writes.push("enter")
    }
  })
  controller.register(instance("source"))
  controller.register(instance("target", "claude"))
  controller.attach("source", "target")
  return { controller, writes }
}
void test("stop alone cannot deliver, fresh confirmation consumes once", async () => {
  const { controller, writes } = setup()
  controller.event("source", { type: "stop", outcome: "completed" })
  assert.equal(writes.length, 0)
  await controller.confirm("source", "codex", "completed")
  await controller.confirm("source", "codex", "completed")
  assert.equal(writes.length, 2)
})
void test("every start invalidates regardless of external prompt IDs", async () => {
  const { controller, writes } = setup()
  controller.event("source", { type: "stop", outcome: "completed" })
  controller.event("source", { type: "start" })
  await controller.confirm("source", "codex", "completed")
  assert.deepEqual(writes, [])
})
for (const change of ["detach", "resume", "replace"] as const) {
  void test(`${change} during readiness discards late completion`, async () => {
    let release = () => {}
    const waiting = new Promise<void>((resolve) => {
      release = resolve
    })
    let entered = () => {}
    const atReady = new Promise<void>((resolve) => {
      entered = resolve
    })
    const { controller, writes } = setup(() => {
      entered()
      return waiting
    })
    controller.event("source", { type: "stop", outcome: "completed" })
    const delivery = controller.confirm("source", "codex", "completed")
    await atReady
    if (change === "detach") controller.detach("source")
    else if (change === "resume") controller.event("source", { type: "working" })
    else controller.register(instance("target", "claude"))
    release()
    await delivery
    assert.deepEqual(writes, [])
  })
}
void test("self and cycles reject before changing current binding", () => {
  const { controller } = setup()
  assert.throws(() => controller.attach("source", "source"))
  assert.throws(() => controller.attach("target", "source"))
  assert.equal(controller.status("source").binding?.target.id, "target")
})
void test("restart has no registration, binding, or replay", () => {
  const { controller } = setup()
  assert.throws(() =>
    new Controller({
      verify: async () => {},
      ready: async () => {},
      paste: async () => {},
      enter: async () => {}
    }).status("source")
  )
  assert.equal(controller.status("source").result._tag, "Attached")
})
void test("two sources cannot occupy one target", async () => {
  let release = () => {}
  const waiting = new Promise<void>((resolve) => {
    release = resolve
  })
  const { controller, writes } = setup(() => waiting)
  controller.register(instance("second"))
  controller.attach("second", "target")
  controller.event("source", { type: "stop", outcome: "completed" })
  const delivery = controller.confirm("source", "codex", "completed")
  controller.event("second", { type: "stop", outcome: "completed" })
  await controller.confirm("second", "codex", "completed")
  assert.equal(controller.status("second").result._tag, "Failed")
  release()
  await delivery
  assert.equal(writes.length, 2)
})
for (const stage of ["paste", "enter"] as const) {
  for (const change of ["resume", "detach"] as const) {
    void test(`${change} during ${stage} retains Unknown attempt without replay`, async () => {
      let entered = () => {}
      let reject = () => {}
      const atWrite = new Promise<void>((resolve) => {
        entered = resolve
      })
      const writing = new Promise<void>((_resolve, fail) => {
        reject = () => fail(new Error("lost receipt"))
      })
      let pastes = 0
      const controller = new Controller({
        verify: async () => {},
        ready: async () => {},
        paste: async () => {
          pastes += 1
          if (stage === "paste") {
            entered()
            await writing
          }
        },
        enter: async () => {
          if (stage === "enter") {
            entered()
            await writing
          }
        }
      })
      controller.register(instance("source"))
      controller.register(instance("target", "claude"))
      controller.attach("source", "target")
      controller.event("source", { type: "stop", outcome: "completed" })
      const delivery = controller.confirm("source", "codex", "completed")
      await atWrite
      if (change === "resume") controller.event("source", { type: "start" })
      else controller.detach("source")
      reject()
      await delivery
      assert.equal(controller.status("source").lastAttempt?.result._tag, "Unknown")
      await controller.confirm("source", "codex", "completed")
      assert.equal(pastes, 1)
    })
  }
}
void test("busy receiver refuses before paste", async () => {
  const { controller, writes } = setup(async () => {
    throw new Error("busy or draft")
  })
  controller.event("source", { type: "stop", outcome: "completed" })
  await controller.confirm("source", "codex", "completed")
  assert.equal(controller.status("source").result._tag, "Failed")
  assert.deepEqual(writes, [])
})
