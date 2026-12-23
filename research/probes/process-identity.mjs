import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { cpSync, mkdirSync, mkdtempSync, realpathSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
// Hook and controller must identify the same real process on macOS and Linux, whatever its path looks like.
const container = `nanny-process-${process.pid}`
const root = realpathSync(mkdtempSync(join(tmpdir(), "nanny-process-")))
const run = (program, args, env = {}) =>
  spawnSync(program, args, { encoding: "utf8", timeout: 60000, env: { ...process.env, ...env } })
const must = (program, args) => {
  const result = run(program, args)
  assert.equal(result.status, 0, result.stderr)
  return result.stdout
}
const packages = {
  darwin: "lib/node_modules/@anthropic-ai/claude-code/node_modules/@anthropic-ai/claude-code-darwin-arm64/claude",
  linux: "lib/node_modules/@anthropic-ai/claude-code/node_modules/@anthropic-ai/claude-code-linux-arm64/claude"
}
const places = ["npm-global", "npm global  two", "глобальные пакеты", "npm global/claude x"]
const verify = (label, executable, result) => {
  assert.equal(result.status, 0, `${label}: ${result.stderr}`)
  const { controller, error, hook } = JSON.parse(result.stdout)
  assert.equal(error, "", label)
  assert.equal(JSON.parse(hook).executable, executable, label)
  assert.deepEqual(JSON.parse(controller), JSON.parse(hook), label)
  process.stdout.write(`ok ${label}\n`)
}
try {
  const binary = (target) => {
    const path = join(root, target)
    must("bun", ["build", "research/probes/process-agent.ts", "--compile", `--target=${target}`, `--outfile=${path}`])
    return path
  }
  const mac = binary("bun-darwin-arm64")
  const linux = binary("bun-linux-arm64")
  must("docker", ["run", "-d", "--rm", "--name", container, "--label", "nanny.lab=1", "node:24-bookworm", "sleep", "300"])
  must("docker", ["cp", linux, `${container}:/usr/local/bin/helper`])
  for (const place of places) {
    const local = join(root, place, packages.darwin)
    mkdirSync(dirname(local), { recursive: true })
    cpSync(mac, local)
    verify(`macOS ${place}`, local, run(local, ["agent", mac], { COLUMNS: "80" }))
    const remote = `/opt/${place}/${packages.linux}`
    must("docker", ["exec", container, "mkdir", "-p", dirname(remote)])
    must("docker", ["exec", container, "cp", "/usr/local/bin/helper", remote])
    const args = ["exec", "--env", "COLUMNS=80", container, remote, "agent", "/usr/local/bin/helper"]
    verify(`Linux ${place}`, remote, run("docker", args))
  }
} finally {
  run("docker", ["stop", "-t", "0", container])
  process.stdout.write(`kept ${root}\n`)
}
