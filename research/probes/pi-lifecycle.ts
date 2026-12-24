import { registerNanny } from "../../src/extension.js"
import { makeController } from "../../src/controller.js"
import { terminalDelivery } from "../../src/delivery.js"
import type { RegisteredInstance } from "../../src/model.js"
import { InMemoryCredentialStore, createAssistantMessageEventStream } from "@earendil-works/pi-ai"
import type { AssistantMessage, StopReason } from "@earendil-works/pi-ai"
import {
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  createAgentSession
} from "@earendil-works/pi-coding-agent"
import type { ExtensionFactory } from "@earendil-works/pi-coding-agent"
import { Data, Console, Effect } from "effect"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

class LifecycleError extends Data.TaggedError("LifecycleError")<{ readonly message: string }> {}

const jsonIndent = 2
const lastElementIndex = -1
const providerId = "pi-nanny-offline-probe"
const modelId = "fixture"
const contextWindow = 32768
const maxTokens = 1024
const continuedRequestCount = 2

function response(stopReason: StopReason): AssistantMessage {
  return {
    api: "openai-completions",
    content: [{ type: "text", text: "offline fixture response" }],
    model: modelId,
    provider: providerId,
    role: "assistant",
    stopReason,
    timestamp: 0,
    usage: {
      cacheRead: 0,
      cacheWrite: 0,
      cost: { cacheRead: 0, cacheWrite: 0, input: 0, output: 0, total: 0 },
      input: 0,
      output: 0,
      totalTokens: 0
    },
    ...(stopReason === "error" ? { errorMessage: "503 Service Unavailable" } : {})
  }
}

type Scenario = "normal" | "queued-follow-up" | "retry" | "aborted-result"

function qualifyLifecycle(result: { events: string[]; idle: boolean; requests: number; scenario: Scenario }) {
  const { events, idle, requests, scenario } = result
  const ended = events.filter((event) => event === "extension:agent_end").length
  const settled = events.filter((event) => event === "extension:agent_settled").length
  const expectedRequests = scenario === "retry" || scenario === "queued-follow-up" ? continuedRequestCount : 1
  if (
    settled !== 1 ||
    requests !== expectedRequests ||
    ended !== expectedRequests ||
    events.at(lastElementIndex) !== "session:agent_settled" ||
    !idle
  )
    return Effect.fail(
      new LifecycleError({
        message: `Unexpected lifecycle for ${scenario}: ${JSON.stringify({ events, requests, settled })}`
      })
    )
  return Effect.succeed({ ...result, settled })
}

function observe(scenario: Scenario, root: string) {
  return Effect.gen(function* () {
    const events: string[] = []
    const notifications: string[] = []
    const controller = yield* makeController({
      observation: { verify: () => Effect.void, resting: () => Effect.void },
      delivery: terminalDelivery({
        route: (participant) => participant.id,
        verify: () => Effect.void,
        ready: () => Effect.void,
        holds: () => Effect.succeed(false),
        enter: () => Effect.void,
        paste: (_target, data) =>
          Effect.sync(() => {
            notifications.push(data)
          })
      })
    })
    const instance = (id: string, kind: RegisteredInstance["kind"]): RegisteredInstance => ({
      id,
      kind,
      address: { server: "local", sessionId: "session:test", blockId: `block:${id}` },
      identity: { _tag: "Native", pid: 1, start: "fixture", executable: kind, tty: "fixture" }
    })
    yield* controller.register(instance("source", "pi"))
    yield* controller.register(instance("target", "codex"))
    const product: ExtensionFactory = (pi) =>
      registerNanny(pi, () =>
        Effect.succeed({
          attach: (target) => controller.attach("source", target),
          detach: () => controller.detach("source"),
          event: (type) =>
            Effect.gen(function* () {
              yield* controller.event("source", type === "start" ? { type } : { type, outcome: "unknown" })
              while ((yield* controller.status("source")).result._tag === "Attached" && type === "settled")
                yield* Effect.yieldNow
            }),
          status: () => controller.status("source").pipe(Effect.map(JSON.stringify))
        })
      )
    let requests = 0
    let followUpQueued = false
    const extension: ExtensionFactory = (pi) => {
      pi.on("agent_end", () => {
        events.push("extension:agent_end")
        if (scenario === "queued-follow-up" && !followUpQueued) {
          followUpQueued = true
          pi.sendUserMessage("offline follow-up", { deliverAs: "followUp" })
        }
      })
      pi.on("agent_settled", () => {
        events.push("extension:agent_settled")
      })
    }
    const settingsManager = SettingsManager.inMemory({
      compaction: { enabled: false },
      retry: { baseDelayMs: 1, enabled: true, maxRetries: 1 }
    })
    const resourceLoader = new DefaultResourceLoader({
      agentDir: root,
      cwd: root,
      extensionFactories: [extension, product],
      noContextFiles: true,
      noPromptTemplates: true,
      noSkills: true,
      noThemes: true,
      settingsManager
    })
    yield* Effect.tryPromise(() => resourceLoader.reload())
    const modelRuntime = yield* Effect.tryPromise(() =>
      ModelRuntime.create({
        allowModelNetwork: false,
        credentials: new InMemoryCredentialStore(),
        modelsPath: null,
        modelsStorePath: join(root, "models-store.json"),
        refreshOnCreate: false
      })
    )
    modelRuntime.registerProvider(providerId, {
      api: "openai-completions",
      apiKey: "offline-fixture",
      baseUrl: "http://127.0.0.1:1",
      models: [
        {
          contextWindow,
          cost: { cacheRead: 0, cacheWrite: 0, input: 0, output: 0 },
          id: modelId,
          input: ["text"],
          maxTokens,
          name: modelId,
          reasoning: false
        }
      ],
      streamSimple: () => {
        requests += 1
        const stopReason =
          scenario === "retry" && requests === 1 ? "error" : scenario === "aborted-result" ? "aborted" : "stop"
        const message = response(stopReason)
        const stream = createAssistantMessageEventStream()
        stream.push({ partial: message, type: "start" })
        if (stopReason === "error" || stopReason === "aborted")
          stream.push({ error: message, reason: stopReason, type: "error" })
        else stream.push({ message, reason: "stop", type: "done" })
        stream.end(message)
        return stream
      }
    })
    const model = modelRuntime.getModel(providerId, modelId)
    if (model === undefined)
      return yield* Effect.fail(new LifecycleError({ message: "Fixture provider did not register" }))
    const { session } = yield* Effect.tryPromise(() =>
      createAgentSession({
        agentDir: root,
        cwd: root,
        model,
        modelRuntime,
        noTools: "all",
        resourceLoader,
        sessionManager: SessionManager.inMemory(root),
        settingsManager,
        thinkingLevel: "off"
      })
    )
    return yield* Effect.gen(function* () {
      yield* Effect.tryPromise(() => session.bindExtensions({}))
      session.subscribe((event) => {
        if (["agent_start", "agent_end", "agent_settled", "auto_retry_start", "auto_retry_end"].includes(event.type))
          events.push(`session:${event.type}`)
      })
      yield* Effect.tryPromise(() => session.prompt("/nanny attach target"))
      yield* Effect.tryPromise(() => session.prompt("offline lifecycle probe"))
      if (notifications.length !== 1)
        return yield* Effect.fail(
          new LifecycleError({ message: `Product extension sent ${notifications.length} notifications` })
        )
      yield* Effect.tryPromise(() => session.prompt("/nanny detach"))
      return yield* qualifyLifecycle({ events, idle: session.isIdle, requests, scenario })
    }).pipe(Effect.ensuring(Effect.sync(() => session.dispose())))
  })
}

const program = Effect.scoped(
  Effect.gen(function* () {
    const root = yield* Effect.acquireRelease(
      Effect.tryPromise(() => mkdtemp(join(tmpdir(), "pi-nanny-lifecycle-"))),
      (path) => Effect.tryPromise(() => rm(path, { force: true, recursive: true })).pipe(Effect.orDie)
    )
    const results = []
    for (const scenario of ["normal", "queued-follow-up", "retry", "aborted-result"] satisfies Scenario[])
      results.push(yield* observe(scenario, root))
    const evidence = { fixtureProvider: true, liveModelRequests: 0, piVersion: "0.85.1", results }
    yield* Effect.tryPromise(() =>
      writeFile("research/evidence/pi-lifecycle.json", `${JSON.stringify(evidence, null, jsonIndent)}\n`)
    )
    yield* Console.log(JSON.stringify(evidence))
  })
)
Effect.runFork(program)
