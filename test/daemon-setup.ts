import assert from "node:assert/strict"
import { Cause, Effect } from "effect"
import { TestClock } from "effect/testing"
import type { CodexDaemon } from "../src/codex-daemon.js"
import type { DaemonThread, TerminalInstance } from "../src/model.js"
import { makeService } from "../src/service.js"
import { daemonFixture } from "./daemon-fixture.js"
import { effectTest } from "./effect-test.js"
import { rexFixture } from "./rex-fixture.js"

export const worker: DaemonThread = {
  id: "worker",
  kind: "codex",
  daemon: { socketPath: "/fixture/daemon.sock" },
  threadId: "01a2a3b9-0000-7273-8aeb-000000000001"
}
export const other: DaemonThread = { ...worker, id: "other", threadId: "01a2a3b9-0000-7273-8aeb-000000000002" }
export const supervisor: TerminalInstance = {
  id: "supervisor",
  kind: "claude",
  address: { server: "local", sessionId: "session:test", blockId: "block:supervisor" },
  identity: { _tag: "Native", pid: 1, start: "start", executable: "/claude", tty: "tty1" }
}
const settlingTurns = 5
export const pass = (milliseconds: number, step = 50) =>
  Effect.gen(function* () {
    for (let elapsed = 0; elapsed <= milliseconds; elapsed += step) {
      for (let turns = 0; turns < settlingTurns; turns += 1)
        yield* Effect.callback<void>((resume) => {
          setImmediate(() => resume(Effect.void))
        })
      if (elapsed < milliseconds) yield* TestClock.adjust(step)
    }
  })
export const settle = pass(0)

export function setup(
  hooks: {
    readonly verify?: (instance: TerminalInstance) => Effect.Effect<void>
    readonly codex?: CodexDaemon["Service"]
  } = {}
) {
  return Effect.gen(function* () {
    const daemon = daemonFixture()
    const rex = rexFixture({ codex: daemon.codex, ...hooks })
    rex.statuses.set("block:supervisor", [{ state: "idle", updated_at: "0", app: "claude-code", owner: { pid: 1 } }])
    const service = yield* Effect.provide(makeService, rex.layer)
    const notifications = () =>
      rex.requests.flatMap(({ operation }) =>
        operation.type === "paste" ? [/\[nanny (.*?)\] Source stopped \((.*?)\)/u.exec(operation.data)?.slice(1)] : []
      )
    const enters = () => rex.requests.filter(({ operation }) => operation.type === "enter").length
    yield* service.register(supervisor)
    const supervise = (thread: DaemonThread) =>
      Effect.andThen(service.register(thread), service.controller.attach(thread.id, "supervisor"))
    return { daemon, rex, service, notifications, enters, supervise }
  })
}
export const daemonTest = (name: string, effect: Parameters<typeof effectTest>[1]) =>
  effectTest(name, Effect.provide(effect, TestClock.layer()))
export function assertFailure(effect: Effect.Effect<unknown, unknown>, pattern: RegExp) {
  return Effect.gen(function* () {
    const result = yield* Effect.exit(effect)
    assert.ok(result._tag === "Failure")
    assert.match(Cause.pretty(result.cause), pattern)
  })
}
