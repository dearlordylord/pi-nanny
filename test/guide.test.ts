import assert from "node:assert/strict"
import { existsSync, readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { Cause, Console, Effect } from "effect"
import { CliError } from "effect/cli"
import { CliPlatform } from "../src/cli-platform.js"
import { runNanny } from "../src/commands.js"
import { effectTest } from "./effect-test.js"
const documents = ["README.md", "docs/setup.md", "docs/supervise.md", "skills/robonanny/SKILL.md"]
// Runs the command line in this process and collects what it prints.
const cli = (...args: readonly string[]) =>
  Effect.gen(function* () {
    const lines: string[] = []
    const print = (...values: readonly unknown[]) => {
      lines.push(values.join(" "))
    }
    const exit = yield* Effect.exit(
      runNanny(args).pipe(
        Effect.provide(CliPlatform),
        Effect.provideService(Console.Console, { ...globalThis.console, log: print, error: print })
      )
    )
    const error = exit._tag === "Failure" ? Cause.squash(exit.cause) : undefined
    return { output: lines.join("\n"), errors: error instanceof CliError.ShowHelp ? error.errors.length : undefined }
  })
effectTest(
  "documented commands and options exist",
  Effect.gen(function* () {
    const forms = new Map<string, string>()
    const formOf = (command: string) =>
      Effect.gen(function* () {
        const form = forms.get(command) ?? (yield* cli(command, "--help")).output
        forms.set(command, form)
        return form
      })
    for (const path of documents) {
      const text = readFileSync(path, "utf8")
      const code = [...text.matchAll(/```[\s\S]*?```|`[^`\n]+`/gu)].map(([match]) => match).join("\n")
      const examples = [...code.matchAll(/(?:^|[\s`|])nanny ([a-z][a-z-]*)([^\n`]*)/gu)]
      for (const [example, command = "", rest = ""] of examples) {
        const form = yield* formOf(command)
        assert.ok(form.includes(`nanny ${command}`), `${path}: ${example}`)
        for (const [option] of rest.matchAll(/--[a-z-]+/gu)) assert.ok(form.includes(option), `${path}: ${example}`)
      }
    }
  })
)
effectTest(
  "documented local links resolve",
  Effect.sync(() => {
    for (const path of [...documents, "CHECKS.md", "docs/decisions.md"])
      for (const [, target = ""] of readFileSync(path, "utf8").matchAll(/\]\((?!https?:|#)([^)#]+)[^)]*\)/gu))
        assert.ok(existsSync(join(dirname(path), target)), `${path}: ${target}`)
  })
)
effectTest(
  "the CLI lists its commands and names an unknown one",
  Effect.gen(function* () {
    for (const args of [[], ["--help"]]) {
      const help = yield* cli(...args)
      assert.ok(help.errors === undefined || help.errors === 0)
      assert.match(help.output, /^ {2}supervise\s/mu)
    }
    const unknown = yield* cli("enroll-self")
    assert.equal(unknown.errors, 1)
    assert.match(unknown.output, /Unknown subcommand "enroll-self"/u)
    const incomplete = yield* cli("capture")
    assert.equal(incomplete.errors, 1)
    assert.match(incomplete.output, /Missing required argument: worker/u)
  })
)
