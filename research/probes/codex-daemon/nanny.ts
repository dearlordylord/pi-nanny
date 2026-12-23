import { Effect, Schema } from "effect"
import { resolve } from "node:path"
import { stripVTControlCharacters } from "node:util"
import { CodexDaemon, CodexDaemonLive } from "../../../src/codex-daemon.js"
import { client, serve } from "../../../src/http.js"
import { makeService } from "../../../src/service.js"
import { rexFixture } from "../../../test/rex-fixture.js"
import { eventually, expectEqual, fail } from "./check.js"
import { mac, run } from "./host.js"
import type { Host } from "./host.js"

const supervisor = "supervisor"
const Status = Schema.fromJsonString(
  Schema.Struct({
    result: Schema.Struct({
      instance: Schema.Struct({ threadId: Schema.String }),
      candidate: Schema.optional(Schema.Struct({ outcome: Schema.String })),
      result: Schema.Struct({ _tag: Schema.String, message: Schema.optional(Schema.String) })
    })
  })
)

/** What a paste tells the supervisor. Anything but the promised notice is kept as it came. */
function notice(paste: string) {
  const text = stripVTControlCharacters(paste)
  const [, source, outcome] = /^\[nanny (\S+)\] Source stopped \((\w+)\).* nanny capture \1$/u.exec(text) ?? []
  return source === undefined ? text : `${source} ${outcome}`
}

/** The real controller and CLI, with a recorded terminal in place of the supervisor's pane. */
export const makeNanny = Effect.gen(function* () {
  const rex = rexFixture({ codex: yield* CodexDaemon.pipe(Effect.provide(CodexDaemonLive)) })
  const service = yield* makeService.pipe(Effect.provide(rex.layer))
  const address = (yield* serve(0, service)).address()
  if (address === null || typeof address === "string") return yield* fail("The controller has no port")
  const url = `http://127.0.0.1:${address.port}`
  const receiver = (state: "idle" | "working") =>
    Effect.sync(() =>
      rex.statuses.set(supervisor, [{ state, effective_app: "claude-code", owner: { pid: 1 }, updated_at: "1" }])
    )
  yield* receiver("idle")
  yield* client(
    {
      op: "register",
      instance: {
        id: supervisor,
        kind: "claude",
        address: { server: "fixture", sessionId: "fixture", blockId: supervisor },
        identity: { _tag: "Native", pid: 1, start: "fixture", executable: "claude", tty: "fixture" }
      }
    },
    url
  )
  const cli = (...args: readonly string[]) =>
    run(mac, "env", `NANNY_URL=${url}`, "node", resolve("dist/cli.js"), ...args)
  const status = (id: string) =>
    cli("status", id).pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(Status)),
      Effect.map(({ result }) => result)
    )
  const writes = () =>
    rex.requests.flatMap(({ operation }) =>
      operation.type === "paste" ? [notice(operation.data)] : operation.type === "enter" ? ["enter"] : []
    )
  let expected: readonly string[] = []
  // Every check compares all writes so far, so a late duplicate fails the next one.
  const nothingMore = Effect.suspend(() => expectEqual("writes to the supervisor", writes(), expected))
  return {
    port: address.port,
    cli,
    status,
    receiver,
    nothingMore,
    attach: (id: string) => cli("attach", id, supervisor),
    receives: (id: string, outcome: string) =>
      Effect.gen(function* () {
        expected = [...expected, `${id} ${outcome}`, "enter"]
        yield* eventually(
          `notice "${id} ${outcome}"`,
          Effect.sync(() => (writes().length >= expected.length ? true : undefined))
        )
        yield* nothingMore
      }),
    /** Accepts whatever arrived since the last check, for the one scenario with more than one right answer. */
    takeWrites: Effect.sync(() => {
      const added = writes().slice(expected.length)
      expected = writes()
      return added
    })
  }
})

/** The built CLI where the worker can run it. A container has no mount of this repository. */
export const installCli = Effect.fn("installCli")(function* (host: Host) {
  if (host.containerId === undefined) return `node ${resolve("dist/cli.js")}`
  const bundle = `${host.root}/nanny`
  yield* run(host, "mkdir", bundle)
  yield* run(
    mac,
    "sh",
    "-c",
    'tar -chf - dist package.json node_modules/effect/package.json node_modules/effect/dist node_modules/ws | docker exec -i "$0" tar -xf - -C "$1"',
    host.containerId,
    bundle
  )
  return `node ${bundle}/dist/cli.js`
})
