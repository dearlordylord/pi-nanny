import assert from "node:assert/strict"
import { Effect, Result } from "effect"
import { effectTest } from "./effect-test.js"
import { findAncestor } from "../src/process-tree.js"
import type { AncestorProcess } from "../src/process-tree.js"
import { qualifyAgent } from "../src/identity.js"
const npm = "/usr/local/share/npm-global/lib/node_modules/@anthropic-ai/claude-code/bin/claude.exe"
const accepted = [
  npm,
  "/opt/homebrew/lib/node_modules/@anthropic-ai/claude-code/bin/claude.exe",
  "/usr/local/bin/claude",
  "/home/node/.local/share/claude/versions/2.1.357"
]
const rejected = [
  "/tmp/claude.exe",
  "claude.exe",
  `${npm}.bak`,
  `${npm}.old`,
  `${npm} (deleted)`,
  "/tmp/@anthropic-ai/claude-code/bin/claude.exe",
  "/lib/node_modules/@other/claude-code/bin/claude.exe",
  "/bin/sh",
  "/usr/bin/node"
]
const ancestorOf = (executable: string, args = "claude") => {
  const table = new Map<number, AncestorProcess>([
    [30, { executable: "/bin/sh", args: `sh -c ${npm} runtime-hook`, parent: 20 }],
    [20, { executable, args, parent: 1 }]
  ])
  return findAncestor(["claude"], 30, (pid) => {
    const row = table.get(pid)
    return row === undefined ? Effect.fail("missing process") : Effect.succeed(row)
  })
}
effectTest(
  "npm Claude Code qualifies in ancestor lookup and runtime verification",
  Effect.gen(function* () {
    for (const executable of accepted) {
      for (const args of ["claude", `${executable} --resume`]) {
        assert.deepEqual(yield* ancestorOf(executable, args), { kind: "claude", pid: 20 })
        yield* qualifyAgent("claude", executable, args)
      }
    }
  })
)
effectTest(
  "other claude.exe files, backups and shell wrappers are rejected with the observed executable",
  Effect.gen(function* () {
    for (const executable of rejected) {
      const ancestor = yield* Effect.result(ancestorOf(executable))
      assert.ok(Result.isFailure(ancestor), executable)
      assert.ok(String(ancestor.failure).includes(executable))
      const runtime = yield* Effect.result(qualifyAgent("claude", executable, npm))
      assert.ok(Result.isFailure(runtime), executable)
      assert.ok(String(runtime.failure).includes(executable))
    }
  })
)
