import assert from "node:assert/strict"
import { effectTest } from "./effect-test.js"
import { Effect, Exit } from "effect"
import { qualifiedAgent, verifyNativePane } from "../src/identity.js"
import { Rex } from "../src/rex.js"
import { rexFixture } from "./rex-fixture.js"
import type { RegisteredInstance } from "../src/model.js"
void effectTest(
  "agent qualification ignores task text and working directory arguments",
  Effect.gen(function* () {
    for (const kind of ["codex", "claude"]) {
      for (const task of [
        '"fix app-server bug"',
        '"explain --remote flag"',
        "-C /tmp/app-server",
        "--remote=task-text"
      ]) {
        assert.equal(qualifiedAgent(kind, `/opt/${kind}`, `/opt/${kind} ${task}`), true)
      }
      assert.equal(qualifiedAgent(kind, "/bin/sh", `/bin/sh -c ${kind}`), false)
    }
  })
)
void effectTest(
  "shared daemon cannot prove a client pane or a terminal",
  Effect.gen(function* () {
    const fixture = rexFixture()
    const rex = yield* Effect.provide(Rex, fixture.layer)
    const instance: RegisteredInstance = {
      id: "daemon",
      kind: "codex",
      address: { server: "local", sessionId: "session:test", blockId: "block:test" },
      identity: { _tag: "Native", pid: 99, start: "start", executable: "/opt/codex", tty: "tty1" }
    }
    assert.ok(Exit.isFailure(yield* Effect.exit(verifyNativePane(instance, rex))))
    assert.ok(
      Exit.isFailure(
        yield* Effect.exit(
          verifyNativePane({ ...instance, identity: { ...instance.identity, pid: 1, tty: "??" } }, rex)
        )
      )
    )
    yield* verifyNativePane({ ...instance, identity: { ...instance.identity, pid: 1 } }, rex)
  })
)
