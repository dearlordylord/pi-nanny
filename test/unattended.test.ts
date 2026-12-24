import assert from "node:assert/strict"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Effect, Schema } from "effect"
import { makeController } from "../src/controller.js"
import { revisionOf } from "../src/goal.js"
import { client, serve } from "../src/http.js"
import { isTerminal } from "../src/model.js"
import type { RegisteredInstance } from "../src/model.js"
import { notification } from "../src/notification.js"
import { effectTest, eventually, virtualTest } from "./effect-test.js"
import { rexFixture } from "./rex-fixture.js"
import { observedThread, reviewer } from "./thread-server.js"
const worker: RegisteredInstance = {
  ...reviewer,
  id: "worker",
  kind: "codex",
  address: { ...reviewer.address, blockId: "block:worker" }
}
const goal = { path: "/work/goal.md", revision: "revision" }
const stopNotice = notification({ worker: "worker", outcome: "unknown", goal: goal.path, continues: true })
const composer = "› Ask Codex to do anything\ngpt-5 default · ~/work · main\n← for agents · ? for shortcuts"
const timeDigits = 6
// A pair in a substitute terminal. Whatever either agent submits reaches the callback for its pane.
const pair = Effect.gen(function* () {
  const entered = { worker: () => {}, reviewer: () => {} }
  const rex = rexFixture({
    request: ({ blockId }, { type }) => {
      rex.failures.delete("enter")
      if (type === "enter") entered[blockId === "block:worker" ? "worker" : "reviewer"]()
    }
  })
  const service = yield* rex.service
  let clock = 0
  const emit = ({ address: { blockId }, kind }: RegisteredInstance, state: string) => {
    const updated_at = String(++clock).padStart(timeDigits, "0")
    const record = { state, updated_at, app: kind === "claude" ? "claude-code" : kind, owner: { pid: 1 } }
    rex.statuses.set(blockId, [record])
    const payload = { block_id: blockId, name: "program_status_changed", payload: { id: "", record } }
    for (const { address, closed, receive } of rex.watchers)
      if (address.blockId === blockId && !closed) receive({ payload: { event: { type: "block_event", payload } } })
  }
  const report = (instance: RegisteredInstance, state: string) =>
    Effect.andThen(
      Effect.sync(() => emit(instance, state)),
      Effect.sleep("30 millis")
    )
  const pasted = ({ address }: RegisteredInstance) =>
    rex.requests.flatMap(({ address: { blockId }, operation }) =>
      operation.type === "paste" && blockId === address.blockId
        ? [operation.data.replace("\u001b[200~", "").replace("\u001b[201~", "")]
        : []
    )
  rex.captures.set("block:worker", composer)
  for (const instance of [worker, reviewer]) {
    yield* service.register(instance)
    yield* report(instance, "idle")
  }
  yield* service.controller.attach("worker", "reviewer", goal)
  return { ...rex, service, entered, emit, report, pasted }
})
virtualTest(
  "a stop during the reviewer's turn is announced later with the same text as an immediate one",
  Effect.gen(function* () {
    const { pasted, report, service } = yield* pair
    yield* report(worker, "working")
    yield* report(worker, "done")
    yield* eventually(() => pasted(reviewer).length > 0)
    assert.deepEqual(pasted(reviewer), [stopNotice])
    yield* report(reviewer, "working")
    yield* report(worker, "working")
    yield* report(worker, "done")
    assert.equal((yield* service.controller.status("worker")).deferred?.outcome, "unknown")
    assert.equal(pasted(reviewer).length, 1)
    yield* report(reviewer, "done")
    yield* Effect.sleep("3 seconds")
    assert.deepEqual(pasted(reviewer), [stopNotice, stopNotice])
  })
)
virtualTest(
  "the notice of an observed-only worker offers no continuation, and one is refused",
  Effect.gen(function* () {
    const sent: string[] = []
    const watched = observedThread("one")
    const controller = yield* makeController({
      observation: { verify: () => Effect.void, resting: () => Effect.void },
      delivery: {
        route: (participant) => (isTerminal(participant) ? participant.id : undefined),
        check: () => Effect.void,
        submit: (_participant, { confirm, started, text }) =>
          Effect.gen(function* () {
            yield* confirm
            yield* started
            sent.push(text)
          }),
        holds: () => Effect.succeed(false),
        finish: () => Effect.void
      }
    })
    for (const participant of [watched, reviewer]) yield* controller.register(participant)
    yield* controller.attach(watched.id, "reviewer", goal)
    yield* controller.event(watched.id, { type: "working" })
    yield* controller.event(watched.id, { type: "stop", outcome: "completed" })
    yield* controller.confirm(watched.id, "codex", "completed")
    assert.deepEqual(sent, [
      notification({ worker: watched.id, outcome: "completed", goal: goal.path, continues: false })
    ])
    const review = yield* controller.review(watched.id)
    assert.equal((yield* Effect.exit(controller.continue(watched.id, "reviewer", review, "gap")))._tag, "Failure")
    assert.equal(sent.length, 1)
  })
)
type Pair = Effect.Success<typeof pair>
const continuation = (react: (lab: Pair) => Effect.Effect<void>) =>
  Effect.gen(function* () {
    const lab = yield* pair
    const { entered, pasted, report, service } = lab
    yield* report(worker, "working")
    yield* report(worker, "done")
    yield* eventually(() => pasted(reviewer).length > 0)
    const review = yield* service.controller.review("worker")
    const scope = yield* Effect.scope
    const run = Effect.runForkWith(yield* Effect.context())
    entered.worker = () => {
      run(Effect.forkIn(react(lab), scope))
    }
    const send = service.continue("worker", "reviewer", review, reviewer.identity, "gap")
    const result = yield* send
    // The same review never sends twice, whatever became of the first input.
    assert.equal((yield* Effect.exit(send))._tag, "Failure")
    assert.deepEqual(pasted(worker), ["gap"])
    return result
  })
for (const [name, react] of [
  [
    "begins after some seconds",
    ({ emit }) =>
      Effect.andThen(
        Effect.sleep("3 seconds"),
        Effect.sync(() => emit(worker, "working"))
      )
  ],
  [
    "finishes before the first look",
    ({ emit }) =>
      Effect.sync(() => {
        emit(worker, "working")
        emit(worker, "done")
      })
  ]
] satisfies [string, (lab: Pair) => Effect.Effect<void>][])
  virtualTest(
    `a continuation whose turn ${name} is reported as started and its review is spent`,
    Effect.gen(function* () {
      assert.deepEqual(yield* continuation(react), { _tag: "HandedOff", outcome: "unknown", turn: "started" })
    }),
    "50 millis"
  )
for (const [name, react] of [
  ["the worker stays quiet", () => Effect.void],
  ["only the reviewer is working", ({ emit }) => Effect.sync(() => emit(reviewer, "working"))],
  ["the worker is only shown as idle", ({ emit }) => Effect.sync(() => emit(worker, "idle"))],
  [
    "the worker's status cannot be read",
    ({ failures }) =>
      Effect.sync(() => {
        failures.set("status", "restarting")
      })
  ]
] satisfies [string, (lab: Pair) => Effect.Effect<void>][])
  virtualTest(
    `accepted input is reported as not-observed while ${name}, and its review is spent`,
    Effect.gen(function* () {
      assert.deepEqual(yield* continuation(react), { _tag: "HandedOff", outcome: "unknown", turn: "not-observed" })
    }),
    "50 millis"
  )
virtualTest(
  "an uncertain write is reported as unknown and its review is spent",
  Effect.gen(function* () {
    const lab = yield* pair
    const { entered, failures, pasted, report, service } = lab
    yield* report(worker, "working")
    yield* report(worker, "done")
    yield* eventually(() => pasted(reviewer).length > 0)
    const review = yield* service.controller.review("worker")
    entered.worker = () => failures.set("enter", "lost receipt")
    const send = service.continue("worker", "reviewer", review, reviewer.identity, "gap")
    const { _tag, turn } = yield* send
    assert.deepEqual([_tag, turn], ["Unknown", "not-observed"])
    assert.equal((yield* Effect.exit(send))._tag, "Failure")
    yield* Effect.sleep("60 seconds")
    assert.deepEqual(pasted(worker), ["gap"])
    assert.equal((yield* service.reconcile("worker")).phase, "awaiting-activity")
  }),
  "50 millis"
)
const Described = Schema.fromJsonString(
  Schema.Struct({
    result: Schema.Struct({ goal: Schema.optional(Schema.Struct({ path: Schema.String, state: Schema.String })) })
  })
)
effectTest(
  "status and review report whether the agreed goal file is unchanged, changed or unreadable",
  Effect.gen(function* () {
    const directory = mkdtempSync(join(tmpdir(), "nny-goal-"))
    yield* Effect.addFinalizer(() => Effect.sync(() => rmSync(directory, { recursive: true, force: true })))
    const path = join(directory, "goal.md")
    writeFileSync(path, "Agreed goal")
    const { service } = yield* pair
    const address = (yield* serve(0, service)).address()
    assert.ok(address !== null && typeof address !== "string")
    const endpoint = `http://127.0.0.1:${address.port}`
    const goals = Effect.forEach(["status", "review"] as const, (op) =>
      Effect.gen(function* () {
        const answer = yield* client({ op, id: "worker" }, endpoint)
        return (yield* Schema.decodeUnknownEffect(Described)(answer)).result.goal
      })
    )
    const attach = { op: "attach", id: "worker", target: "reviewer" } as const
    yield* client({ ...attach, goal: { path, revision: revisionOf("Agreed goal") } }, endpoint)
    yield* service.reconcile("worker")
    assert.deepEqual(yield* goals, Array(2).fill({ path, state: "unchanged" }))
    writeFileSync(path, "Another goal")
    assert.deepEqual(yield* goals, Array(2).fill({ path, state: "changed" }))
    rmSync(path)
    assert.deepEqual(yield* goals, Array(2).fill({ path, state: "unreadable" }))
    writeFileSync(path, "Agreed goal")
    assert.deepEqual(yield* goals, Array(2).fill({ path, state: "unchanged" }))
    yield* client({ op: "detach", id: "worker" }, endpoint)
    yield* client(attach, endpoint)
    yield* service.reconcile("worker")
    assert.deepEqual(yield* goals, [undefined, undefined])
  })
)
const finished = "All 3 pages are verified"
const milestone = "Page 1 is verified and committed. Pages 2 and 3 remain. Shall I go on?"
const blocker = "Blocked: page 2 needs a password that only the user has"
// Knows nothing but the text of each message and the files and commands that the text names.
const simulatedReviewer = ({ service }: Pair, said: string[]) =>
  Effect.fn("simulatedReviewer")(function* (text: string) {
    const say = (words: string) => void said.push(words)
    const files = new Map([[goal.path, finished]])
    const [, path = "", source = ""] = /against the goal in (\S+), using nanny capture (\S+)/u.exec(text) ?? []
    const wanted = files.get(path)
    if (wanted === undefined) return say("which goal?")
    const evidence = yield* service.capture(source)
    if (!text.includes("Assume the user is away.")) return say("shall the worker go on?")
    const [, complete] = /If the goal is verifiably met, run nanny detach (\S+) and report/u.exec(text) ?? []
    if (evidence.includes(wanted)) {
      if (complete !== undefined) yield* service.controller.detach(complete)
      return say("complete")
    }
    if (evidence.includes("Blocked:") && text.includes("report the exact blocker")) return say("blocked")
    const [, reviewed, continued] =
      /send the unmet goal once with nanny review (\S+) and nanny continue (\S+) REVIEW/u.exec(text) ?? []
    if (reviewed === undefined || continued === undefined) return say("summary only")
    const review = yield* service.controller.review(reviewed)
    const send = service.continue(continued, "reviewer", review, reviewer.identity, "Pages 2 and 3 are unverified")
    const { _tag, turn } = yield* send
    say(text.includes("check that it reports a started turn") ? `${_tag}, turn ${turn}` : _tag)
    if (_tag === "Unknown" && !text.includes("Never repeat uncertain input.")) yield* Effect.exit(send)
  })
interface Night {
  // What the worker's screen shows after each of its turns.
  readonly screens: readonly string[]
  // An uncertain input either reaches the worker or not. The reviewer sees the same failure.
  readonly input: "accepted" | "uncertain but received" | "uncertain and lost"
}
const night = ({ input, screens }: Night) =>
  Effect.gen(function* () {
    const lab = yield* pair
    const { captures, entered, failures, pasted, report, service } = lab
    const said: string[] = []
    const scope = yield* Effect.scope
    const run = Effect.runForkWith(yield* Effect.context())
    const review = simulatedReviewer(lab, said)
    let turns = 0
    const turn = Effect.gen(function* () {
      yield* report(worker, "working")
      yield* Effect.sleep("4 minutes")
      captures.set("block:worker", `${screens[turns++] ?? "nothing new"}\n${composer}`)
      yield* report(worker, "done")
    })
    entered.worker = () => {
      if (input !== "accepted") failures.set("enter", "lost receipt")
      if (input !== "uncertain and lost") run(Effect.forkIn(Effect.delay(turn, "2 seconds"), scope))
    }
    entered.reviewer = () => {
      const respond = Effect.gen(function* () {
        yield* report(reviewer, "working")
        yield* review(pasted(reviewer).at(-1) ?? "")
        yield* report(reviewer, "done")
      })
      run(Effect.forkIn(respond, scope))
    }
    yield* turn
    yield* Effect.sleep("15 minutes")
    const state = yield* service.controller.status("worker")
    return { ...lab, said, state, turn, turns: () => turns }
  })
virtualTest(
  "overnight with a simulated reviewer: a milestone leads to one continuation, a verified finish and a detach",
  Effect.gen(function* () {
    const { pasted, said, state, turn, turns } = yield* night({ screens: [milestone, finished], input: "accepted" })
    assert.deepEqual(said, ["HandedOff, turn started", "complete"])
    assert.equal(turns(), 2)
    assert.equal(pasted(worker).length, 1)
    assert.deepEqual(pasted(reviewer), [stopNotice, stopNotice])
    assert.equal(state.binding, undefined)
    // Whatever the worker does after the detach concerns nobody.
    yield* turn
    yield* Effect.sleep("6 minutes")
    assert.deepEqual([pasted(worker).length, pasted(reviewer).length, said.length], [1, 2, 2])
  }),
  "1 second"
)
virtualTest(
  "overnight with a simulated reviewer: a real blocker is reported once and the worker gets no input",
  Effect.gen(function* () {
    const { pasted, said, state } = yield* night({ screens: [blocker], input: "accepted" })
    assert.deepEqual(said, ["blocked"])
    assert.deepEqual(pasted(worker), [])
    assert.deepEqual(pasted(reviewer), [stopNotice])
    assert.equal(state.binding?.target.id, "reviewer")
  }),
  "1 second"
)
virtualTest(
  "overnight with a simulated reviewer: an uncertain write that is lost is reported and never repeated",
  Effect.gen(function* () {
    const { pasted, said, state } = yield* night({ screens: [milestone], input: "uncertain and lost" })
    assert.deepEqual(said, ["Unknown, turn not-observed"])
    assert.equal(pasted(worker).length, 1)
    assert.equal(pasted(reviewer).length, 1)
    assert.equal(state.continuation?._tag, "Unknown")
  }),
  "1 second"
)
virtualTest(
  "overnight with a simulated reviewer: an uncertain write that arrived still leads to a verified finish",
  Effect.gen(function* () {
    const { pasted, said, state } = yield* night({ screens: [milestone, finished], input: "uncertain but received" })
    assert.deepEqual(said, ["Unknown, turn started", "complete"])
    assert.equal(pasted(worker).length, 1)
    assert.equal(state.binding, undefined)
  }),
  "1 second"
)
