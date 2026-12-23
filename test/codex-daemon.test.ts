import assert from "node:assert/strict"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Effect, Fiber, Stream } from "effect"
import { TestClock } from "effect/testing"
import { CodexDaemon, CodexDaemonLive, TurnId } from "../src/codex-daemon.js"
import type { DaemonThread } from "../src/model.js"
import { refusal, serveDaemon, statusChanged, threadId, turn } from "./codex-server.js"
import type { Answer } from "./codex-server.js"
import { effectTest } from "./effect-test.js"

const open = (thread: DaemonThread) =>
  CodexDaemon.use((daemon) => daemon.open(thread)).pipe(Effect.provide(CodexDaemonLive))
function reasonOf(effect: Effect.Effect<unknown, { readonly reason: string; readonly message: string }>) {
  return effect.pipe(
    Effect.match({ onFailure: ({ message, reason }) => `${reason}: ${message}`, onSuccess: () => "Success" })
  )
}
effectTest(
  "the handshake identifies a passive client before it reads the turn and then the status",
  Effect.gen(function* () {
    const daemon = yield* serveDaemon()
    const connection = yield* open(daemon.thread)
    assert.deepEqual(yield* connection.snapshot, {
      status: { type: "idle" },
      turn: { id: "t1", status: "completed", startedAt: 6, completedAt: 7, error: null }
    })
    assert.deepEqual(
      daemon.received.map(({ method }) => method),
      ["initialize", "initialized", "thread/turns/list", "thread/read"]
    )
    assert.partialDeepStrictEqual(daemon.received[0], {
      params: { clientInfo: { name: "codex_app_server_daemon", title: "RoboNanny" } }
    })
    assert.deepEqual(daemon.received[2]?.params, { threadId, limit: 1, itemsView: "notLoaded" })
  })
)
effectTest(
  "only this thread's status events are changes, and server requests are left for the user's client",
  Effect.gen(function* () {
    const daemon = yield* serveDaemon()
    const connection = yield* open(daemon.thread)
    let changes = 0
    yield* connection.hints.pipe(
      Stream.runForEach(() =>
        Effect.sync(() => {
          changes += 1
        })
      ),
      Effect.forkScoped
    )
    daemon.say(statusChanged("01a2a3b9-0000-7273-8aeb-000000000002"))
    daemon.say({ id: 1, method: "item/commandExecution/requestApproval", params: { threadId } })
    daemon.say({ method: "turn/completed", params: { threadId } })
    daemon.say("not json")
    yield* Effect.sleep("30 millis")
    assert.equal(changes, 0)
    daemon.say(statusChanged(threadId))
    yield* Effect.sleep("30 millis")
    assert.equal(changes, 1)
    assert.equal(yield* reasonOf(connection.snapshot), "Success")
    assert.equal(
      daemon.received.some(({ id, method }) => id === undefined && method !== "initialized"),
      false
    )
  })
)
effectTest(
  "a server request cannot answer our request with the same id",
  Effect.gen(function* () {
    const daemon = yield* serveDaemon({
      "thread/read": ({ id }, client) => {
        client.send(JSON.stringify({ id, method: "item/tool/requestUserInput", params: { threadId } }))
        return { result: { thread: { status: { type: "active", activeFlags: ["waitingOnUserInput"] } } } }
      }
    })
    const connection = yield* open(daemon.thread)
    assert.deepEqual((yield* connection.snapshot).status, { type: "active", activeFlags: ["waitingOnUserInput"] })
  })
)
effectTest(
  "server refusals keep their message and are not a lost connection",
  Effect.gen(function* () {
    const daemon = yield* serveDaemon({ "thread/turns/list": () => refusal(-32600, "no rollout found") })
    const connection = yield* open(daemon.thread)
    assert.equal(yield* reasonOf(connection.snapshot), "Refused: no rollout found")
    const unknown = yield* serveDaemon({
      "thread/read": () => ({ result: { thread: { status: { type: "hibernating" } } } })
    })
    assert.match(yield* reasonOf((yield* open(unknown.thread)).snapshot), /^Refused: Unrecognized thread\/read reply/u)
  })
)
effectTest(
  "a dropped connection fails the pending read, later reads and the change stream",
  Effect.gen(function* () {
    const daemon = yield* serveDaemon({ "thread/read": () => undefined })
    const connection = yield* open(daemon.thread)
    const changes = yield* Effect.forkScoped(reasonOf(Stream.runDrain(connection.hints)))
    const pending = yield* Effect.forkScoped(reasonOf(connection.snapshot))
    yield* Effect.sleep("30 millis")
    for (const client of daemon.clients) client.terminate()
    for (const outcome of [
      yield* Fiber.join(pending),
      yield* Fiber.join(changes),
      yield* reasonOf(connection.snapshot)
    ])
      assert.match(outcome, /^Lost: No connection to the Codex daemon at /u)
  }).pipe(Effect.timeout("2 seconds"))
)
effectTest(
  "a daemon that stops answering counts as lost",
  Effect.gen(function* () {
    const daemon = yield* serveDaemon({ "thread/read": () => undefined })
    const connection = yield* open(daemon.thread)
    const pending = yield* Effect.forkScoped(reasonOf(connection.snapshot))
    yield* TestClock.withLive(Effect.sleep("30 millis"))
    yield* TestClock.adjust("5 seconds")
    assert.match(yield* Fiber.join(pending), /^Lost: /u)
  }).pipe(Effect.provide(TestClock.layer()))
)
for (const answering of [true, false]) {
  effectTest(
    `an idle connection to a daemon that ${answering ? "still answers stays open" : "stopped answering is lost"}`,
    Effect.gen(function* () {
      const daemon = yield* serveDaemon()
      const connection = yield* open(daemon.thread)
      const changes = yield* Effect.forkScoped(reasonOf(Stream.runDrain(connection.hints)))
      if (!answering) daemon.silenceCurrentClients()
      for (let elapsed = 0; elapsed < 20; elapsed += 5) {
        assert.equal(changes.pollUnsafe(), undefined)
        yield* TestClock.adjust("5 seconds")
        yield* TestClock.withLive(Effect.sleep("30 millis"))
      }
      if (answering) assert.equal(changes.pollUnsafe(), undefined)
      else assert.match(yield* Fiber.join(changes), /^Lost: /u)
      assert.equal(daemon.received.filter(({ method }) => method === "thread/turns/list").length, 0)
    }).pipe(Effect.provide(TestClock.layer()))
  )
}
effectTest(
  "a missing socket is a lost connection that names the path",
  Effect.gen(function* () {
    const missing: DaemonThread = {
      id: "worker",
      kind: "codex",
      daemon: { socketPath: join(tmpdir(), "nanny-missing.sock") },
      threadId
    }
    assert.match(yield* reasonOf(Effect.scoped(open(missing))), /^Lost: .*nanny-missing\.sock/u)
  }).pipe(Effect.timeout("2 seconds"))
)
effectTest(
  "closing the scope disconnects from the daemon",
  Effect.gen(function* () {
    const daemon = yield* serveDaemon()
    yield* Effect.scoped(
      Effect.gen(function* () {
        yield* (yield* open(daemon.thread)).snapshot
        assert.equal(daemon.clients.size, 1)
      })
    )
    yield* Effect.sleep("30 millis")
    assert.equal(daemon.clients.size, 0)
  })
)

effectTest(
  "a turn is started with the text and its marker, and with no setting of the thread",
  Effect.gen(function* () {
    const daemon = yield* serveDaemon({
      "turn/start": () => ({ result: { turn: { ...turn, id: "t2", status: "inProgress", completedAt: null } } })
    })
    assert.equal(yield* (yield* open(daemon.thread)).startTurn("Read this", "m1"), "t2")
    assert.deepEqual(daemon.received.at(-1)?.params, {
      threadId,
      input: [{ type: "text", text: "Read this" }],
      clientUserMessageId: "m1"
    })
  })
)
effectTest(
  "a slow start is waited for, and only the end of its connection loses the reply",
  Effect.gen(function* () {
    const slow: { id?: number | undefined } = {}
    const daemon = yield* serveDaemon({
      "turn/start": ({ id }) => {
        slow.id = id
        return undefined
      }
    })
    const connection = yield* open(daemon.thread)
    for (const ending of ["reply", "disconnect"]) {
      const pending = yield* Effect.forkScoped(reasonOf(connection.startTurn("Read this", "m1")))
      for (let elapsed = 0; elapsed < 10; elapsed += 5) {
        yield* TestClock.withLive(Effect.sleep("30 millis"))
        yield* TestClock.adjust("5 seconds")
      }
      assert.equal(pending.pollUnsafe(), undefined)
      if (ending === "reply") daemon.say({ id: slow.id, result: { turn } })
      else for (const client of daemon.clients) client.terminate()
      assert.match(yield* TestClock.withLive(Fiber.join(pending)), ending === "reply" ? /^Success$/u : /^Lost: /u)
    }
  }).pipe(Effect.provide(TestClock.layer()))
)
const spoken = (clientId: string | null) => ({ type: "userMessage", id: `i-${clientId}`, clientId, content: [] })
effectTest(
  "a marker is found on any page of its own turn, and in no other turn",
  Effect.gen(function* () {
    const daemon = yield* serveDaemon({
      "thread/items/list": ({ params }) => {
        if (params?.["turnId"] !== "t1") return { result: { data: [], nextCursor: null } }
        return params["cursor"] === "next"
          ? { result: { data: [{ item: spoken("m1") }], nextCursor: null } }
          : { result: { data: [{ item: spoken(null) }, { item: { type: "reasoning" } }], nextCursor: "next" } }
      }
    })
    const connection = yield* open(daemon.thread)
    assert.equal(yield* connection.turnHolds(TurnId.make("t1"), "m1"), true)
    assert.equal(yield* connection.turnHolds(TurnId.make("t1"), "m2"), false)
    assert.equal(yield* connection.turnHolds(TurnId.make("t2"), "m1"), false)
  })
)
effectTest(
  "a legacy thread without paged items shows the same markers",
  Effect.gen(function* () {
    const daemon = yield* serveDaemon({
      "thread/items/list": () => refusal(-32601, "thread/items/list is not supported yet"),
      "thread/turns/list": ({ params }) => ({
        result: {
          data: [
            { ...turn, id: "t2", items: [] },
            { ...turn, items: params?.["itemsView"] === "full" ? [spoken(null), spoken("m1")] : [] }
          ]
        }
      })
    })
    const connection = yield* open(daemon.thread)
    assert.deepEqual(
      (yield* connection.recentTurns).map(({ id }) => id),
      ["t2", "t1"]
    )
    assert.equal(yield* connection.turnHolds(TurnId.make("t1"), "m1"), true)
    assert.equal(yield* connection.turnHolds(TurnId.make("t1"), "m2"), false)
    assert.equal(yield* connection.turnHolds(TurnId.make("t2"), "m1"), false)
  })
)

const items = [
  {
    type: "userMessage",
    id: "i1",
    content: [
      { type: "text", text: "Fix the build", text_elements: [] },
      { type: "image", url: "data:" }
    ]
  },
  { type: "reasoning", id: "i2", summary: [], content: [] },
  {
    type: "commandExecution",
    id: "i3",
    command: "pnpm build",
    status: "failed",
    exitCode: 2,
    aggregatedOutput: "\u001b[31mTS2322\u001b[0m"
  },
  { type: "agentMessage", id: "i4", text: "The build is broken" }
]
const expected = `thread ${threadId}: active (waitingOnApproval)
turn t1: inProgress
error: quota exceeded

userMessage: Fix the build
[image]

[reasoning]

$ pnpm build
TS2322
[failed, exit 2]

agentMessage: The build is broken
`
const paused: Readonly<Record<string, Answer>> = {
  "thread/turns/list": () => ({
    result: { data: [{ ...turn, status: "inProgress", completedAt: null, error: { message: "quota exceeded" } }] }
  }),
  "thread/read": () => ({ result: { thread: { status: { type: "active", activeFlags: ["waitingOnApproval"] } } } })
}
effectTest(
  "the transcript shows the pause, the error, messages and commands in order",
  Effect.gen(function* () {
    const daemon = yield* serveDaemon({
      ...paused,
      "thread/items/list": () => ({ result: { data: items.map((item) => ({ turnId: "t1", item })).reverse() } })
    })
    assert.equal(yield* (yield* open(daemon.thread)).transcript, expected)
    assert.partialDeepStrictEqual(daemon.received.at(-1)?.params, { threadId, turnId: "t1", sortDirection: "desc" })
  })
)
effectTest(
  "a legacy thread without paged items yields the same transcript",
  Effect.gen(function* () {
    const daemon = yield* serveDaemon({
      ...paused,
      "thread/turns/list": ({ params }) => ({
        result: {
          data: [
            {
              ...turn,
              status: "inProgress",
              completedAt: null,
              error: { message: "quota exceeded" },
              items: params?.["itemsView"] === "full" ? items : []
            }
          ]
        }
      }),
      "thread/items/list": () => refusal(-32601, "list_items is not supported")
    })
    assert.equal(yield* (yield* open(daemon.thread)).transcript, expected)
  })
)
for (const { commands, keepsStart } of [
  { commands: 1, keepsStart: true },
  { commands: 48, keepsStart: false }
]) {
  effectTest(
    `a transcript with ${commands} long outputs stays bounded and keeps the newest text`,
    Effect.gen(function* () {
      const command = {
        type: "commandExecution",
        command: "yes",
        status: "completed",
        exitCode: 0,
        aggregatedOutput: `${"y\n".repeat(32768)}LAST LINE`
      }
      const daemon = yield* serveDaemon({
        "thread/items/list": () => ({
          result: {
            data: [
              { item: { type: "agentMessage", text: "Finished" } },
              ...Array.from({ length: commands }, () => ({ item: command })),
              { item: { type: "agentMessage", text: "Started" } }
            ]
          }
        })
      })
      const transcript = yield* (yield* open(daemon.thread)).transcript
      assert.ok(transcript.length < 33000, String(transcript.length))
      assert.match(transcript, /^thread .*: idle\nturn t1: completed\n/u)
      assert.match(transcript, /LAST LINE\n\[completed, exit 0\]\n\nagentMessage: Finished\n$/u)
      assert.equal(transcript.includes("agentMessage: Started"), keepsStart)
    })
  )
}
