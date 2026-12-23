import { Effect, Layer } from "effect"
import { CodexDaemon } from "../src/codex-daemon.js"
import type { IdentityApi } from "../src/identity.js"
import { Identity } from "../src/identity.js"
import { Rex, RexError } from "../src/rex.js"
import type { RexOperation } from "../src/rex.js"
import type { RexAddress } from "../src/model.js"
import type { StatusRecord } from "../src/runtime.js"
export function rexFixture(
  hooks: {
    readonly verify?: IdentityApi["verify"]
    readonly request?: (address: RexAddress, operation: RexOperation) => void
    readonly codex?: CodexDaemon["Service"]
  } = {}
) {
  const observe = hooks.request ?? (() => {})
  const requests: { address: RexAddress; operation: RexOperation }[] = []
  const watchers: { address: RexAddress; receive: (event: unknown) => void; lost: () => void; closed: boolean }[] = []
  const statuses = new Map<string, readonly StatusRecord[]>()
  const captures = new Map<string, string>()
  const failures = new Map<RexOperation["type"], string>()
  const rexLayer = Layer.succeed(Rex, {
    request: (address, operation) =>
      Effect.suspend(() => {
        requests.push({ address, operation })
        observe(address, operation)
        const failure = failures.get(operation.type)
        if (failure !== undefined) return Effect.fail(new RexError({ operation: operation.type, cause: failure }))
        switch (operation.type) {
          case "status":
            return Effect.succeed(JSON.stringify({ records: statuses.get(address.blockId) ?? [] }))
          case "capture":
            return Effect.succeed(capture(captures, address.blockId))
          case "paste":
            return Effect.succeed(JSON.stringify({ bytes_written: Buffer.byteLength(operation.data) }))
          case "enter":
            return Effect.succeed("{}")
          case "process":
            return Effect.succeed(
              JSON.stringify({ child: { pid: 1, name: "codex" }, foreground: { pid: 1, name: "codex" } })
            )
        }
      }),
    watch: (address, receive, lost) =>
      Effect.sync(() => {
        const watcher = { address, receive, lost, closed: false }
        watchers.push(watcher)
        return () => {
          watcher.closed = true
        }
      })
  })
  const identityLayer = Layer.succeed(Identity, {
    verify: hooks.verify ?? (() => Effect.void),
    attest: () => Effect.void,
    owner: (instance) => Effect.succeed(instance)
  })
  const codexLayer = Layer.succeed(
    CodexDaemon,
    hooks.codex ?? { open: () => Effect.die("This test has no Codex daemon") }
  )
  return {
    layer: Layer.mergeAll(rexLayer, identityLayer, codexLayer),
    requests,
    watchers,
    statuses,
    captures,
    failures
  }
}

function capture(captures: ReadonlyMap<string, string>, key: string): string {
  return captures.get(key) ?? "❯\n────"
}
