import assert from "node:assert/strict"
import { test } from "node:test"
import { Effect } from "effect"
import { qualifiedAgent, verifyNativePane } from "../src/identity.js"
import { Rex } from "../src/rex.js"
import { rexFixture } from "./rex-fixture.js"
import type { RegisteredInstance } from "../src/model.js"
void test("agent qualification ignores task text and working directory arguments", () => {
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
void test("shared daemon cannot prove a client pane or a terminal", async () => {
  const fixture = rexFixture()
  const rex = await Effect.runPromise(Effect.provide(Rex, fixture.layer))
  const instance: RegisteredInstance = {
    id: "daemon",
    kind: "codex",
    address: { server: "local", sessionId: "session:test", blockId: "block:test" },
    identity: { _tag: "Native", pid: 99, start: "start", executable: "/opt/codex", tty: "tty1" }
  }
  await assert.rejects(verifyNativePane(instance, rex), /selected pane/)
  await assert.rejects(
    verifyNativePane({ ...instance, identity: { ...instance.identity, pid: 1, tty: "??" } }, rex),
    /no terminal/
  )
  await verifyNativePane({ ...instance, identity: { ...instance.identity, pid: 1 } }, rex)
})
