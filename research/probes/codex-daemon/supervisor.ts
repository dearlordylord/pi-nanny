import { Effect } from "effect"
import { eventually, expectEqual } from "./check.js"
import type { makeDaemon } from "./daemon.js"
import { hold, say, shell } from "./fixture.js"
import type { makeFixture } from "./fixture.js"
import { run, write } from "./host.js"
import type { Host } from "./host.js"
import { notice, quiet } from "./nanny.js"
import type { makeNanny } from "./nanny.js"
import type { connectOwner } from "./owner.js"

interface Probe {
  readonly cli: string
  readonly daemon: Effect.Success<ReturnType<typeof makeDaemon>>
  readonly fixture: Effect.Success<typeof makeFixture>
  readonly host: Host
  readonly nanny: Effect.Success<typeof makeNanny>
  readonly owner: Effect.Success<ReturnType<typeof connectOwner>>
  readonly scenario: <A, E, R>(name: string, check: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>
  readonly work: string
  readonly workers: { readonly a: string; readonly b: string }
}

/** A prompt hook that can hold a text back after Codex took it and before the conversation has it. */
const makeGate = Effect.fn("makeGate")(function* (host: Host) {
  const closed = `${host.root}/closed`
  const waiting = `${host.root}/waiting`
  const script = `${host.root}/gate.sh`
  yield* write(
    host,
    script,
    `[ -e ${closed} ] || exit 0; touch ${waiting}; while [ -e ${closed} ]; do sleep 0.05; done`
  )
  const hooks = [{ hooks: [{ type: "command", command: `sh ${script}` }] }]
  yield* write(host, `${host.root}/home/hooks.json`, JSON.stringify({ hooks: { UserPromptSubmit: hooks } }))
  return {
    close: Effect.andThen(run(host, "rm", "-f", waiting), run(host, "touch", closed)),
    open: run(host, "rm", "-f", closed),
    holds: eventually(
      "text at the prompt hook",
      run(host, "test", "-e", waiting).pipe(
        Effect.as(true),
        Effect.catch(() => Effect.undefined)
      )
    )
  }
})

export const superviseFromThread = Effect.fn("superviseFromThread")(function* (probe: Probe) {
  const { cli, daemon, fixture, host, nanny, owner, scenario, work, workers } = probe
  const gate = yield* makeGate(host)
  const chief = yield* owner.startThread(work, { bypass_hook_trust: true, features: { hooks: true } })
  const ends = Effect.fn("ends")(function* (turn: string, status = "completed") {
    yield* expectEqual("turn end", yield* owner.turnEnd(turn), status)
  })
  const stops = (thread: string) => Effect.flatMap(owner.startTurn(thread, say), (turn) => ends(turn))
  const shows = (id: string, tag: string) =>
    eventually(
      `${id} ${tag}`,
      nanny
        .status(id)
        .pipe(
          Effect.map((now) => ((now.deferred === undefined ? now.result._tag : "Waiting") === tag ? true : undefined))
        )
    )
  const chiefTurn = (status: string) =>
    eventually(
      `${status} turn of the supervisor`,
      owner.latestTurn(chief).pipe(Effect.map((turn) => (turn?.status === status ? turn.id : undefined)))
    )
  let expected: readonly string[] = []
  const nothingMore = Effect.gen(function* () {
    yield* expectEqual("notices to the supervisor", (yield* fixture.notices).map(notice).sort(), expected)
    yield* nanny.nothingMore
  })
  const receives = Effect.fn("receives")(function* (...ids: readonly string[]) {
    expected = [...expected, ...ids.map((id) => `${id} completed`)].sort()
    for (const id of ids) yield* shows(id, "HandedOff")
    yield* chiefTurn("completed")
    yield* Effect.sleep(quiet)
    yield* nothingMore
  })

  yield* scenario(
    "a supervisor enrolls itself from its own thread and is told of a stop while idle",
    Effect.gen(function* () {
      yield* write(host, `${work}/chief.json`, JSON.stringify({ id: "chief", kind: "codex", daemon: daemon.endpoint }))
      yield* ends(yield* owner.startTurn(chief, shell(`${cli} enroll ${work}/chief.json`)))
      for (const id of Object.keys(workers)) yield* nanny.attach(id, "chief")
      yield* stops(workers.a)
      yield* receives("a")
    })
  )
  yield* scenario(
    "a notice waits for a busy supervisor",
    Effect.gen(function* () {
      const busy = yield* owner.startTurn(chief, hold)
      yield* fixture.holds(1)
      yield* stops(workers.a)
      yield* shows("a", "Waiting")
      yield* Effect.sleep(quiet)
      yield* nothingMore
      yield* shows("a", "Waiting")
      yield* fixture.release
      yield* ends(busy)
      yield* receives("a")
    })
  )
  yield* scenario(
    "a notice whose turn is interrupted before it arrives is sent again",
    Effect.gen(function* () {
      yield* gate.close
      yield* stops(workers.a)
      yield* gate.holds
      const interrupted = yield* chiefTurn("inProgress")
      yield* owner.interrupt(chief, interrupted)
      yield* ends(interrupted, "interrupted")
      yield* nothingMore
      yield* gate.open
      yield* receives("a")
      yield* expectEqual("a turn of its own", (yield* chiefTurn("completed")) === interrupted, false)
    })
  )
  yield* scenario(
    "two workers that stop together both reach the supervisor",
    Effect.gen(function* () {
      const turns = [yield* owner.startTurn(workers.a, hold), yield* owner.startTurn(workers.b, hold)]
      yield* fixture.holds(turns.length)
      yield* fixture.release
      for (const turn of turns) yield* ends(turn)
      yield* receives("a", "b")
    })
  )
  yield* scenario(
    "a connection lost while a notice waits, or right after it was sent, costs and repeats nothing",
    Effect.gen(function* () {
      const busy = yield* owner.startTurn(chief, hold)
      yield* fixture.holds(1)
      yield* stops(workers.a)
      yield* shows("a", "Waiting")
      yield* daemon.link.sever
      yield* daemon.link.released
      yield* fixture.release
      yield* ends(busy)
      yield* nothingMore
      yield* daemon.link.restore
      yield* receives("a")

      yield* gate.close
      yield* stops(workers.a)
      yield* gate.holds
      yield* daemon.link.sever
      yield* daemon.link.released
      const sent = yield* chiefTurn("inProgress")
      yield* gate.open
      yield* ends(sent)
      yield* daemon.link.restore
      yield* receives("a")
      yield* expectEqual("the only turn", yield* chiefTurn("completed"), sent)
    })
  )
  yield* nanny.cli("remove", "chief")
})
