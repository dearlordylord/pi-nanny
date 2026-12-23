import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
const canonical =
  /^import \{ Effect \} from ["']effect["'];?\s*export const piCommand = \(effect: Effect\.Effect<void, unknown>\) => Effect\.runPromise\(effect\);?\s*$/u
assert.match(
  readFileSync("src/pi-sdk.ts", "utf8").trim(),
  canonical,
  "The approved Pi SDK bridge must exist with exactly its audited implementation"
)
