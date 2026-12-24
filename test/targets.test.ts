import assert from "node:assert/strict"
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { delimiter, join } from "node:path"
import { Effect, Layer, Result } from "effect"
import { effectTest } from "./effect-test.js"
import { explain } from "../src/explain.js"
import { Rex, RexError } from "../src/rex.js"
import { resolveWorker } from "../src/targets.js"
const blocks = ["one", "two"].map((label) => ({
  block_id: `block:${label}`,
  label,
  creator_name: "com.superlogical.terminal"
}))
// Stands in for the rex executable, which lists the panes.
const listing = `#!/bin/sh
case "$*" in
  *session.list*) echo '{"sessions":[{"session_id":"s","label":"api"}]}' ;;
  *) echo '${JSON.stringify({ windows: [{ layers: [{ blocks }] }] })}' ;;
esac
`
const idle = [{ state: "idle", app: "claude-code", owner: { pid: 7 } }]
const rex = (broken: string | undefined, records: readonly object[] = idle) =>
  Layer.succeed(Rex, {
    watch: () => Effect.succeed(() => {}),
    request: (address, operation) =>
      address.blockId === broken
        ? Effect.fail(new RexError({ operation: operation.type, cause: "timeout" }))
        : Effect.succeed(
            JSON.stringify(operation.type === "status" ? { records } : { foreground: { pid: 7, name: "claude" } })
          )
  })
effectTest(
  "a pane that cannot be inspected never decides an ambiguous worker",
  Effect.gen(function* () {
    const directory = mkdtempSync(join(tmpdir(), "nny-targets-"))
    const path = process.env["PATH"]
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        process.env["PATH"] = path
        rmSync(directory, { recursive: true, force: true })
      })
    )
    writeFileSync(join(directory, "rex"), listing)
    chmodSync(join(directory, "rex"), 0o755)
    process.env["PATH"] = `${directory}${delimiter}${path}`
    for (const [broken, message] of [
      [undefined, /Found 2/u],
      ["block:one", /Could not inspect api \/ one/u]
    ] as const) {
      const chosen = yield* Effect.result(resolveWorker("local", "api", undefined).pipe(Effect.provide(rex(broken))))
      assert.match(Result.isFailure(chosen) ? explain(chosen.failure) : "", message)
    }
    const prompting = rex(undefined, [{ id: "startup/trust", state: "blocked" }])
    const waiting = yield* Effect.flip(resolveWorker("local", "one", undefined).pipe(Effect.provide(prompting)))
    assert.match(explain(waiting), /api \/ one \(block:one\) waits at a trust, login or other startup prompt/u)
  })
)
