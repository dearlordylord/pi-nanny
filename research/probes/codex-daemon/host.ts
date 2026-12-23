import { Data, Effect } from "effect"
import { execFile, spawn } from "node:child_process"
import type { ExecFileException } from "node:child_process"
import type { ListenOptions, Server } from "node:net"
import { ProbeError, eventually } from "./check.js"

class RunError extends Data.TaggedError("RunError")<{
  readonly args: readonly string[]
  readonly cause: ExecFileException
}> {}

const runTimeout = 120000

/** Where the daemon and its worker run. A container only changes the start of every command line. */
export interface Host {
  readonly containerId?: string
  readonly loopback: string
  readonly path: string
  readonly prefix: readonly string[]
  readonly root: string
}

export const mac = { prefix: [] }

export const run = (host: Pick<Host, "prefix">, ...args: readonly string[]) =>
  Effect.callback<string, RunError>((resume) => {
    const [program = "", ...rest] = [...host.prefix, ...args]
    const child = execFile(program, rest, { timeout: runTimeout }, (cause, stdout) =>
      resume(cause === null ? Effect.succeed(stdout) : Effect.fail(new RunError({ args, cause })))
    )
    return Effect.sync(() => child.kill())
  })

export const start = (host: Host, ...args: readonly string[]) => {
  const [program = "", ...rest] = [...host.prefix, ...args]
  return Effect.acquireRelease(
    Effect.sync(() => spawn(program, rest, { stdio: ["pipe", "pipe", "inherit"] })),
    (child) => Effect.sync(() => child.kill())
  )
}

export const write = (host: Host, path: string, text: string) =>
  run(host, "sh", "-c", 'printf %s "$1" > "$2"', "sh", text, path)

export const pids = (host: Pick<Host, "prefix">, pattern: string) =>
  run(host, "pgrep", "-f", pattern).pipe(
    Effect.catchIf(
      (error) => error.cause.code === 1,
      () => Effect.succeed("")
    ),
    Effect.map((text) => text.split("\n").filter((line) => line !== ""))
  )

export const gone = (host: Pick<Host, "prefix">, pattern: string) =>
  eventually(
    `end of the processes that match ${pattern}`,
    pids(host, pattern).pipe(Effect.map((left) => (left.length === 0 ? true : undefined)))
  )

/** A busy container can stall for many seconds on each disk write, so the worker's files stay in memory there. */
const temporary = (containerId: string | undefined) => (containerId === undefined ? "/tmp" : "/dev/shm")

export const makeHost = Effect.fn("makeHost")(function* (container: string | undefined) {
  const containerId =
    container === undefined
      ? undefined
      : (yield* run(mac, "docker", "inspect", "--format", "{{.Id}}", container)).trim()
  const prefix = containerId === undefined ? [] : ["docker", "exec", "-i", containerId]
  return {
    ...(containerId === undefined ? {} : { containerId }),
    loopback: containerId === undefined ? "127.0.0.1" : "host.docker.internal",
    path: (yield* run({ prefix }, "printenv", "PATH")).trim(),
    prefix,
    root: (yield* run({ prefix }, "mktemp", "-d", `${temporary(containerId)}/nanny-daemon-XXXXXX`)).trim()
  } satisfies Host
})

export const listen = (server: Server, options: ListenOptions) =>
  Effect.acquireRelease(
    Effect.callback<number, ProbeError>((resume) => {
      server.once("error", (error) => resume(Effect.fail(new ProbeError({ message: String(error) }))))
      server.listen(options, () => {
        const address = server.address()
        resume(Effect.succeed(address !== null && typeof address === "object" ? address.port : 0))
      })
    }),
    () => Effect.sync(() => server.close())
  )
