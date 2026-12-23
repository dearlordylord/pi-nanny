import { readdirSync, readFileSync, readlinkSync } from "node:fs"
import { Data, Effect } from "effect"
export class SocketError extends Data.TaggedError("SocketError")<{
  readonly message: string
  readonly cause?: unknown
}> {}
const loopback = "0100007F"
const hexadecimal = 16
const portDigits = 4
const address = (port: number) => `${loopback}:${port.toString(hexadecimal).toUpperCase().padStart(portDigits, "0")}`
export function socketInode(table: string, clientPort: number, serverPort: number): string | undefined {
  const rows = table.split("\n").map((line) => line.trim().split(/\s+/u))
  const matches = rows.filter((row) => row[1] === address(clientPort) && row[2] === address(serverPort))
  return matches.length === 1 ? matches[0]?.[9] : undefined
}
export function linuxSocketOwner(clientPort: number, serverPort: number) {
  return Effect.try({
    try: () => {
      const inode = socketInode(readFileSync("/proc/net/tcp", "utf8"), clientPort, serverPort)
      if (inode === undefined) return undefined
      const owners = readdirSync("/proc").filter((name) => /^\d+$/u.test(name) && holds(name, `socket:[${inode}]`))
      return owners.length === 1 ? Number(owners[0]) : undefined
    },
    catch: (cause) => new SocketError({ message: "Cannot read Linux socket ownership", cause })
  })
}
function holds(pid: string, socket: string): boolean {
  try {
    return readdirSync(`/proc/${pid}/fd`).some((descriptor) => link(`/proc/${pid}/fd/${descriptor}`) === socket)
  } catch {
    return false
  }
}
function link(path: string): string | undefined {
  try {
    return readlinkSync(path)
  } catch {
    return undefined
  }
}
