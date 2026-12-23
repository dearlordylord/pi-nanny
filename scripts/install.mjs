import { Cause, Data, Effect } from "effect"
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import {
  chmodSync,
  constants,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync
} from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
class InstallError extends Data.TaggedError("InstallError") {}
const refuse = (message) => Effect.fail(new InstallError({ message }))
const digest = (path) => createHash("sha256").update(readFileSync(path)).digest("hex")
const executableMode = 0o755
const root = join(import.meta.dirname, "..")
const privateMode = 0o600
const argumentOffset = 2
const containerDirectory = "/opt/robonanny"
const containerPath = `${containerDirectory}/nanny`
const artifactFor = (target) =>
  Effect.gen(function* () {
    const file = join(root, "build", "manifest.json")
    if (!existsSync(file)) return yield* refuse("No packaged nanny in this checkout; run pnpm package first")
    const manifest = JSON.parse(readFileSync(file, "utf8"))
    const artifact = manifest.artifacts.find((entry) => entry.target === target)
    if (!artifact || artifact.name !== `nanny-${manifest.version}-${target}`)
      return yield* refuse(`Unsupported platform or malformed manifest: ${target}`)
    const source = join(root, "build", artifact.name)
    if (digest(source) !== artifact.sha256) return yield* refuse("Damaged artifact")
    return { source, sha256: artifact.sha256 }
  })
const install = (directory) =>
  Effect.gen(function* () {
    const artifact = yield* artifactFor(`bun-${process.platform}-${process.arch}`)
    const { destination, receipt } = paths(directory)
    if (existsSync(destination) || existsSync(receipt)) return yield* refuse(`Already present: ${destination}`)
    mkdirSync(directory, { recursive: true })
    copyFileSync(artifact.source, destination, constants.COPYFILE_EXCL)
    chmodSync(destination, executableMode)
    writeFileSync(receipt, JSON.stringify({ destination, sha256: artifact.sha256 }), { flag: "wx", mode: privateMode })
  })
const remove = (directory) =>
  Effect.gen(function* () {
    const { destination, receipt } = paths(directory)
    if (!existsSync(receipt)) return yield* refuse(`No installation receipt: ${receipt}`)
    const saved = JSON.parse(readFileSync(receipt, "utf8"))
    const present = existsSync(destination)
    if (saved.destination !== destination || (present && digest(destination) !== saved.sha256))
      return yield* refuse("Installation changed; refusing removal")
    if (present) unlinkSync(destination)
    unlinkSync(receipt)
  })
const paths = (directory) => ({
  destination: join(resolve(directory), "nanny"),
  receipt: join(resolve(directory), "nanny-install.json")
})
const docker = (...args) => {
  const { error, status, stderr, stdout } = spawnSync("docker", args, { encoding: "utf8" })
  return { ok: status === 0, stdout: stdout ?? "", message: error === undefined ? stderr : String(error) }
}
const containerDigest = (container) =>
  docker("exec", container, "sha256sum", containerPath).stdout.trim().split(/\s+/u)[0] ?? ""
const installContainer = (container) =>
  Effect.gen(function* () {
    const platform = docker("exec", container, "uname", "-m")
    if (!platform.ok) return yield* refuse(`Cannot inspect ${container}: ${platform.message}`)
    const architecture = platform.stdout.trim()
    if (!["aarch64", "arm64"].includes(architecture))
      return yield* refuse(`Unsupported container architecture: ${architecture}`)
    const artifact = yield* artifactFor("bun-linux-arm64")
    if (docker("exec", container, "test", "-e", containerDirectory).ok)
      return yield* refuse(
        containerDigest(container) === artifact.sha256
          ? "This version is already installed"
          : `${containerDirectory} already exists; remove it with the release that installed it`
      )
    const staging = mkdtempSync(join(tmpdir(), "nanny-container-"))
    try {
      mkdirSync(join(staging, "robonanny"), { mode: executableMode })
      copyFileSync(artifact.source, join(staging, "robonanny", "nanny"))
      chmodSync(join(staging, "robonanny", "nanny"), executableMode)
      const copied = docker("cp", join(staging, "robonanny"), `${container}:/opt/`)
      if (!copied.ok) return yield* refuse(`Copy failed: ${copied.message}`)
    } finally {
      rmSync(staging, { recursive: true, force: true })
    }
    const works = docker("exec", container, containerPath, "container-helper", "agents")
    if (!works.ok) return yield* refuse(`Installed, but it does not run in ${container}: ${works.message}`)
  })
const removeContainer = (container) =>
  Effect.gen(function* () {
    const artifact = yield* artifactFor("bun-linux-arm64")
    if (containerDigest(container) !== artifact.sha256)
      return yield* refuse("Installation is absent or changed; refusing removal")
    const removed = docker(
      "exec",
      "--user",
      "0",
      container,
      "sh",
      "-c",
      `rm ${containerPath} && rmdir ${containerDirectory}`
    )
    if (!removed.ok) return yield* refuse(`Removal failed: ${removed.message}`)
  })
const operations = new Map([
  ["install", install],
  ["remove", remove],
  ["install-container", installContainer],
  ["remove-container", removeContainer]
])
const [operation, target] = process.argv.slice(argumentOffset)
const run = operations.get(operation)
Effect.runFork(
  (run === undefined || !target
    ? refuse("Use install DIR, remove DIR, install-container NAME or remove-container NAME")
    : run(target)
  ).pipe(
    Effect.catchCause((cause) =>
      Effect.sync(() => {
        process.stderr.write(`${Cause.squash(cause).message}\n`)
        process.exitCode = 1
      })
    )
  )
)
