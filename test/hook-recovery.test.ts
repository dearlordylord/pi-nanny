import assert from "node:assert/strict"
import { ConfigProvider, Effect } from "effect"
import { effectTest } from "./effect-test.js"
import { reportHook } from "../src/enrollment.js"
import { serve } from "../src/http.js"
import type { RegisteredInstance } from "../src/model.js"
import { rexFixture } from "./rex-fixture.js"
import { reviewer } from "./thread-server.js"
const agent: RegisteredInstance = { ...reviewer, id: "agent", logicalSessionId: "session" }
const hook = (name: string) => ({ hook_event_name: name, session_id: "session", transcript_path: "/t" })
const restarted = Effect.gen(function* () {
  const service = yield* rexFixture().service
  const address = (yield* serve(0, service)).address()
  assert.ok(address !== null && typeof address !== "string")
  const provider = ConfigProvider.fromUnknown({ NANNY_URL: `http://127.0.0.1:${address.port}` })
  const report = (name: string) =>
    reportHook(agent, hook(name)).pipe(Effect.provideService(ConfigProvider.ConfigProvider, provider))
  return { service, report }
})
for (const name of ["UserPromptSubmit", "Stop", "StopFailure"])
  effectTest(
    `${name} registers an agent that a restarted controller does not know, without a pair`,
    Effect.gen(function* () {
      const { report, service } = yield* restarted
      yield* report(name)
      const first = yield* service.controller.status("agent")
      assert.equal(first.binding, undefined)
      assert.equal(first.attribution?.sessionId, "session")
      yield* report(name)
      assert.equal((yield* service.controller.status("agent")).registration, first.registration)
    })
  )
effectTest(
  "a hook of an earlier process neither registers nor takes over a known ID",
  Effect.gen(function* () {
    const { report, service } = yield* restarted
    yield* service.register({ ...agent, identity: { ...agent.identity, start: "later" } })
    const { registration } = yield* service.controller.status("agent")
    const refused = yield* Effect.flip(report("Stop"))
    assert.match(refused.message, /Stale runtime hook origin/u)
    assert.equal((yield* service.controller.status("agent")).registration, registration)
    assert.match((yield* Effect.flip(report("Other"))).message, /Unsupported runtime hook/u)
  })
)
