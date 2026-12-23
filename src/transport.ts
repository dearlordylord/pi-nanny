import { Data, Effect, Schema } from "effect"
import { execFile } from "node:child_process"
import type { ExecFileException } from "node:child_process"
export class CommandError extends Data.TaggedError("CommandError")<{
  readonly program: string
  readonly cause: unknown
}> {}
// Dates and file names from ps and lsof follow the locale and time zone, which differ between a hook and the controller.
const neutral = { LC_ALL: "en_US.UTF-8", TZ: "UTC" }
export const processCommand = (program: "ps" | "lsof", args: readonly string[]) =>
  command(program, args, undefined, neutral)
export function command(
  program: string,
  args: readonly string[],
  signal?: AbortSignal,
  environment: Readonly<Record<string, string>> = {}
): Effect.Effect<string, CommandError> {
  return Effect.callback<string, CommandError>((resume) => {
    const child = execFile(
      program,
      [...args],
      {
        timeout: 5000,
        maxBuffer: 1024 * 1024,
        env: { ...process.env, ...environment },
        ...(signal === undefined ? {} : { signal })
      },
      (cause, stdout) => {
        resume(
          cause === null
            ? Effect.succeed(stdout)
            : Effect.fail(new CommandError({ program, cause: `${exitReason(cause)}: ${cause.message.trim()}` }))
        )
      }
    )
    return Effect.sync(() => {
      child.kill()
    })
  })
}
const exitReason = ({ code, killed, signal }: ExecFileException) =>
  killed === true ? "timed out" : signal === undefined || signal === null ? `exit ${code}` : `signal ${signal}`
export class OutputError extends Data.TaggedError("OutputError")<{ readonly message: string }> {}
const shownOutput = 200
// Names the program whose answer could not be read, and shows the answer.
export const decodeOutput =
  <S extends Schema.Constraint>(source: string, schema: S) =>
  (raw: string) =>
    Schema.decodeUnknownEffect(Schema.fromJsonString(schema))(raw).pipe(
      Effect.mapError(
        () => new OutputError({ message: `Unexpected answer from ${source}: ${raw.slice(0, shownOutput) || "empty"}` })
      )
    )
