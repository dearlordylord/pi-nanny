import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdir, readFile, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"

const timeoutMilliseconds = 60000
const maximumOutputBytes = 1024 * 1024
const jsonIndent = 2
const maxSamples = 1000
const maxSteps = 24
const seed = 323
const quint = join(process.cwd(), "node_modules", ".bin", "quint")
const specs = ["models/nanny.qnt", "models/retry_counterexample.qnt"]
const observations = [
  "attached",
  "detached",
  "started",
  "settled",
  "submitted",
  "handedOff",
  "unknownOutcome",
  "staleResultIgnored",
  "lateHandoff",
  "ambiguousButReceived",
  "ambiguousButLost"
]

function run(args) {
  const result = spawnSync(quint, args, {
    encoding: "utf8",
    maxBuffer: maximumOutputBytes,
    timeout: timeoutMilliseconds
  })
  if (result.error) throw result.error
  return { output: result.stdout + result.stderr, status: result.status }
}

for (const spec of specs) {
  const result = run(["typecheck", spec])
  if (result.status !== 0) throw new Error(result.output)
}

const base = ["--backend=typescript", `--seed=${seed}`, `--max-samples=${maxSamples}`, `--max-steps=${maxSteps}`]
const simulation = run([
  "run",
  specs[0],
  ...base,
  "--invariant=safety",
  "--hide",
  "state",
  "audit",
  "wire",
  "--verbosity=2"
])
if (simulation.status !== 0 || !simulation.output.includes("[ok] No violation found"))
  throw new Error(simulation.output)
for (const name of observations) {
  const count = simulation.output.match(new RegExp(`${name} was observed in ([0-9]+) trace`))?.[1]
  if (count === undefined || Number(count) === 0) throw new Error(`Unreached model observation: ${name}`)
}

const counterexample = run([
  "run",
  specs[1],
  ...base,
  "--step=badStep",
  "--invariant=noDuplicateReceipt",
  "--verbosity=2"
])
if (
  counterexample.status !== 1 ||
  !counterexample.output.includes("error: Invariant violated") ||
  !counterexample.output.includes("duplicateReceipt: true")
)
  throw new Error(`Expected a concrete duplicate-receipt counterexample, got: ${counterexample.output}`)

await mkdir("research/evidence", { recursive: true })
await writeFile("research/evidence/model-simulation.txt", simulation.output)
await writeFile("research/evidence/retry-counterexample.txt", counterexample.output)
const sources = {}
for (const spec of specs)
  sources[spec] = createHash("sha256")
    .update(await readFile(spec))
    .digest("hex")
const receipt = {
  backend: "typescript",
  counterexample: { expectedExitCode: 1, observedExitCode: counterexample.status, property: "noDuplicateReceipt" },
  exhaustive: false,
  maxSamples,
  maxSteps,
  observations,
  seed,
  simulation: { observedExitCode: simulation.status, property: "safety" },
  sources
}
await writeFile("research/evidence/model-receipt.json", `${JSON.stringify(receipt, null, jsonIndent)}\n`)
await rm("research/evidence/nanny-simulation.json", { force: true })
process.stdout.write("Model simulation passed; every observation reached; unsafe retry produced a duplicate receipt.\n")
