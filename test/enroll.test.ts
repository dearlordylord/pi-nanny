import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { Effect } from "effect"
import { CodexDaemon, CodexDaemonLive } from "../src/codex-daemon.js"
import { serve } from "../src/http.js"
import { makeService } from "../src/service.js"
import { serveDaemon, statusChanged, threadId } from "./codex-server.js"
import { effectTest } from "./effect-test.js"
import { rexFixture } from "./rex-fixture.js"

function nanny(env: NodeJS.ProcessEnv, ...args: readonly string[]) {
  return Effect.callback<{ readonly failed: boolean; readonly output: string }>((resume) => {
    const child = execFile(
      process.execPath,
      ["--import", "tsx", "src/cli.ts", ...args],
      { env, timeout: 30000 },
      (error, stdout, stderr) => resume(Effect.succeed({ failed: error !== null, output: stdout + stderr }))
    )
    return Effect.sync(() => {
      child.kill()
    })
  })
}

effectTest(
  "nanny enroll takes the thread ID from the worker's environment and nanny remove disconnects it",
  Effect.gen(function* () {
    const daemon = yield* serveDaemon()
    daemon.worker.active = true
    const codex = yield* CodexDaemon.pipe(Effect.provide(CodexDaemonLive))
    const rex = rexFixture({ codex })
    rex.statuses.set("block:supervisor", [{ state: "idle", updated_at: "0", app: "claude-code", owner: { pid: 1 } }])
    const service = yield* Effect.provide(makeService, rex.layer)
    yield* service.register({
      id: "supervisor",
      kind: "claude",
      address: { server: "local", sessionId: "session:test", blockId: "block:supervisor" },
      identity: { _tag: "Native", pid: 1, start: "start", executable: "/claude", tty: "tty1" }
    })
    const address = (yield* serve(0, service)).address()
    assert.ok(address !== null && typeof address !== "string")
    const outside: NodeJS.ProcessEnv = { ...process.env, NANNY_URL: `http://127.0.0.1:${address.port}` }
    delete outside.CODEX_THREAD_ID
    const inside = { ...outside, CODEX_THREAD_ID: threadId }
    const file = join(dirname(daemon.thread.daemon.socketPath), "worker.json")
    writeFileSync(file, JSON.stringify({ ...daemon.thread, threadId: "01a2a3b9-0000-7273-8aeb-000000000009" }))

    const refused = yield* nanny(outside, "enroll", file)
    assert.equal(refused.failed, true)
    assert.match(refused.output, /CODEX_THREAD_ID is not set/u)
    assert.equal(daemon.clients.size, 0)

    assert.equal((yield* nanny(inside, "enroll", file)).failed, false)
    assert.deepEqual((yield* service.controller.status("worker")).instance, daemon.thread)
    yield* service.controller.attach("worker", "supervisor")
    daemon.worker.active = false
    daemon.say(statusChanged(threadId))
    yield* Effect.sleep("50 millis")
    assert.deepEqual(
      rex.requests.flatMap(({ operation }) => (operation.type === "paste" ? [operation.data] : [])),
      [
        "\u001b[200~[nanny worker] Source stopped (completed); task success is not implied. Read: nanny capture worker\u001b[201~"
      ]
    )
    assert.match(yield* service.capture("worker"), /: idle\nturn t1: completed\n/u)

    assert.equal((yield* nanny(outside, "remove", "worker")).failed, false)
    yield* Effect.sleep("50 millis")
    assert.equal(daemon.clients.size, 0)
    assert.match((yield* nanny(outside, "remove", "worker")).output, /Unknown registration/u)
  })
)
