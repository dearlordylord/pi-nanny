import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import type { ChildProcess } from "node:child_process"
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { delimiter, join } from "node:path"
import { Effect, Result } from "effect"
import { processSnapshot } from "../src/container-helper.js"
import { ending, processField } from "../src/identity.js"
import type { Ending, RegisteredInstance } from "../src/model.js"
import { effectTest } from "./effect-test.js"

const linux = process.platform === "linux"
const containerId = "a".repeat(64)
const workerPid = 7
const start = "4711"
const address = { server: "local", sessionId: "session:test", blockId: "block:test" }
const native = (pid: number, startedAt: string): RegisteredInstance => ({
  id: "worker",
  kind: "codex",
  address,
  identity: { _tag: "Native", pid, start: startedAt, executable: "/opt/codex", tty: "ttys001" }
})
const docker = (ownerPid?: number, ownerStart?: string): RegisteredInstance => ({
  id: "worker",
  kind: "codex",
  address,
  identity: {
    _tag: "Docker",
    containerId,
    ownerPid,
    ownerStart,
    pid: workerPid,
    start,
    executable: "/opt/codex",
    tty: "/dev/pts/1"
  }
})
const realPs = `exec /bin/ps "$@"`
// Puts shell scripts in front of the programs that the tests may not run, until the test ends.
const standIns = Effect.fn("standIns")(function* (scripts: Readonly<Record<string, string>>) {
  const directory = mkdtempSync(join(tmpdir(), "nny-ending-"))
  const path = process.env["PATH"]
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      process.env["PATH"] = path
      rmSync(directory, { recursive: true, force: true })
    })
  )
  for (const [name, script] of Object.entries(scripts)) {
    writeFileSync(join(directory, name), `#!/bin/sh\n${script}\n`)
    chmodSync(join(directory, name), 0o755)
  }
  process.env["PATH"] = `${directory}${delimiter}${path}`
})
const launch = (program: string, args: readonly string[]) =>
  Effect.acquireRelease(
    Effect.sync(() => spawn(program, [...args], { stdio: ["ignore", "pipe", "ignore"] })),
    (child) => Effect.sync(() => child.kill("SIGKILL"))
  )
const pidOf = (child: ChildProcess) => child.pid ?? assert.fail("The process did not start")
const living = Effect.map(launch("sleep", ["60"]), pidOf)
const stop = (child: ChildProcess) =>
  Effect.callback<void>((resume) => {
    child.once("exit", () => resume(Effect.void))
    child.kill("SIGKILL")
  })
const departed = Effect.gen(function* () {
  const child = yield* launch("sleep", ["60"])
  yield* stop(child)
  return pidOf(child)
})
const firstOutput = (child: ChildProcess) =>
  Effect.callback<string>((resume) => {
    child.stdout?.once("data", (data) => resume(Effect.succeed(String(data))))
  })
const startOf = (pid: number) =>
  linux ? Effect.map(processSnapshot(String(pid)), (row) => row.start ?? "") : processField(pid, "lstart")
// Prints the number of a child that has exited and that its parent never collects.
const zombie = Effect.gen(function* () {
  const parent = yield* launch("sh", ["-c", "sleep 60 & echo $!; exec sleep 60"])
  const pid = Number(yield* firstOutput(parent))
  const startedAt = yield* startOf(pid)
  process.kill(pid, "SIGKILL")
  for (let state = ""; !state.startsWith("Z");) {
    yield* Effect.sleep("50 millis")
    state = yield* processField(pid, "stat")
  }
  return { pid, startedAt }
})
const verdict = (instance: RegisteredInstance) =>
  Effect.map(Effect.result(ending(instance)), (result) =>
    Result.isFailure(result) ? "unknown" : (result.success ?? "running")
  )

effectTest(
  "a native worker has exited only when its own process is gone",
  Effect.gen(function* () {
    yield* standIns({ ps: realPs })
    const child = yield* launch("sleep", ["60"])
    const pid = pidOf(child)
    const worker = native(pid, yield* startOf(pid))
    assert.equal(yield* verdict(worker), "running")
    child.kill("SIGSTOP")
    assert.equal(yield* verdict(worker), "running", "a suspended worker still exists")
    assert.equal(yield* verdict(native(pid, "another start")), "exited", "its number was reused")
    yield* stop(child)
    assert.equal(yield* verdict(worker), "exited")
  })
)
effectTest(
  "a native worker that waits for its parent to collect it has exited",
  Effect.gen(function* () {
    yield* standIns({ ps: realPs })
    const { pid, startedAt } = yield* zombie
    assert.equal(yield* verdict(native(pid, startedAt)), "exited")
  })
)
effectTest(
  "replacing the executable of a running process is not an exit",
  Effect.gen(function* () {
    yield* standIns({ ps: realPs })
    const script = "trap 'exec sleep 60' USR1; echo ready; while :; do sleep 0.05; done"
    const child = yield* launch("sh", ["-c", script])
    yield* firstOutput(child)
    const pid = pidOf(child)
    const worker = native(pid, yield* startOf(pid))
    child.kill("SIGUSR1")
    while ((yield* processField(pid, "args")) !== "sleep 60") yield* Effect.sleep("50 millis")
    assert.equal(yield* verdict(worker), "running")
  })
)
if (!linux) {
  effectTest(
    "ps that fails says nothing about a native worker",
    Effect.gen(function* () {
      const pid = yield* living
      for (const ps of ["exit 1", "echo 'Mon Jan  1 00:00:00 2024'; exit 1", "kill -KILL $$"]) {
        yield* Effect.scoped(
          Effect.gen(function* () {
            yield* standIns({ ps })
            assert.equal(yield* verdict(native(pid, "start")), "unknown", ps)
          })
        )
      }
    })
  )
  effectTest(
    "a process of another user is a running worker",
    Effect.gen(function* () {
      yield* standIns({ ps: realPs })
      assert.equal(yield* verdict(native(1, yield* startOf(1))), "running")
    })
  )
}
effectTest(
  "programs that never answer say nothing about a worker",
  Effect.gen(function* () {
    yield* standIns({ docker: "exec sleep 60", ps: "exec sleep 60" })
    const [alive, gone] = [yield* living, yield* departed]
    const workers = [docker(alive), docker(gone), ...(linux ? [] : [native(alive, "start")])]
    const verdicts = yield* Effect.forEach(workers, verdict, { concurrency: "unbounded" })
    assert.deepEqual(
      verdicts,
      workers.map(() => "unknown")
    )
  })
)

const answer = (value: unknown) => `echo '${JSON.stringify(value)}'`
const refusal = (message: string, code = 1) => `echo '${message}' >&2; exit ${code}`
const live = { protocol: 1, alive: true, start, executable: "/opt/codex", tty: "/dev/pts/1", args: "codex" }
const daemon = "Error response from daemon:"
interface DockerCase {
  readonly name: string
  readonly reply: string
  // The verdict while the pane's Docker client runs, and after it is gone.
  readonly attached: Ending | "running" | "unknown"
  readonly detached: Ending | "running" | "unknown"
}
const same = (name: string, reply: string, both: DockerCase["attached"]): DockerCase => ({
  name,
  reply,
  attached: both,
  detached: both
})
const dockerCases: readonly DockerCase[] = [
  { name: "the process runs", reply: answer(live), attached: "running", detached: "disconnected" },
  {
    name: "the process runs another executable",
    reply: answer({ ...live, executable: "/opt/other" }),
    attached: "running",
    detached: "disconnected"
  },
  same("the process is gone", answer({ protocol: 1, alive: false }), "exited"),
  same("the process number was reused", answer({ ...live, start: "4712" }), "exited"),
  same("a hidden process reuses the number", answer({ protocol: 1, alive: true, start: "4712" }), "exited"),
  {
    name: "the process is hidden from the helper",
    reply: answer({ protocol: 1, alive: true, start }),
    attached: "running",
    detached: "disconnected"
  },
  same("the container stopped", refusal(`${daemon} container ${containerId} is not running`), "exited"),
  {
    name: "the daemon does not know the container",
    reply: refusal(`${daemon} No such container: ${containerId}`),
    attached: "unknown",
    detached: "disconnected"
  },
  same("a Docker 24 container stopped", refusal(`${daemon} Container ${containerId} is not running`), "exited"),
  same(
    "the container keeps crashing",
    refusal(`${daemon} Container ${containerId} is restarting, wait until the container is running`),
    "exited"
  ),
  same("another container stopped", refusal(`${daemon} container ${"b".repeat(64)} is not running`), "unknown"),
  same("another container is missing", refusal(`${daemon} No such container: ${"b".repeat(64)}`), "unknown"),
  same("the container is paused", refusal(`${daemon} Container ${containerId} is paused, unpause first`), "unknown"),
  same("the daemon is unreachable", refusal("failed to connect to the docker API; is the daemon running?"), "unknown"),
  same("the answer is empty", "exit 0", "unknown"),
  same("the client is killed", "kill -KILL $$", "unknown"),
  same("the answer has another protocol", answer({ protocol: 2, alive: false }), "unknown"),
  same("the helper cannot inspect a dead process", refusal("Process inspection failed"), "unknown"),
  same("the helper is missing", refusal("exec: /opt/robonanny/nanny: no such file or directory", 127), "unknown")
]
for (const { attached, detached, name, reply } of dockerCases)
  effectTest(
    `a container worker when ${name}`,
    Effect.gen(function* () {
      // Only a question about this very process gets the answer.
      const question = `"exec ${containerId} "*" container-helper inspect ${workerPid}"`
      yield* standIns({ ps: realPs, docker: `case "$*" in ${question}) ;; *) exit 64 ;; esac\n${reply}` })
      assert.equal(yield* verdict(docker(yield* living)), attached, "with its client")
      assert.equal(yield* verdict(docker()), attached, "with an unknown client")
      assert.equal(yield* verdict(docker(yield* departed)), detached, "without its client")
    })
  )
effectTest(
  "a later process with the client's number does not hide a lost terminal, and a failing ps hides no exit",
  Effect.gen(function* () {
    const pid = yield* living
    yield* standIns({ ps: realPs, docker: answer(live) })
    assert.equal(yield* verdict(docker(pid, yield* startOf(pid))), "running")
    assert.equal(yield* verdict(docker(pid, "another start")), "disconnected")
    yield* standIns({ ps: "exit 1", docker: answer({ protocol: 1, alive: false }) })
    assert.equal(yield* verdict(docker(pid, "another start")), "exited")
  })
)
