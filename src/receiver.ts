import { Data, Effect } from "effect"
export type Kind = "codex" | "claude"
// Beside the mode, Claude Code shows hints or what runs in the background. A wide pane adds the effort level.
const manualFooter =
  /^⏸ manual mode on(?: · (?:\? for shortcuts|\d+ shells?|← (?:for agents|\d+ agents?)|↓ to manage))+(?:\s{2,}\S+ \w+ · \/effort)?$/u
function knownFooter(line: string, kind: Kind): boolean {
  return kind === "codex"
    ? line.includes(" · ") || line.startsWith("← for agents")
    : /^[⏵?]/u.test(line) || manualFooter.test(line)
}
// Below a prompt without ruled lines, Codex shows the model, effort and directory, then the title if there is one.
const codexSummary = /^[A-Za-z0-9][A-Za-z0-9 ._-]* [a-z]+ · (?:~|\/)[^\n]*$/u
const codexBranch = /^[A-Za-z0-9][^\n]* · (?:~\/|\/)[^\n]+ · [^\n]+ · Main \[default\]$/u
// The hint disappears while the prompt holds text.
const codexHint = /^(?:← for agents · \? for shortcuts)?(?:\s*⚠ \d+ warnings? · f2 to view)?$/u
function compactCodexFooter([summary = "", ...hints]: readonly string[], hinted: boolean): boolean {
  const known = codexSummary.test(summary) || codexBranch.test(summary)
  return known && hints.length >= (hinted ? 1 : 0) && hints.every((hint) => codexHint.test(hint))
}
const widest = (screen: string) => Math.max(...screen.split(/\r?\n/u).map((line) => line.trimEnd().length))
const wraps = (line: string) => !/[─…]$/u.test(line) && !codexHint.test(line)
// Codex wraps a summary that is wider than the pane. A line continues the one above only if its first word did not
// fit there, so a dialog below the prompt is not taken for a part of the title.
function unwrapped(lines: readonly string[], width: number): readonly string[] {
  const joined: { text: string; end: number }[] = []
  for (const line of lines.map((row) => row.trimEnd()).filter((row) => row !== "")) {
    const text = line.trim()
    const above = joined[joined.length - 1]
    const [word = ""] = text.split(" ")
    if (above !== undefined && wraps(above.text) && !codexHint.test(text) && above.end + 1 + word.length > width) {
      above.text += ` ${text}`
      above.end = line.length
    } else joined.push({ text, end: line.length })
  }
  return joined.map(({ text }) => text)
}
export function emptyComposer(screen: string, kind: Kind): boolean {
  const lines = screen.split(/\r?\n/)
  const index = lines.findLastIndex((line) => /^\s*[›❯]/u.test(line))
  const expected = kind === "codex" ? "› Ask Codex to do anything" : "❯"
  return lines[index]?.trim() === expected && footerOnly(lines.slice(index + 1), kind, widest(screen), true)
}
// Whether nothing but the agent's own footer follows. Codex hides its hint while the prompt holds text.
function footerOnly(below: readonly string[], kind: Kind, width: number, hinted: boolean): boolean {
  const plain = below.map((line) => line.trim()).filter((line) => line !== "")
  const tail = kind === "codex" ? unwrapped(below, width) : plain
  if (!/^[-─]+$/u.test(tail[0] ?? "")) return kind === "codex" && compactCodexFooter(tail, hinted)
  return tail.slice(1).every((line) => knownFooter(line, kind))
}
// Terminals wrap a long prompt, so spacing is ignored. Everything else must match.
export function composerHolds(screen: string, kind: Kind, text: string): boolean {
  const lines = screen.split(/\r?\n/u)
  const start = lines.findLastIndex((line) => /^\s*[›❯]/u.test(line))
  const wanted = text.replace(/\s+/gu, "")
  let held = ""
  for (let end = start; start >= 0 && end < lines.length && held.length < wanted.length; end++) {
    held += (lines[end] ?? "").replace(/^\s*[›❯]/u, "").replace(/\s+/gu, "")
    if (held === wanted) return footerOnly(lines.slice(end + 1), kind, widest(screen), false)
  }
  return false
}
const pasteStart = "\u001b[200~"
const pasteEnd = "\u001b[201~"
export class ReceiverError extends Data.TaggedError("ReceiverError")<{ readonly message: string }> {}
export function bracketedPaste(data: string): Effect.Effect<string, ReceiverError> {
  return data.includes(pasteEnd)
    ? Effect.fail(new ReceiverError({ message: "Notification contains a bracketed-paste terminator" }))
    : Effect.succeed(`${pasteStart}${data}${pasteEnd}`)
}
