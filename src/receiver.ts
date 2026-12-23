import { Data, Effect } from "effect"
export type Kind = "codex" | "claude"
function knownFooter(line: string, kind: Kind): boolean {
  return kind === "codex"
    ? line.includes(" · ") || line.startsWith("← for agents")
    : /^[⏵?]/u.test(line) || /^⏸ manual mode on · \? for shortcuts(?: · ← for agents)?$/u.test(line)
}
const compactFooterLineCount = 2
function compactCodexFooter(lines: readonly string[]): boolean {
  return (
    lines.length === compactFooterLineCount &&
    (/^[A-Za-z0-9][^\n]* · (?:~\/|\/)[^\n]+ · [^\n]+ · Main \[default\]$/u.test(lines[0] ?? "") ||
      /^[A-Za-z0-9][A-Za-z0-9 ._-]* default · (?:~\/|\/)[^\n·]+ · [^\n·]+$/u.test(lines[0] ?? "")) &&
    /^← for agents · \? for shortcuts(?:\s+⚠ \d+ warnings? · f2 to view)?$/u.test(lines[1] ?? "")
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
const pasteStart = "\u001b[200~"
const pasteEnd = "\u001b[201~"
export class ReceiverError extends Data.TaggedError("ReceiverError")<{ readonly message: string }> {}
export function bracketedPaste(data: string): Effect.Effect<string, ReceiverError> {
  return data.includes(pasteEnd)
    ? Effect.fail(new ReceiverError({ message: "Notification contains a bracketed-paste terminator" }))
    : Effect.succeed(`${pasteStart}${data}${pasteEnd}`)
}
