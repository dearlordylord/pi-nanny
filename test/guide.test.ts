import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { existsSync, readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { Effect } from "effect"
import { effectTest } from "./effect-test.js"
const documents = ["README.md", "docs/setup.md", "docs/supervise.md", "skills/robonanny/SKILL.md"]
const cli = (...args: readonly string[]) =>
  spawnSync(process.execPath, ["--import", "tsx", "src/cli.ts", ...args], { encoding: "utf8" })
effectTest(
  "documented commands and options exist",
  Effect.sync(() => {
    const forms = new Map<string, string>()
    const formOf = (command: string) => {
      const form = forms.get(command) ?? cli(command, "--help").stdout
      forms.set(command, form)
      return form
    }
    for (const path of documents) {
      const text = readFileSync(path, "utf8")
      const code = [...text.matchAll(/```[\s\S]*?```|`[^`\n]+`/gu)].map(([match]) => match).join("\n")
      const examples = [...code.matchAll(/(?:^|[\s`|])nanny ([a-z][a-z-]*)([^\n`]*)/gu)]
      for (const [example, command = "", rest = ""] of examples) {
        const form = formOf(command)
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
  Effect.sync(() => {
    for (const args of [[], ["--help"]]) {
      const help = cli(...args)
      assert.equal(help.status, 0)
      assert.match(help.stdout, /^ {2}supervise\s/mu)
    }
    const unknown = cli("enroll-self")
    assert.equal(unknown.status, 1)
    assert.match(unknown.stderr, /Unknown subcommand "enroll-self"/u)
    const incomplete = cli("capture")
    assert.equal(incomplete.status, 1)
    assert.match(incomplete.stderr, /Missing required argument: worker/u)
  })
)
