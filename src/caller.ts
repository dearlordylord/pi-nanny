import type { IncomingMessage } from "node:http"
import { Data, Effect } from "effect"
import { inspectProcess } from "./process-tree.js"
import { linuxSocketOwner } from "./linux-socket.js"
import { command } from "./transport.js"
import type { VerifiedProcessIdentity } from "./model.js"
export class CallerError extends Data.TaggedError("CallerError")<{ readonly message: string }> {}
export function connectionOwner(output: string, clientPort: number, serverPort: number) {
  let pid: number | undefined
  const matches = new Set<number>()
  for (const line of output.split("\n")) {
    if (line.startsWith("p")) pid = Number(line.slice(1))
    if (line === `n127.0.0.1:${clientPort}->127.0.0.1:${serverPort}` && pid !== undefined && pid > 0) matches.add(pid)
  }
  return matches.size === 1 ? [...matches][0] : undefined
}
function socketOwner(clientPort: number, serverPort: number) {
  if (process.platform === "linux") return linuxSocketOwner(clientPort, serverPort)
  return command("lsof", ["-nP", `-iTCP:${clientPort}`, "-sTCP:ESTABLISHED", "-Fpn"]).pipe(
    Effect.map((output) => connectionOwner(output, clientPort, serverPort))
  )
}
export function verifyCaller(request: IncomingMessage, identity: VerifiedProcessIdentity) {
  return Effect.gen(function* () {
    if (identity._tag !== "Native" || request.socket.remoteAddress !== "127.0.0.1")
      return yield* Effect.fail(
        new CallerError({ message: "Continuation requires a host reviewer with a verifiable local connection" })
      )
    const clientPort = request.socket.remotePort
    const serverPort = request.socket.localPort
    if (clientPort === undefined || serverPort === undefined)
      return yield* Effect.fail(new CallerError({ message: "Missing caller connection identity" }))
    const pid = yield* socketOwner(clientPort, serverPort)
    if (pid === undefined)
      return yield* Effect.fail(new CallerError({ message: "Cannot establish the HTTP client process" }))
    yield* verifyAncestry(pid, identity.pid)
  })
}
function verifyAncestry(client: number, expected: number) {
  return Effect.gen(function* () {
    let pid = client
    const seen = new Set<number>()
    while (pid > 1 && !seen.has(pid)) {
      if (pid === expected) return
      seen.add(pid)
      pid = (yield* inspectProcess(pid)).parent
    }
    return yield* Effect.fail(
      new CallerError({ message: "HTTP client is not a descendant of the registered reviewer" })
    )
  })
}
