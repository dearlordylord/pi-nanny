import { Data, Clock, Console, Effect, Schema } from "effect"
import { command } from "../../src/transport.js"
import { writeFile } from "node:fs/promises"
import { cpus, loadavg } from "node:os"

class CostProbeError extends Data.TaggedError("CostProbeError")<{ readonly message: string }> {}

const jsonIndent = 2
const argumentOffset = 2

const repetitions = 5

const nanosPerMillisecond = 1000000
const statusResult = Schema.Struct({ records: Schema.Array(Schema.Unknown) })
const decodeStatus = Schema.decodeUnknownEffect(Schema.fromJsonString(statusResult))
const [sessionId, blockId] = process.argv.slice(argumentOffset).filter((argument) => argument !== "--")
if (!sessionId?.startsWith("session:") || !blockId?.startsWith("block:")) process.exit(1)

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
      "import {Effect} from 'effect'; Effect.runFork(Effect.sync(()=>process.stdout.write('effect-loaded')))"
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
      const stdout = yield* command(candidate.executable, candidate.args)
      const after = yield* Clock.currentTimeNanos
      if (candidate.expected === undefined) yield* decodeStatus(stdout)
      else if (stdout !== candidate.expected)
        return yield* Effect.fail(new CostProbeError({ message: `Work did not complete for ${candidate.name}` }))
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

Effect.runFork(program)
