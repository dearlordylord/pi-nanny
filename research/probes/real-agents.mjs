import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { emptyComposer } from "../../src/receiver.ts"
import { controllerPid, env, installNanny, nanny, pane, rex, root, run, runLab, say, sleep, startRex, submit, until } from "./lab.mjs"
// Live acceptance with real, signed-in agents and a model. It costs usage, so it runs only on request:
//   node --import tsx research/probes/real-agents.mjs CASE EVIDENCE_DIRECTORY
// The agents use the normal command line and its own sign-in. Their conversations, workspace, Rex server and
// controller are private. User settings, hooks and MCP servers are switched off for these launches only.
const scriptArguments = 2
const [caseName = "overnight", evidence = join(root, "evidence")] = process.argv.slice(scriptArguments)
const repository = join(import.meta.dirname, "..", "..")
const cases = JSON.parse(readFileSync(join(repository, "research", "evals", "live-cases.json"), "utf8"))
const scenario = cases[caseName]
// The agents see only the workspace. The records of the trial stay outside it.
const workspace = join(evidence, "workspace")
const project = join(workspace, "project")
const shared = [".claude/settings.json", ".claude/settings.local.json", ".codex/config.toml", ".codex/hooks.json", ".codex/packages/standalone/selection-history"]
const digests = () =>
  Object.fromEntries(
    shared
      .map((name) => join(homedir(), name))
      .filter((path) => existsSync(path))
      .map((path) => [path, createHash("sha256").update(readFileSync(path)).digest("hex")])
  )
const started = performance.now()
const second = 1000
const minute = 60000
const timeline = []
const note = (kind, detail) => {
  const row = { seconds: Math.round((performance.now() - started) / second), kind, detail }
  timeline.push(row)
  writeFileSync(join(evidence, "timeline.json"), JSON.stringify(timeline, undefined, 1))
  say(`${row.seconds}s ${kind} ${JSON.stringify(detail)}`)
}
// An agent started by another agent inherits variables that change its behaviour.
const inherited = Object.keys(process.env).filter((name) => /^(?:CLAUDE|ANTHROPIC|CODEX|AI_AGENT|REX_BLOCK|REX_SESSION)/u.test(name))
const clean = (command) => ["env", ...inherited.flatMap((name) => ["-u", name]), ...command]
const claude = (settings, model, mode = "dontAsk") =>
  clean(["claude", "--setting-sources", "", "--strict-mcp-config", "--settings", settings, "--permission-mode", mode, "--model", model])
const codexOverrides = () => {
  const text = readFileSync(join(homedir(), ".codex", "config.toml"), "utf8")
  const names = [...text.matchAll(/^\[(mcp_servers\.[^.\]]+)\]/gmu)].map((match) => match[1])
  return [
    ...names.map((name) => `${name}.enabled=false`),
    "features.hooks=false",
    'model_reasoning_effort="low"',
    "features.plugins=false",
    "notify=[]",
    `projects={${JSON.stringify(project)}={trust_level="trusted"}}`
  ].flatMap((value) => ["-c", value])
}
// The qualified release, by its own path. A newer one could be current, and an agent can offer to update itself.
const codexBinary = process.env.NANNY_LIVE_CODEX ?? "codex"
const codex = () => clean([codexBinary, "--no-daemon", "-c", "check_for_update_on_startup=false", ...codexOverrides(), "-s", "workspace-write", "-a", scenario.approval ?? "never", "-C", project])
const screen = (target) => rex("capture", "-s", target.block, "-b", target.block)
const save = (name, text) => writeFileSync(join(evidence, name), text)
const state = (id) => {
  const answer = run(nanny, ["status", id])
  return answer.status === 0 ? JSON.parse(answer.stdout).result : undefined
}
// Hooks of a trial live in its own settings. They keep a log of what the agent sent and how the hook ended.
const hookEvents = ["SessionStart", "UserPromptSubmit", "Stop"]
const hooksFor = (role) => {
  const [config, log] = [join(evidence, `${role}-hook.json`), join(evidence, `${role}-hook.log`)]
  const command = `tee -a '${log}' | nanny runtime-hook '${config}' >> '${log}' 2>&1; echo " exit $?" >> '${log}'`
  return scenario.hooks === true
    ? { hooks: Object.fromEntries(hookEvents.map((name) => [name, [{ hooks: [{ type: "command", command }] }]])) }
    : {}
}
const describeHook = (role, kind, { block }) =>
  save(`${role}-hook.json`, JSON.stringify({ id: `${role}-by-hook`, kind, address: { server: env.REX_SERVER, sessionId: block, blockId: block } }))
const place = (name, text) => writeFileSync(join(workspace, name), text)
const prepare = () => {
  mkdirSync(join(workspace, "robonanny"), { recursive: true })
  mkdirSync(project)
  for (const name of scenario.documents) cpSync(join(repository, name), join(workspace, "robonanny", name), { recursive: true })
  for (const [name, text] of Object.entries(scenario.files ?? {})) place(join("project", name), text)
  place("goal.md", scenario.goal)
  save("reviewer-settings.json", JSON.stringify({ permissions: { allow: scenario.allow }, ...hooksFor("reviewer") }))
  save("worker-settings.json", JSON.stringify({ permissions: { allow: scenario.workerAllow ?? [] }, ...hooksFor("worker") }))
}
const within = (directory, command) => ["sh", "-c", 'cd "$1" && shift && exec "$@"', "sh", directory, ...command]
const launchWorker = () =>
  pane("lab", scenario.label, within(project, scenario.worker === "claude" ? claude(join(evidence, "worker-settings.json"), scenario.workerModel, scenario.workerMode) : codex()))
const launchReviewer = (label = "reviewer") =>
  pane("lab", label, within(workspace, claude(join(evidence, "reviewer-settings.json"), scenario.reviewerModel)))
// Enter confirms whatever a dialog has preselected, so nothing is typed unless the prompt is recognized and empty.
const ready = (target, kind) => {
  try {
    until("an empty agent prompt", () => emptyComposer(screen(target), kind))
  } finally {
    save("last-prompt.txt", screen(target))
  }
}
const ask = (target, kind, text) => {
  assert.ok(emptyComposer(screen(target), kind), `Not an empty prompt:\n${screen(target)}`)
  // Like Nanny, mark the paste. Codex takes an Enter right after unmarked text for part of it.
  submit(target, `\u001b[200~${text}\u001b[201~`)
}
// What the trial does to the pair, once the worker is attached.
const interventions = {
  "kill worker": ({ id }) => process.kill(Number(/\d+$/u.exec(id)[0]), "SIGKILL"),
  "close worker pane": ({ worker }) => rex("block", "close", "-s", worker.block, worker.block),
  "move both panes": ({ reviewer, worker }) => {
    rex("new", "elsewhere", "--json")
    for (const { window } of [reviewer, worker]) rex("window", "move", window, "--to", "elsewhere")
  },
  "occupy reviewer": ({ reviewer }) => ask(reviewer, "claude", scenario.errand),
  "compact reviewer": ({ reviewer }) => ask(reviewer, "claude", "/compact"),
  "compact worker": ({ worker }) => ask(worker, "claude", "/compact"),
  "restart controller": () => process.kill(Number(controllerPid()), "SIGKILL"),
  "ask reviewer again": ({ reviewer }) => ask(reviewer, "claude", scenario.again)
}
const pollPause = 3000
const calm = 45000
const registrations = () => JSON.parse(run(nanny, ["doctor"]).stdout || '{"registrations":[]}').registrations
const summarize = ({ activity, binding, continuation, deferred, ended, result } = {}) => ({ activity, bound: binding?.target.id, continuation, deferred, ended, result })
const intervene = (panes, pending, id, now) => {
  const [next] = pending
  if (next === undefined || performance.now() < next.due) return
  if (next.when === "deferred" && now?.deferred === undefined) return
  pending.shift()
  note("intervention", next.action)
  interventions[next.action]({ ...panes, id })
}
const finished = (now) =>
  now !== undefined && ((now.binding === undefined && now.activity > 0) || (now.ended !== undefined && now.result._tag === "HandedOff"))
const planned = () => (scenario.interventions ?? []).map(({ action, after = 0, when }) => ({ action, when, due: performance.now() + after }))
const observe = (panes, seen) => {
  seen.id ??= registrations().find((id) => state(id)?.binding !== undefined)
  if (seen.id === undefined) return record(panes)
  seen.pending ??= planned()
  const now = state(seen.id)
  const summary = JSON.stringify(summarize(now))
  if (summary !== seen.last) note("state", { id: seen.id, ...JSON.parse(summary) })
  seen.last = summary
  intervene(panes, seen.pending, seen.id, now)
  record(panes)
  return finished(now) && seen.pending.length === 0
}
const record = (panes) => {
  for (const [name, target] of Object.entries(panes)) {
    const shown = run("rex", ["--autostart=false", "--server", env.REX_SERVER, "capture", "-s", target.block, "-b", target.block])
    if (shown.status === 0) save(`${name}.txt`, shown.stdout)
  }
}
// A trial ends when the worker is detached or lost, at its time limit, or when a file named stop appears.
const watchCase = (panes) => {
  const seen = { id: undefined, last: "", pending: undefined }
  const deadline = performance.now() + scenario.minutes * minute
  let over = false
  while (!over && performance.now() < deadline && !existsSync(join(evidence, "stop"))) {
    over = observe(panes, seen)
    sleep(pollPause)
  }
  note(over ? "finished" : "stopped", seen.id)
  sleep(calm)
  record(panes)
}
const transcripts = () => {
  const directory = join(homedir(), ".claude", "projects")
  for (const [name, path] of [["reviewer", workspace], ["worker", project]]) {
    const source = join(directory, path.replace(/[^A-Za-z0-9]/gu, "-"))
    if (existsSync(source)) cpSync(source, join(evidence, `${name}-transcript`), { recursive: true })
  }
}
runLab(() => {
  mkdirSync(evidence, { recursive: true })
  assert.deepEqual(readdirSync(evidence), [], "Use a new evidence directory")
  const before = digests()
  prepare()
  startRex()
  installNanny()
  env.PATH = `${join(root, "bin")}:${process.env.PATH}`
  rex("new", "lab", "--json")
  const worker = launchWorker()
  ready(worker, scenario.worker)
  const reviewer = launchReviewer()
  ready(reviewer, "claude")
  const panes = { reviewer, worker }
  describeHook("worker", scenario.worker, worker)
  describeHook("reviewer", "claude", reviewer)
  ask(worker, scenario.worker, scenario.firstTurn)
  note("worker asked", scenario.firstTurn)
  sleep(scenario.head)
  if (scenario.delegate === undefined) ask(reviewer, "claude", scenario.request)
  else {
    panes.delegate = launchReviewer("setup agent")
    ready(panes.delegate, "claude")
    ask(panes.delegate, "claude", scenario.delegate)
  }
  note("asked", scenario.delegate ?? scenario.request)
  watchCase(panes)
  transcripts()
  const changed = Object.entries(digests()).filter(([path, digest]) => before[path] !== digest).map(([path]) => path)
  note("shared settings changed", changed)
})
