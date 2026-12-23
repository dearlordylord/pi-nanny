import assert from "node:assert/strict"
import { Effect } from "effect"
import { virtualTest } from "./effect-test.js"
import { IdentityError } from "../src/identity.js"
import type { RegisteredInstance } from "../src/model.js"
import { rexFixture } from "./rex-fixture.js"
import { reviewer } from "./thread-server.js"
const worker: RegisteredInstance = {
  ...reviewer,
  id: "worker",
  kind: "codex",
  address: { ...reviewer.address, blockId: "block:worker" }
}
const pane = "block:reviewer"
// Repeatable delays: a failing seed fails again.
const random = (seed: number) => {
  const modulus = 2147483647
  const state = { value: seed * 7919 + 1 }
  return (from: number, to: number) => {
    state.value = (state.value * 48271) % modulus
    return from + (state.value / modulus) * (to - from)
  }
}
// A worker stops around the time the reviewer takes a turn of its own, over a slow terminal and a container
// runtime whose checks sometimes time out.
const race = (seed: number) =>
  Effect.gen(function* () {
    const between = random(seed)
    const screen = { draft: "", working: false, clock: 0 }
    const seen = { pasted: 0, submitted: 0, withheld: false }
    const rex = rexFixture({
      latency: () => between(10, 120),
      verify: () =>
        Effect.andThen(
          Effect.sleep(between(50, 500)),
          Effect.suspend(() =>
            between(0, 1) < 0.1 ? Effect.fail(new IdentityError({ cause: "timed out" })) : Effect.void
          )
        ),
      request: (address, operation) => {
        if (address.blockId !== pane) return
        if (operation.type === "paste") {
          seen.pasted++
          screen.draft += operation.data.replace("\u001B[200~", "").replace("\u001B[201~", "")
          rex.captures.set(pane, `❯ ${screen.draft}\n────`)
        }
        if (operation.type === "enter") {
          if (screen.draft.includes("[nanny ")) seen.submitted++
          screen.draft = ""
          rex.captures.delete(pane)
        }
      }
    })
    const service = yield* rex.service
    const emit = (instance: RegisteredInstance, state: string) => {
      const { blockId } = instance.address
      const app = instance.kind === "claude" ? "claude-code" : "codex"
      const record = { state, updated_at: String(++screen.clock), app, owner: { pid: 1 } }
      rex.statuses.set(blockId, [record])
      const payload = { block_id: blockId, name: "program_status_changed", payload: { id: "", record } }
      for (const watcher of rex.watchers.filter((row) => row.address.blockId === blockId && !row.closed))
        watcher.receive({ payload: { event: { type: "block_event", payload } } })
    }
    emit(reviewer, "idle")
    emit(worker, "idle")
    rex.captures.set(
      "block:worker",
      "› Ask Codex to do anything\ngpt-5 default · ~/work · main\n← for agents · ? for shortcuts"
    )
    for (const instance of [worker, reviewer]) yield* Effect.retry(service.register(instance), { times: 20 })
    yield* Effect.retry(service.controller.attach("worker", "reviewer"), { times: 20 })
    emit(worker, "working")
    yield* Effect.sleep(between(20, 400))
    emit(worker, "done")
    yield* Effect.sleep(between(700, 2300))
    screen.working = true
    emit(reviewer, "working")
    yield* Effect.sleep(between(100, 2000))
    screen.working = false
    emit(reviewer, "done")
    const outcome = Effect.map(service.controller.status("worker"), ({ result }) => result?._tag)
    for (let wait = 0; wait < 6000 && seen.submitted === 0; wait++) {
      seen.withheld ||= (yield* outcome) === "Withheld"
      yield* Effect.sleep("100 millis")
    }
    // Longer than the controller's longest pause, so a second notice would show.
    yield* Effect.sleep("20 seconds")
    return { seed, ...seen, result: yield* outcome }
  })
const seeds = Array.from({ length: 60 }, (_, seed) => seed)
virtualTest(
  "every stop is announced exactly once wherever the reviewer's own turn falls",
  Effect.gen(function* () {
    const runs = yield* Effect.forEach(seeds, race, { concurrency: "unbounded" })
    assert.deepEqual(
      runs.filter((run) => run.submitted !== 1 || run.pasted !== 1),
      []
    )
    // The case the test exists for: something intervened between the paste and Enter.
    assert.ok(runs.filter((run) => run.withheld).length >= 3)
  }),
  "50 millis"
)
