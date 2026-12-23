import assert from "node:assert/strict"
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Effect, Layer, Result } from "effect"
import { effectTest } from "./effect-test.js"
import type { Request } from "../src/http.js"
import type { Goal } from "../src/goal.js"
import type { RegisteredInstance } from "../src/model.js"
import { notification } from "../src/notification.js"
import {
  detachWorker,
  intentPath,
  SetupController,
  SetupError,
  SetupFiles,
  SetupFilesLive,
  supervise
} from "../src/setup.js"
const reviewer: RegisteredInstance = {
  id: "reviewer",
  kind: "claude",
  address: { server: "local", sessionId: "session", blockId: "reviewer" },
  identity: { _tag: "Native", pid: 1, start: "start", executable: "claude", tty: "tty" }
}
const worker: RegisteredInstance = {
  ...reviewer,
  id: "worker",
  kind: "codex",
  logicalSessionId: "conversation",
  address: { ...reviewer.address, blockId: "worker" }
}
const base = { worker, reviewer, goal: "/goal", state: "/state", start: false, rebind: false }
const intent = intentPath("/state", worker)
function fixture(phase = "review-required") {
  const files = new Map([["/goal", "Original goal"]])
  const requests: Request[] = []
  const control: {
    phase: string
    bound: string | undefined
    goal?: Goal | undefined
    turn?: string
    assign: string
    refuse: boolean
    described?: RegisteredInstance
  } = { phase, bound: undefined, assign: "HandedOff", refuse: false }
  const answer = (request: Request): object => {
    if (request.op === "enroll") return { id: request.instance.id, reused: false }
    if (request.op === "status" && control.described !== undefined)
      return { instance: control.described, binding: { target: { id: control.bound ?? "reviewer" } } }
    if (request.op === "status")
      return control.bound === undefined ? {} : { binding: { target: { id: control.bound }, goal: control.goal } }
    if (request.op === "reconcile")
      return control.phase === "review-required" ? { phase: control.phase, review: "token" } : { phase: control.phase }
    if (request.op === "attach") {
      control.bound = request.target
      control.goal = request.goal
    }
    if (request.op === "detach") control.bound = undefined
    return request.op === "assign" ? { _tag: control.assign, turn: control.turn } : { stored: true }
  }
  const layer = Layer.merge(
    Layer.succeed(SetupFiles, {
      lock: () => Effect.void,
      read: (path) => {
        const text = files.get(path)
        return text === undefined
          ? Effect.fail(new SetupError({ message: "missing", cause: { code: "ENOENT" } }))
          : Effect.succeed(text)
      },
      list: () => Effect.succeed([...files.keys()].flatMap((path) => path.split("/state/intents/").slice(1))),
      save: (path, text) =>
        Effect.sync(() => {
          files.set(path, text)
        })
    }),
    Layer.succeed(SetupController, {
      ensure: () => Effect.succeed({ reused: true }),
      request: (request) =>
        Effect.suspend(() => {
          requests.push(request)
          return control.refuse && request.op === "assign"
            ? Effect.fail(new SetupError({ message: "draft", refused: true }))
            : Effect.succeed(JSON.stringify({ result: answer(request) }))
        })
    })
  )
  const run = (change: Partial<typeof base> = {}) => supervise({ ...base, ...change }).pipe(Effect.provide(layer))
  const sent = () => requests.filter((request) => request.op === "assign").length
  return { files, requests, control, layer, run, sent }
}
effectTest(
  "setup attaches, exposes the waiting stop and sends nothing unless asked to start",
  Effect.gen(function* () {
    const state = fixture()
    const result = yield* state.run()
    assert.equal(result.review, "token")
    assert.equal(result.assignment, "not-requested")
    assert.equal(result.firstReview, "not-observed")
    assert.equal(state.control.bound, "reviewer")
    assert.equal(state.sent(), 0)
    const attached = () => state.requests.filter((request) => request.op === "attach")
    yield* state.run()
    assert.deepEqual(
      attached().map((request) => ("goal" in request ? request.goal : undefined)),
      [result.goal]
    )
    // A pairing that carries no goal is attached again, so that its notices can name the goal.
    state.control.goal = undefined
    yield* state.run()
    assert.equal(attached().length, 2)
    assert.deepEqual(state.control.goal, result.goal)
  })
)
effectTest(
  "setup tells the reviewer what to do next in every phase",
  Effect.gen(function* () {
    const stopped = yield* fixture().run()
    const notice = notification({ worker: "worker", outcome: "unknown", goal: "/goal", continues: true })
    assert.equal(`[nanny worker] Turn ended (unknown). ${stopped.next}`, notice)
    assert.match((yield* fixture("working").run()).next, /next stop will reach you/u)
    for (const turn of ["started", "not-observed"]) {
      const state = fixture()
      state.control.turn = turn
      const { assignment, next } = yield* state.run({ start: true })
      assert.equal(assignment, "handed-off")
      // Without a turn there is no next stop to wait for.
      assert.equal(/next stop will reach you/u.test(next), turn === "started")
      if (turn !== "started") assert.match(next, /no turn was seen\. Do not send it again\./u)
    }
    const lost = fixture()
    lost.control.assign = "Unknown"
    const uncertain = (yield* lost.run({ start: true })).next
    assert.match(uncertain, /may have arrived\. Do not send it again\..*nanny capture worker/u)
    for (const phase of ["blocked", "awaiting-activity"]) {
      const { next } = yield* fixture(phase).run({ start: true })
      assert.match(next, /not ready for review\..*nanny capture worker.*report what it waits for/u)
    }
  })
)
effectTest(
  "start assigns the goal once across repeats and controller restarts",
  Effect.gen(function* () {
    const state = fixture()
    assert.equal((yield* state.run({ start: true })).assignment, "handed-off")
    const sent = state.requests.find((request) => request.op === "assign")
    assert.match(sent?.op === "assign" ? sent.text : "", /Original goal/u)
    state.control.bound = undefined
    const repeated = yield* state.run({ start: true })
    assert.equal(repeated.assignment, "already-assigned")
    assert.equal(repeated.review, "token")
    assert.equal(state.control.bound, "reviewer")
    assert.equal(state.sent(), 1)
  })
)
effectTest(
  "start preserves active and blocked workers",
  Effect.gen(function* () {
    assert.equal((yield* fixture("working").run({ start: true })).assignment, "already-working")
    const blocked = fixture("blocked")
    assert.equal((yield* blocked.run({ start: true })).assignment, "not-ready")
    assert.equal(blocked.sent(), 0)
  })
)
effectTest(
  "a refused assignment can be repeated; an uncertain one cannot",
  Effect.gen(function* () {
    const state = fixture()
    state.control.refuse = true
    assert.ok(Result.isFailure(yield* Effect.result(state.run({ start: true }))))
    state.control.refuse = false
    state.control.assign = "Unknown"
    assert.equal((yield* state.run({ start: true })).assignment, "uncertain")
    const count = state.requests.length
    const repeated = yield* Effect.result(state.run({ start: true }))
    assert.match(Result.isFailure(repeated) ? String(repeated.failure) : "", /unknown outcome/u)
    assert.equal(state.requests.length, count)
  })
)
effectTest(
  "changed goals, replaced reviewers and detached workers need an explicit rebind",
  Effect.gen(function* () {
    const state = fixture()
    yield* state.run()
    const count = state.requests.length
    const restarted = { ...reviewer, id: "new", identity: { ...reviewer.identity, start: "later" } }
    assert.ok(Result.isFailure(yield* Effect.result(state.run({ reviewer: restarted }))))
    state.files.set("/goal", "Changed goal")
    assert.ok(Result.isFailure(yield* Effect.result(state.run())))
    state.files.set("/goal", "Original goal")
    assert.equal(state.requests.length, count)
    yield* detachWorker("/state", "worker").pipe(Effect.provide(state.layer))
    assert.match(state.files.get(intent) ?? "", /detached/u)
    assert.ok(Result.isFailure(yield* Effect.result(state.run())))
    assert.equal((yield* state.run({ rebind: true })).attached, true)
  })
)
effectTest(
  "setup never takes a worker from another reviewer silently",
  Effect.gen(function* () {
    const state = fixture()
    state.control.bound = "someone-else"
    assert.ok(Result.isFailure(yield* Effect.result(state.run())))
    assert.equal(state.control.bound, "someone-else")
    yield* state.run({ rebind: true })
    assert.equal(state.control.bound, "reviewer")
  })
)
effectTest(
  "a refused pairing leaves no recovery record behind",
  Effect.gen(function* () {
    const state = fixture()
    state.control.bound = "owner"
    assert.ok(Result.isFailure(yield* Effect.result(state.run())))
    assert.equal(state.files.has(intent), false)
  })
)
effectTest(
  "a goal is not assigned again when an unnamed conversation is resumed by its ID",
  Effect.gen(function* () {
    const state = fixture()
    const { logicalSessionId, ...unnamed } = worker
    assert.equal((yield* state.run({ worker: unnamed, start: true })).assignment, "handed-off")
    // The same process under its learned ID is the same worker.
    assert.equal((yield* state.run({ worker, start: true })).assignment, "already-assigned")
    const other = fixture()
    yield* other.run({ worker: unnamed, start: true })
    const resumed = { ...unnamed, logicalSessionId, identity: { ...worker.identity, pid: 2, start: "later" } }
    const again = yield* Effect.result(other.run({ worker: resumed, start: true }))
    assert.match(Result.isFailure(again) ? String(again.failure) : "", /same pane/u)
    assert.equal(other.sent(), 1)
  })
)
effectTest(
  "detaching a conversation leaves another one that had the same registration ID",
  Effect.gen(function* () {
    const state = fixture()
    const second = {
      ...worker,
      address: { ...worker.address, blockId: "block:second" },
      logicalSessionId: "second",
      identity: { ...worker.identity, start: "later" }
    }
    yield* state.run({ start: true })
    yield* state.run({ worker: second, rebind: true })
    state.control.described = second
    yield* detachWorker("/state", "worker").pipe(Effect.provide(state.layer))
    assert.match(state.files.get(intentPath("/state", second)) ?? "", /"detached"/u)
    assert.match(state.files.get(intent) ?? "", /"attached"/u)
  })
)
effectTest(
  "concurrent setups take turns and a dead holder does not block them",
  Effect.gen(function* () {
    const directory = mkdtempSync(join(tmpdir(), "nny-lock-"))
    yield* Effect.addFinalizer(() => Effect.sync(() => rmSync(directory, { recursive: true, force: true })))
    const path = join(directory, "setup.lock")
    const files = yield* Effect.provide(SetupFiles, SetupFilesLive)
    const holders = { now: 0, most: 0 }
    const hold = Effect.scoped(
      Effect.gen(function* () {
        yield* files.lock(path)
        holders.most = Math.max(holders.most, ++holders.now)
        yield* Effect.sleep("20 millis")
        holders.now--
      })
    )
    writeFileSync(path, "999999999")
    yield* Effect.all([hold, hold, hold], { concurrency: "unbounded" })
    assert.equal(holders.most, 1)
    assert.equal(existsSync(path), false)
  })
)
