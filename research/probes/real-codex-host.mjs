import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { createHash } from "node:crypto"
import { constants, cpSync, existsSync, mkdirSync, readFileSync, readlinkSync, realpathSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { emptyComposer } from "../../src/receiver.ts"
import { stopProcess } from "./cleanup.mjs"
import { check, controllerPid, entries, env, installNanny, nanny, notices, pane, review, rex, root, run, runLab, sleep, startReviewer, startRex, submit, until } from "./lab.mjs"
// The Codex release that is installed on this host, as worker and as reviewer. A copy of it runs with a home and a
// loopback model of its own, so it needs no account and cannot update the installation.
const installed = dirname(dirname(realpathSync(run("sh", ["-c", "command -v codex"]).stdout.trim())))
const release = join(root, "release")
const goal = join(root, "goal.md")
const goalText = "Verify the recorded page."
const quiet = 15000
const second = 2
const models = []
const digest = (directory) => createHash("sha256").update(readFileSync(join(directory, "bin", "codex"))).digest("hex")
const selected = () => {
  const link = join(dirname(dirname(installed)), "current")
  return `${existsSync(link) ? readlinkSync(link) : installed} ${digest(installed)}`
}
const inherited = Object.keys(process.env).filter((name) => /^(?:CLAUDE|ANTHROPIC|CODEX|OPENAI|AI_AGENT)/u.test(name))
const screen = ({ block }) => rex("capture", "-s", block, "-b", block, "--trim", "--unwrap")
const records = ({ block }) => JSON.parse(rex("block", "call", "-s", block, "-b", block, "program_status", "{}")).records
const state = (agent) => records(agent).find(({ id }) => id === undefined || id === "")?.state
const logged = ({ home }, kind) => entries(join(home, "model.log")).filter((row) => row.kind === kind).map(({ text }) => text)
const asked = (agent) => logged(agent, "turn").filter((text) => !text.startsWith("Generate a concise, single-line task title"))
const launch = (label, ...options) => {
  const home = join(root, `codex-${label}`)
  const workspace = join(root, `work-${label}`)
  mkdirSync(home)
  mkdirSync(workspace)
  writeFileSync(join(home, "model.log"), "")
  models.push(spawn(process.execPath, [join(import.meta.dirname, "real-codex-model.mjs"), home], { stdio: "ignore" }))
  until("model fixture", () => existsSync(join(home, "config.toml")))
  const clean = inherited.flatMap((name) => ["-u", name])
  const command = ["env", ...clean, `HOME=${home}`, `CODEX_HOME=${home}`, join(release, "bin", "codex"), "--no-daemon", "-C", workspace, ...options]
  const agent = { ...pane("host", label, command), home, label }
  // Nothing is typed into any other screen, such as an offer to update.
  until("an empty Codex prompt", () => emptyComposer(screen(agent), "codex"))
  return agent
}
const say = (agent, text) => {
  assert.ok(emptyComposer(screen(agent), "codex"), screen(agent))
  submit(agent, `\u001b[200~${text}\u001b[201~`)
}
const humanTurn = (agent, text) => {
  const before = asked(agent).length
  say(agent, text)
  until("human turn", () => asked(agent).length === before + 1 && state(agent) === "done")
}
const cleared = (agent) => {
  try {
    until("an empty prompt again", () => emptyComposer(screen(agent), "codex"))
  } catch {
    assert.fail(`Not recognized as an empty prompt:\n${screen(agent)}`)
  }
}
// Runs a command through the agent's own shell tool and returns what the tool answered.
const runIn = (agent, command) => {
  const before = logged(agent, "output").length
  say(agent, `RUN ${command}`)
  until("tool output", () => logged(agent, "output").length > before)
  return logged(agent, "output")[before]
}
const newest = (agent, id) => asked(agent).filter((text) => text.startsWith(`[nanny ${id}]`))
const asWorker = (reviewer) => {
  const worker = launch("fresh")
  const id = {}
  const token = () => JSON.parse(review(reviewer, `nanny review ${id.worker}`).text).result.review
  check("worker: a fresh conversation accepts its first assignment as one turn", () => {
    const result = review(reviewer, `nanny supervise --worker fresh --goal ${goal} --start`)
    assert.equal(result.code, 0, `${result.text}\n${screen(worker)}`)
    const report = JSON.parse(result.text)
    assert.equal(report.assignment, "handed-off")
    id.worker = report.worker
    until("goal turn", () => asked(worker).length === 1)
    assert.ok(asked(worker)[0].trim().endsWith(goalText))
    until("first notice", () => notices().length === 1)
    return `turn ${report.turn}`
  })
  check("worker: a draft is kept, and one continuation starts a turn", () => {
    rex("block", "call", "-s", worker.block, "-b", worker.block, "write", JSON.stringify({ data: "human draft" }))
    until("draft", () => screen(worker).includes("› human draft"))
    assert.notEqual(review(reviewer, `echo 'No.' | nanny continue ${id.worker} ${token()}`).code, 0)
    assert.ok(screen(worker).includes("› human draft"))
    for (const _key of "human draft") rex("send-key", "-s", worker.block, "-b", worker.block, "backspace")
    cleared(worker)
    const sent = review(reviewer, `echo 'The goal remains unmet.' | nanny continue ${id.worker} ${token()}`)
    assert.equal(sent.code, 0, sent.text)
    assert.equal(JSON.parse(sent.text).result.turn, "started")
    until("second notice", () => notices().length === second)
    assert.equal(asked(worker).length, second)
    assert.equal(review(reviewer, `nanny detach ${id.worker}`).code, 0)
  })
}
const asReviewer = () => {
  const worker = launch("effort", "-c", 'model_reasoning_effort="high"')
  const judge = launch("judge", "-a", "never", "-s", "danger-full-access")
  const id = {}
  humanTurn(worker, "Say that you are ready.")
  check("reviewer: the real Codex pairs itself through its own shell", () => {
    const text = runIn(judge, `nanny supervise --worker effort --goal ${goal}`)
    id.worker = /host-codex-\d+/u.exec(text)?.[0]
    assert.match(text, /attached/u, text)
    until("pairing turn", () => state(judge) === "done")
    return id.worker
  })
  check("reviewer: a stop is typed into the real prompt once", () => {
    humanTurn(worker, "Continue.")
    until("notice", () => newest(judge, id.worker).length === 1)
    sleep(quiet)
    assert.equal(newest(judge, id.worker).length, 1)
    assert.match(newest(judge, id.worker)[0], /Turn ended/u)
  })
  check("reviewer: a guard in Codex's shell survives the turn and restores a killed controller", () => {
    runIn(judge, `nanny guard ${id.worker}`)
    until("guard turn", () => emptyComposer(screen(judge), "codex") && state(judge) !== undefined)
    const status = JSON.stringify(records(judge).map(({ msg, state: value }) => [value, msg]))
    const previous = controllerPid()
    process.kill(Number(previous), "SIGKILL")
    until("new controller", () => controllerPid() !== "" && controllerPid() !== previous)
    humanTurn(worker, "Continue again.")
    until("notice after recovery", () => newest(judge, id.worker).length === second)
    return `status with the guard ${status}`
  })
  check("reviewer: a worker killed in the middle of a turn gives one loss notice", () => {
    say(worker, "HOLD this turn.")
    until("held turn", () => state(worker) === "working")
    process.kill(Number(/\d+$/u.exec(id.worker)[0]), "SIGKILL")
    until("loss notice", () => newest(judge, id.worker).some((text) => text.includes("process exited")))
    sleep(quiet)
    assert.equal(newest(judge, id.worker).length, second + 1)
  })
}
runLab(
  () => {
    const before = selected()
    cpSync(installed, release, { recursive: true, verbatimSymlinks: true, mode: constants.COPYFILE_FICLONE })
    writeFileSync(goal, `${goalText}\n`)
    startRex()
    installNanny()
    const reviewer = startReviewer()
    check("the copy is the installed release", () => {
      assert.equal(digest(release), digest(installed))
      const home = join(root, "version-home")
      mkdirSync(home)
      const version = run(join(release, "bin", "codex"), ["--version"], { env: { ...env, HOME: home, CODEX_HOME: home } }).stdout.trim()
      return `${version}, sha256 ${digest(release)}`
    })
    asWorker(reviewer)
    asReviewer()
    check("the installation is unchanged", () => assert.equal(selected(), before))
    assert.equal(run(nanny, ["doctor"]).status, 0)
  },
  () => {
    for (const model of models) stopProcess("model fixture", model.pid)
  }
)
