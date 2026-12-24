import assert from "node:assert/strict"
import { Effect, Ref } from "effect"
import { virtualTest, eventually } from "./effect-test.js"
import { Command } from "effect/cli"
import { CliPlatform } from "../src/cli-platform.js"
import { superviseFlags } from "../src/commands.js"
import { DeliveryError } from "../src/delivery.js"
import { terminalController } from "./terminal-controller.js"
import { explain } from "../src/explain.js"
import { IdentityError, IdentityFailure } from "../src/identity.js"
import { socketInode } from "../src/linux-socket.js"
import type { RegisteredInstance } from "../src/model.js"
import { containerWord } from "../src/pane-container.js"
import { rexFixture } from "./rex-fixture.js"
const worker: RegisteredInstance = {
  id: "worker",
  kind: "codex",
  stopSource: "terminal",
  address: { server: "local", sessionId: "session:one", blockId: "block:worker" },
  identity: { _tag: "Native", pid: 1, start: "start", executable: "/codex", tty: "tty1" }
}
const reviewer: RegisteredInstance = {
  ...worker,
  id: "reviewer",
  kind: "claude",
  address: { ...worker.address, blockId: "block:reviewer" }
}
const record = (state: string, updated_at: string, app = "codex") => ({ state, updated_at, app, owner: { pid: 1 } })
function setup(verify?: () => Effect.Effect<void, IdentityError>) {
  return Effect.gen(function* () {
    const fixture = rexFixture(verify === undefined ? {} : { verify })
    const service = yield* fixture.service
    fixture.statuses.set("block:reviewer", [record("idle", "0", "claude-code")])
    yield* service.register(worker)
    yield* service.register(reviewer)
    yield* service.controller.attach("worker", "reviewer")
    const emit = (watcher: number, type: string, payload: object) =>
      Effect.andThen(
        Effect.sync(() => fixture.watchers[watcher]?.receive({ payload: { event: { type, payload } } })),
        Effect.sleep("20 millis")
      )
    const report = (watcher: number, instance: RegisteredInstance, state: string, time: string) => {
      const row = record(state, time, instance.kind === "claude" ? "claude-code" : "codex")
      fixture.statuses.set(instance.address.blockId, [row])
      return emit(watcher, "block_event", {
        block_id: instance.address.blockId,
        name: "program_status_changed",
        payload: { id: "", record: row }
      })
    }
    const pastes = () => fixture.requests.filter((row) => row.operation.type === "paste").length
    return { ...fixture, service, emit, report, pastes }
  })
}
virtualTest(
  "a worker without hooks wakes its reviewer once per terminal stop",
  Effect.gen(function* () {
    const { pastes, report } = yield* setup()
    yield* report(0, worker, "done", "1")
    assert.equal(pastes(), 0)
    yield* report(0, worker, "working", "2")
    yield* report(0, worker, "done", "3")
    yield* report(0, worker, "done", "3")
    assert.equal(pastes(), 1)
  })
)
virtualTest(
  "a turn that starts before its input receipt returns still reports its stop",
  Effect.gen(function* () {
    let begin = () => {}
    const fixture = rexFixture({
      receipt: "50 millis",
      request: (address, operation) => {
        if (address.blockId === "block:worker" && operation.type === "enter") begin()
      }
    })
    const service = yield* fixture.service
    fixture.statuses.set("block:reviewer", [record("idle", "0", "claude-code")])
    fixture.statuses.set("block:worker", [record("idle", "0")])
    fixture.captures.set(
      "block:worker",
      "› Ask Codex to do anything\ngpt-5 default · ~/work · main\n← for agents · ? for shortcuts"
    )
    yield* service.register(worker)
    yield* service.register(reviewer)
    yield* service.controller.attach("worker", "reviewer")
    const report = (state: string, time: string) => {
      const row = record(state, time)
      fixture.statuses.set("block:worker", [row])
      const payload = { block_id: "block:worker", name: "program_status_changed", payload: { id: "", record: row } }
      fixture.watchers[0]?.receive({ payload: { event: { type: "block_event", payload } } })
    }
    begin = () => report("working", "1")
    const phase = yield* service.reconcile("worker")
    yield* service.continue("worker", "reviewer", phase.review, reviewer.identity, "goal", true)
    report("done", "2")
    const pastes = () => fixture.requests.filter((row) => row.operation.type === "paste").length
    yield* eventually(() => pastes() > 1)
    assert.equal(pastes(), 2)
    assert.deepEqual([...(yield* service.registrations)].sort(), ["reviewer", "worker"])
    assert.equal((yield* service.controller.status("worker")).continuation, undefined)
  })
)
virtualTest(
  "a stop during the reviewer's turn is delivered when that turn ends",
  Effect.gen(function* () {
    const { pastes, report, service } = yield* setup()
    yield* report(1, reviewer, "working", "1")
    yield* report(0, worker, "working", "2")
    yield* report(0, worker, "done", "3")
    assert.equal(pastes(), 0)
    const waiting = yield* service.controller.status("worker")
    assert.equal(waiting.result._tag, "Failed")
    assert.equal(waiting.deferred?.outcome, "unknown")
    yield* report(1, reviewer, "done", "4")
    yield* Effect.sleep("1200 millis")
    assert.equal(pastes(), 1)
    assert.equal((yield* service.controller.status("worker")).result._tag, "HandedOff")
    yield* report(1, reviewer, "done", "5")
    yield* Effect.sleep("1200 millis")
    assert.equal(pastes(), 1)
  })
)
for (const change of ["working", "detach", "review"]) {
  virtualTest(
    `${change} cancels a waiting notification`,
    Effect.gen(function* () {
      const { pastes, report, service } = yield* setup()
      yield* report(1, reviewer, "working", "1")
      yield* report(0, worker, "working", "2")
      yield* report(0, worker, "done", "3")
      if (change === "working") yield* report(0, worker, "working", "4")
      else if (change === "detach") yield* service.controller.detach("worker")
      else yield* service.controller.review("worker")
      yield* report(1, reviewer, "done", "5")
      yield* Effect.sleep("1200 millis")
      assert.equal(pastes(), 0)
    })
  )
}
virtualTest(
  "an uncertain notification is never deferred",
  Effect.gen(function* () {
    const pastes = yield* Ref.make(0)
    const controller = yield* terminalController({
      verify: () => Effect.void,
      ready: () => Effect.void,
      paste: () => Ref.update(pastes, (n) => n + 1),
      enter: () => Effect.fail(new DeliveryError({ operation: "enter", cause: "lost receipt" }))
    })
    yield* controller.register(worker)
    yield* controller.register(reviewer)
    yield* controller.attach("worker", "reviewer")
    yield* controller.event("worker", { type: "stop", outcome: "completed" })
    yield* controller.confirm("worker", "codex", "completed")
    assert.equal((yield* controller.status("worker")).deferred, undefined)
    yield* controller.receiverReady("reviewer")
    yield* Effect.sleep("1200 millis")
    assert.equal(yield* Ref.get(pastes), 1)
  })
)
virtualTest(
  "moving a block between sessions keeps its binding and reports the stop missed meanwhile",
  Effect.gen(function* () {
    const { emit, pastes, report, service, statuses, watchers } = yield* setup()
    yield* report(0, worker, "working", "1")
    statuses.set("block:worker", [record("done", "2")])
    yield* emit(0, "block_closed", { block_id: "block:other" })
    assert.equal(watchers.length, 2)
    yield* emit(0, "block_closed", { block_id: "block:worker" })
    assert.equal(watchers[0]?.closed, true)
    assert.equal(watchers.length, 3)
    assert.equal(pastes(), 1)
    assert.equal((yield* service.controller.status("worker")).binding?.target.id, "reviewer")
  })
)
virtualTest(
  "a closed block keeps its registration and pair however long identity checks fail",
  Effect.gen(function* () {
    let reachable = true
    const { emit, pastes, service } = yield* setup(() =>
      reachable ? Effect.void : Effect.fail(new IdentityError({ cause: "no answer" }))
    )
    reachable = false
    yield* emit(0, "block_closed", { block_id: "block:worker" })
    yield* Effect.sleep("5 minutes")
    assert.deepEqual([...(yield* service.registrations)].sort(), ["reviewer", "worker"])
    assert.equal((yield* service.controller.status("worker")).binding?.target.id, "reviewer")
    assert.equal(pastes(), 0)
  }),
  "50 millis"
)
virtualTest(
  "rejections keep the underlying reason",
  Effect.sync(() => {
    const failure = new IdentityError({ cause: new IdentityFailure({ message: "Not a qualified claude executable" }) })
    assert.match(explain(failure), /Not a qualified claude executable/u)
    assert.equal(explain({ cause: { cause: "deep" } }), "deep")
  })
)
virtualTest(
  "Linux caller lookup selects the client side of the exact connection",
  Effect.sync(() => {
    const row = (local: string, remote: string, inode: string) =>
      `   0: ${local} ${remote} 01 00000000:00000000 00:00000000 00000000  1000        0 ${inode} 1`
    const table = [
      row("0100007F:C350", "0100007F:1CDF", "11"),
      row("0100007F:1CDF", "0100007F:C350", "22"),
      row("0100007F:C351", "0100007F:1CDF", "33")
    ].join("\n")
    assert.equal(socketInode(table, 50000, 7391), "11")
    assert.equal(socketInode(table, 50002, 7391), undefined)
  })
)
virtualTest(
  "container parsing rejects near matches",
  Effect.sync(() => {
    const named = [
      "docker exec -it jewel codex --no-daemon",
      "/usr/local/bin/docker exec -itu node -e A=other --workdir /w --detach-keys ctrl-x jewel codex",
      "docker container exec --user=node -t -i jewel codex resume other",
      "docker run --rm --name jewel -it image codex",
      "docker run --name=jewel -it image codex",
      "docker start -ai jewel",
      "docker attach jewel"
    ]
    for (const args of named) assert.equal(containerWord(args), "jewel", args)
    assert.equal(containerWord("docker exec -it -unode jewel codex"), "jewel")
    for (const args of ["docker", "docker exec -it", "docker run -it image", "docker compose exec web codex"])
      assert.equal(containerWord(args), undefined, args)
    // Another context addresses another daemon, so its container names do not apply.
    assert.equal(containerWord("docker --context remote exec -it jewel codex"), undefined)
  })
)
virtualTest(
  "supervise accepts only complete and known options",
  Effect.gen(function* () {
    const seen: unknown[] = []
    const command = Command.make("supervise", superviseFlags, (flags) => Effect.sync(() => seen.push(flags)))
    const run = (...args: readonly string[]) =>
      Effect.exit(Command.runWith(command, { version: "0" })(args).pipe(Effect.provide(CliPlatform)))
    yield* run("--worker", "recorded page", "--goal", "goal.md", "--start")
    assert.deepEqual(seen, [
      { worker: "recorded page", goal: "goal.md", conversation: undefined, start: true, rebind: false }
    ])
    for (const args of [
      [],
      ["--worker", "x"],
      ["--worker", "x", "--goal"],
      ["--worker", "", "--goal", "g"],
      ["--worker", "--start", "--goal", "g"],
      ["--worker", "x", "--worker", "y", "--goal", "g"],
      ["--goal", "g", "--worker", "x", "--force"],
      ["--goal", "g", "--worker", "x", "extra"]
    ])
      assert.equal((yield* run(...args))._tag, "Failure", args.join(" "))
    assert.equal(seen.length, 1)
  })
)
