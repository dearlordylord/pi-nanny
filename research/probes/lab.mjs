import assert from "node:assert/strict"
import { spawn, spawnSync } from "node:child_process"
import { constants, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs"
import { join } from "node:path"
// Private Rex server, packaged nanny and scripted agents in one temporary directory.
// It never contacts the user's Rex server, controller, settings or a model.
export const root = mkdtempSync(process.platform === "darwin" ? "/private/tmp/nanny-lab-" : "/tmp/nanny-lab-")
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
export const sleep = (milliseconds) => Atomics.wait(new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT)), 0, 0, milliseconds)
export const run = (program, args, options = {}) => spawnSync(program, args, { encoding: "utf8", env, cwd: root, ...options })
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
  process.stdout.write(`${controllerState()}\n`)
  return assert.fail(`Timed out: ${description}`)
}
// What the controller knew when a probe gave up, so that a missed deadline can be told from a lost event.
const controllerState = () => {
  const answer = run(nanny, ["doctor"]).stdout
  const ids = answer === "" ? [] : JSON.parse(answer).registrations
  return ids.map((id) => run(nanny, ["status", id]).stdout.trim()).join("\n")
}
export const check = (name, probe) => {
  const begun = performance.now()
  const evidence = probe()
  results.push(name)
  process.stdout.write(`ok ${results.length} ${name}${typeof evidence === "string" ? ` [${evidence}]` : ""} (${Math.round(performance.now() - begun)} ms)\n`)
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
  const before = entries(reviewer.log).filter((row) => row.kind.startsWith("exit")).length
  submit(reviewer, `!${command}`)
  const row = until(`reviewer ran ${command}`, () =>
    entries(reviewer.log).filter((entry) => entry.kind.startsWith("exit"))[before]
  )
  return { code: Number(row.kind.slice("exit ".length)), text: row.text }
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
export const controllerPid = () => run("pgrep", ["-f", `nanny serve ${port}`]).stdout.trim()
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
export const runLab = (scenario, cleanup) => {
  try {
    scenario()
    process.stdout.write(`${results.length} checks passed\n`)
  } finally {
    const listening = controllerPid()
    if (listening !== "") process.kill(Number(listening))
    cleanup()
    daemon.rex?.kill()
    process.stdout.write(`${timings()}\nkept ${root}\n`)
  }
}
