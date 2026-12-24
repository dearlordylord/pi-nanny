import { appendFileSync, existsSync, writeFileSync } from "node:fs"
import { createServer } from "node:http"
import { join } from "node:path"
// Runs under Node beside the real Codex CLI. A loopback model for it, which needs no account.
// It logs the last user message of every request. A message that contains HOLD is answered after `release` exists.
// A message that begins with RUN is answered by running the rest of it as a shell command.
const [, , home] = process.argv
const pause = 100
const ok = 200
const state = { serial: 0 }
const textOf = (item) => (item?.content ?? []).map((part) => part.text ?? "").join("\n")
const answer = (id, text, ran) => {
  if (text.startsWith("RUN ") && !ran) {
    const call = { cmd: text.slice("RUN ".length) }
    return { type: "function_call", id: `fc_${id}`, call_id: `call_${id}`, name: "exec_command", arguments: JSON.stringify(call) }
  }
  const content = [{ type: "output_text", text: `Fixture answer ${id}.`, annotations: [] }]
  return { type: "message", id: `msg_${id}`, role: "assistant", status: "completed", content }
}
const respond = (response, id, text, ran) => {
  if (text.includes("HOLD") && !existsSync(join(home, "release"))) return setTimeout(respond, pause, response, id, text, ran)
  const item = answer(id, text, ran)
  const usage = { input_tokens: 1, output_tokens: 1, total_tokens: 2 }
  const events = [
    { type: "response.created", response: { id, object: "response", status: "in_progress", output: [] } },
    { type: "response.output_item.done", output_index: 0, item },
    { type: "response.completed", response: { id, object: "response", status: "completed", output: [item], usage } }
  ]
  response.writeHead(ok, { "content-type": "text/event-stream" })
  return response.end(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""))
}
const model = createServer((request, response) => {
  let body = ""
  request.on("data", (chunk) => (body += String(chunk)))
  request.on("end", () => {
    if (request.method !== "POST") return response.end("{}")
    const { input } = JSON.parse(body)
    const asked = input.findLastIndex((item) => item.type === "message" && item.role === "user")
    const text = textOf(input[asked])
    const outputs = input.slice(asked).filter((item) => item.type === "function_call_output")
    const id = `fixture_${++state.serial}`
    appendFileSync(join(home, "model.log"), `${JSON.stringify({ kind: outputs.length === 0 ? "turn" : "output", id, text: outputs.length === 0 ? text : JSON.stringify(outputs) })}\n`)
    return respond(response, id, text, outputs.length > 0)
  })
})
model.listen(0, "127.0.0.1", () => {
  const { port } = model.address()
  writeFileSync(
    join(home, "config.toml"),
    `check_for_update_on_startup = false\nmodel = "fixture"\nmodel_provider = "fixture"\n[model_providers.fixture]\nname = "Local fixture"\nbase_url = "http://127.0.0.1:${port}/v1"\nwire_api = "responses"\nrequires_openai_auth = false\n`
  )
})
