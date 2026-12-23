import { Cause, Console, Effect, Fiber } from "effect"
import { parseArgs } from "node:util"
import { expectEqual } from "./codex-daemon/check.js"
import { makeDaemon } from "./codex-daemon/daemon.js"
import { makeFixture } from "./codex-daemon/fixture.js"
import type { Step } from "./codex-daemon/fixture.js"
import { makeHost, pids, run } from "./codex-daemon/host.js"
import type { Host } from "./codex-daemon/host.js"
import { installCli, makeNanny } from "./codex-daemon/nanny.js"
import { connectOwner } from "./codex-daemon/owner.js"

const ownerName = "codex-tui"
const restricted = { approvalPolicy: "on-request", sandboxPolicy: { type: "readOnly" } }
const shell = (cmd: string, options: object = {}): Step => ({
  _tag: "Call",
  name: "exec_command",
  arguments: { cmd, ...options },
  text: "command finished"
})
const askUser: Step = {
  _tag: "Call",
  name: "request_user_input",
  arguments: {
    questions: [
      {
        id: "pick",
        header: "Pick",
        question: "Which one?",
        options: [
          { label: "First (Recommended)", description: "the first" },
          { label: "Second", description: "the second" }
        ]
      }
    ]
  },
  text: "answer received"
}

const qualify = Effect.fn("qualify")(function* (host: Host) {
  const work = `${host.root}/work`
  const passed: string[] = []
  const scenario = <A, E, R>(name: string, check: Effect.Effect<A, E, R>) =>
    check.pipe(
      Effect.tap(() => {
        passed.push(name)
        return Console.error(`ok ${name}`)
      })
    )
  const fixture = yield* makeFixture
  const nanny = yield* makeNanny
  const daemon = yield* makeDaemon(host, fixture.port, { NANNY_URL: `http://${host.loopback}:${nanny.port}` })
  const connect = connectOwner(daemon.open(daemon.socket), ownerName)
  const owner = yield* connect
  const turn = Effect.fn("turn")(function* (thread: string, step: Step, expected: string) {
    yield* expectEqual(step._tag, yield* owner.turnEnd(yield* owner.startTurn(thread, step)), expected)
  })
  const a = yield* owner.startThread(work)
  const b = yield* owner.startThread(work)
  yield* scenario(
    "each thread's shell knows its own thread",
    Effect.gen(function* () {
      for (const thread of [a, b]) {
        yield* turn(thread, shell(`printf %s "$CODEX_THREAD_ID" > ${work}/id`), "completed")
        yield* expectEqual("CODEX_THREAD_ID", yield* run(host, "cat", `${work}/id`), thread)
      }
    })
  )
  yield* scenario(
    "the CLI in a thread reaches the controller",
    Effect.gen(function* () {
      yield* turn(a, shell(`${yield* installCli(host)} status nobody > ${work}/status 2>&1`), "completed")
      const answer = yield* run(host, "cat", `${work}/status`)
      yield* expectEqual(answer, answer.includes("Unknown registration"), true)
    })
  )
  yield* scenario(
    "turns complete, fail and stop",
    Effect.gen(function* () {
      yield* turn(a, { _tag: "Say", text: "hello" }, "completed")
      yield* turn(a, { _tag: "Fail" }, "failed")
      const held = yield* owner.startTurn(a, { _tag: "Hold", text: "late" })
      yield* fixture.held
      yield* owner.interrupt(a, held)
      yield* expectEqual("Hold", yield* owner.turnEnd(held), "interrupted")
    })
  )
  yield* scenario(
    "approval and user input pause a turn",
    Effect.gen(function* () {
      const escalate = { sandbox_permissions: "require_escalated", justification: "probe" }
      const approval = yield* owner.startTurn(a, shell("true", escalate), restricted)
      const approve = yield* owner.question(approval)
      yield* expectEqual("approval", approve.method, "item/commandExecution/requestApproval")
      yield* owner.answer(approve.id, { decision: "decline" })
      yield* expectEqual("approval", yield* owner.turnEnd(approval), "completed")
      const input = yield* owner.startTurn(a, askUser)
      const pick = yield* owner.question(input)
      yield* expectEqual("user input", pick.method, "item/tool/requestUserInput")
      yield* owner.answer(pick.id, { answers: { pick: { answers: ["Second"] } } })
      yield* expectEqual("user input", yield* owner.turnEnd(input), "completed")
    })
  )
  yield* scenario(
    "the observer's link drops during a turn and returns",
    Effect.gen(function* () {
      const observe = connectOwner(daemon.open(daemon.endpoint.socketPath), ownerName)
      const observer = yield* observe
      yield* expectEqual("observed", yield* daemon.link.observed, true)
      const held = yield* owner.startTurn(b, { _tag: "Hold", text: "unseen" })
      yield* fixture.held
      yield* daemon.link.sever
      yield* observer.closed
      yield* expectEqual("observed after the drop", yield* daemon.link.observed, false)
      yield* expectEqual("reconnect while down", yield* Effect.isSuccess(Effect.scoped(observe)), false)
      yield* fixture.release
      yield* expectEqual("Hold", yield* owner.turnEnd(held), "completed")
      yield* daemon.link.restore
      yield* Effect.scoped(observe)
    })
  )
  yield* scenario(
    "a daemon killed in mid-turn returns on the same path",
    Effect.gen(function* () {
      yield* owner.startTurn(a, { _tag: "Hold", text: "never" })
      yield* fixture.held
      yield* daemon.crash
      yield* daemon.launch
      const again = yield* connect
      yield* again.resume(a)
      const next = yield* again.startTurn(a, { _tag: "Say", text: "back" })
      yield* expectEqual("next turn", yield* again.turnEnd(next), "completed")
    })
  )
  for (const seen of fixture.requests)
    yield* expectEqual("client the provider saw", seen, { userAgent: owner.userAgent, originator: ownerName })
  yield* expectEqual("requests outside the fixture", fixture.outside, [])
  return { passed, fixtureRequests: fixture.requests.length }
})

const program = Effect.gen(function* () {
  const { container } = parseArgs({ options: { container: { type: "string" } } }).values
  const result = yield* Effect.acquireUseRelease(
    makeHost(container),
    (host) =>
      Effect.gen(function* () {
        const passed = yield* Effect.scoped(qualify(host))
        for (const place of [host, { prefix: [] }])
          yield* expectEqual("processes left", yield* pids(place, host.root), [])
        return passed
      }),
    (host) => run(host, "rm", "-rf", host.root).pipe(Effect.orDie)
  )
  yield* Console.log(JSON.stringify(result))
}).pipe(
  Effect.catchCause((cause) =>
    Effect.gen(function* () {
      yield* Console.error(Cause.pretty(cause))
      process.exitCode = 1
    })
  )
)
const fiber = Effect.runFork(program)
for (const signal of ["SIGINT", "SIGTERM"])
  process.once(signal, () => {
    process.exitCode = 1
    Effect.runFork(Fiber.interrupt(fiber))
  })
