import { printProcess, processExists, processGone, writeMarker } from "../src/container-helper.js"
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mock } from "node:test"
import { effectTest } from "./effect-test.js"
import { Effect, Exit } from "effect"
import { qualifiedAgent, verifyNativePane } from "../src/identity.js"
import { Rex } from "../src/rex.js"
import { rexFixture } from "./rex-fixture.js"
import type { RegisteredInstance } from "../src/model.js"
effectTest(
  "Pi process title tolerates Linux cmdline padding without accepting another executable",
  Effect.sync(function () {
    assert.equal(qualifiedAgent("pi", "/usr/local/bin/node", "pi    "), true)
    assert.equal(qualifiedAgent("pi", "/bin/sh", "pi    "), false)
    assert.equal(qualifiedAgent("pi", "/usr/local/bin/node", "pi-other    "), false)
  })
)
effectTest(
  "agent qualification ignores task text and working directory arguments",
  Effect.sync(function () {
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
effectTest(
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
effectTest(
  "container helper rejects arbitrary terminal input and invalid process paths",
  Effect.gen(function* () {
    for (const [tty, nonce] of [
      ["/tmp/terminal", "a".repeat(44)],
      ["/tmp/terminal", undefined],
      ["/dev/pts/1", "hello"]
    ] as const)
      assert.ok(Exit.isFailure(yield* Effect.exit(writeMarker(tty, nonce))))
  })
)
effectTest(
  "a process exists even when this user may not signal it",
  Effect.gen(function* () {
    assert.equal(yield* processExists(process.pid), true)
    assert.equal(yield* processExists(1), true)
    assert.equal(yield* processExists(spawnSync("true").pid), false)
  })
)
effectTest(
  "the container helper reports an absent process as an answer and an unreadable one as a failure",
  Effect.gen(function* () {
    const absent = spawnSync("true").pid
    const write = mock.method(process.stdout, "write", () => true)
    yield* Effect.addFinalizer(() => Effect.sync(() => write.mock.restore()))
    yield* printProcess(absent)
    const printed = write.mock.calls.map((call) => String(call.arguments[0]))
    const present = yield* Effect.exit(processGone(process.pid))
    write.mock.restore()
    assert.deepEqual(printed, ['{"protocol":1,"alive":false}'])
    assert.equal(yield* processGone(absent), true)
    // Only Linux has the files that tell a running process from a zombie.
    if (process.platform === "linux") assert.deepEqual(present, Exit.succeed(false))
    else assert.ok(Exit.isFailure(present))
  })
)
