import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { delimiter, join } from "node:path"
import { spawnSync } from "node:child_process"
const directory = mkdtempSync(join(tmpdir(), "nanny-offline-tests-"))
const log = join(directory, "attempts")
const forbiddenCommands = ["rex", "ps", "docker", "lsof"]
const sentinel = `#!/usr/bin/env node
import { appendFileSync } from 'node:fs';
appendFileSync(process.env.NANNY_OFFLINE_LOG, process.argv[1] + '\\n');
process.stderr.write('Ordinary tests attempted live process/terminal I/O\\n');
process.exitCode = 99;
`
try {
  writeFileSync(log, "")
  for (const command of forbiddenCommands) writeFileSync(join(directory, command), sentinel, { mode: 0o755 })
  const files = readdirSync("test")
    .filter((file) => file.endsWith(".test.ts"))
    .map((file) => join("test", file))
  const result = spawnSync(process.execPath, ["--import", "tsx", "--test", ...files], {
    stdio: "inherit",
    env: { ...process.env, PATH: `${directory}${delimiter}${process.env.PATH}`, NANNY_OFFLINE_LOG: log }
  })
  const attempts = readFileSync(log, "utf8")
  if (attempts.length > 0) process.stderr.write(`Tests invoked live I/O commands:\n${attempts}`)
  process.exitCode = attempts.length > 0 ? 1 : (result.status ?? 1)
} finally {
  rmSync(directory, { force: true, recursive: true })
}
