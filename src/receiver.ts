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
function compactCodexFooter([summary = "", hint = "", ...rest]: readonly string[]): boolean {
  return rest.length === 0 && (codexSummary.test(summary) || codexBranch.test(summary)) && codexHint.test(hint)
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
// Terminals wrap a long prompt, so spacing is ignored. Everything else must match.
export function composerHolds(screen: string, kind: Kind, text: string): boolean {
  const lines = screen.split(/\r?\n/u)
  const start = lines.findLastIndex((line) => /^\s*[›❯]/u.test(line))
  const wanted = text.replace(/\s+/gu, "")
  let held = ""
  for (let end = start; start >= 0 && end < lines.length && held.length < wanted.length; end++) {
    held += (lines[end] ?? "").replace(/^\s*[›❯]/u, "").replace(/\s+/gu, "")
    const rest = [kind === "codex" ? "› Ask Codex to do anything" : "❯", ...lines.slice(end + 1)]
    if (held === wanted) return emptyComposer(rest.join("\n"), kind)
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
