import assert from "node:assert/strict"
import { Effect } from "effect"
import { composerHolds, emptyComposer } from "../src/receiver.js"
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
effectTest(
  "Codex is recognized with any effort, without a title and with a dot in it",
  Effect.sync(() => {
    const hint = "← for agents · ? for shortcuts    ⚠ 2 warnings · f2 to view"
    const notice = "[nanny worker] Turn ended (unknown)."
    for (const summary of [
      "fixture high · /work/effort · Say that you are ready.",
      "fixture default · /work/fresh",
      "fixture default · /work/dotted · Compare a · b.",
      "GPT-6.3-Astra xhigh · ~/project · Slug library",
      "GPT-6.3-Astra low · ~"
    ]) {
      assert.ok(emptyComposer(`› Ask Codex to do anything\n\n  ${summary}\n  ${hint}`, "codex"), summary)
      assert.equal(emptyComposer(`› human draft\n\n  ${summary}\n  ${hint}`, "codex"), false, summary)
      const held = `› ${notice}\n\n  ${summary}\n                    ⚠ 2 warnings · f2 to view`
      assert.ok(composerHolds(held, "codex", notice), summary)
      assert.equal(composerHolds(held.replace(notice, `${notice} and more`), "codex", notice), false, summary)
    }
    for (const dialog of ["Confirm this action?", "Update now · /usr/local", "1. Yes · 2. No"])
      assert.equal(emptyComposer(`› Ask Codex to do anything\n${dialog}\nPress enter`, "codex"), false, dialog)
  })
)
effectTest(
  "Claude Code's manual mode is recognized with and without background agents",
  Effect.sync(() => {
    const screen = (prompt: string, footer: string) => `────\n❯ ${prompt}\n────\n  ⏸ manual mode on · ${footer}`
    for (const footer of [
      "? for shortcuts",
      "? for shortcuts · ← for agents",
      "? for shortcuts · ← 1 agent",
      "1 shell · ← 1 agent · ↓ to manage",
      "? for shortcuts · ← 12 agents          ◐ medium · /effort"
    ]) {
      assert.ok(emptyComposer(screen("", footer), "claude"), footer)
      assert.equal(emptyComposer(screen("human draft", footer), "claude"), false, footer)
    }
    assert.equal(emptyComposer(screen("", "esc to interrupt · ← 1 agent"), "claude"), false)
    assert.equal(emptyComposer(screen("", "Do you want to proceed?"), "claude"), false)
  })
)
effectTest(
  "an offer to update Codex is never taken for a prompt, although Enter would accept it",
  Effect.sync(() => {
    // Codex 0.179.0 as it started while 0.180.0 was available.
    const offer = [
      "  Update available · 0.179.0 → 0.180.0",
      "  Release notes: https://github.com/openai/codex/releases/latest",
      "› 1. Update now (runs `sh -c 's=$(curl -fsSL https://chatgpt.com/codex/",
      '     install.sh) && CODEX_NON_INTERACTIVE=1 eval "$s"\'`)',
      "  2. Skip",
      "  3. Skip until next version",
      "  enter continue · esc skip"
    ].join("\n")
    assert.equal(emptyComposer(offer, "codex"), false)
    assert.equal(composerHolds(offer, "codex", "1. Update now"), false)
  })
)
effectTest(
  "a Codex footer that wraps at the pane's width is recognized, and a dialog below it is not",
  Effect.sync(() => {
    const rule = "─".repeat(80)
    const placeholder = "› Ask Codex to do anything"
    const hint = "  ← for agents · ? for shortcuts                       ⚠ 1 warning · f2 to view"
    // Codex 0.180.0 in a pane of 80 columns.
    const summary = [
      "  fixture default · /private/tmp/nanny-lab-YjXIPp/work-fresh · Work toward this",
      "  goal. Choose the plan and methods yourself…"
    ]
    const screen = (...lines: readonly string[]) => [rule, placeholder, rule, ...lines].join("\n")
    assert.ok(emptyComposer(screen(...summary, hint), "codex"))
    assert.ok(emptyComposer([placeholder, "", ...summary, hint].join("\n"), "codex"), "without ruled lines")
    const notice = "[nanny worker] Turn ended (unknown)."
    const held = [rule, `› ${notice}`, rule, ...summary, "                      ⚠ 1 warning · f2 to view"].join("\n")
    assert.ok(composerHolds(held, "codex", notice))
    assert.equal(emptyComposer(screen(...summary, hint).replace(placeholder, "› human draft"), "codex"), false)
    for (const dialog of ["Confirm this action?", "1. Yes", "Working (1s, esc to interrupt)"]) {
      assert.equal(
        emptyComposer(screen("  fixture default · /work/fresh", `  ${dialog}`, hint), "codex"),
        false,
        dialog
      )
      assert.equal(emptyComposer(screen(...summary, `  ${dialog}`, hint), "codex"), false, `${dialog} below`)
      assert.equal(emptyComposer(screen(...summary, hint, `  ${dialog}`), "codex"), false, `${dialog} last`)
    }
  })
)
