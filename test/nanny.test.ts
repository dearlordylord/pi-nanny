import { Effect } from "effect"
import assert from "node:assert/strict"
import { effectTest } from "./effect-test.js"
import { bracketedPaste, emptyComposer } from "../src/receiver.js"
effectTest(
  "known empty composer accepts no draft",
  Effect.sync(() => {
    assert.ok(emptyComposer("› Ask Codex to do anything\n────", "codex"))
    assert.ok(!emptyComposer("› Ask Codex to do anything\n› human draft", "codex"))
    assert.ok(!emptyComposer("unrecognized layout", "codex"))
    assert.ok(emptyComposer("❯ \n────", "claude"))
  })
)

effectTest(
  "compact Codex footer accepts empty composer and refuses drafts and dialogs",
  Effect.sync(() => {
    const prompt = "› Ask Codex to do anything"
    const footer =
      "GPT-6.1-Sol low · ~/work/project · Plan Next Project Steps · Main [default]\n← for agents · ? for shortcuts    ⚠ 5 warnings · f2 to view"
    assert.ok(emptyComposer(`${prompt}\n\n${footer}`, "codex"))
    assert.ok(!emptyComposer(`${prompt}\ncontinued human draft\n${footer}`, "codex"))
    assert.ok(!emptyComposer(`${prompt}\n${footer}\nConfirm this action?`, "codex"))
    assert.ok(!emptyComposer(`${prompt}\nPlease · confirm this\n← for agents · ? for shortcuts`, "codex"))
    assert.ok(!emptyComposer(`${prompt}\n${footer}`, "claude"))
  })
)

effectTest(
  "multiline drafts and trailing dialogs are refused",
  Effect.sync(() => {
    assert.ok(!emptyComposer("› Ask Codex to do anything\n  continued human draft\n────", "codex"))
    assert.ok(!emptyComposer("› Ask Codex to do anything\n────\nConfirm this action?", "codex"))
    assert.ok(!emptyComposer("❯ Try something\n────", "claude"))
  })
)

effectTest(
  "notification paste preserves Unicode and keeps Enter outside the paste",
  Effect.sync(() => {
    assert.equal(Effect.runSync(bracketedPaste("pi stopped — готово")), "\u001b[200~pi stopped — готово\u001b[201~")
  })
)
effectTest(
  "embedded paste terminator is rejected before transport",
  Effect.sync(() => {
    assert.equal(Effect.runSync(Effect.isFailure(bracketedPaste("prefix\u001b[201~suffix"))), true)
  })
)
effectTest(
  "qualified Claude manual footers accept either agents hint variant",
  Effect.sync(() => {
    for (const footer of ["⏸ manual mode on · ? for shortcuts", "⏸ manual mode on · ? for shortcuts · ← for agents"]) {
      assert.ok(emptyComposer(`❯\n────\n${footer}`, "claude"))
      assert.ok(!emptyComposer(`❯ human draft\n────\n${footer}`, "claude"))
      assert.ok(!emptyComposer(`❯\n────\n${footer}\nConfirm?`, "claude"))
    }
  })
)
