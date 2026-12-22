import { Effect } from "effect"
import { execFile } from "node:child_process"
import { promisify } from "node:util"
const execute = promisify(execFile)
export function command(program: string, args: readonly string[], signal?: AbortSignal): Promise<string> {
  return Effect.runPromise(
    Effect.tryPromise(async () => {
      const result = await execute(program, [...args], { timeout: 5000, maxBuffer: 1024 * 1024, signal })
      return result.stdout
    })
  )
}
