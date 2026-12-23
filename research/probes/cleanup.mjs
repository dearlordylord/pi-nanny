import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { randomUUID } from "node:crypto"
import { existsSync, lstatSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync, writeSync } from "node:fs"
import { constants } from "node:os"
import { dirname, join } from "node:path"
import { isMainThread, Worker, workerData } from "node:worker_threads"
// Removes what one probe run created, and nothing else: its directory, its containers and its processes.
// Probes block their thread, and a blocked thread cannot handle a signal. So the scenario runs in a second thread of the
// same process, while the main thread receives the signals and removes the directory at the end.
const marker = ".nanny-probe-owner"
const signalSlot = 0
const survivorSlot = 1
const inherited = isMainThread ? undefined : workerData?.probe
const shared = inherited?.shared ?? new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT + Int32Array.BYTES_PER_ELEMENT))
const keep = process.env.NANNY_PROBE_KEEP === "1"
const owned = new Map()
const containers = []
const progress = { ending: false }
// A blocked thread writes only its first process.stdout chunk before it ends, so progress is written directly.
export const say = (text) => {
  writeSync(1, `${text}\n`)
}
const marked = (file, nonce) => {
  const found = lstatSync(file, { throwIfNoEntry: false })
  return found !== undefined && found.isFile() && readFileSync(file, "utf8") === nonce
}
const changed = (path, { device, inode, nonce, parent }) => {
  const now = lstatSync(path, { throwIfNoEntry: false })
  if (now === undefined) return "it is gone"
  if (!now.isDirectory() || now.dev !== device || now.ino !== inode) return "it was replaced"
  if (dirname(path) !== parent || realpathSync(path) !== path) return "it is not directly in the temporary directory"
  return marked(join(path, marker), nonce) ? undefined : "its marker is missing or changed"
}
// Returns why the directory was left alone, or undefined once it is removed. Links inside it are removed, not followed.
export const removeRoot = (path) => {
  const record = owned.get(path)
  const refused = record === undefined ? "this process did not create it" : changed(path, record)
  if (refused !== undefined) return refused
  rmSync(path, { recursive: true, maxRetries: 5, retryDelay: 200 })
  owned.delete(path)
  return undefined
}
const discard = (path) => {
  const retained = keep ? "NANNY_PROBE_KEEP is set" : shared[survivorSlot] === 0 ? undefined : "a process of this run may still use it"
  const reason = retained ?? removeRoot(path)
  say(reason === undefined ? `removed ${path}` : `kept ${path}: ${reason}`)
  if (reason !== undefined && !keep) process.exitCode ||= 1
}
// Both threads of a run get the same directory. It is removed when the process exits.
export const createRoot = (directory, prefix) => {
  if (inherited !== undefined) return inherited.root
  const parent = realpathSync(directory)
  const path = mkdtempSync(join(parent, prefix))
  const nonce = randomUUID()
  writeFileSync(join(path, marker), nonce, { flag: "wx" })
  const { dev, ino } = lstatSync(path)
  owned.set(path, { device: dev, inode: ino, nonce, parent })
  process.on("exit", () => discard(path))
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"])
    process.on(signal, () => {
      Atomics.store(shared, signalSlot, constants.signals[signal])
      Atomics.notify(shared, signalSlot)
    })
  return path
}
// Ends the scenario after a signal. The removal that follows is not interrupted again.
export const checkInterrupt = () => {
  if (!progress.ending && shared[signalSlot] !== 0) assert.fail(`Interrupted by signal ${shared[signalSlot]}`)
}
export const sleep = (milliseconds) => {
  const awaited = progress.ending ? new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT)) : shared
  Atomics.wait(awaited, signalSlot, 0, milliseconds)
  checkInterrupt()
}
const dockerLimit = 180000
const docker = (...args) => spawnSync("docker", args, { encoding: "utf8", timeout: dockerLimit, killSignal: "SIGKILL" })
const exactId = /^[a-f0-9]{64}$/u
// Docker writes the receipt when it creates the container, so an interrupted start leaves the ID behind too.
export const startContainer = (root, ...args) => {
  const receipt = join(root, `container-${containers.length}.id`)
  containers.push(receipt)
  const started = docker("run", "-d", "--cidfile", receipt, "--label", "nanny.lab=1", ...args)
  const id = started.stdout.trim()
  assert.match(id, exactId, `docker run: ${started.stderr}${started.error ?? ""}`)
  return id
}
const removalLooks = 30
const removalPause = 1000
const removeContainers = () => {
  const ids = containers.filter((receipt) => existsSync(receipt)).map((receipt) => readFileSync(receipt, "utf8").trim())
  for (const id of ids.filter((value) => exactId.test(value))) {
    if (keep) {
      say(`kept container ${id}`)
      continue
    }
    docker("rm", "--force", id)
    const inspect = () => docker("container", "inspect", "--format", "{{.State.Status}}", id)
    // A busy daemon finishes a removal after its command has returned.
    let left = inspect()
    for (let look = 0; look < removalLooks && /^(?:removing|dead)/u.test(left.stdout); look++) {
      sleep(removalPause)
      left = inspect()
    }
    const removed = left.status !== 0 && /no such container/iu.test(left.stderr)
    say(removed ? `removed container ${id}` : `container ${id} may remain: ${left.stdout}${left.stderr}`)
    if (!removed) process.exitCode = 1
  }
}
// A finished child of a blocked thread stays a zombie until the process exits.
const running = (pid) => {
  const { error, stdout } = spawnSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" })
  return error !== undefined || !/^(?:Z.*)?$/u.test(stdout.trim())
}
const signalProcess = (pid, signal) => {
  try {
    process.kill(pid, signal)
  } catch {
    // It has ended. The caller checks that.
  }
}
const stopAttempts = 50
const stopPause = 200
const ends = (pid) => {
  for (let attempt = 0; attempt < stopAttempts; attempt++) {
    if (!running(pid)) return true
    sleep(stopPause)
  }
  return false
}
// Give it only processes that this run started. A paused process handles SIGTERM after it continues.
export const stopProcess = (name, pid) => {
  signalProcess(pid, "SIGTERM")
  signalProcess(pid, "SIGCONT")
  if (ends(pid)) return
  signalProcess(pid, "SIGKILL")
  assert.ok(ends(pid), `${name} (${pid}) did not end`)
}
const attempt = (step) => {
  try {
    step()
    return true
  } catch (error) {
    say(String(error))
    process.exitCode = 1
    return false
  }
}
const signalStatus = 128
const launch = (root) => {
  const worker = new Worker(process.argv[1], { argv: process.argv.slice(1 + 1), workerData: { probe: { root, shared } } })
  worker.on("error", (error) => {
    process.stderr.write(`${error.stack ?? error}\n`)
    process.exitCode = 1
  })
  worker.on("exit", (code) => {
    process.exitCode = shared[signalSlot] === 0 ? code : signalStatus + shared[signalSlot]
  })
}
// Call it last in a probe. The main thread starts the script again as the scenario's thread.
// `diagnose` runs only after a failure, before anything is stopped. `stop` ends the processes of the run.
export const runProbe = (root, scenario, { diagnose = () => {}, stop = () => {} } = {}) => {
  if (inherited === undefined) return launch(root)
  const outcome = { passed: false }
  try {
    scenario()
    outcome.passed = true
  } finally {
    progress.ending = true
    if (!outcome.passed) attempt(diagnose)
    if (!attempt(stop)) shared[survivorSlot] = 1
    attempt(removeContainers)
  }
}
