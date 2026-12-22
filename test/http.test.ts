import assert from "node:assert/strict"
import { once } from "node:events"
import { test } from "node:test"
import { Effect } from "effect"
import { PiConnection } from "../src/extension.js"
import type { PiController } from "../src/extension.js"
import { renewPi } from "../src/enrollment.js"
import { client, serve } from "../src/http.js"
import { makeService } from "../src/service.js"
import { rexFixture } from "./rex-fixture.js"
void test("HTTP rejects arbitrary operations and stale registration mutations", async () => {
  const fixture = rexFixture()
  const service = await Effect.runPromise(Effect.provide(makeService, fixture.layer))
  const server = serve(0, service)
  await once(server, "listening")
  const address = server.address()
  assert.ok(address !== null && typeof address !== "string")
  const send = (body: unknown) =>
    fetch(`http://127.0.0.1:${address.port}/nanny`, {
      method: "POST",
      body: JSON.stringify(body),
      headers: { "Content-Type": "application/json" }
    })
  const instance = {
    id: "source",
    kind: "pi",
    address: { server: "local", sessionId: "session:test", blockId: "block:test" },
    identity: { _tag: "Native", pid: 1, start: "start", executable: "/node", tty: "tty1" }
  }
  try {
    assert.equal((await send({ op: "rex", method: "write" })).status, 400)
    assert.equal((await send({ op: "register", instance })).status, 200)
    const old = service.controller.status("source").registration
    assert.equal((await send({ op: "register", instance })).status, 200)
    const current = service.controller.status("source").registration
    assert.notEqual(current, old)
    assert.equal((await send({ op: "detach", id: "source", registration: old })).status, 400)
    assert.equal((await send({ op: "status", id: "source", registration: current })).status, 200)
    assert.equal((await send({ op: "hook", id: "missing", event: { type: "start" } })).status, 400)
    assert.equal(fixture.requests.length, 0)
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error === undefined ? resolve() : reject(error)))
    )
  }
})
void test("late Pi cleanup uses its enrollment token and preserves the newer binding", async () => {
  const fixture = rexFixture()
  const service = await Effect.runPromise(Effect.provide(makeService, fixture.layer))
  const server = serve(0, service)
  await once(server, "listening")
  const address = server.address()
  assert.ok(address !== null && typeof address !== "string")
  const previous = process.env.NANNY_URL
  process.env.NANNY_URL = `http://127.0.0.1:${address.port}`
  const instance = {
    id: "source",
    kind: "pi" as const,
    address: { server: "local", sessionId: "session:test", blockId: "block:source" },
    identity: { _tag: "Native" as const, pid: 1, start: "start", executable: "/node", tty: "tty1" }
  }
  try {
    await service.register(instance)
    await service.register({
      ...instance,
      id: "target",
      kind: "codex",
      address: { ...instance.address, blockId: "block:target" }
    })
    const connection = new PiConnection()
    let release = () => {}
    const delayed = new Promise<void>((resolve) => {
      release = resolve
    })
    let entered = () => {}
    const started = new Promise<void>((resolve) => {
      entered = resolve
    })
    const facade = (registration: string): PiController => ({
      attach: async (target) => {
        await client({ op: "attach", id: "source", target, registration })
      },
      detach: async () => {
        await client({ op: "detach", id: "source", registration })
      },
      event: async () => {},
      status: async () => "fixture"
    })
    const old = connection.start(async (version) => {
      const enrollment = await renewPi("source", version, "test-epoch")
      entered()
      await delayed
      return facade(enrollment.registration)
    })
    await started
    assert.equal(
      await connection.start(async (version) => {
        const enrollment = await renewPi("source", version, "test-epoch")
        return facade(enrollment.registration)
      }),
      true
    )
    await connection.current?.attach("target")
    release()
    assert.equal(await old, false)
    assert.equal(service.controller.status("source").binding?.target.id, "target")
    await connection.clear()
    assert.equal(service.controller.status("source").binding, undefined)
  } finally {
    if (previous === undefined) delete process.env.NANNY_URL
    else process.env.NANNY_URL = previous
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error === undefined ? resolve() : reject(error)))
    )
  }
})
