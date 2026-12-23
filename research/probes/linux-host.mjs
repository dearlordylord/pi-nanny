import { spawnSync } from "node:child_process"
import { copyFileSync, mkdirSync, mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
// Runs the native pair in a disposable Linux container with the official Rex server binary.
// It downloads that binary inside the container and installs nothing on this machine.
const container = `nanny-linux-${process.pid}`
const image = "node:24-bookworm"
const staging = mkdtempSync(join(tmpdir(), "nanny-linux-"))
const release = "https://pkgs.superlogical.com/rex/install.sh"
const probes = import.meta.dirname
const run = (program, ...args) => {
  const { status } = spawnSync(program, args, { stdio: "inherit" })
  if (status !== 0) process.exitCode = 1
  return status === 0
}
const scenario = () => {
  mkdirSync(join(staging, "lab"))
  for (const file of ["lab.mjs", "native-pair.mjs"]) copyFileSync(join(probes, file), join(staging, "lab", file))
  copyFileSync(join(probes, "..", "..", "build", "nanny-0.0.0-bun-linux-arm64"), join(staging, "lab", "nanny"))
  const agent = ["build", join(probes, "fake-agent.ts"), "--compile", "--target=bun-linux-arm64"]
  return (
    run("bun", ...agent, `--outfile=${join(staging, "lab", "agent")}`) &&
    run("docker", "run", "-d", "--rm", "--name", container, "--label", "nanny.lab=1", image, "sleep", "900") &&
    run("docker", "cp", join(staging, "lab"), `${container}:/lab`) &&
    run("docker", "exec", container, "sh", "-c", `curl -fsSL ${release} | sh -s -- --tarball && rex version`) &&
    run("docker", "exec", container, "chmod", "-R", "a+rX", "/lab") &&
    run("docker", "exec", "--user", "node", "--env", "HOME=/home/node", "--env", "NANNY_LAB_PREBUILT=/lab", container, "node", "/lab/native-pair.mjs")
  )
}
try {
  scenario()
} finally {
  run("docker", "stop", "-t", "0", container)
  process.stdout.write(`kept ${staging}\n`)
}
