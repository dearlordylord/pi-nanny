import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { dirname } from "node:path"
import { Effect } from "effect"
import { SetupError } from "./setup-error.js"
const attempts = 240
const pause = "250 millis"
function take(path: string): boolean {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  try {
    writeFileSync(path, String(process.pid), { flag: "wx", mode: 0o600 })
    return true
  } catch {
    if (!running(holder(path))) rmSync(path, { force: true })
    return false
  }
}
// The holder writes its ID just after it creates the file, so an empty file is still held.
function holder(path: string): number {
  try {
    return Number(readFileSync(path, "utf8") || process.pid)
  } catch {
    return process.pid
  }
}
function running(pid: number): boolean {
  try {
    return process.kill(pid, 0)
  } catch {
    return false
  }
}
export const holdLock = (path: string) =>
  Effect.acquireRelease(
    Effect.gen(function* () {
      for (let attempt = 0; attempt < attempts; attempt++) {
        const taken = yield* Effect.try({
          try: () => take(path),
          catch: (cause) => new SetupError({ message: `Cannot lock ${path}`, cause })
        })
        if (taken) return
        yield* Effect.sleep(pause)
      }
      return yield* new SetupError({ message: `Another nanny setup is running; see ${path}` })
    }),
    () => Effect.sync(() => rmSync(path, { force: true }))
  )
