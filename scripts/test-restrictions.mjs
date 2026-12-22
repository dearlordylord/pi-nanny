import assert from "node:assert/strict"
import { mkdtempSync, writeFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { spawnSync } from "node:child_process"
const directory = mkdtempSync(join(tmpdir(), "robonanny-restrictions-"))
const cases = [
  ["export const Bad = class {}", "Business classes"],
  ["const { runPromise: execute } = Effect", "Restricted Effect API destructuring"],
  ["import { runPromise as execute } from 'effect/Effect'", "Restricted Effect API imports"],
  ["const { decodeUnknownSync: decode } = Schema", "Restricted Effect API destructuring"],
  ["export const bad = Effect[key]", "Dynamic Effect namespace"],
  ["export async function bad() {}", "async functions"],
  ["export function bad() { throw new Error() }", "typed Effect failures"],
  ["export type Bad = Promise<void>", "Authored Promise"],
  ["import { Effect } from 'effect'; export const bad = Effect.runPromise", "Promise runners"],
  ["import { Schema } from 'effect'; export const bad = Schema.decodeUnknownSync", "effectful schema"],
  ["export class Bad {}", "Business classes"],
  ["export const bad = null as unknown as string", "Type assertions"],
  ["export const bad = value!", "Non-null assertions"]
]
const invoke = (source) => {
  const path = join(directory, "fixture.ts")
  writeFileSync(path, source)
  return spawnSync(resolve("node_modules/.bin/oxlint"), ["-c", resolve(".oxlintrc.json"), path], { encoding: "utf8" })
}
try {
  for (const [source, expected] of cases) {
    const result = invoke(source)
    assert.notEqual(result.status, 0, expected)
    assert.ok((result.stdout + result.stderr).includes(expected), result.stdout + result.stderr)
  }
  const clear = invoke('import { Effect } from "effect"; export const okay = Effect.succeed(1)')
  assert.equal(clear.status, 0, clear.stdout + clear.stderr)
  process.stdout.write(
    `Restriction sensitivity: ${cases.length} prohibited cases rejected; clear Effect case accepted.\n`
  )
} finally {
  rmSync(directory, { recursive: true, force: true })
}
