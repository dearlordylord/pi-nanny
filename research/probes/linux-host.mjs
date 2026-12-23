import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { copyFileSync, mkdirSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { checkInterrupt, createRoot, runProbe, startContainer } from "./cleanup.mjs"
// Runs the native pair in a disposable Linux container with the official Rex server binary.
// It downloads that binary inside the container and installs nothing on this machine.
const image = "node:24-bookworm"
const staging = createRoot(tmpdir(), "nanny-linux-")
const release = "https://pkgs.superlogical.com/rex/install.sh"
const probes = import.meta.dirname
const lifetime = "1800"
const run = (program, ...args) => {
  checkInterrupt()
  const { status } = spawnSync(program, args, { stdio: "inherit" })
  assert.equal(status, 0, `${program} ${args[0]} failed`)
}
const scenario = () => {
  mkdirSync(join(staging, "lab"))
  for (const file of ["cleanup.mjs", "lab.mjs", "losses.mjs", "native-pair.mjs"])
    copyFileSync(join(probes, file), join(staging, "lab", file))
  copyFileSync(join(probes, "..", "..", "build", "nanny-0.0.0-bun-linux-arm64"), join(staging, "lab", "nanny"))
  const agent = ["build", join(probes, "fake-agent.ts"), "--compile", "--target=bun-linux-arm64"]
  run("bun", ...agent, `--outfile=${join(staging, "lab", "agent")}`)
  const container = startContainer(staging, "--rm", image, "sleep", lifetime)
  run("docker", "cp", join(staging, "lab"), `${container}:/lab`)
  run("docker", "exec", container, "sh", "-c", `curl -fsSL ${release} | sh -s -- --tarball && rex version`)
  run("docker", "exec", container, "chmod", "-R", "a+rX", "/lab")
  const keep = `NANNY_PROBE_KEEP=${process.env.NANNY_PROBE_KEEP ?? ""}`
  const variables = ["HOME=/home/node", "NANNY_LAB_PREBUILT=/lab", keep].flatMap((value) => ["--env", value])
  run("docker", "exec", "--user", "node", ...variables, container, "node", "/lab/native-pair.mjs")
}
runProbe(staging, scenario)
