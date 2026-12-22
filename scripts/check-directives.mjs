import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
const paths = (directory) =>
  readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name)
    return entry.isDirectory() ? paths(path) : /\.[cm]?[jt]sx?$/u.test(entry.name) ? [path] : []
  })
const forbidden = new RegExp("\\b(?:eslint|oxlint)" + "-disable\\b", "u")
const violations = ["src", "test", "research", "scripts"]
  .flatMap(paths)
  .filter((path) => forbidden.test(readFileSync(path, "utf8")))
for (const path of violations) process.stderr.write(`${path}: lint suppression directives are prohibited\n`)
process.exitCode = violations.length === 0 ? 0 : 1
