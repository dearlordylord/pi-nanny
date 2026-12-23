import { Cause, Console, Effect, Fiber } from "effect"
import { writeFile } from "node:fs/promises"
import { parseArgs } from "node:util"
import { eventually, expectEqual } from "./codex-daemon/check.js"
import { makeDaemon } from "./codex-daemon/daemon.js"
import { makeFixture } from "./codex-daemon/fixture.js"
import type { Step } from "./codex-daemon/fixture.js"
import { gone, mac, makeHost, run, write } from "./codex-daemon/host.js"
import type { Host } from "./codex-daemon/host.js"
import { installCli, makeNanny } from "./codex-daemon/nanny.js"
import { connectOwner } from "./codex-daemon/owner.js"

const ownerName = "codex-tui"
/** Longer than the controller takes to accept an interruption that Codex left without a recorded end. */
const quiet = "4 seconds"
const jsonIndent = 2
const restricted = { approvalPolicy: "on-request", sandboxPolicy: { type: "readOnly" } }
const say: Step = { _tag: "Say", text: "done" }
const hold: Step = { _tag: "Hold", text: "done at last" }
const shell = (cmd: string, options: object = {}): Step => ({
  _tag: "Call",
  name: "exec_command",
  arguments: { cmd, ...options },
  text: "the command finished"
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
  text: "the answer arrived"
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
  const first = yield* connect
  const threads = { a: yield* first.startThread(work), b: yield* first.startThread(work) }
  const turn = Effect.fn("turn")(function* (owner: typeof first, thread: string, step: Step, status: string) {
    yield* expectEqual(`${step._tag} turn`, yield* owner.turnEnd(yield* owner.startTurn(thread, step)), status)
  })
  const captures = (id: string, ...parts: readonly string[]) =>
    eventually(
      `capture of ${id} with ${parts.join(", ")}`,
      nanny
        .cli("capture", id)
        .pipe(Effect.map((text) => (parts.every((part) => text.includes(part)) ? text : undefined)))
    )
  const reaches = (id: string, tags: readonly string[]) =>
    eventually(
      `${id} ${tags.join(" or ")}`,
      nanny.status(id).pipe(Effect.map(({ result }) => (tags.includes(result._tag) ? result : undefined)))
    )

  yield* scenario(
    "two workers enroll themselves from their own threads",
    Effect.gen(function* () {
      const cli = yield* installCli(host)
      for (const [id, thread] of Object.entries(threads)) {
        yield* write(host, `${work}/${id}.json`, JSON.stringify({ id, kind: "codex", daemon: daemon.endpoint }))
        yield* turn(first, thread, shell(`${cli} enroll ${work}/${id}.json`), "completed")
        yield* expectEqual(`thread of ${id}`, (yield* nanny.status(id)).instance.threadId, thread)
        yield* eventually(
          `end of the enrollment turn of ${id}`,
          nanny.status(id).pipe(Effect.map(({ candidate }) => candidate))
        )
        yield* nanny.attach(id)
      }
      yield* expectEqual("observed", yield* daemon.link.observed, true)
    })
  )
  yield* scenario(
    "a completed turn is reported once, under its own worker",
    Effect.gen(function* () {
      yield* turn(first, threads.a, shell("echo evidence-$((40 + 2))"), "completed")
      yield* nanny.receives("a", "completed")
      yield* turn(first, threads.b, say, "completed")
      yield* nanny.receives("b", "completed")
    })
  )
  yield* scenario(
    "capture shows the final message and the command",
    captures("a", threads.a, "evidence-42", "exit 0", "agentMessage: the command finished")
  )
  yield* scenario(
    "removing the newest turn does not report the one before it again",
    Effect.gen(function* () {
      // Codex records start times in whole seconds.
      yield* Effect.sleep("1 second")
      const removed = yield* first.startTurn(threads.a, say)
      yield* nanny.receives("a", "completed")
      yield* first.revert(threads.a, removed)
      yield* Effect.sleep(quiet)
      yield* nanny.nothingMore
    })
  )
  yield* scenario(
    "a failed and an interrupted turn are reported as such",
    Effect.gen(function* () {
      yield* turn(first, threads.a, { _tag: "Fail" }, "failed")
      yield* nanny.receives("a", "failed")
      const held = yield* first.startTurn(threads.a, hold)
      yield* fixture.holds(1)
      yield* first.interrupt(threads.a, held)
      yield* expectEqual("interrupted turn", yield* first.turnEnd(held), "interrupted")
      yield* nanny.receives("a", "interrupted")
    })
  )
  yield* scenario(
    "approval and user input pause a turn without a report",
    Effect.gen(function* () {
      const escalate = { sandbox_permissions: "require_escalated", justification: "probe" }
      for (const { flag, method, options, reply, step } of [
        {
          step: shell("true", escalate),
          options: restricted,
          flag: "waitingOnApproval",
          method: "item/commandExecution/requestApproval",
          reply: { decision: "decline" }
        },
        {
          step: askUser,
          options: {},
          flag: "waitingOnUserInput",
          method: "item/tool/requestUserInput",
          reply: { answers: { pick: { answers: ["Second"] } } }
        }
      ]) {
        const paused = yield* first.startTurn(threads.a, step, options)
        const question = yield* first.question(paused)
        yield* expectEqual("question", question.method, method)
        yield* captures("a", flag)
        yield* Effect.sleep(quiet)
        yield* nanny.nothingMore
        yield* first.answer(question.id, reply)
        yield* expectEqual("answered turn", yield* first.turnEnd(paused), "completed")
        yield* nanny.receives("a", "completed")
      }
    })
  )
  const simultaneous = yield* scenario(
    "turns that end together are each handed off or visibly failed",
    Effect.gen(function* () {
      for (const [id, thread] of Object.entries(threads)) {
        yield* nanny.attach(id)
        yield* first.startTurn(thread, hold)
      }
      yield* fixture.holds(Object.keys(threads).length)
      yield* fixture.release
      const results = []
      for (const id of Object.keys(threads))
        results.push({ id, ...(yield* reaches(id, ["HandedOff", "Failed", "Unknown"])) })
      const writes = yield* nanny.takeWrites
      const handedOff = results.filter((result) => result._tag === "HandedOff")
      yield* expectEqual(
        "handed off",
        writes.filter((text) => text !== "enter").sort(),
        handedOff.map(({ id }) => `${id} completed`)
      )
      yield* expectEqual("enters", writes.filter((text) => text === "enter").length, handedOff.length)
      yield* expectEqual("a handoff", handedOff.length > 0, true)
      yield* expectEqual(
        "other failures",
        results.filter((result) => result._tag !== "HandedOff" && result.message !== "Target already has a writer"),
        []
      )
      return results.map(({ _tag, message }) => ({ result: _tag, ...(message === undefined ? {} : { message }) }))
    })
  )
  yield* scenario(
    "a turn that ends while the observer is cut off is reported once after it reconnects",
    Effect.gen(function* () {
      const held = yield* first.startTurn(threads.a, hold)
      yield* fixture.holds(1)
      yield* daemon.link.sever
      yield* daemon.link.released
      yield* fixture.release
      yield* expectEqual("unseen turn", yield* first.turnEnd(held), "completed")
      yield* nanny.nothingMore
      yield* daemon.link.restore
      yield* nanny.receives("a", "completed")
    })
  )
  const second = yield* scenario(
    "a daemon killed in mid-turn is reported as one interruption, and the resumed thread is followed",
    Effect.gen(function* () {
      yield* first.startTurn(threads.a, hold)
      yield* fixture.holds(1)
      yield* daemon.crash
      yield* daemon.launch
      yield* nanny.receives("a", "interrupted")
      // The controller is the new daemon's first client here, and the provider must still see only the owner.
      const owner = yield* connect
      yield* owner.resume(threads.a)
      yield* Effect.sleep(quiet)
      yield* nanny.nothingMore
      yield* turn(owner, threads.a, say, "completed")
      yield* nanny.receives("a", "completed")
      return owner
    })
  )
  yield* scenario(
    "a busy supervisor gets no paste, and the failure shows",
    Effect.gen(function* () {
      yield* nanny.receiver("working")
      yield* turn(second, threads.a, say, "completed")
      const { message } = yield* reaches("a", ["Failed"])
      yield* expectEqual(String(message), message?.includes("Receiver is busy"), true)
      yield* nanny.nothingMore
      yield* nanny.receiver("idle")
    })
  )
  yield* scenario(
    "detach and remove stop the reports and the observation",
    Effect.gen(function* () {
      yield* nanny.cli("detach", "a")
      yield* turn(second, threads.a, say, "completed")
      yield* Effect.sleep(quiet)
      yield* nanny.nothingMore
      yield* nanny.attach("a")
      yield* turn(second, threads.a, say, "completed")
      yield* nanny.receives("a", "completed")
      for (const id of Object.keys(threads)) {
        yield* nanny.cli("remove", id)
        const refusal = (yield* Effect.flip(nanny.cli("status", id))).cause.message
        yield* expectEqual(refusal, refusal.includes("Unknown registration"), true)
      }
      yield* daemon.link.released
      yield* turn(second, threads.a, say, "completed")
      yield* Effect.sleep(quiet)
      yield* nanny.nothingMore
    })
  )
  yield* scenario(
    "the model provider saw only the owner",
    Effect.gen(function* () {
      for (const seen of fixture.requests)
        yield* expectEqual("client", seen, { userAgent: first.userAgent, originator: ownerName })
      yield* expectEqual("requests outside the fixture", fixture.outside, [])
    })
  )
  const traffic = yield* daemon.link.traffic
  if (traffic !== undefined)
    yield* scenario(
      "the daemon asked the observer nothing",
      Effect.gen(function* () {
        yield* expectEqual("status events", traffic.includes('"thread/status/changed"'), true)
        yield* expectEqual("questions", /"method":"item\/\w+\/request/u.exec(traffic), null)
      })
    )
  return {
    codexVersion: /\/(\S+)/u.exec(first.userAgent)?.[1],
    mode: host.containerId === undefined ? "native" : "docker",
    passed,
    simultaneousTurnEnds: simultaneous,
    fixtureRequests: fixture.requests.length,
    externalModelRequests: fixture.outside.length
  }
})

const program = Effect.gen(function* () {
  const { container } = parseArgs({ options: { container: { type: "string" } } }).values
  const receipt = yield* Effect.acquireUseRelease(
    makeHost(container),
    (host) =>
      Effect.scoped(qualify(host)).pipe(
        Effect.tap(() => gone(host, host.root)),
        Effect.tap(() => gone(mac, host.root))
      ),
    (host) => run(host, "rm", "-rf", host.root).pipe(Effect.orDie)
  )
  yield* Effect.tryPromise(() =>
    writeFile(`research/evidence/codex-daemon-${receipt.mode}.json`, `${JSON.stringify(receipt, null, jsonIndent)}\n`)
  )
  yield* Console.log(JSON.stringify(receipt))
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
