import assert from "node:assert/strict"
import { Effect } from "effect"
import { emptyComposer } from "../src/receiver.js"
import { effectTest } from "./effect-test.js"

effectTest(
  "narrow Codex root footer accepts an empty prompt without accepting extra input",
  Effect.sync(function () {
    const footer =
      "GPT-6.1-Sol default · /private/tmp/rn-studio/desk · Supervi…\n← for agents · ? for shortcuts     ⚠ 1 warning · f2 to view"
    const prompt = "› Ask Codex to do anything"
    assert.ok(emptyComposer(`${prompt}\n\n${footer}`, "codex"))
    for (const extra of ["human draft", "Working (1s • esc to interrupt)", "Confirm this action?"]) {
      assert.ok(!emptyComposer(`${prompt}\n${extra}\n${footer}`, "codex"))
      assert.ok(!emptyComposer(`${prompt}\n${footer}\n${extra}`, "codex"))
    }
    assert.ok(!emptyComposer(`› human draft\n${footer}`, "codex"))
    assert.ok(!emptyComposer(`${prompt}\nPlease · confirm this\n← for agents · ? for shortcuts`, "codex"))
  })
)
