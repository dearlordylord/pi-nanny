import assert from "node:assert/strict"
import { Effect } from "effect"
import { effectTest } from "./effect-test.js"
import { directCodex, resumedSession } from "../src/agent-process.js"
effectTest(
  "Docker discovery excludes shared daemons and remote clients",
  Effect.sync(() => {
    assert.equal(directCodex("/opt/codex", ["codex", "--no-daemon"]), true)
    for (const argv of [
      ["codex", "app-server"],
      ["codex", "--no-daemon", "--remote", "socket"],
      ["codex", "--remote=socket"],
      ["codex", "task text --no-daemon"]
    ])
      assert.equal(directCodex("/opt/codex", argv), false)
    assert.equal(directCodex("/bin/sh", ["codex", "--no-daemon"]), false)
    assert.equal(
      resumedSession(["codex", "resume", "01234567-0123-0123-0123-012345678901"]),
      "01234567-0123-0123-0123-012345678901"
    )
    assert.equal(resumedSession(["codex", "resume", "--last"]), undefined)
  })
)
