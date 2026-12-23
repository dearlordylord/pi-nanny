import { Config, Effect, Option, Schema } from "effect"
import { nativeIdentity } from "./enrollment.js"
import { ancestorKinds, findAncestor, inspectProcess } from "./process-tree.js"
import { dockerClient, helperPath } from "./identity.js"
import type { AgentKind, RegisteredInstance, RexAddress } from "./model.js"
import { paneContainer, TargetError } from "./pane-container.js"
import { Rex } from "./rex.js"
import { command, decodeOutput } from "./transport.js"
const Sessions = Schema.Struct({
  sessions: Schema.NullOr(Schema.Array(Schema.Struct({ session_id: Schema.String, label: Schema.String })))
})
const Block = Schema.Struct({
  block_id: Schema.NullOr(Schema.String),
  label: Schema.optional(Schema.String),
  creator_name: Schema.optional(Schema.String)
})
const View = Schema.Struct({
  windows: Schema.NullOr(
    Schema.Array(
      Schema.Struct({
        label: Schema.optional(Schema.String),
        layers: Schema.NullOr(Schema.Array(Schema.Struct({ blocks: Schema.NullOr(Schema.Array(Block)) })))
      })
    )
  )
})
const Owner = Schema.Struct({ pid: Schema.Number, name: Schema.String })
const Process = Schema.Struct({
  foreground: Schema.optional(Schema.NullOr(Owner)),
  child: Schema.optional(Schema.NullOr(Owner))
})
const Status = Schema.Struct({
  records: Schema.Array(
    Schema.Struct({
      id: Schema.optional(Schema.String),
      state: Schema.String,
      app: Schema.optional(Schema.String),
      title: Schema.optional(Schema.String),
      owner: Schema.optional(Schema.NullOr(Schema.Struct({ pid: Schema.Number })))
    })
  )
})
const ContainerAgent = Schema.Struct({
  pid: Schema.Number,
  start: Schema.String,
  executable: Schema.String,
  tty: Schema.String,
  cwd: Schema.optional(Schema.String),
  logicalSessionId: Schema.optional(Schema.String)
})
const ContainerAgents = Schema.Struct({ protocol: Schema.Literal(1), agents: Schema.Array(ContainerAgent) })
const agentApps: ReadonlyMap<string, AgentKind> = new Map([
  ["codex", "codex"],
  ["claude-code", "claude"],
  ["pi", "pi"]
])
export interface Pane {
  readonly label: string
  readonly address: RexAddress
}
export interface AgentPane extends Pane {
  readonly kind: AgentKind
  readonly state: string
  readonly owner: { readonly pid: number; readonly name: string }
}
const rexCall = (server: string, method: string, input: object) =>
  command("rex", ["--autostart=false", "--server", server, "api", "call", method, JSON.stringify(input)])
const listPanes = Effect.fn("listPanes")(function* (server: string) {
  const raw = yield* rexCall(server, "session.list", {})
  const sessions = (yield* decodeOutput("rex session.list", Sessions)(raw)).sessions ?? []
  const groups = yield* Effect.forEach(sessions, (session) =>
    rexCall(server, "session.view", { session_id: session.session_id }).pipe(
      Effect.flatMap(decodeOutput("rex session.view", View)),
      Effect.map((view) => panes(server, session, view))
    )
  )
  return groups.flat()
})
function panes(
  server: string,
  session: { readonly session_id: string; readonly label: string },
  view: typeof View.Type
): readonly Pane[] {
  return (view.windows ?? []).flatMap((window) =>
    (window.layers ?? [])
      .flatMap((layer) => layer.blocks ?? [])
      .flatMap((block) =>
        block.block_id === null || block.creator_name !== "com.superlogical.terminal"
          ? []
          : [
              {
                label: [session.label, window.label, block.label].filter(Boolean).join(" / "),
                address: { server, sessionId: session.session_id, blockId: block.block_id }
              }
            ]
      )
  )
}
const paneProcess = Effect.fn("paneProcess")(function* (address: RexAddress) {
  const rex = yield* Rex
  const raw = yield* rex.request(address, { type: "process" })
  return yield* decodeOutput("rex pane process", Process)(raw)
})
const agentPane = Effect.fn("agentPane")(function* (pane: Pane) {
  const rex = yield* Rex
  const raw = yield* rex.request(pane.address, { type: "status" })
  const records = (yield* decodeOutput("rex pane status", Status)(raw)).records
  const root = records.find((record) => record.id === undefined || record.id === "")
  // An agent that asks about trust or a login at startup has not reported itself yet.
  if (root === undefined)
    return records.some(({ state }) => state === "blocked") ? { ...pane, prompt: true } : undefined
  return yield* rootAgent(pane, root)
})
const rootAgent = Effect.fn("rootAgent")(function* (pane: Pane, root: (typeof Status.Type)["records"][number]) {
  const kind = agentApps.get(root.app ?? "")
  if (kind === undefined) return undefined
  const process = yield* paneProcess(pane.address)
  const owner = [process.foreground, process.child].find((row) => row?.pid === root.owner?.pid)
  if (owner === undefined || owner === null) return undefined
  const label = root.title === undefined ? pane.label : `${pane.label} / ${root.title}`
  return { ...pane, label, kind, state: root.state, owner } satisfies AgentPane
})
const inspectPanes = Effect.fn("inspectPanes")(function* (panes: readonly Pane[]) {
  const agents: AgentPane[] = []
  const failed: Pane[] = []
  const prompting: Pane[] = []
  const results = yield* Effect.forEach(panes, (pane) => Effect.option(agentPane(pane)), { concurrency: 4 })
  for (const [index, result] of results.entries()) {
    const pane = panes[index]
    if (Option.isNone(result) && pane !== undefined) failed.push(pane)
    if (Option.isSome(result) && result.value !== undefined)
      if ("prompt" in result.value) prompting.push(result.value)
      else agents.push(result.value)
  }
  return { agents, failed, prompting }
})
const surveyPanes = Effect.fn("surveyPanes")(function* (server: string) {
  const first = yield* inspectPanes(yield* listPanes(server))
  if (first.failed.length === 0) return { ...first, unknown: [] }
  // A pane can close between listing and inspection, so look again only at those that still exist.
  const remaining = new Set((yield* listPanes(server)).map((pane) => pane.address.blockId))
  const second = yield* inspectPanes(first.failed.filter((pane) => remaining.has(pane.address.blockId)))
  return {
    agents: [...first.agents, ...second.agents],
    prompting: [...first.prompting, ...second.prompting],
    unknown: second.failed
  }
})
export const listAgentPanes = (server: string) => Effect.map(surveyPanes(server), ({ agents }) => agents)
export const resolveSelf = Effect.fn("resolveSelf")(function* (server: string) {
  const self = yield* findAncestor(ancestorKinds, process.ppid, inspectProcess)
  const hint = Option.getOrUndefined(yield* Config.String("REX_BLOCK").pipe(Config.option))
  const all = yield* listPanes(server)
  // The inherited block ID only orders the search. The process match decides.
  const ordered = [...all].sort((a, b) => Number(b.address.blockId === hint) - Number(a.address.blockId === hint))
  for (const pane of ordered) {
    const owner = yield* paneProcess(pane.address).pipe(Effect.option)
    if (Option.isNone(owner)) continue
    if (owner.value.foreground?.pid === self.pid || owner.value.child?.pid === self.pid)
      return {
        id: `host-${self.kind}-${self.pid}`,
        kind: self.kind,
        address: pane.address,
        stopSource: "terminal",
        identity: yield* nativeIdentity(self.pid)
      } satisfies RegisteredInstance
  }
  return yield* new TargetError({ message: `No pane on Rex server ${server} runs this ${self.kind} process` })
})
export const resolveWorker = Effect.fn("resolveWorker")(function* (
  server: string,
  match: string,
  conversation: string | undefined
) {
  if (match.trim() === "") return yield* new TargetError({ message: "Name the worker pane" })
  const { agents, prompting, unknown } = yield* surveyPanes(server)
  const exact = agents.filter((pane) => pane.address.blockId === match)
  // An agent's title is known only after inspection, so any unreadable pane could be a second match.
  if (exact.length === 0 && unknown.length > 0)
    return yield* new TargetError({
      message: `Could not inspect ${unknown.map((pane) => `${pane.label} (${pane.address.blockId})`).join("; ")}. Repeat, or name the worker by block ID`
    })
  const named = (pane: Pane) => pane.address.blockId === match || pane.label.toLowerCase().includes(match.toLowerCase())
  const matches = exact.length > 0 ? exact : agents.filter(named)
  const asking = prompting.filter(named)
  if (matches.length === 0 && asking.length > 0)
    return yield* new TargetError({
      message: `${asking.map((pane) => `${pane.label} (${pane.address.blockId})`).join("; ")} waits at a trust, login or other startup prompt. It belongs to the user. Repeat after it is answered`
    })
  const pane = yield* exactlyOne(
    matches,
    agents,
    `agent pane matching "${match}"`,
    (candidate) => `${candidate.label} (${candidate.kind}, ${candidate.state}, ${candidate.address.blockId})`
  )
  const instance = dockerClient(pane.owner.name) ? yield* dockerWorker(pane, conversation) : yield* nativeWorker(pane)
  return { label: pane.label, state: pane.state, instance }
})
function nativeWorker(pane: AgentPane) {
  return Effect.gen(function* () {
    const { args } = yield* inspectProcess(pane.owner.pid)
    if (pane.kind === "codex" && !args.split(/\s+/u).includes("--no-daemon"))
      return yield* new TargetError({
        message: "This Codex client may share a daemon; resume its conversation with codex --no-daemon"
      })
    return {
      id: `host-${pane.kind}-${pane.owner.pid}`,
      kind: pane.kind,
      address: pane.address,
      stopSource: "terminal",
      identity: yield* nativeIdentity(pane.owner.pid)
    } satisfies RegisteredInstance
  })
}
function dockerWorker(pane: AgentPane, conversation: string | undefined) {
  return Effect.gen(function* () {
    if (pane.kind !== "codex")
      return yield* new TargetError({ message: `Docker ${pane.kind} panes need hook registration; see docs/setup.md` })
    const container = yield* paneContainer(pane.owner.pid)
    const path = yield* helperPath
    const raw = yield* command("docker", ["exec", container.id, path, "container-helper", "agents"]).pipe(
      Effect.mapError(
        () =>
          new TargetError({
            message: `No compatible nanny at ${path} in ${container.name}; run node scripts/install.mjs install-container ${container.name}`
          })
      )
    )
    const { agents } = yield* decodeOutput("the container helper", ContainerAgents)(raw)
    const agent = yield* exactlyOne(
      agents.filter((row) => conversation === undefined || row.logicalSessionId === conversation),
      agents,
      `direct Codex conversation in ${container.name}; select it with --conversation`,
      (row) => `${row.logicalSessionId ?? "unnamed conversation"} (${row.cwd ?? "unknown directory"}, ${row.tty})`
    )
    return {
      id: `docker-${container.id.slice(0, containerPrefix)}-${agent.pid}`,
      kind: "codex",
      address: pane.address,
      ...(agent.logicalSessionId === undefined ? {} : { logicalSessionId: agent.logicalSessionId }),
      stopSource: "terminal",
      identity: {
        _tag: "Docker",
        containerId: container.id,
        ownerPid: pane.owner.pid,
        pid: agent.pid,
        start: agent.start,
        executable: agent.executable,
        tty: agent.tty
      }
    } satisfies RegisteredInstance
  })
}
const containerPrefix = 12
function exactlyOne<A>(matches: readonly A[], all: readonly A[], wanted: string, label: (value: A) => string) {
  const value = matches[0]
  if (matches.length === 1 && value !== undefined) return Effect.succeed(value)
  const choices = (matches.length === 0 ? all : matches).map(label).join("; ")
  return Effect.fail(new TargetError({ message: `Found ${matches.length} ${wanted}. Choices: ${choices || "none"}` }))
}
