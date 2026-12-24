import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync
} from "node:fs"
import { tmpdir } from "node:os"
import { delimiter, join, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { Effect } from "effect"
import { effectTest } from "./effect-test.js"
const moduleUrl = (name: string) => pathToFileURL(resolve("research/probes", name)).href
const containerId = "a".repeat(64)
interface Sandbox {
  // Stands in for the system's temporary directory.
  readonly temporary: string
  readonly outside: string
}
const sandbox = Effect.acquireRelease(
  Effect.sync((): Sandbox & { readonly base: string } => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), "nanny-cleanup-test-")))
    const temporary = join(base, "temporary")
    const outside = join(base, "outside")
    for (const directory of [temporary, outside, join(temporary, "nanny-lab-older")]) mkdirSync(directory)
    writeFileSync(join(outside, "precious"), "outside")
    writeFileSync(join(temporary, "unrelated"), "unrelated")
    writeFileSync(join(temporary, "nanny-lab-older", "evidence"), "older run")
    return { base, temporary, outside }
  }),
  ({ base }) => Effect.sync(() => rmSync(base, { recursive: true, force: true }))
)
interface Finished {
  readonly status: number | null
  readonly output: string
}
// Runs a probe script as its own process. With a signal, it is sent as soon as the scenario has started.
const execute = (script: string, env: Readonly<Record<string, string>>, signal?: NodeJS.Signals) =>
  Effect.callback<Finished>((resume) => {
    const child = spawn(process.execPath, [script], { env: { ...process.env, NANNY_PROBE_KEEP: "", ...env } })
    const chunks: string[] = []
    const receive = (chunk: unknown) => {
      chunks.push(String(chunk))
      if (signal !== undefined && String(chunk).includes("started")) child.kill(signal)
    }
    child.stdout.on("data", receive)
    child.stderr.on("data", receive)
    child.on("close", (status) => resume(Effect.succeed({ status, output: chunks.join("") })))
    return Effect.sync(() => child.kill("SIGKILL"))
  })
const probe = (
  { outside, temporary }: Sandbox,
  scenario: string,
  {
    env = {},
    hooks = "",
    signal
  }: { readonly env?: Readonly<Record<string, string>>; readonly hooks?: string; readonly signal?: NodeJS.Signals } = {}
) => {
  const script = join(outside, "probe.mjs")
  writeFileSync(
    script,
    `import * as fs from "node:fs"
import { createRoot, removeRoot, runProbe, say, sleep, startContainer } from ${JSON.stringify(moduleUrl("cleanup.mjs"))}
const root = createRoot(${JSON.stringify(temporary)}, "nanny-lab-")
const outside = ${JSON.stringify(outside)}
const older = ${JSON.stringify(join(temporary, "nanny-lab-older"))}
runProbe(root, () => {
  fs.writeFileSync(root + "/evidence", "this run")
  ${scenario}
}, { ${hooks} })
`
  )
  return execute(script, env, signal)
}
const left = ({ temporary }: Sandbox) => readdirSync(temporary).toSorted()
const others = ["nanny-lab-older", "unrelated"]
const othersSurvive = (place: Sandbox) => {
  assert.equal(readFileSync(join(place.temporary, "nanny-lab-older", "evidence"), "utf8"), "older run")
  assert.equal(readFileSync(join(place.temporary, "unrelated"), "utf8"), "unrelated")
  assert.equal(readFileSync(join(place.outside, "precious"), "utf8"), "outside")
}
effectTest(
  "a finished probe removes its directory and follows no link out of it",
  Effect.gen(function* () {
    const place = yield* sandbox
    const { output, status } = yield* probe(
      place,
      `fs.symlinkSync(outside, root + "/directory-link")
       fs.symlinkSync(outside + "/precious", root + "/file-link")
       fs.symlinkSync(older, root + "/older-link")`
    )
    assert.equal(status, 0, output)
    assert.deepEqual(left(place), others)
    othersSurvive(place)
  })
)
effectTest(
  "a failed probe shows its diagnostics while everything still exists, and then cleans up",
  Effect.gen(function* () {
    const place = yield* sandbox
    const { output, status } = yield* probe(place, `JSON.parse("{")`, {
      hooks: `diagnose: () => say("diagnosis " + fs.readFileSync(root + "/evidence", "utf8")), stop: () => say("stopped")`
    })
    assert.equal(status, 1, output)
    assert.match(output, /diagnosis this run\nstopped\n[\s\S]*removed /u)
    assert.match(output, /SyntaxError/u)
    assert.deepEqual(left(place), others)
    othersSurvive(place)
  })
)
for (const [signal, expected] of [
  ["SIGINT", 130],
  ["SIGTERM", 143]
] satisfies [NodeJS.Signals, number][])
  effectTest(
    `${signal} ends a waiting probe, which stops its processes and cleans up`,
    Effect.gen(function* () {
      const place = yield* sandbox
      const { output, status } = yield* probe(place, `say("started"); sleep(60000); say("not interrupted")`, {
        hooks: `stop: () => { sleep(50); say("stopped") }`,
        signal
      })
      assert.equal(status, expected, output)
      assert.match(output, /stopped\n[\s\S]*removed /u)
      assert.doesNotMatch(output, /not interrupted/u)
      assert.deepEqual(left(place), others)
    })
  )
effectTest(
  "a replaced, linked or unmarked directory survives",
  Effect.gen(function* () {
    const replacements = {
      replaced: `fs.renameSync(root, outside + "/moved"); fs.mkdirSync(root); fs.writeFileSync(root + "/precious", "new")`,
      // The marker is a copy, so only the identity of the directory tells them apart.
      copied: `fs.renameSync(root, outside + "/moved"); fs.cpSync(outside + "/moved", root, { recursive: true }); fs.writeFileSync(root + "/precious", "new")`,
      linked: `fs.writeFileSync(root + "/precious", "new"); fs.renameSync(root, outside + "/moved"); fs.symlinkSync(outside + "/moved", root)`,
      unmarked: `fs.writeFileSync(root + "/precious", "new"); fs.unlinkSync(root + "/.nanny-probe-owner")`,
      remarked: `fs.writeFileSync(root + "/precious", "new"); fs.writeFileSync(root + "/.nanny-probe-owner", "other")`
    }
    for (const [name, scenario] of Object.entries(replacements)) {
      const place = yield* sandbox
      const { output, status } = yield* probe(place, scenario)
      assert.equal(status, 1, `${name}: ${output}`)
      const [root = ""] = left(place).filter((entry) => !others.includes(entry))
      assert.equal(readFileSync(join(place.temporary, root, "precious"), "utf8"), "new", name)
      othersSurvive(place)
    }
  })
)
effectTest(
  "a directory of another run is refused even with a marker",
  Effect.gen(function* () {
    const place = yield* sandbox
    const { output, status } = yield* probe(
      place,
      `fs.copyFileSync(root + "/.nanny-probe-owner", older + "/.nanny-probe-owner"); say(removeRoot(older))`
    )
    assert.equal(status, 0, output)
    assert.match(output, /this process did not create it/u)
    assert.deepEqual(left(place), others)
    othersSurvive(place)
  })
)
effectTest(
  "a directory that a surviving process may use is kept",
  Effect.gen(function* () {
    const place = yield* sandbox
    const { output, status } = yield* probe(place, "", { hooks: `stop: () => JSON.parse("{")` })
    assert.equal(status, 1, output)
    assert.match(output, /kept .*a process of this run may still use it/u)
    assert.equal(left(place).length, others.length + 1)
  })
)
// Knows one container and records every request.
const fakeDocker = (place: Sandbox, answer: string) => {
  const file = join(place.outside, "docker")
  const log = join(place.outside, "docker.log")
  const script = `#!/bin/sh
echo "$*" >> '${log}'
case "$1" in
  run) printf '%s' ${containerId} > "$4"; ${answer} ;;
  container) echo "Error: No such container: $5" >&2; exit 1 ;;
esac
`
  writeFileSync(file, script)
  chmodSync(file, 0o755)
  return {
    env: { PATH: `${place.outside}${delimiter}${process.env["PATH"]}` },
    removals: () =>
      readFileSync(log, "utf8")
        .split("\n")
        .filter((line) => /^(?:rm|stop|kill)/u.test(line))
  }
}
effectTest(
  "a container is removed by the exact ID that its start returned",
  Effect.gen(function* () {
    const place = yield* sandbox
    const docker = fakeDocker(place, `echo ${containerId}`)
    const { output, status } = yield* probe(place, `say(startContainer(root, "image")); JSON.parse("{")`, docker)
    assert.equal(status, 1, output)
    assert.deepEqual(docker.removals(), [`rm --force ${containerId}`])
    assert.deepEqual(left(place), others)
  })
)
effectTest(
  "a container whose start was cut short is still removed",
  Effect.gen(function* () {
    const place = yield* sandbox
    const docker = fakeDocker(place, "exit 1")
    const { output, status } = yield* probe(place, `startContainer(root, "image")`, docker)
    assert.equal(status, 1, output)
    assert.deepEqual(docker.removals(), [`rm --force ${containerId}`])
  })
)
effectTest(
  "NANNY_PROBE_KEEP retains the directory and containers and names them",
  Effect.gen(function* () {
    const place = yield* sandbox
    const docker = fakeDocker(place, `echo ${containerId}`)
    const env = { ...docker.env, NANNY_PROBE_KEEP: "1" }
    const { output, status } = yield* probe(place, `startContainer(root, "image")`, { env })
    assert.equal(status, 0, output)
    assert.deepEqual(docker.removals(), [])
    const [root = ""] = left(place).filter((entry) => !others.includes(entry))
    assert.equal(readFileSync(join(place.temporary, root, "evidence"), "utf8"), "this run")
    assert.ok(output.includes(`kept ${join(place.temporary, root)}`), output)
    assert.ok(output.includes(`kept container ${containerId}`), output)
  })
)
effectTest(
  "a failed lab run removes its directory",
  Effect.gen(function* () {
    const place = yield* sandbox
    const script = join(place.outside, "lab-probe.mjs")
    writeFileSync(
      script,
      `import { root, runLab, say } from ${JSON.stringify(moduleUrl("lab.mjs"))}
runLab(() => { say("root " + root); JSON.parse("{") }, () => say("scenario stopped"))
`
    )
    const { output, status } = yield* execute(script, {})
    assert.equal(status, 1, output)
    const [, root = ""] = /root (\/\S+)/u.exec(output) ?? []
    assert.match(root, /\/nanny-lab-\w{6}$/u)
    assert.match(output, /scenario stopped/u)
    assert.ok(output.includes(`removed ${root}`), output)
    assert.equal(existsSync(root), false)
  })
)
