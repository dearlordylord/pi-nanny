import assert from "node:assert/strict"
import { Effect } from "effect"
import { effectTest } from "./effect-test.js"
import { hookSettings } from "../src/hooks.js"
effectTest(
  "generated hooks quote paths and keep configuration task scoped",
  Effect.sync(() => {
    const settings = hookSettings("/task/nanny's binary", "/task/worker config.json", "codex")
    const commands = Object.values(settings.hooks).flatMap((event) =>
      event.flatMap((group) => group.hooks.map((hook) => hook.command))
    )
    assert.equal(commands.length, 3)
    assert.equal(
      commands.every((command) => command === "'/task/nanny'\\''s binary' runtime-hook '/task/worker config.json'"),
      true
    )
    assert.equal("StopFailure" in settings.hooks, false)
  })
)
