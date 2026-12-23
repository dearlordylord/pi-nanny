import assert from "node:assert/strict"
import { request as httpRequest } from "node:http"
import type { IncomingMessage } from "node:http"
import { Deferred, Effect, Fiber } from "effect"
import { makePiConnection } from "../src/extension.js"
import type { PiController } from "../src/extension.js"
import { renewPi } from "../src/enrollment.js"
import { client, HttpError, serve } from "../src/http.js"
import type { RegisteredInstance } from "../src/model.js"
import { IdentityError } from "../src/identity.js"
import { rexFixture } from "./rex-fixture.js"
import { effectTest } from "./effect-test.js"
const instance: RegisteredInstance = {
  id: "source",
  kind: "pi",
  address: { server: "local", sessionId: "session:test", blockId: "block:source" },
  identity: { _tag: "Native", pid: 1, start: "start", executable: "/node", tty: "tty1" }
}
effectTest(
  "disconnect during a partial body leaves the server available",
  Effect.gen(function* () {
    const fixture = rexFixture()
    const service = yield* fixture.service
    const server = yield* serve(0, service)
    const address = server.address()
    assert.ok(address !== null && typeof address !== "string")
    yield* Effect.callback<void, HttpError>((resume) => {
      const outgoing = httpRequest(`http://127.0.0.1:${address.port}/nanny`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "Transfer-Encoding": "chunked" }
      })
      const request = (message: IncomingMessage) => {
        message.once("data", () => outgoing.destroy())
        message.once("close", () => setImmediate(() => resume(Effect.void)))
      }
      server.prependOnceListener("request", request)
      outgoing.on("error", () => {})
      outgoing.setTimeout(1000, () => resume(Effect.fail(new HttpError({ message: "Partial request test timed out" }))))
      outgoing.write('{"op":')
      return Effect.sync(() => {
        server.off("request", request)
        outgoing.destroy()
      })
    })
    assert.equal(yield* send(`http://127.0.0.1:${address.port}`, { op: "register", instance }), 200)
  })
)
function send(endpoint: string, body: unknown) {
  return Effect.callback<number, Error>((resume) => {
    const request = httpRequest(
      new URL("/nanny", endpoint),
      { method: "POST", headers: { "Content-Type": "application/json" } },
      (response) => {
        response.resume()
        response.once("end", () => resume(Effect.succeed(response.statusCode ?? 0)))
      }
    )
    request.once("error", (error) => resume(Effect.fail(error)))
    request.end(JSON.stringify(body))
    return Effect.sync(() => request.destroy())
  })
}
effectTest(
  "an unexpected controller defect returns a response instead of timing out",
  Effect.gen(function* () {
    const fixture = rexFixture()
    const service = yield* fixture.service
    const server = yield* serve(0, { ...service, register: () => Effect.die("fixture controller defect") })
    const address = server.address()
    assert.ok(address !== null && typeof address !== "string")
    const status = yield* send(`http://127.0.0.1:${address.port}`, { op: "register", instance }).pipe(
      Effect.timeout("1 second")
    )
    assert.equal(status, 500)
  })
)
effectTest(
  "HTTP rejects arbitrary operations and stale registration mutations",
  Effect.gen(function* () {
    const fixture = rexFixture()
    const service = yield* fixture.service
    const server = yield* serve(0, service)
    const address = server.address()
    assert.ok(address !== null && typeof address !== "string")
    const endpoint = `http://127.0.0.1:${address.port}`
    assert.equal(yield* send(endpoint, { op: "rex", method: "write" }), 400)
    assert.equal(yield* send(endpoint, { op: "register", instance }), 200)
    const old = (yield* service.controller.status("source")).registration
    assert.equal(yield* send(endpoint, { op: "register", instance }), 200)
    const current = (yield* service.controller.status("source")).registration
    assert.notEqual(current, old)
    assert.equal(yield* send(endpoint, { op: "detach", id: "source", registration: old }), 400)
    assert.equal(yield* send(endpoint, { op: "status", id: "source", registration: current }), 200)
    assert.equal(yield* send(endpoint, { op: "hook", id: "missing", event: { type: "start" } }), 400)
    assert.equal(fixture.requests.length, 0)
  })
)
effectTest(
  "late Pi cleanup uses its enrollment token and preserves the newer binding",
  Effect.gen(function* () {
    const fixture = rexFixture()
    const service = yield* fixture.service
    const server = yield* serve(0, service)
    const address = server.address()
    assert.ok(address !== null && typeof address !== "string")
    const endpoint = `http://127.0.0.1:${address.port}`
    yield* Effect.acquireRelease(
      Effect.sync(() => {
        const previous = process.env.NANNY_URL
        process.env.NANNY_URL = endpoint
        return previous
      }),
      (previous) =>
        Effect.sync(() => {
          if (previous === undefined) delete process.env.NANNY_URL
          else process.env.NANNY_URL = previous
        })
    )
    yield* service.register(instance)
    yield* service.register({
      ...instance,
      id: "target",
      kind: "codex",
      address: { ...instance.address, blockId: "block:target" }
    })
    const connection = yield* makePiConnection()
    const delayed = yield* Deferred.make<void>()
    const started = yield* Deferred.make<void>()
    const facade = (registration: string): PiController => ({
      attach: (target) => client({ op: "attach", id: "source", target, registration }, endpoint).pipe(Effect.asVoid),
      detach: () => client({ op: "detach", id: "source", registration }, endpoint).pipe(Effect.asVoid),
      event: () => Effect.void,
      status: () => Effect.succeed("fixture")
    })
    const old = yield* Effect.forkScoped(
      connection.start((version) =>
        Effect.gen(function* () {
          const enrollment = yield* renewPi("source", version, "test-epoch")
          yield* Deferred.succeed(started, undefined)
          yield* Deferred.await(delayed)
          return facade(enrollment.registration)
        })
      )
    )
    yield* Deferred.await(started)
    assert.equal(
      yield* connection.start((version) =>
        renewPi("source", version, "test-epoch").pipe(Effect.map((enrollment) => facade(enrollment.registration)))
      ),
      true
    )
    const owner = yield* connection.current
    assert.ok(owner !== undefined)
    yield* owner.attach("target")
    yield* Deferred.succeed(delayed, undefined)
    assert.equal(yield* Fiber.join(old), false)
    assert.equal((yield* service.controller.status("source")).binding?.target.id, "target")
    yield* connection.clear()
    assert.equal((yield* service.controller.status("source")).binding, undefined)
  })
)
effectTest(
  "doctor is read-only and identifies each controller lifetime",
  Effect.gen(function* () {
    const fixture = rexFixture()
    const service = yield* fixture.service
    const first = yield* serve(0, service)
    const second = yield* serve(0, service)
    const query = (server: typeof first) => {
      const address = server.address()
      assert.ok(address !== null && typeof address !== "string")
      return client({ op: "doctor" }, `http://127.0.0.1:${address.port}`)
    }
    const one = yield* query(first)
    assert.equal(one, yield* query(first))
    assert.notEqual(one, yield* query(second))
    assert.match(one, /"service":"robonanny","protocol":1/)
  })
)
effectTest(
  "a registration left by an earlier process is not mistaken for a fresh one",
  Effect.gen(function* () {
    const control = { gone: false }
    const fixture = rexFixture({
      verify: ({ identity }) =>
        control.gone && identity.start === "start"
          ? Effect.fail(new IdentityError({ cause: "process exited" }))
          : Effect.void
    })
    const service = yield* fixture.service
    const server = yield* serve(0, service)
    const address = server.address()
    assert.ok(address !== null && typeof address !== "string")
    const endpoint = `http://127.0.0.1:${address.port}`
    const reviewer = { ...instance, id: "reviewer", kind: "claude" as const }
    yield* service.register(instance)
    yield* service.register({ ...reviewer, address: { ...reviewer.address, blockId: "block:reviewer" } })
    const read = client({ op: "status", id: "source" }, endpoint)
    assert.match(yield* read, /"identity":"verified"/u)
    control.gone = true
    assert.match(yield* read, /"identity":"unverified: .*process exited/u)
    assert.equal(yield* send(endpoint, { op: "attach", id: "source", target: "reviewer" }), 400)
    assert.equal((yield* service.controller.status("source")).binding, undefined)
  })
)
