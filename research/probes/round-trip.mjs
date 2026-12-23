import assert from "node:assert/strict"
import { copyFileSync, existsSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { build, check, controllerPid, env, installer, must, nanny, notices, pane, review, rex, root, run, runLab, say, server, sleep, startReviewer, startRex, submit, turns, until } from "./lab.mjs"
import { startContainer } from "./cleanup.mjs"
import { loseWorker, prepareLosses, silent } from "./losses.mjs"
// Offline acceptance of the direct Docker worker path in a disposable container.
const container = `nanny-lab-${process.pid}`
const image = "node:24-bookworm"
const chosen = "01234567-0123-4123-8123-012345678901"
const other = "01234567-0123-4123-8123-0123456789ff"
const npmClaude = "/usr/local/share/npm-global/lib/node_modules/@anthropic-ai/claude-code/bin/claude.exe"
const lifetime = "1800"
const quiet = 3000
const count = { agents: 3, second: 2, third: 3, fourth: 4, fifth: 5 }
const containerLog = (path) => {
  const result = run("docker", ["exec", container, "cat", path])
  return result.status === 0 ? result.stdout.split("\n").filter(Boolean).map((line) => JSON.parse(line)) : []
}
// Docker's own speed, without Nanny. A saturated virtual machine makes a failed run say nothing about the product.
const usable = 5000
const dockerSpeed = () => {
  const samples = Array.from({ length: 5 }, () => {
    const start = performance.now()
    run("docker", ["exec", container, "true"])
    return Math.round(performance.now() - start)
  })
  say(`docker exec true: ${samples.join(", ")} ms`)
  return Math.max(...samples)
}
const scenario = () => {
  startRex()
  const containerId = startContainer(root, "--rm", "--name", container, image, "sleep", lifetime)
  assert.ok(dockerSpeed() < usable, "INCONCLUSIVE: Docker is too slow to test Nanny")
  build("bun-linux-arm64", join(root, "codex"))
  copyFileSync(join(root, "codex"), join(root, "claude.exe"))
  must("docker", ["exec", container, "mkdir", "-p", "/opt/fake", npmClaude.replace("/claude.exe", "")])
  must("docker", ["cp", join(root, "codex"), `${container}:/opt/fake/codex`])
  must("docker", ["cp", join(root, "claude.exe"), `${container}:${npmClaude}`])
  check("installer refuses overwrite and removes only what it installed", () => {
    assert.equal(installer("install", join(root, "bin")).status, 0)
    assert.notEqual(installer("install", join(root, "bin")).status, 0)
    assert.equal(installer("remove", join(root, "bin")).status, 0)
    assert.equal(existsSync(nanny), false)
    assert.equal(installer("install", join(root, "bin")).status, 0)
  })
  const reviewer = startReviewer()
  rex("new", "elsewhere", "--json")
  const codex = (label, conversation) =>
    pane("host", label, [
      "docker", "exec", "-it", "--user", "node", "--env", `FAKE_LOG=/tmp/${label}.log`, container,
      "/opt/fake/codex", "--no-daemon", "resume", conversation
    ])
  const worker = codex("recorded-page", chosen)
  codex("unrelated", other)
  const workerTurns = () => turns(containerLog("/tmp/recorded-page.log"))
  const goal = join(root, "goal.md")
  writeFileSync(goal, "Verify the recorded page.\nEvidence must match the current code.\n")
  const supervise = (extra = "") => `nanny supervise --worker recorded-page --goal ${goal} ${extra}`
  until("agent panes", () => JSON.parse(run(nanny, ["targets"]).stdout || "[]").length === count.agents)
  check("doctor reports an unreachable controller without starting one", () => {
    assert.notEqual(run(nanny, ["doctor"]).status, 0)
    assert.equal(controllerPid(), "")
  })
  check("missing container helper is named with the command that installs it", () => {
    const result = review(reviewer, supervise(`--conversation ${chosen}`))
    assert.notEqual(result.code, 0)
    assert.match(result.text, /install-container/u)
    assert.equal(installer("install-container", container).status, 0)
    assert.notEqual(installer("install-container", container).status, 0)
  })
  check("two conversations in one container produce a readable choice", () => {
    const result = review(reviewer, supervise())
    assert.notEqual(result.code, 0)
    assert.ok(result.text.includes(chosen) && result.text.includes(other), result.text)
  })
  check("a conversation from another pane fails attestation", () => {
    const result = review(reviewer, supervise(`--conversation ${other} --start`))
    assert.notEqual(result.code, 0)
    assert.match(result.text, /attestation/u)
    assert.deepEqual(workerTurns(), [])
  })
  const id = {}
  check("one command starts the controller, pairs the agents and assigns the goal once", () => {
    const result = review(reviewer, supervise(`--conversation ${chosen} --start`))
    assert.equal(result.code, 0, result.text)
    const report = JSON.parse(result.text)
    assert.equal(report.assignment, "handed-off")
    id.worker = report.worker
    id.reviewer = report.reviewer
    until("first turn", () => workerTurns().length === 1)
    assert.match(workerTurns()[0], /Verify the recorded page/u)
  })
  check("the first stop reaches the reviewer after its setup turn", () => {
    until("first notice", () => notices().length === 1)
    assert.ok(notices()[0].includes(id.worker))
  })
  const token = () => JSON.parse(review(reviewer, `nanny review ${id.worker}`).text).result.review
  const proceed = (value) => review(reviewer, `echo 'The goal remains unmet: evidence is stale.' | nanny continue ${id.worker} ${value}`)
  check("only the reviewer can continue, once per review", () => {
    const value = token()
    const foreign = run(nanny, ["continue", id.worker, value], { input: "intruder" })
    assert.notEqual(foreign.status, 0)
    const sent = proceed(value)
    assert.equal(sent.code, 0, sent.text)
    assert.equal(JSON.parse(sent.text).result.turn, "started")
    until("second turn", () => workerTurns().length === count.second)
    assert.notEqual(proceed(value).code, 0)
    until("second notice", () => notices().length === count.second)
    assert.equal(workerTurns().length, count.second)
  })
  check("a draft in the worker is preserved and refuses input", () => {
    const value = token()
    rex("block", "call", "-s", worker.block, "-b", worker.block, "write", JSON.stringify({ data: "human draft" }))
    until("draft", () => rex("capture", "-s", worker.block, "-b", worker.block).includes("human draft"))
    const refused = proceed(value)
    assert.notEqual(refused.code, 0)
    assert.match(refused.text, /draft/u)
    assert.ok(rex("capture", "-s", worker.block, "-b", worker.block).includes("human draft"))
    for (const _key of "human draft") rex("send-key", "-s", worker.block, "-b", worker.block, "backspace")
    until("cleared", () => rex("capture", "-s", worker.block, "-b", worker.block).includes("Ask Codex"))
    assert.equal(proceed(value).code, 0)
    until("third notice", () => notices().length === count.third)
  })
  check("moving reviewer and worker between sessions loses no stop", () => {
    const value = token()
    rex("window", "move", reviewer.window, "--to", "elsewhere")
    rex("window", "move", worker.window, "--to", "elsewhere")
    assert.equal(proceed(value).code, 0)
    until("fourth notice", () => notices().length === count.fourth)
  })
  check("repeated setup reuses everything and assigns nothing", () => {
    const report = JSON.parse(review(reviewer, supervise(`--conversation ${chosen} --start`)).text)
    assert.equal(report.controller, "reused")
    assert.equal(report.assignment, "already-assigned")
    assert.ok(report.review)
    assert.equal(workerTurns().length, count.fourth)
  })
  check("a controller restart recovers through the same command without input", () => {
    const previous = controllerPid()
    process.kill(Number(previous), "SIGKILL")
    until("controller exit", () => controllerPid() === "")
    const report = JSON.parse(review(reviewer, supervise(`--conversation ${chosen} --start`)).text)
    assert.equal(report.controller, "started")
    assert.equal(report.assignment, "already-assigned")
    assert.notEqual(controllerPid(), previous)
    assert.equal(workerTurns().length, count.fourth)
    assert.equal(proceed(report.review).code, 0)
    until("notice after restart", () => notices().length === count.fifth)
  })
  const claude = { log: "/tmp/npm.log", pane: undefined }
  check("npm Claude Code in the container registers through its hook", () => {
    env.FAKE_LOG = join(root, "unused.log")
    const npm = pane("host", "npm-claude", [
      "docker", "exec", "-it", "--user", "node", "--env", "FAKE_LOG=/tmp/npm.log",
      "--env", `NANNY_URL=${env.NANNY_URL.replace("127.0.0.1", "host.docker.internal")}`, container, npmClaude
    ])
    const address = { server, sessionId: npm.block, blockId: npm.block }
    writeFileSync(join(root, "npm.json"), JSON.stringify({ id: "npm-claude", kind: "claude", address, containerId }))
    must("docker", ["cp", join(root, "npm.json"), `${container}:/tmp/npm.json`])
    const event = JSON.stringify({ hook_event_name: "SessionStart", session_id: "npm", transcript_path: "/tmp/t" })
    until("npm pane", () => rex("capture", "-s", npm.block, "-b", npm.block).includes("❯"))
    submit(npm, `!echo '${event}' | /opt/robonanny/nanny runtime-hook /tmp/npm.json`)
    const row = until("hook", () => containerLog("/tmp/npm.log").find((entry) => entry.kind.startsWith("exit")))
    assert.equal(row.kind, "exit 0", row.text)
    assert.ok(JSON.parse(run(nanny, ["doctor"]).stdout).registrations.includes("npm-claude"))
    claude.pane = npm
  })
  check("containerized Claude Code reports a hook stop and accepts one continuation", () => {
    const { log, pane: npm } = claude
    assert.equal(run(nanny, ["attach", "npm-claude", id.reviewer]).status, 0)
    const hook = (name) =>
      `echo '${JSON.stringify({ hook_event_name: name, session_id: "npm", transcript_path: "/tmp/t" })}' | /opt/robonanny/nanny runtime-hook /tmp/npm.json`
    until("Claude idle", () => run(nanny, ["reconcile", "npm-claude"]).stdout.includes("review-required"))
    const claudeNotices = () => notices().filter((text) => text.startsWith("[nanny npm-claude]")).length
    const report = (...names) => {
      const before = containerLog(log).filter((entry) => entry.kind.startsWith("exit")).length
      submit(npm, `!${names.map(hook).join(" && ")}`)
      const row = until("hook exit", () => containerLog(log).filter((entry) => entry.kind.startsWith("exit"))[before])
      assert.equal(row.kind, "exit 0", row.text)
    }
    report("SessionStart")
    assert.equal(JSON.parse(run(nanny, ["status", "npm-claude"]).stdout).result.binding.target.id, id.reviewer)
    report("UserPromptSubmit", "Stop", "SessionStart")
    until("Claude notice", () => claudeNotices() === 1)
    sleep(quiet)
    assert.equal(claudeNotices(), 1)
    const value = JSON.parse(review(reviewer, "nanny review npm-claude").text).result.review
    assert.equal(review(reviewer, `echo 'Claude goal unmet.' | nanny continue npm-claude ${value}`).code, 0)
    until("Claude turn", () => turns(containerLog(log)).some((text) => text.includes("Claude goal unmet.")))
    assert.equal(run(nanny, ["detach", "npm-claude"]).status, 0)
    const total = claudeNotices()
    report("SessionStart")
    report("UserPromptSubmit", "Stop")
    sleep(quiet)
    assert.equal(claudeNotices(), total)
  })
  check("completion sends nothing further and the unrelated conversation was never touched", () => {
    const total = workerTurns().length
    assert.equal(review(reviewer, `nanny detach ${id.worker}`).code, 0)
    sleep(quiet)
    assert.equal(workerTurns().length, total)
    const received = notices().filter((text) => text.includes(id.worker))
    assert.equal(received.length, total)
    assert.deepEqual(turns(containerLog("/tmp/unrelated.log")), [])
    const again = review(reviewer, supervise(`--conversation ${chosen} --start`))
    assert.match(again.text, /detached/u)
    return `${total} worker turns, ${received.length} notices`
  })
  prepareLosses()
  const lost = []
  // Each victim resumes a conversation of its own, so that --conversation selects it.
  const victim = (label, place, start) => {
    const conversation = `01234567-0123-4123-8123-0123456789a${lost.length}`
    pane("host", label, ["docker", "exec", "-it", "--user", "node", "--env", `FAKE_LOG=/tmp/${label}.log`, place, ...start(conversation)])
    until(`pane ${label}`, () => run(nanny, ["targets"]).stdout.includes(label))
    return { extra: `--conversation ${conversation}`, label, reviewer }
  }
  const direct = (conversation) => ["/opt/fake/codex", "--no-daemon", "resume", conversation]
  const inside = (command) => run("docker", ["exec", containerId, "sh", "-c", command])
  check("an agent killed inside its container is reported once while the pane's client stays", () => {
    const behindShell = (conversation) => ["sh", "-c", `${direct(conversation).join(" ")}; sleep ${lifetime}`]
    const client = { pid: undefined }
    const strike = ({ ownerPid, pid }) => {
      client.pid = ownerPid
      assert.equal(inside(`kill -9 ${pid}`).status, 0)
    }
    lost.push(loseWorker({ ...victim("inner-worker", container, behindShell), ending: "exited", strike }))
    assert.equal(process.kill(client.pid, 0), true)
  })
  check("a killed docker client is reported once as a lost terminal while the agent lives", () => {
    const agent = { pid: undefined }
    const strike = ({ ownerPid, pid }) => {
      agent.pid = pid
      assert.match(must("ps", ["-o", "args=", "-p", String(ownerPid)]), /FAKE_LOG=\/tmp\/orphan-worker\.log/u)
      process.kill(ownerPid, "SIGKILL")
    }
    lost.push(loseWorker({ ...victim("orphan-worker", container, direct), ending: "disconnected", strike }))
    assert.equal(inside(`kill -0 ${agent.pid}`).status, 0)
  })
  check("a stopped container is reported once as an exit", () => {
    const second = startContainer(root, image, "sleep", lifetime)
    must("docker", ["exec", second, "mkdir", "-p", "/opt/fake"])
    must("docker", ["cp", join(root, "codex"), `${second}:/opt/fake/codex`])
    assert.equal(installer("install-container", second).status, 0)
    const strike = () => must("docker", ["stop", "-t", "0", second])
    lost.push(loseWorker({ ...victim("stopped-worker", second, direct), ending: "exited", strike }))
  })
  // Docker forgets a container that was started with --rm when it stops. Another Docker context would answer the same,
  // so the controller reports the lost terminal and does not claim an exit.
  check("a stopped and removed container is reported once as a lost terminal", () => {
    const strike = () => {
      assert.equal(installer("remove-container", container).status, 0)
      assert.notEqual(installer("remove-container", container).status, 0)
      must("docker", ["stop", "-t", "0", containerId])
    }
    lost.push(loseWorker({ ...victim("removed-worker", container, direct), ending: "disconnected", strike }))
    return "container helper is removed only when unchanged"
  })
  check("no worker is reported twice, whether lost or detached", () => {
    const total = notices().length
    silent(lost)
    assert.equal(notices().length, total)
    dockerSpeed()
  })
}
runLab(scenario)
