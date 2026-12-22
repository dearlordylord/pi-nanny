import assert from "node:assert/strict"
import { once } from "node:events"
import { test } from "node:test"
import { Effect } from "effect"
import { serve } from "../src/http.js"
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
