import assert from "node:assert/strict"
import { spawn, spawnSync } from "node:child_process"
import { constants, copyFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { checkInterrupt, createRoot, runProbe, say, sleep, stopProcess } from "./cleanup.mjs"
export { say, sleep }
// Private Rex server, packaged nanny and scripted agents in one temporary directory.
// It never contacts the user's Rex server, controller, settings or a model.
// The path is short because a socket path has a length limit.
export const root = createRoot("/tmp", "nanny-lab-")
export const server = `unix://${join(root, "rex.sock")}`
const portBase = 20000
const port = portBase + (process.pid % portBase)
export const env = { ...process.env, XDG_STATE_HOME: join(root, "state"), REX_SERVER: server }
env.NANNY_URL = `http://127.0.0.1:${port}`
env.NANNY_TRACE = join(root, "trace.jsonl")
for (const name of ["REX_BLOCK", "REX_SESSION", "NANNY_CONTAINER_EXECUTABLE", "NANNY_CONFIG", "NANNY_INSTANCE"])
  delete env[name]
const results = []
const pause = 200
const patience = 90000
// No probe command takes this long, unless the program it asks has stopped answering.
const commandLimit = 180000
export const run = (program, args, options = {}) => {
  checkInterrupt()
  return spawnSync(program, args, { encoding: "utf8", env, cwd: root, timeout: commandLimit, killSignal: "SIGKILL", ...options })
}
export const must = (program, args, options) => {
  const result = run(program, args, options)
  assert.equal(result.status, 0, `${program} ${args.join(" ")}\n${result.stdout}${result.stderr}`)
  return result.stdout
}
export const rex = (...args) => must("rex", ["--autostart=false", "--server", server, ...args])
export const nanny = join(root, "bin", "nanny")
export const until = (description, probe) => {
  for (let waited = 0; waited < patience; waited += pause) {
    const value = probe()
    if (value) return value
    sleep(pause)
  }
  return assert.fail(`Timed out: ${description}`)
}
export const status = (id) => JSON.parse(run(nanny, ["status", id]).stdout).result
const logTail = 2000
// What the controller knew when a run failed, so that a missed deadline can be told from a lost event.
const diagnose = () => {
  daemon.rex?.kill("SIGCONT")
  if (existsSync(nanny)) {
    const { registrations = [] } = JSON.parse(run(nanny, ["doctor"]).stdout || "{}")
    for (const id of registrations) say(run(nanny, ["status", id]).stdout.trim())
  }
  const log = join(env.XDG_STATE_HOME, "robonanny", "controller", "controller.log")
  if (existsSync(log)) say(readFileSync(log, "utf8").slice(-logTail))
}
export const check = (name, probe) => {
  const begun = performance.now()
  const evidence = probe()
  results.push(name)
  say(`ok ${results.length} ${name}${typeof evidence === "string" ? ` [${evidence}]` : ""} (${Math.round(performance.now() - begun)} ms)`)
}
export const entries = (path) =>
  existsSync(path)
    ? readFileSync(path, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line))
    : []
export const turns = (rows) => rows.filter((row) => row.kind === "turn").map((row) => row.text)
export const pane = (session, label, command) => {
  const variables = ["XDG_STATE_HOME", "REX_SERVER", "NANNY_URL", "PATH", "FAKE_LOG", "FAKE_OVERTAKE", "NANNY_TRACE"].flatMap((name) =>
    env[name] === undefined ? [] : ["--env", `${name}=${env[name]}`]
  )
  const created = JSON.parse(
    rex("window", "new", label, "-s", session, "--json", "--shell=none", ...variables, "--", ...command)
  )
  return { block: created.block_ids[0], window: created.window_id, log: env.FAKE_LOG }
}
export const reviewerLog = join(root, "reviewer.log")
export const submit = (target, text) => {
  rex("block", "call", "-s", target.block, "-b", target.block, "write", JSON.stringify({ data: text }))
  rex("send-key", "-s", target.block, "-b", target.block, "enter")
}
// Runs a shell command as the reviewer's own child and returns its exit code and output.
export const review = (reviewer, command) => {
  const finished = () => entries(reviewer.log).filter((entry) => entry.kind.startsWith("exit"))
  const before = finished().length
  submit(reviewer, `!${command}`)
  try {
    const row = until(`reviewer ran ${command}`, () => finished()[before])
    return { code: Number(row.kind.slice("exit ".length)), text: row.text }
  } finally {
    // Text that something else typed at the same moment is submitted together with the command.
    if (finished()[before] === undefined) say(`turns of the reviewer: ${JSON.stringify(turns(entries(reviewer.log)))}`)
  }
}
export const notices = (log = reviewerLog) => turns(entries(log)).filter((text) => text.startsWith("[nanny "))
// The agent is compiled once per source change. Runs share its blocks through copy-on-write.
export const build = (target, file) => {
  const source = join(import.meta.dirname, "fake-agent.ts")
  const cached = join(import.meta.dirname, "..", "..", "build", `probe-agent-${target}`)
  if (!existsSync(cached) || statSync(cached).mtimeMs < statSync(source).mtimeMs)
    must("bun", ["build", source, "--compile", `--target=${target}`, `--outfile=${cached}`])
  copyFileSync(cached, file, constants.COPYFILE_FICLONE)
}
// Every executable that a lab installs lies in its own directory, so its path identifies the processes of this run.
const ownProcesses = (path) => run("pgrep", ["-f", `^${join(root, path)}`]).stdout.split("\n").filter(Boolean).map(Number)
export const controllerPid = () => ownProcesses(`bin/nanny serve ${port}`).join("\n")
const repository = join(import.meta.dirname, "..", "..")
export const installer = (...args) => run(process.execPath, ["scripts/install.mjs", ...args], { cwd: repository })
const daemon = { rex: undefined }
export const startRex = () => {
  writeFileSync(join(root, "init.lua"), "")
  daemon.rex = spawn(
    "rex",
    ["server", "run", "--listen", server, "--state-dir", join(root, "rex"), "--config", join(root, "init.lua"), "--restore=false"],
    { env, stdio: "ignore" }
  )
  until("private Rex server", () => run("rex", ["--autostart=false", "--server", server, "ls"]).status === 0)
}
// A second host receives its executables prebuilt, because it has no Bun.
const prebuilt = process.env.NANNY_LAB_PREBUILT
export const hostAgent = (name) => {
  const file = join(root, "host", name)
  if (prebuilt === undefined) build(`bun-${process.platform}-${process.arch}`, file)
  else copyFileSync(join(prebuilt, "agent"), file)
  return file
}
export const installNanny = () => {
  if (prebuilt === undefined) assert.equal(installer("install", join(root, "bin")).status, 0)
  else {
    mkdirSync(join(root, "bin"))
    copyFileSync(join(prebuilt, "nanny"), nanny)
  }
}
export const startReviewer = () => {
  mkdirSync(join(root, "host"))
  hostAgent("claude")
  env.PATH = `${join(root, "bin")}:${process.env.PATH}`
  env.FAKE_LOG = reviewerLog
  rex("new", "host", "--json")
  return pane("host", "reviewer", [join(root, "host", "claude")])
}
// Where the time of this run went, by finished span. Nested spans overlap, so totals do not add up.
const timings = () => {
  const groups = Map.groupBy(entries(env.NANNY_TRACE), (row) => row.name)
  const rows = [...groups].map(([name, spans]) => {
    const ms = spans.map((span) => span.ms).toSorted((a, b) => a - b)
    const total = ms.reduce((sum, value) => sum + value, 0)
    return { name, calls: ms.length, failed: spans.filter((span) => !span.ok).length, median: ms[ms.length >> 1], longest: Math.max(...ms), total }
  })
  const shown = 14
  return rows
    .toSorted((a, b) => b.total - a.total)
    .slice(0, shown)
    .map(({ calls, failed, longest, median, name, total }) =>
      `time ${name}: ${calls} calls, ${failed} failed, median ${Math.round(median)} ms, longest ${Math.round(longest)} ms, total ${Math.round(total)} ms`)
    .join("\n")
}
// Stops Rex for a while. Nothing here may call Rex before it continues.
export const pauseRex = (milliseconds) => {
  daemon.rex.kill("SIGSTOP")
  try {
    sleep(milliseconds)
  } finally {
    daemon.rex.kill("SIGCONT")
  }
}
const stopLab = (cleanup) => {
  try {
    cleanup()
  } finally {
    for (const pid of ownProcesses("bin/nanny serve")) stopProcess("controller", pid)
    if (daemon.rex !== undefined) stopProcess("private Rex server", daemon.rex.pid)
    for (const pid of ownProcesses("")) stopProcess("agent", pid)
    say(timings())
  }
}
// Call it last. `cleanup` ends what only this scenario started.
export const runLab = (scenario, cleanup = () => {}) =>
  runProbe(
    root,
    () => {
      scenario()
      say(`${results.length} checks passed`)
    },
    { diagnose, stop: () => stopLab(cleanup) }
  )
