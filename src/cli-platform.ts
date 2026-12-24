import { Effect, FileSystem, Layer, Path, Stdio, Terminal } from "effect"
import { CliConfig, GlobalFlag } from "effect/cli"
import { ChildProcessSpawner, make as makeSpawner } from "effect/process/ChildProcessSpawner"
const unused = Effect.die("nanny commands do not prompt or start processes through the CLI module")
const columns = 80
const rows = 24
// The CLI module asks for these services for its prompts, wizard and path flags. Nanny offers none of them.
export const CliPlatform = Layer.mergeAll(
  FileSystem.layerNoop({}),
  Path.layer,
  Stdio.layerTest({}),
  Layer.succeed(
    ChildProcessSpawner,
    makeSpawner(() => unused)
  ),
  Layer.succeed(
    Terminal.Terminal,
    Terminal.make({
      columns: Effect.succeed(columns),
      rows: Effect.succeed(rows),
      readInput: unused,
      readLine: unused,
      display: () => unused
    })
  ),
  CliConfig.layer({ builtIns: [GlobalFlag.Help, GlobalFlag.Completions] })
)
