import { Clock, Console, Effect, Schema } from "effect"
import { execFile } from "node:child_process"
import { writeFile } from "node:fs/promises"
import { cpus, loadavg } from "node:os"
import { promisify } from "node:util"

const jsonIndent = 2
const argumentOffset = 2
const runFile = promisify(execFile)
const repetitions = 5
const timeoutMilliseconds = 5000
const nanosPerMillisecond = 1000000
const statusResult = Schema.Struct({ records: Schema.Array(Schema.Unknown) })
const decodeStatus = Schema.decodeUnknownSync(Schema.fromJsonString(statusResult))
const [sessionId, blockId] = process.argv.slice(argumentOffset).filter((argument) => argument !== "--")
if (!sessionId?.startsWith("session:") || !blockId?.startsWith("block:"))
  throw new Error("Pass explicit Rex session:... and block:... arguments")

const cases = [
  {
    args: ["-e", "process.stdout.write('node-loaded')"],
    executable: process.execPath,
    name: "node-startup",
    expected: "node-loaded"
  },
  {
    args: [
      "--input-type=module",
      "-e",
      "import {Effect} from 'effect'; process.stdout.write(await Effect.runPromise(Effect.succeed('effect-loaded')))"
    ],
    executable: process.execPath,
    name: "node-effect-startup",
    expected: "effect-loaded"
  },
  {
    args: ["block", "call", "-s", sessionId, "-b", blockId, "program_status"],
    executable: "rex",
    name: "rex-status-read",
    expected: undefined
  }
]

const program = Effect.gen(function* () {
  const machine = { cores: cpus().length, loadBefore: loadavg(), node: process.version }
  const samples = []
  for (let repetition = 0; repetition < repetitions; repetition += 1) {
    for (const candidate of cases) {
      const before = yield* Clock.currentTimeNanos
      const result = yield* Effect.tryPromise(() =>
        runFile(candidate.executable, candidate.args, { timeout: timeoutMilliseconds })
      )
      const after = yield* Clock.currentTimeNanos
      if (candidate.expected === undefined) decodeStatus(result.stdout)
      else if (result.stdout !== candidate.expected) throw new Error(`Work did not complete for ${candidate.name}`)
      if (result.stderr.length !== 0) throw new Error(`Unexpected stderr for ${candidate.name}: ${result.stderr}`)
      samples.push({ milliseconds: Number(after - before) / nanosPerMillisecond, name: candidate.name, repetition })
    }
  }
  const evidence = {
    errorCount: 0,
    machine: { ...machine, loadAfter: loadavg() },
    repetitions,
    samples,
    scope:
      "Interleaved process startup and read-only Rex API round trips. OS/filesystem caches are warm. No notification delivery or model latency is measured.",
    successfulWorkCount: samples.length
  }
  yield* Effect.tryPromise(() =>
    writeFile("research/evidence/startup-cost.json", `${JSON.stringify(evidence, null, jsonIndent)}\n`)
  )
  yield* Console.log(JSON.stringify(evidence))
})

await Effect.runPromise(program)
