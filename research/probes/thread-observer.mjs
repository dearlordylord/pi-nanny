import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { stopProcess } from "./cleanup.mjs"
import { check, entries, env, installNanny, nanny, notices, review, root, run, runLab, sleep, startReviewer, startRex, until } from "./lab.mjs"
// Offline qualification of passive observation against an isolated, real Codex App Server.
const home = join(root, "codex-home")
const socket = join(root, "codex.sock")
const commands = join(root, "commands.jsonl")
const log = join(root, "codex.jsonl")
const quiet = 3000
const count = { second: 2, third: 3, fourth: 4 }
const processes = { server: undefined, fixture: undefined }
const codexEnv = { PATH: process.env.PATH, HOME: home, CODEX_HOME: home, TMPDIR: root }
const send = (command) => appendFileSync(commands, `${JSON.stringify(command)}\n`)
const logged = (kind) => entries(log).filter((row) => row.kind === kind)
const connect = 'require("net").connect(process.argv[1]).on("connect", () => process.exit(0)).on("error", () => process.exit(1))'
const answers = () => run(process.execPath, ["-e", connect, socket]).status === 0
const startServer = () => {
  processes.server = spawn("codex", ["app-server", "--listen", `unix://${socket}`], { cwd: home, env: codexEnv, stdio: "ignore" })
  until("App Server", answers)
}
// Codex replaces the socket of a dead server when it starts again.
const stopServer = () => {
  processes.server?.kill("SIGKILL")
  until("App Server exit", () => !answers())
}
const thread = (owner) => {
  send({ op: "connect", owner })
  send({ op: "thread", owner })
  const row = until(`thread of ${owner}`, () => logged("thread").find((entry) => entry.owner === owner))
  assert.ok(row.id, JSON.stringify(row.error))
  return row.id
}
const turn = (owner, id, text) => {
  const before = logged("started").length
  send({ op: "turn", owner, thread: id, text })
  const row = until(`turn ${text}`, () => logged("started")[before])
  assert.ok(row.id, JSON.stringify(row.error))
}
const notified = (total) => until(`notice ${total}`, () => notices().length === total)
const unchanged = (total) => {
  sleep(quiet)
  assert.equal(notices().length, total)
}
const scenario = () => {
  mkdirSync(home)
  startRex()
  installNanny()
  const reviewer = startReviewer()
  processes.fixture = spawn("bun", [join(import.meta.dirname, "codex-fixture.mjs"), socket, home, commands, log], { env, stdio: "inherit" })
  until("fixture", () => logged("ready").length === 1)
  startServer()
  const chosen = thread("first")
  const other = thread("second")
  turn("first", chosen, "history")
  const observe = `nanny observe --endpoint ${socket}`
  const report = {}
  const reconcile = () => JSON.parse(run(nanny, ["reconcile", report.worker]).stdout).result
  check("the worker offers its own thread and the reviewer attaches to it", () => {
    const offer = run(nanny, ["observe", "--endpoint", socket, "--offer"], { env: { ...env, CODEX_THREAD_ID: chosen } })
    assert.equal(offer.status, 0, offer.stderr)
    assert.equal(JSON.parse(offer.stdout).attached, false)
    const attached = review(reviewer, `${observe} --thread ${chosen}`)
    assert.equal(attached.code, 0, attached.text)
    Object.assign(report, JSON.parse(attached.text))
    assert.equal(report.mode, "observation-only")
    assert.equal(report.phase, "review-required")
    return run("codex", ["--version"], { env: codexEnv }).stdout.trim()
  })
  check("an unknown thread is refused", () => {
    assert.notEqual(run(nanny, ["observe", "--endpoint", socket, "--offer"], { env: { ...env, CODEX_THREAD_ID: "missing" } }).status, 0)
  })
  check("history and another owner's thread produce no notice", () => {
    turn("second", other, "unrelated")
    unchanged(0)
  })
  check("a finished turn is reported once and its evidence is readable", () => {
    turn("first", chosen, "work")
    notified(1)
    unchanged(1)
    assert.match(notices()[0], /completed/u)
    assert.match(run(nanny, ["capture", report.worker]).stdout, /completed/u)
  })
  check("a failed turn is reported as failed", () => {
    turn("first", chosen, "FAIL")
    notified(count.second)
    assert.match(notices()[1], /failed/u)
  })
  check("a pending approval stays with its owner and is not a stop", () => {
    turn("first", chosen, "ASK")
    const { message, phase } = until("approval wait", () => {
      const state = reconcile()
      return state.phase === "blocked" && state
    })
    assert.equal(phase, "blocked")
    unchanged(count.second)
    send({ op: "decline", owner: "first" })
    notified(count.third)
    return message
  })
  check("an App Server restart keeps the enrollment and later turns are reported", () => {
    stopServer()
    assert.notEqual(run(nanny, ["reconcile", report.worker]).status, 0)
    startServer()
    send({ op: "connect", owner: "third" })
    send({ op: "resume", owner: "third", thread: chosen })
    until("resumed", () => logged("resumed").length === 1)
    unchanged(count.third)
    turn("third", chosen, "after restart")
    notified(count.fourth)
  })
  check("a long turn is reported only after it ends", () => {
    turn("third", chosen, "HOLD")
    until("working", () => reconcile().phase === "working")
    unchanged(count.fourth)
    writeFileSync(join(home, "release"), "")
    notified(count.fourth + 1)
  })
  check("observation cannot send work", () => {
    const before = logged("model").length
    const { review: token } = reconcile()
    const refused = review(reviewer, `echo gap | nanny continue ${report.worker} ${token}`)
    assert.notEqual(refused.code, 0)
    assert.match(refused.text, /observation-only/u)
    unchanged(count.fourth + 1)
    assert.equal(logged("model").length, before)
  })
}
runLab(scenario, () => {
  for (const [name, child] of Object.entries(processes)) if (child !== undefined) stopProcess(name, child.pid)
})
