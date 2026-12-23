import { appendFileSync, existsSync, writeFileSync } from "node:fs"
import { createServer } from "node:http"
import { join } from "node:path"
// Runs under Node in the worker's container. A loopback model for the real Codex CLI: it needs no account.
// It logs the last user message of every request. A message that contains HOLD is answered after `release` exists.
const [, , home] = process.argv
const pause = 100
const ok = 200
const state = { serial: 0 }
const textOf = (item) => (item?.content ?? []).map((part) => part.text ?? "").join("\n")
const respond = (response, id, text) => {
  if (text.includes("HOLD") && !existsSync(join(home, "release"))) return setTimeout(respond, pause, response, id, text)
  const content = [{ type: "output_text", text: `Fixture answer ${id}.`, annotations: [] }]
  const item = { type: "message", id: `msg_${id}`, role: "assistant", status: "completed", content }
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
    const text = textOf(input.findLast((item) => item.type === "message" && item.role === "user"))
    const id = `fixture_${++state.serial}`
    appendFileSync(join(home, "model.log"), `${JSON.stringify({ kind: "turn", id, text })}\n`)
    return respond(response, id, text)
  })
})
model.listen(0, "127.0.0.1", () => {
  const { port } = model.address()
  writeFileSync(
    join(home, "config.toml"),
    `model = "fixture"\nmodel_provider = "fixture"\n[model_providers.fixture]\nname = "Local fixture"\nbase_url = "http://127.0.0.1:${port}/v1"\nwire_api = "responses"\nrequires_openai_auth = false\n`
  )
})
