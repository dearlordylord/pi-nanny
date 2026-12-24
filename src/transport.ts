import { Data, Effect, Schema } from "effect"
import { execFile } from "node:child_process"
import type { ExecFileException } from "node:child_process"
// A client gives up after this time. Reading a thread must answer sooner.
export const clientTimeout = 10000
export class CommandError extends Data.TaggedError("CommandError")<{
  readonly program: string
  readonly cause: unknown
}> {}
// Dates and file names from ps and lsof follow the locale and time zone, which differ between a hook and the controller.
const neutral = { LC_ALL: "en_US.UTF-8", TZ: "UTC" }
export const processCommand = (program: "ps" | "lsof", args: readonly string[]) =>
  command(program, args, { environment: neutral })
const localLimit = 5000
// A container start waits for a CPU inside a virtual machine that the supervised work itself can saturate.
const containerLimit = 15000
export const timeLimit = (program: string) => (program === "docker" ? containerLimit : localLimit)
interface CommandOptions {
  readonly environment?: Readonly<Record<string, string>>
  readonly limit?: number
}
export function command(
  program: string,
  args: readonly string[],
  { environment = {}, limit = timeLimit(program) }: CommandOptions = {}
): Effect.Effect<string, CommandError> {
  return Effect.callback<string, CommandError>((resume) => {
    const child = execFile(
      program,
      [...args],
      {
        timeout: limit,
        // Docker's client catches SIGTERM and exits with 0, which would pass for a complete, empty answer.
        killSignal: "SIGKILL",
        maxBuffer: 1024 * 1024,
        env: { ...process.env, ...environment }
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
  }).pipe(Effect.withSpan(`command ${program}`))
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
