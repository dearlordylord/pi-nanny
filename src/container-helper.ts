import { directCodex, resumedSession } from "./agent-process.js"
import { closeSync, readdirSync, constants, openSync, readFileSync, readlinkSync, statSync, writeSync } from "node:fs"
import { Data, Effect } from "effect"
export class HelperError extends Data.TaggedError("HelperError")<{
  readonly message: string
  readonly cause?: unknown
}> {}
export function processSnapshot(pid: string) {
  return Effect.try({
    try: () => {
      const prefix = `/proc/${pid}`
      const stat = readFileSync(`${prefix}/stat`, "utf8")
      const links = asOwner(prefix, () => ({
        executable: readlinkSync(`${prefix}/exe`),
        tty: readlinkSync(`${prefix}/fd/0`),
        cwd: readlinkSync(`${prefix}/cwd`)
      }))
      const fields = stat
        .slice(stat.lastIndexOf(")") + 1)
        .trim()
        .split(/\s+/u)
      const argv = readFileSync(`${prefix}/cmdline`, "utf8").split("\0").filter(Boolean)
      return {
        argv,
        protocol: 1,
        alive: fields[0] !== "Z" && fields[19] !== undefined,
        start: fields[19],
        parent: Number(fields[1]),
        ...links,
        args: argv.join(" ")
      }
    },
    catch: (cause) => new HelperError({ message: "Process inspection failed", cause })
  })
}
// Without CAP_SYS_PTRACE, container root cannot read another user's /proc links.
function asOwner<A>(prefix: string, read: () => A): A {
  if (process.geteuid?.() !== 0) return read()
  const owner = statSync(prefix)
  try {
    process.setegid?.(owner.gid)
    process.seteuid?.(owner.uid)
    return read()
  } finally {
    process.seteuid?.(0)
    process.setegid?.(0)
  }
}
// The kernel denies a signal to another user's process, but reports ESRCH only when no such process exists.
export const processExists = (pid: number) =>
  Effect.sync(() => {
    try {
      return process.kill(pid, 0)
    } catch (error) {
      return !(error instanceof Error && "code" in error && error.code === "ESRCH")
    }
  })
// A zombie has exited and waits only for its parent to collect it.
export const processGone = Effect.fn("processGone")(function* (pid: number) {
  if (!(yield* processExists(pid))) return true
  return ["Z", "X"].includes((yield* processStat(pid))[0] ?? "")
})
// Everybody may read this file, also for a process whose executable and terminal are hidden from the caller.
const processStat = (pid: number) =>
  Effect.try({
    try: () => {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8")
      return stat
        .slice(stat.lastIndexOf(")") + 1)
        .trim()
        .split(/\s+/u)
    },
    catch: (cause) => new HelperError({ message: "Process inspection failed", cause })
  })
const startField = 19
export const processStart = (pid: number) => Effect.map(processStat(pid), (fields) => fields[startField])
export function printProcess(pid: number) {
  return Effect.gen(function* () {
    const answer = (yield* processGone(pid))
      ? { protocol: 1, alive: false }
      : yield* processSnapshot(String(pid)).pipe(
          Effect.catch(() => Effect.map(processStart(pid), (start) => ({ protocol: 1, alive: true, start })))
        )
    process.stdout.write(JSON.stringify(answer))
  })
}
// Without a nonce the marker is cleared.
export function writeMarker(tty: string, nonce?: string) {
  return Effect.gen(function* () {
    if (!/^\/dev\/pts\/\d+$/u.test(tty)) return yield* new HelperError({ message: "Invalid helper terminal" })
    if (nonce !== undefined && !/^[A-Za-z0-9+/=]{44}$/u.test(nonce))
      return yield* new HelperError({ message: "Invalid attestation nonce" })
    const text =
      nonce === undefined
        ? "\u001b]7501;state=clear:id=nanny-attest\u001b\\"
        : `\u001b]7501;state=idle:id=nanny-attest:app=nanny:msg=${Buffer.from(nonce).toString("base64")}\u001b\\`
    yield* writeTerminal(tty, text)
  })
}
function writeTerminal(tty: string, text: string) {
  return Effect.try({
    try: () => {
      const descriptor = openSync(tty, constants.O_WRONLY | constants.O_NOCTTY)
      try {
        const bytes = Buffer.from(text)
        if (writeSync(descriptor, bytes) !== bytes.length) return false
        return true
      } finally {
        closeSync(descriptor)
      }
    },
    catch: (cause) => new HelperError({ message: "Marker write failed", cause })
  }).pipe(
    Effect.flatMap((complete) =>
      complete ? Effect.void : Effect.fail(new HelperError({ message: "Partial marker write" }))
    )
  )
}

export function listAgents() {
  return Effect.gen(function* () {
    const pids = yield* Effect.try({
      try: () => readdirSync("/proc").filter((name) => /^\d+$/u.test(name)),
      catch: (cause) => new HelperError({ message: "Cannot list processes", cause })
    })
    const snapshots = yield* Effect.forEach(pids, (pid) =>
      processSnapshot(pid).pipe(
        Effect.map((snapshot) =>
          snapshot.alive && directCodex(snapshot.executable, snapshot.argv)
            ? {
                pid: Number(pid),
                start: snapshot.start,
                executable: snapshot.executable,
                tty: snapshot.tty,
                cwd: snapshot.cwd,
                logicalSessionId: resumedSession(snapshot.argv)
              }
            : undefined
        ),
        Effect.catch(() => Effect.succeed(undefined))
      )
    )
    return { protocol: 1, agents: snapshots.filter((snapshot) => snapshot !== undefined) }
  })
}
