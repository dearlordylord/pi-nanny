import { closeSync, constants, openSync, readFileSync, readlinkSync, writeSync } from "node:fs"
import { Data, Effect } from "effect"
class HelperError extends Data.TaggedError("HelperError")<{ readonly message: string; readonly cause?: unknown }> {}
export function processSnapshot(pid: string) {
  return Effect.try({
    try: () => {
      const prefix = `/proc/${pid}`
      const stat = readFileSync(`${prefix}/stat`, "utf8")
      const fields = stat
        .slice(stat.lastIndexOf(")") + 1)
        .trim()
        .split(/\s+/u)
      return {
        protocol: 1,
        alive: fields[0] !== "Z" && fields[19] !== undefined,
        start: fields[19],
        executable: readlinkSync(`${prefix}/exe`),
        tty: readlinkSync(`${prefix}/fd/0`),
        args: readFileSync(`${prefix}/cmdline`, "utf8").replaceAll("\0", " ")
      }
    },
    catch: (cause) => new HelperError({ message: "Process inspection failed", cause })
  })
}
export function containerHelper(args: readonly string[]) {
  return Effect.gen(function* () {
    if (args[0] === "inspect" && /^\d+$/u.test(args[1] ?? "")) {
      const snapshot = yield* processSnapshot(args[1] ?? "")
      if (!snapshot.alive) return yield* Effect.fail(new HelperError({ message: "Process exited" }))
      process.stdout.write(JSON.stringify(snapshot))
      return
    }
    yield* marker(args)
  })
}
function marker(args: readonly string[]) {
  return Effect.gen(function* () {
    const operation = String(args[0])
    const tty = String(args[1])
    const nonce = String(args[2])
    if ((operation !== "mark" && operation !== "clear") || !/^\/dev\/pts\/\d+$/u.test(tty))
      return yield* Effect.fail(new HelperError({ message: "Invalid helper operation" }))
    if (operation === "mark" && !/^[A-Za-z0-9+/=]{44}$/u.test(nonce))
      return yield* Effect.fail(new HelperError({ message: "Invalid attestation nonce" }))
    const text =
      operation === "clear"
        ? "\u001b]7501;state=clear:id=nanny-attest\u001b\\"
        : `\u001b]7501;state=idle:id=nanny-attest:app=nanny:msg=${Buffer.from(nonce).toString("base64")}\u001b\\`
    yield* writeMarker(tty, text)
  })
}
function writeMarker(tty: string, text: string) {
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
