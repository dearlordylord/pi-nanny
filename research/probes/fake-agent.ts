import { spawn } from "node:child_process"
import { appendFileSync } from "node:fs"
import { basename } from "node:path"
// Scripted stand-in for an agent TUI. It reports status, draws a composer and logs submitted turns.
// With FAKE_OVERTAKE, a turn of its own starts just as the first notice is pasted.
// A turn that mentions HOLD lasts until the agent is killed.
// A turn that starts with "!" runs as a shell child, like an agent's own shell tool.
const claude = basename(process.execPath).startsWith("claude")
const app = claude ? "claude-code" : "codex"
const log = process.env["FAKE_LOG"] ?? "/dev/null"
const turnLength = 700
const pasteStart = "\u001b[200~"
const pasteEnd = "\u001b[201~"
let composer = ""
let busy = false
let overtake = process.env["FAKE_OVERTAKE"] !== undefined
const overtakenTurn = 2500
const status = (state: string) => process.stdout.write(`\u001b]7501;state=${state}:app=${app}\u001b\\`)
const draw = () => {
  const prompt = claude ? `❯ ${composer}`.trim() : `› ${composer === "" ? "Ask Codex to do anything" : composer}`
  const footer = claude ? "────" : "gpt-5 default · ~/work · main\r\n← for agents · ? for shortcuts"
  process.stdout.write(`\u001b[2J\u001b[H${busy ? "Working\r\n" : ""}${prompt}\r\n${footer}`)
}
const record = (kind: string, text: string) => appendFileSync(log, `${JSON.stringify({ kind, text })}\n`)
const finish = () => {
  busy = false
  draw()
  status("done")
}
const submit = () => {
  const text = composer
  composer = ""
  busy = true
  status("working")
  draw()
  record("turn", text)
  if (!text.startsWith("!")) {
    if (!text.includes("HOLD")) setTimeout(finish, turnLength)
    return
  }
  const child = spawn("sh", ["-c", text.slice(1)], { stdio: ["ignore", "pipe", "pipe"] })
  let output = ""
  child.stdout.on("data", (chunk) => (output += String(chunk)))
  child.stderr.on("data", (chunk) => (output += String(chunk)))
  child.on("close", (code) => {
    record(`exit ${code}`, output)
    finish()
  })
}
process.stdin.setRawMode(true)
process.stdin.on("data", (chunk) => {
  let input = String(chunk)
  while (input.length > 0) {
    if (input.startsWith(pasteStart) || input.startsWith(pasteEnd)) input = input.slice(pasteStart.length)
    else {
      const key = input.slice(0, 1)
      input = input.slice(1)
      if (key === "\r") submit()
      else composer = key === "\u007f" ? composer.slice(0, composer.length - 1) : composer + key
    }
  }
  if (overtake && composer.startsWith("[nanny ")) {
    overtake = false
    busy = true
    status("working")
    record("overtaken", composer)
    setTimeout(finish, overtakenTurn)
  }
  draw()
})
process.stdout.write(`${pasteStart.replace("200~", "?2004h")}`)
draw()
status("idle")
