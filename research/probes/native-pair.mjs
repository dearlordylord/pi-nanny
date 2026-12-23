import assert from "node:assert/strict"
import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { check, controllerPid, entries, env, hostAgent, installNanny, nanny, notices, pane, pauseRex, review, rex, root, run, runLab, sleep, startReviewer, startRex, submit, turns, until } from "./lab.mjs"
import { loseDetached, loseWorker, prepareLosses, silent, twoLooks } from "./losses.mjs"
// Offline acceptance of a native reviewer and a native worker on the machine that runs this script.
const workerLog = join(root, "worker.log")
const count = { agents: 2, second: 2, third: 3, fourth: 4 }
const quiet = 4000
const last = (rows) => rows[rows.length - 1]
const scenario = () => {
  startRex()
  installNanny()
  const reviewer = startReviewer()
  env.FAKE_LOG = workerLog
  const codex = hostAgent("codex")
  pane("host", "shared", [codex])
  const worker = pane("host", "direct", [codex, "--no-daemon"])
  const goal = join(root, "goal.md")
  writeFileSync(goal, "Verify the recorded page.\n")
  const workerTurns = () => turns(entries(workerLog))
  until("agent panes", () => JSON.parse(run(nanny, ["targets"]).stdout || "[]").length > count.agents)
  check("a Codex client that may share a daemon is refused with the direct-mode command", () => {
    const refused = review(reviewer, `nanny supervise --worker shared --goal ${goal} --start`)
    assert.notEqual(refused.code, 0)
    assert.match(refused.text, /--no-daemon/u)
  })
  const id = {}
  check("one command pairs native agents and assigns the goal", () => {
    const result = review(reviewer, `nanny supervise --worker direct --goal ${goal} --start`)
    assert.equal(result.code, 0, result.text)
    const report = JSON.parse(result.text)
    assert.equal(report.assignment, "handed-off")
    id.worker = report.worker
    until("first notice", () => notices().length === 1)
    assert.equal(workerTurns().length, 1)
  })
  check("the reviewer continues once and a foreign caller cannot", () => {
    const token = JSON.parse(review(reviewer, `nanny review ${id.worker}`).text).result.review
    assert.notEqual(run(nanny, ["continue", id.worker, token], { input: "intruder" }).status, 0)
    const sent = review(reviewer, `echo 'The goal remains unmet.' | nanny continue ${id.worker} ${token}`)
    assert.equal(sent.code, 0, sent.text)
    assert.equal(JSON.parse(sent.text).result.turn, "started")
    until("second notice", () => notices().length === count.second)
    assert.equal(workerTurns().length, count.second)
  })
  check("a restarted controller recovers without input", () => {
    process.kill(Number(controllerPid()), "SIGKILL")
    until("controller exit", () => controllerPid() === "")
    const report = JSON.parse(review(reviewer, `nanny supervise --worker direct --goal ${goal} --start`).text)
    assert.equal(report.controller, "started")
    assert.equal(report.assignment, "already-assigned")
    assert.equal(workerTurns().length, count.second)
  })
  check("a guard in the reviewer's shell restores a killed controller and has the missed stop announced once", () => {
    const received = notices().length
    const output = join(root, "guard.txt")
    assert.equal(review(reviewer, `nanny guard ${id.worker} > ${output} 2>&1 & sleep 3`).code, 0)
    process.kill(Number(controllerPid()), "SIGKILL")
    submit(worker, "continue")
    until("missed stop", () => notices().length === received + 1)
    sleep(quiet)
    assert.equal(notices().length, received + 1)
    assert.equal(review(reviewer, `nanny detach ${id.worker}`).code, 0)
    until("guard end", () => readFileSync(output, "utf8").includes("no longer reports"))
    const again = review(reviewer, `nanny supervise --worker direct --goal ${goal} --rebind`)
    assert.equal(again.code, 0, again.text)
  })
  check("Codex can review Claude Code", () => {
    env.FAKE_LOG = join(root, "codex-reviewer.log")
    const codexReviewer = pane("host", "second-reviewer", [codex, "--no-daemon"])
    env.FAKE_LOG = join(root, "claude-worker.log")
    const claudeWorker = pane("host", "claude-worker", [join(root, "host", "claude")])
    until("panes", () => run(nanny, ["targets"]).stdout.includes("claude-worker") && run(nanny, ["targets"]).stdout.includes("second-reviewer"))
    const result = review(codexReviewer, `nanny supervise --worker claude-worker --goal ${goal} --start`)
    assert.equal(result.code, 0, result.text)
    const { worker: claudeId } = JSON.parse(result.text)
    until("Claude stop", () => notices(codexReviewer.log).length === 1)
    const token = JSON.parse(review(codexReviewer, `nanny review ${claudeId}`).text).result.review
    assert.equal(review(codexReviewer, `echo 'Still unmet.' | nanny continue ${claudeId} ${token}`).code, 0)
    until("second Claude stop", () => notices(codexReviewer.log).length === count.second)
    assert.equal(turns(entries(claudeWorker.log)).length, count.second)
  })
  const overtaken = join(root, "overtaken.log")
  check("a notice overtaken by the reviewer's own turn is submitted once when that turn ends", () => {
    const log = overtaken
    env.FAKE_LOG = log
    env.FAKE_OVERTAKE = "1"
    const second = pane("host", "overtaken-reviewer", [join(root, "host", "claude")])
    delete env.FAKE_OVERTAKE
    until("pane", () => run(nanny, ["targets"]).stdout.includes("overtaken-reviewer"))
    const result = review({ ...second, log }, `nanny supervise --worker direct --goal ${goal} --rebind`)
    assert.equal(result.code, 0, result.text)
    submit(worker, "continue")
    until("overtaken notice", () => entries(log).some((entry) => entry.kind === "overtaken"))
    until("withheld Enter", () => run(nanny, ["status", id.worker]).stdout.includes('"_tag":"Withheld"'))
    assert.equal(notices(log).length, 0)
    until("completed notice", () => notices(log).length === 1)
    submit(worker, "continue")
    until("next notice", () => notices(log).length === count.second)
  })
  check("a pause of Rex is not a loss and later stops are still reported", () => {
    pauseRex(twoLooks)
    assert.equal(notices(overtaken).length, count.second)
    submit(worker, "continue")
    until("notice after the pause", () => notices(overtaken).length === count.third)
    assert.match(last(notices(overtaken)), /Turn ended/u)
  })
  check("closing an idle worker's pane is reported once as its exit", () => {
    rex("block", "close", "-s", worker.block, worker.block)
    until("exit notice", () => notices(overtaken).length === count.fourth)
    assert.match(last(notices(overtaken)), /The worker process exited/u)
    until("registration removed", () => !JSON.parse(run(nanny, ["doctor"]).stdout).registrations.includes(id.worker))
  })
  prepareLosses()
  const victim = (label) => {
    env.FAKE_LOG = join(root, `${label}.log`)
    const opened = pane("host", label, [codex, "--no-daemon"])
    until(`pane ${label}`, () => run(nanny, ["targets"]).stdout.includes(label))
    return opened
  }
  const kill = ({ pid }) => process.kill(pid, "SIGKILL")
  const lost = []
  check("a worker killed during its turn is reported once as an exit", () => {
    victim("killed-worker")
    lost.push(loseWorker({ ending: "exited", label: "killed-worker", reviewer, strike: kill }))
  })
  check("closing a pane during its worker's turn is reported once as an exit", () => {
    const { block } = victim("closed-worker")
    const strike = () => rex("block", "close", "-s", block, block)
    lost.push(loseWorker({ ending: "exited", label: "closed-worker", reviewer, strike }))
  })
  check("no worker is reported twice, and a detached worker is not reported at all", () => {
    victim("detached-worker")
    lost.push(loseDetached({ label: "detached-worker", reviewer, strike: kill }))
    silent(lost)
    assert.equal(notices(overtaken).length, count.fourth)
    return `${process.platform}-${process.arch}`
  })
}
runLab(scenario)
