import { Effect, Option, Schema } from "effect"
import { createServer } from "node:http"
import type { IncomingMessage, ServerResponse } from "node:http"
import { eventually } from "./check.js"
import { listen } from "./host.js"

const Step = Schema.Union([
  Schema.TaggedStruct("Say", { text: Schema.String }),
  Schema.TaggedStruct("Hold", { text: Schema.String }),
  Schema.TaggedStruct("Fail", {}),
  Schema.TaggedStruct("Call", { name: Schema.String, arguments: Schema.Unknown, text: Schema.String })
])
export type Step = typeof Step.Type
export const say: Step = { _tag: "Say", text: "done" }
export const hold: Step = { _tag: "Hold", text: "done at last" }
export const shell = (cmd: string, options: object = {}): Step => ({
  _tag: "Call",
  name: "exec_command",
  arguments: { cmd, ...options },
  text: "the command finished"
})

const Prompt = Schema.Struct({
  role: Schema.Literal("user"),
  content: Schema.Tuple([Schema.Struct({ text: Schema.fromJsonString(Step) })])
})
const Notice = Schema.Struct({
  role: Schema.Literal("user"),
  content: Schema.Tuple([Schema.Struct({ text: Schema.String.check(Schema.isPattern(/^\[nanny /u)) })])
})
const isNotice = Schema.is(Notice)
const CallOutput = Schema.Struct({ type: Schema.Literal("function_call_output") })
const ModelRequest = Schema.fromJsonString(Schema.Struct({ input: Schema.Array(Schema.Unknown) }))

const readNotice: Step = { _tag: "Say", text: "the supervisor read the notice" }

/** The scripted prompt of the current turn, and whether the call it asked for already ran. */
function currentStep(body: string) {
  const input = Schema.decodeUnknownOption(ModelRequest)(body).pipe(
    Option.match({ onNone: () => [], onSome: (request) => request.input })
  )
  const index = input.findLastIndex((item) => isNotice(item) || Option.isSome(Schema.decodeUnknownOption(Prompt)(item)))
  return {
    notices: input.flatMap((item) => (isNotice(item) ? [item.content[0].text] : [])),
    step: isNotice(input[index])
      ? Option.some(readNotice)
      : Schema.decodeUnknownOption(Prompt)(input[index]).pipe(Option.map((prompt) => prompt.content[0].text)),
    called: input.slice(index + 1).some((item) => Option.isSome(Schema.decodeUnknownOption(CallOutput)(item)))
  }
}

const badRequest = 400

function refuse(response: ServerResponse, message: string) {
  response.writeHead(badRequest, { "Content-Type": "application/json" })
  response.end(JSON.stringify({ error: { message, type: "invalid_request_error" } }))
}

function stream(response: ServerResponse, id: string, item: object) {
  const usage = { input_tokens: 1, output_tokens: 1, total_tokens: 2 }
  response.setHeader("Content-Type", "text/event-stream")
  for (const event of [
    { type: "response.created", response: { id, object: "response", status: "in_progress", output: [] } },
    { type: "response.output_item.done", output_index: 0, item },
    { type: "response.completed", response: { id, object: "response", status: "completed", output: [item], usage } }
  ])
    response.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
  response.end()
}

const message = (id: string, text: string) => ({
  type: "message",
  id: `message-${id}`,
  role: "assistant",
  status: "completed",
  content: [{ type: "output_text", text, annotations: [] }]
})

/** The only model provider the daemon knows. It also poses as the HTTPS proxy, so an outside request is counted. */
export const makeFixture = Effect.gen(function* () {
  const requests: { readonly userAgent: string | undefined; readonly originator: unknown }[] = []
  const outside: string[] = []
  const held = new Set<() => void>()
  let supervisorNotices: readonly string[] = []
  const answer = (body: string, response: ServerResponse) => {
    const id = String(requests.length)
    const { called, notices, step } = currentStep(body)
    if (notices.length > 0) supervisorNotices = notices
    if (Option.isNone(step)) return refuse(response, "The fixture found no scripted prompt")
    const say = (text: string) => stream(response, id, message(id, text))
    switch (step.value._tag) {
      case "Fail":
        return refuse(response, "The fixture refused this turn")
      case "Say":
        return say(step.value.text)
      case "Hold": {
        const { text } = step.value
        const finish = () => say(text)
        held.add(finish)
        response.once("close", () => held.delete(finish))
        return
      }
      case "Call": {
        if (called) return say(step.value.text)
        const args = JSON.stringify(step.value.arguments)
        const call = { type: "function_call", id: `call-${id}`, call_id: id, name: step.value.name, arguments: args }
        return stream(response, id, { ...call, status: "completed" })
      }
    }
  }
  const receive = (request: IncomingMessage, response: ServerResponse) => {
    if (request.method !== "POST" || request.url !== "/v1/responses") {
      outside.push(`${request.method} ${request.url}`)
      return refuse(response, "Unknown operation")
    }
    requests.push({ userAgent: request.headers["user-agent"], originator: request.headers["originator"] })
    const chunks: Buffer[] = []
    request.on("data", (chunk: Buffer) => chunks.push(chunk))
    request.once("end", () => answer(Buffer.concat(chunks).toString("utf8"), response))
  }
  const server = createServer(receive)
  server.on("connect", (request, socket) => {
    outside.push(`CONNECT ${request.url}`)
    socket.destroy()
  })
  const port = yield* listen(server, { host: "127.0.0.1", port: 0 })
  return {
    port,
    requests,
    outside,
    notices: Effect.sync(() => supervisorNotices),
    holds: (count: number) =>
      eventually(
        "held turn",
        Effect.sync(() => (held.size === count ? true : undefined))
      ),
    release: Effect.sync(() => {
      for (const finish of held) finish()
    })
  }
})
