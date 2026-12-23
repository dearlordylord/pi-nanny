import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs"
import { createServer } from "node:http"
import { join } from "node:path"
// Runs under Bun. A loopback model and thread-owning clients for an isolated Codex App Server.
// Reads commands from a file and records what the owners and the model saw.
const [, , socketPath, home, commands, log] = process.argv
const release = join(home, "release")
const pause = 50
const ok = 200
const badRequest = 400
const record = (row) => appendFileSync(log, `${JSON.stringify(row)}\n`)
const lastPrompt = (input) => input.findLastIndex((item) => item.type === "message" && item.role === "user")
const output = (id, input) => {
  const at = lastPrompt(input)
  const answered = input.slice(at).some((item) => item.type === "function_call_output")
  if (JSON.stringify(input[at]).includes("ASK") && !answered) {
    const call = { cmd: "touch approval-probe", sandbox_permissions: "require_escalated", justification: "fixture" }
    return { type: "function_call", id: `fc_${id}`, call_id: `call_${id}`, name: "exec_command", arguments: JSON.stringify(call) }
  }
  const content = [{ type: "output_text", text: "Fixture ready.", annotations: [] }]
  return { type: "message", id: `msg_${id}`, role: "assistant", status: "completed", content }
}
const respond = (response, id, prompt, input) => {
  if (prompt.includes("HOLD") && !existsSync(release)) return setTimeout(respond, pause, response, id, prompt, input)
  const item = output(id, input)
  const usage = { input_tokens: 1, output_tokens: 1, total_tokens: 2 }
  const events = [
    { type: "response.created", response: { id, object: "response", status: "in_progress", output: [] } },
    { type: "response.output_item.done", output_index: 0, item },
    { type: "response.completed", response: { id, object: "response", status: "completed", output: [item], usage } }
  ]
  response.writeHead(ok, { "content-type": "text/event-stream" })
  return response.end(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""))
}
const state = { serial: 0, done: 0 }
const model = createServer((request, response) => {
  let body = ""
  request.on("data", (chunk) => (body += String(chunk)))
  request.on("end", () => {
    if (request.method !== "POST") return response.end("{}")
    const { input, tools } = JSON.parse(body)
    const id = `fixture_${++state.serial}`
    const prompt = JSON.stringify(input[lastPrompt(input)])
    record({ kind: "model", id, tools: (tools ?? []).map((tool) => tool.name ?? tool.type) })
    if (!prompt.includes("FAIL")) return respond(response, id, prompt, input)
    response.writeHead(badRequest, { "content-type": "application/json" })
    return response.end(JSON.stringify({ error: { message: "fixture failure", type: "invalid_request_error" } }))
  })
})
const owners = new Map()
const connect = (name) => {
  const socket = new WebSocket(`ws+unix://${socketPath}:/rpc`)
  const pending = new Map()
  const owner = { approvals: [], ready: false, socket }
  owner.call = (method, params, answer) => {
    const id = ++state.serial
    pending.set(id, answer)
    socket.send(JSON.stringify({ id, method, params }))
  }
  socket.addEventListener("message", ({ data }) => {
    const message = JSON.parse(data)
    if (message.method === undefined) return pending.get(message.id)?.(message)
    if (message.id !== undefined) owner.approvals.push(message.id)
    return record({ kind: "event", owner: name, method: message.method, request: message.id !== undefined })
  })
  socket.addEventListener("open", () =>
    owner.call("initialize", { clientInfo: { name: `nanny_lab_${name}`, version: "0" } }, () => {
      socket.send(JSON.stringify({ method: "initialized" }))
      owner.ready = true
    })
  )
  owners.set(name, owner)
}
const operations = {
  thread: ({ owner }) =>
    owners
      .get(owner)
      .call("thread/start", { cwd: home, approvalPolicy: "on-request", sandbox: "read-only" }, ({ error, result }) =>
        record({ kind: "thread", owner, id: result?.thread.id, error })
      ),
  resume: ({ owner, thread }) =>
    owners.get(owner).call("thread/resume", { threadId: thread }, ({ error }) => record({ kind: "resumed", error })),
  turn: ({ owner, text, thread }) =>
    owners
      .get(owner)
      .call("turn/start", { threadId: thread, input: [{ type: "text", text }] }, ({ error, result }) =>
        record({ kind: "started", owner, text, id: result?.turn.id, error })
      ),
  decline: ({ owner }) => {
    const { approvals, socket } = owners.get(owner)
    for (const id of approvals.splice(0)) socket.send(JSON.stringify({ id, result: { decision: "decline" } }))
  }
}
const step = () => {
  const rows = existsSync(commands) ? readFileSync(commands, "utf8").split("\n").filter(Boolean) : []
  const row = rows[state.done]
  if (row !== undefined) {
    const command = JSON.parse(row)
    const owner = owners.get(command.owner)
    if (command.op === "connect") connect(command.owner)
    else if (owner.ready) operations[command.op](command)
    if (command.op === "connect" || owner.ready) state.done++
  }
  setTimeout(step, pause)
}
model.listen(0, "127.0.0.1", () => {
  const { port } = model.address()
  writeFileSync(
    join(home, "config.toml"),
    `model = "fixture"\nmodel_provider = "fixture"\n[model_providers.fixture]\nname = "Local fixture"\nbase_url = "http://127.0.0.1:${port}/v1"\nwire_api = "responses"\nrequires_openai_auth = false\n`
  )
  record({ kind: "ready" })
  step()
})
