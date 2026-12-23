#!/usr/bin/env node
import { Effect } from "effect"
import { CliError } from "effect/cli"
import { CliPlatform } from "./cli-platform.js"
import { runNanny } from "./commands.js"
import { explain } from "./explain.js"
import { traced } from "./trace.js"
const argumentOffset = 2
const fail = (message: string) =>
  Effect.sync(() => {
    process.stderr.write(message)
    process.exitCode = 1
  })
Effect.runFork(
  traced(
    Effect.withSpan(runNanny(process.argv.slice(argumentOffset)), `nanny ${process.argv[argumentOffset] ?? ""}`)
  ).pipe(
    Effect.provide(CliPlatform),
    Effect.catch((error) => {
      // The CLI module has already printed the help and the parse errors.
      if (error instanceof CliError.ShowHelp) return error.errors.length > 0 ? fail("") : Effect.void
      return fail(`${explain(error)}\n`)
    })
  )
)
