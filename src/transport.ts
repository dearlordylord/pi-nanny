import { Data, Effect } from "effect"
import { execFile } from "node:child_process"
export const clientTimeout = 10000
export class CommandError extends Data.TaggedError("CommandError")<{
  readonly program: string
  readonly cause: unknown
}> {}
export function command(
  program: string,
  args: readonly string[],
  signal?: AbortSignal
): Effect.Effect<string, CommandError> {
  return Effect.callback<string, CommandError>((resume) => {
    const child = execFile(
      program,
      [...args],
      { timeout: 5000, maxBuffer: 1024 * 1024, ...(signal === undefined ? {} : { signal }) },
      (cause, stdout) => {
        resume(cause === null ? Effect.succeed(stdout) : Effect.fail(new CommandError({ program, cause })))
      }
    )
    return Effect.sync(() => {
      child.kill()
    })
  })
}
