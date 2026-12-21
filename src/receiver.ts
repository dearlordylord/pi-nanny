import { Effect, Schema } from "effect"
import { execFile } from "node:child_process"
import { promisify } from "node:util"

const execute = promisify(execFile)
const timeout = 5000
const lastIndex = -1
export const Contact = Schema.Struct({ sessionId: Schema.String, blockId: Schema.String })
export type Contact = typeof Contact.Type
export type Kind = "codex" | "claude"
const Process = Schema.Struct({
  foreground: Schema.NullOr(
    Schema.Struct({
      pid: Schema.Number,
      name: Schema.String,
      path: Schema.optional(Schema.String),
      argv0: Schema.optional(Schema.String),
      invoked_path: Schema.optional(Schema.String)
    })
  )
})
export type Incarnation = NonNullable<typeof Process.Type.foreground>
const Status = Schema.Struct({ records: Schema.Array(Schema.Struct({ state: Schema.String })) })
const Receipt = Schema.Struct({ bytes_written: Schema.Number })
export interface RexPort {
  readonly inspect: (target: Contact, signal: AbortSignal) => Promise<Incarnation>
  readonly ready: (target: Contact, kind: Kind, signal: AbortSignal) => Promise<void>
  readonly write: (target: Contact, data: string, signal: AbortSignal) => Promise<void>
}
function call(args: readonly string[], signal: AbortSignal) {
  return Effect.tryPromise(() => execute("rex", [...args], { signal, timeout })).pipe(
    Effect.map((result) => result.stdout)
  )
}
function targetArgs(target: Contact) {
  return ["-s", target.sessionId, "-b", target.blockId]
}
function knownFooter(line: string, kind: Kind): boolean {
  return kind === "codex" ? line.includes(" · ") || line.startsWith("← for agents") : /^[⏵?]/u.test(line)
}
const compactFooterLineCount = 2
function compactCodexFooter(lines: readonly string[]): boolean {
  return (
    lines.length === compactFooterLineCount &&
    /^[A-Za-z0-9][^\n]* · (?:~\/|\/)[^\n]+ · [^\n]+ · Main \[default\]$/u.test(lines[0] ?? "") &&
    /^← for agents · \? for shortcuts(?:\s+⚠ \d+ warnings · f2 to view)?$/u.test(lines[1] ?? "")
  )
}
export function emptyComposer(screen: string, kind: Kind): boolean {
  const lines = screen.split(/\r?\n/).map((line) => line.trim())
  const index = lines.findLastIndex((line) => /^[›❯]/u.test(line))
  const prompt = lines[index]
  const expected = kind === "codex" ? "› Ask Codex to do anything" : "❯"
  if (prompt !== expected) return false
  const tail = lines.slice(index + 1).filter((line) => line.length !== 0)
  if (!/^[-─]+$/u.test(tail[0] ?? "")) return kind === "codex" && compactCodexFooter(tail)
  return tail.slice(1).every((line) => knownFooter(line, kind))
}
export function matchesKind(process: Incarnation, kind: Kind): boolean {
  return [process.name, process.argv0, process.invoked_path?.split("/").at(lastIndex)].some((name) => name === kind)
}
const pasteStart = "\u001b[200~"
const pasteEnd = "\u001b[201~"
export function bracketedPaste(data: string): string {
  if (data.includes(pasteEnd)) throw new Error("Notification contains a bracketed-paste terminator")
  return `${pasteStart}${data}${pasteEnd}`
}
export const rex: RexPort = {
  inspect: (target, signal) =>
    Effect.runPromise(
      call(["block", "call", ...targetArgs(target), "process"], signal).pipe(
        Effect.map(Schema.decodeUnknownSync(Schema.fromJsonString(Process))),
        Effect.map((result) => {
          if (result.foreground === null) throw new Error("Target has no foreground process")
          return result.foreground
        })
      )
    ),
  ready: (target, kind, signal) =>
    Effect.runPromise(
      Effect.gen(function* () {
        const output = yield* call(["block", "call", ...targetArgs(target), "program_status"], signal)
        const { records } = Schema.decodeUnknownSync(Schema.fromJsonString(Status))(output)
        if (!records.some((record) => record.state === "idle" || record.state === "done"))
          throw new Error("Nanny has no idle status")
        if (records.some((record) => record.state === "working" || record.state === "blocked"))
          throw new Error("Nanny is busy")
        const screen = yield* call(["capture", ...targetArgs(target), "--trim", "--unwrap"], signal)
        if (!emptyComposer(screen, kind)) throw new Error("Nanny has a draft or unsupported composer")
      })
    ),
  write: (target, data, signal) => {
    const pasted = bracketedPaste(data)
    return Effect.runPromise(
      call(["block", "call", ...targetArgs(target), "write", JSON.stringify({ data: pasted })], signal).pipe(
        Effect.map(Schema.decodeUnknownSync(Schema.fromJsonString(Receipt))),
        Effect.map((receipt) => {
          if (receipt.bytes_written !== Buffer.byteLength(pasted)) throw new Error("Incomplete terminal handoff")
        }),
        Effect.flatMap(() => call(["send-key", ...targetArgs(target), "enter"], signal)),
        Effect.asVoid
      )
    )
  }
}

const Session = Schema.Struct({ session_id: Schema.String })
export async function resolveSourceContact(blockId: string | undefined): Promise<Contact> {
  if (blockId === undefined || !/^block:[a-zA-Z0-9-]+$/.test(blockId))
    throw new Error("Pi needs a full explicit REX_BLOCK")
  const output = await Effect.runPromise(call(["session", "inspect", blockId, "--json"], new AbortController().signal))
  const { session_id } = Schema.decodeUnknownSync(Schema.fromJsonString(Session))(output)
  if (!/^session:[a-zA-Z0-9-]+$/.test(session_id)) throw new Error("Rex returned an invalid session ID")
  return { sessionId: session_id, blockId }
}
