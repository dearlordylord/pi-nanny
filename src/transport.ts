import { Effect } from "effect"
import { execFile } from "node:child_process"
import { promisify } from "node:util"
import type { RexAddress } from "./model.js"
const execute = promisify(execFile)
export function command(program: string, args: readonly string[]): Promise<string> {
  return Effect.runPromise(
    Effect.tryPromise(async () => {
      const result = await execute(program, [...args], { timeout: 5000, maxBuffer: 1024 * 1024 })
      return result.stdout
    })
  )
}
export function rexCall(address: RexAddress, args: readonly string[]): Promise<string> {
  return command("rex", ["--server", address.server, ...args, "-s", address.sessionId, "-b", address.blockId])
}
