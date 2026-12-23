import assert from "node:assert/strict"
import { Console, Effect } from "effect"
import { CliPlatform } from "../src/cli-platform.js"
import { runNanny } from "../src/commands.js"
import { notification, reviewSteps } from "../src/notification.js"
import type { Notice } from "../src/notification.js"
import { effectTest } from "./effect-test.js"
const goal = "/work/project/goal.md"
const base: Notice = { worker: "worker-1", outcome: "unknown", goal, continues: true }
const outcomes = ["completed", "failed", "interrupted", "unknown"] as const
const endings = ["exited", "disconnected"] as const
const longGoal = `/${"g".repeat(400)}`
const check = (name: string, run: () => void) => effectTest(name, Effect.sync(run))
check("a stop notice names the outcome, the goal file and every step of an unattended review", () => {
  for (const outcome of outcomes) {
    const text = notification({ ...base, outcome })
    assert.ok(
      text.startsWith(`[nanny worker-1] Turn ended (${outcome}). Review now against the goal in ${goal},`),
      text
    )
    for (const step of [
      /using nanny capture worker-1 and the relevant evidence/u,
      /Assume the user is away\./u,
      /send the unmet goal once with nanny review worker-1 and nanny continue worker-1 REVIEW/u,
      /check that it reports a started turn/u,
      /A progress report alone leaves the task open/u,
      /If the goal is verifiably met, run nanny detach worker-1 and report/u,
      /report the exact blocker and what would unblock it/u,
      /Never repeat uncertain input\./u
    ])
      assert.match(text, step)
  }
})
check("an observed-only worker is never told to continue and its remaining work is a blocker", () => {
  for (const outcome of [...outcomes, ...endings]) {
    const text = notification({ ...base, outcome, continues: false })
    assert.doesNotMatch(text, /nanny continue|nanny review|send the unmet goal/u)
    assert.ok(text.includes(goal))
    assert.match(text, /nanny detach worker-1/u)
    assert.match(text, /blocker/u)
  }
  assert.match(notification({ ...base, continues: false }), /cannot send this worker input/u)
})
check("the end of a worker asks for a review of what it left and offers no input", () => {
  for (const outcome of endings) {
    const text = notification({ ...base, outcome })
    assert.ok(text.includes(`Review what it left against the goal in ${goal}.`))
    assert.match(text, /Assume the user is away\./u)
    assert.match(text, /says nothing about success/u)
    assert.match(text, /never restarts a worker/u)
    assert.doesNotMatch(text, /nanny (?:continue|review|capture)/u)
  }
})
check("without a goal the reviewer is pointed to the one it was given", () => {
  for (const outcome of [...outcomes, ...endings]) {
    const text = notification({ ...base, outcome, goal: undefined })
    assert.match(text, /against the goal you were given/u)
    assert.doesNotMatch(text, /undefined/u)
  }
})
check("a very long goal path is replaced by the command that prints it", () => {
  for (const outcome of [...outcomes, ...endings]) {
    const text = notification({ ...base, outcome, goal: longGoal })
    assert.match(text, /against the goal file that nanny status worker-1 names/u)
    assert.ok(!text.includes(longGoal))
  }
})
check("the end of a replaced worker offers no command that would act on its successor", () => {
  const text = notification({ ...base, outcome: "exited", replaced: true })
  assert.match(text, /registration now belongs to another agent/u)
  assert.ok(text.includes(goal))
  assert.doesNotMatch(text, /nanny (?:continue|review|capture|detach)/u)
})
check("a notice is one line", () => {
  for (const outcome of [...outcomes, ...endings]) assert.doesNotMatch(notification({ ...base, outcome }), /[\r\n]/u)
})
check("a stop notice ends with the steps that setup prints", () => {
  assert.ok(notification(base).endsWith(reviewSteps(base)))
})
const usage = (command: string) =>
  Effect.gen(function* () {
    const lines: string[] = []
    const print = (...values: readonly unknown[]) => {
      lines.push(values.join(" "))
    }
    yield* runNanny([command, "--help"]).pipe(
      Effect.provide(CliPlatform),
      Effect.provideService(Console.Console, { ...globalThis.console, log: print, error: print })
    )
    return lines.join("\n")
  })
effectTest(
  "every command in a notice exists and takes exactly the arguments shown",
  Effect.gen(function* () {
    const named = new Map<string, number>()
    for (const outcome of [...outcomes, ...endings])
      for (const continues of [true, false])
        for (const path of [goal, longGoal, undefined])
          for (const [, command = "", rest = ""] of notification({ ...base, outcome, continues, goal: path }).matchAll(
            /(?<!\[)nanny (\S+)((?: worker-1| [A-Z]{2,})*)/gu
          )) {
            const count = rest.split(" ").length - 1
            assert.equal(named.get(command) ?? count, count)
            named.set(command, count)
          }
    assert.deepEqual([...named.keys()].sort(), ["capture", "continue", "detach", "review", "status"])
    for (const [command, count] of named) {
      const [, synopsis = ""] = new RegExp(`^ {2}nanny ${command} (.*)$`, "mu").exec(yield* usage(command)) ?? []
      assert.equal([...synopsis.matchAll(/<[a-z]+>/gu)].length, count, `${command}: ${synopsis}`)
    }
  })
)
