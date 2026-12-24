import assert from "node:assert/strict"
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { composerHolds } from "../../src/receiver.ts"
import { startContainer } from "./cleanup.mjs"
import { check, installer, installNanny, must, nanny, notices, pane, review, rex, root, run, runLab, say, sleep, startReviewer, startRex, until } from "./lab.mjs"
// The direct Docker worker path with the real Codex CLI in a disposable container. Its model is a fixture inside the
// container, so it needs no account. The first argument selects the release. The reviewer is scripted. Only the npm registry is contacted.
const argument = 2
const version = process.argv[argument] ?? "0.180.0"
const image = "node:24-bookworm"
const vendor = "/usr/local/lib/node_modules/@openai/codex/node_modules/@openai/codex-linux-arm64/vendor/aarch64-unknown-linux-musl/bin/codex"
// Codex takes an Enter that follows typed text at once for a part of a paste.
const typing = 700
// Longer than the controller's pause between two checks of a worker's process.
const quiet = 15000
const second = 2
const container = { id: undefined }
const defects = []
const inside = (...args) => must("docker", ["exec", "--user", "node", container.id, ...args])
const goal = join(root, "goal.md")
const goalText = "Verify the recorded page.\nEvidence must match the current code."
const assignment = `Work toward this goal. Choose the plan and methods yourself.\n\n${goalText}`
const titleRequest = "Generate a concise, single-line task title"
const screen = ({ block }) => rex("capture", "-s", block, "-b", block, "--trim", "--unwrap")
const visible = (worker) => screen(worker).split("\n").map((line) => line.trim()).filter(Boolean)
const tail = (worker, lines = second + 1) => visible(worker).slice(-lines).join(" | ")
const records = ({ block }) => JSON.parse(rex("block", "call", "-s", block, "-b", block, "program_status")).records
const state = (worker) => records(worker).find(({ id }) => id === undefined || id === "")?.state
const write = ({ block }, data) => rex("block", "call", "-s", block, "-b", block, "write", JSON.stringify({ data }))
const press = ({ block }, key) => rex("send-key", "-s", block, "-b", block, key)
const type = (worker, text) => {
  write(worker, text)
  sleep(typing)
  press(worker, "enter")
}
const agents = () => JSON.parse(inside("/opt/robonanny/nanny", "container-helper", "agents")).agents
// What the model was asked, without Codex's own request for a conversation title.
const asked = ({ home }) =>
  inside("cat", `${home}/model.log`).split("\n").filter(Boolean).map((line) => JSON.parse(line)).filter(({ kind }) => kind === "turn").map(({ text }) => text)
    .filter((text) => !text.startsWith(titleRequest))
const command = (home, workspace, options) => [
  "docker", "exec", "-it", "--user", "node", "--workdir", workspace, "--env", `CODEX_HOME=${home}`, container.id,
  "codex", "--no-daemon", ...options
]
const launch = (label, { git = false, options = [], shell = false } = {}) => {
  const home = `/tmp/codex-${label}`
  const workspace = `/work/${label}`
  inside("mkdir", "-p", home, workspace)
  if (git) inside("git", "init", "--quiet", workspace)
  inside("touch", `${home}/model.log`)
  must("docker", ["exec", "--detach", "--user", "node", container.id, "node", "/opt/real-codex-model.mjs", home])
  until("model fixture", () => run("docker", ["exec", container.id, "test", "-s", `${home}/config.toml`]).status === 0)
  const words = command(home, workspace, options)
  const worker = { ...pane("host", label, shell ? ["/bin/sh"] : words), home, label }
  if (shell) type(worker, words.join(" "))
  // Codex draws a composer without this footer before it asks for trust.
  until("Codex screen", () => /← for agents|Trust this folder/u.test(screen(worker)))
  return worker
}
const humanTurn = (worker, text) => {
  const before = asked(worker).length
  type(worker, text)
  until("human turn", () => asked(worker).length === before + 1 && state(worker) === "done")
}
const stopCodex = () => {
  for (const { pid } of agents()) inside("kill", "-KILL", String(pid))
  until("Codex exit", () => agents().length === 0)
}
const supervise = (reviewer, { label }, extra = "") =>
  review(reviewer, `nanny supervise --worker ${label} --goal ${goal} ${extra}`)
// Records a mismatch between the real screen and the product, so that the rest of the scenario still runs.
const recognizes = (name, probe) => {
  try {
    check(name, probe)
  } catch (error) {
    defects.push(name)
    say(`not ok ${name}\n${error.message}`)
  }
}
const vendorBinary = () => {
  const [agent] = agents()
  assert.equal(agent.executable, vendor)
  const digest = (path) => inside("sha256sum", path).split(" ")[0]
  const running = `/proc/${agent.pid}/exe`
  assert.equal(digest(running), digest(vendor))
  assert.equal(inside(running, "--version").trim(), `codex-cli ${version}`)
  return `codex-cli ${version}, sha256 ${digest(running)}`
}
const trustPrompt = (reviewer, worker) => {
  const before = screen(worker)
  const status = until("trust status", () => records(worker).map(({ id, state: value }) => `${id ?? ""}:${value}`).join())
  assert.equal(status, "startup/trust:blocked")
  assert.ok(!run(nanny, ["targets"]).stdout.includes(worker.block))
  const refused = supervise(reviewer, worker, "--start")
  assert.notEqual(refused.code, 0)
  assert.equal(screen(worker), before)
  press(worker, "enter")
  until("composer after trust", () => screen(worker).includes("Ask Codex"))
  return `status ${status}; product: ${refused.text.trim()}`
}
const workerNotices = (id) => notices().filter((text) => text.startsWith(`[nanny ${id}]`))
const acceptance = (reviewer, worker) => {
  const { label } = worker
  const id = {}
  const token = () => JSON.parse(review(reviewer, `nanny review ${id.worker}`).text).result.review
  const proceed = (value, text) => review(reviewer, `echo '${text}' | nanny continue ${id.worker} ${value}`)
  const received = () => workerNotices(id.worker)
  check(`${label}: the process is the vendor binary`, vendorBinary)
  humanTurn(worker, "Say that you are ready.")
  check(`${label}: the goal arrives as one turn with its exact text`, () => {
    const result = supervise(reviewer, worker, "--start")
    assert.equal(result.code, 0, `${result.text}\n${tail(worker)}`)
    const report = JSON.parse(result.text)
    assert.equal(report.assignment, "handed-off")
    id.worker = report.worker
    until("goal turn", () => asked(worker).length === second)
    assert.equal(asked(worker)[1].trim(), assignment)
    return `turn ${report.turn}`
  })
  check(`${label}: the stop reaches the reviewer`, () => {
    until("first notice", () => received().length === 1)
    assert.equal(asked(worker).length, second)
    return received()[0]
  })
  check(`${label}: a human draft refuses input and survives`, () => {
    write(worker, "human draft")
    until("draft", () => screen(worker).includes("› human draft"))
    const refused = proceed(token(), "Must not arrive.")
    assert.notEqual(refused.code, 0)
    assert.match(refused.text, /draft/u)
    assert.ok(screen(worker).includes("› human draft"))
    for (const _key of "human draft") press(worker, "backspace")
    until("cleared", () => screen(worker).includes("› Ask Codex"))
    return refused.text.trim()
  })
  check(`${label}: one continuation is accepted and starts a turn`, () => {
    const value = token()
    const sent = proceed(value, "The goal remains unmet: evidence is stale.")
    assert.equal(sent.code, 0, sent.text)
    assert.equal(JSON.parse(sent.text).result.turn, "started", sent.text)
    until("second notice", () => received().length === second)
    assert.notEqual(proceed(value, "Must not arrive.").code, 0)
    assert.equal(asked(worker).length, second + 1)
    assert.equal(asked(worker)[second].trim(), "The goal remains unmet: evidence is stale.")
    return sent.text.trim()
  })
  check(`${label}: nothing follows after detach, even when a person continues`, () => {
    assert.equal(review(reviewer, `nanny detach ${id.worker}`).code, 0)
    humanTurn(worker, "Thank you.")
    sleep(quiet)
    assert.equal(received().length, second)
  })
  check(`${label}: a process killed in the middle of a turn gives exactly one loss notice`, () => {
    const again = supervise(reviewer, worker, "--rebind")
    assert.equal(again.code, 0, again.text)
    assert.equal(proceed(token(), "HOLD this turn.").code, 0)
    until("held turn", () => asked(worker).some((text) => text.startsWith("HOLD")) && state(worker) === "working")
    const before = received().length
    stopCodex()
    until("loss notice", () => received().length > before)
    sleep(quiet)
    const added = received().slice(before)
    assert.equal(added.length, 1, added.join("\n"))
    assert.match(added[0], /process exited/u)
    return added[0]
  })
}
const accepts = (reviewer, worker) => {
  const result = supervise(reviewer, worker, "--start")
  assert.equal(result.code, 0, `${result.text.trim()}\nscreen: ${tail(worker)}`)
  const { assignment, worker: id } = JSON.parse(result.text)
  assert.equal(assignment, "handed-off")
  // Otherwise the notice of this worker is typed into the reviewer's prompt while the probe types there.
  until("stop notice", () => workerNotices(id).length === 1)
  assert.equal(review(reviewer, `nanny detach ${id}`).code, 0)
}
const recognition = (reviewer) => {
  const fresh = launch("fresh")
  recognizes("a conversation without a title accepts its first assignment", () => accepts(reviewer, fresh))
  stopCodex()
  const effort = launch("effort", { options: ["-c", 'model_reasoning_effort="high"'] })
  humanTurn(effort, "Say that you are ready.")
  recognizes("a configured reasoning effort is recognized", () => accepts(reviewer, effort))
  stopCodex()
  const dotted = launch("dotted")
  humanTurn(dotted, "Compare a · b.")
  recognizes("a conversation title with a middle dot is recognized", () => accepts(reviewer, dotted))
  stopCodex()
  const held = launch("held")
  humanTurn(held, "Say that you are ready.")
  const text = `[nanny held] Turn ended (unknown). Review now against the goal in ${goal}. Never repeat uncertain input.`
  write(held, `\u001b[200~${text}\u001b[201~`)
  until("pasted notice", () => screen(held).includes("› [nanny held]"))
  recognizes("a pasted notification that waits for Enter is recognized", () => {
    assert.ok(composerHolds(screen(held), "codex", text), `composerHolds is false\nscreen: ${tail(held)}`)
  })
  stopCodex()
}
const prepare = () => {
  startRex()
  installNanny()
  writeFileSync(goal, `${goalText}\n`)
  container.id = startContainer(root, image, "sleep", "3600")
  must("docker", ["exec", container.id, "npm", "install", "--global", "--no-fund", "--no-audit", `@openai/codex@${version}`])
  must("docker", ["exec", container.id, "install", "--directory", "--owner=node", "/work"])
  must("docker", ["cp", join(import.meta.dirname, "real-codex-model.mjs"), `${container.id}:/opt/real-codex-model.mjs`])
  const installed = installer("install-container", container.id)
  assert.equal(installed.status, 0, installed.stderr)
  return startReviewer()
}
runLab(() => {
  const reviewer = prepare()
  const direct = launch("direct", { git: true })
  check("a trust prompt is left to the person", () => trustPrompt(reviewer, direct))
  acceptance(reviewer, direct)
  acceptance(reviewer, launch("nested", { shell: true }))
  recognition(reviewer)
  assert.deepEqual(defects, [], "The product does not recognize these real Codex screens")
})
