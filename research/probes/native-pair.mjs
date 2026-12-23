import assert from "node:assert/strict"
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { check, controllerPid, entries, env, hostAgent, installNanny, nanny, notices, pane, review, rex, root, run, runLab, startReviewer, startRex, submit, turns, until } from "./lab.mjs"
// Offline acceptance of a native reviewer and a native worker on the machine that runs this script.
const workerLog = join(root, "worker.log")
const count = { agents: 2, second: 2 }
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
  check("a notice overtaken by the reviewer's own turn is submitted once when that turn ends", () => {
    const log = join(root, "overtaken.log")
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
  check("a closed worker pane loses its registration", () => {
    rex("block", "close", "-s", worker.block, worker.block)
    until("registration removed", () => !JSON.parse(run(nanny, ["doctor"]).stdout).registrations.includes(id.worker))
    return `${process.platform}-${process.arch}`
  })
}
runLab(scenario, () => {})
