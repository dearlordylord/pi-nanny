import assert from "node:assert/strict"
import { test } from "node:test"
import { Nanny } from "../src/nanny.js"
import { bracketedPaste, emptyComposer } from "../src/receiver.js"
import type { RexPort } from "../src/receiver.js"

const source = { sessionId: "session:source", blockId: "block:source" }
const target = { sessionId: "session:target", blockId: "block:target" }
function fixture() {
  const writes: string[] = []
  const port: RexPort = {
    inspect: async () => ({ pid: 1, name: "codex" }),
    ready: async () => {},
    write: async (_target, text) => {
      writes.push(text)
    }
  }
  return { nanny: new Nanny(port, source), port, writes }
}
await test("only attached settled runs notify, detach prevents future writes", async () => {
  const { nanny, writes } = fixture()
  await nanny.settled("pi")
  assert.equal(writes.length, 0)
  await nanny.attach(target, "codex")
  assert.equal(writes.length, 0)
  await nanny.settled("pi")
  assert.equal(writes.length, 1)
  assert.match(writes[0] ?? "", /Pi stopped/)
  assert.ok(!writes[0]?.includes("\r"))
  nanny.detach()
  await nanny.settled("pi")
  assert.equal(writes.length, 1)
})
await test("busy recipient fails without write", async () => {
  const { port, writes } = fixture()
  const nanny = new Nanny(
    {
      ...port,
      ready: async () => {
        throw new Error("busy")
      }
    },
    source
  )
  await nanny.attach(target, "codex")
  await nanny.settled("pi")
  assert.match(nanny.status, /^Failed/)
  assert.equal(writes.length, 0)
})
await test("failed write is unknown and never automatically replayed", async () => {
  const { port } = fixture()
  let attempts = 0
  const nanny = new Nanny(
    {
      ...port,
      write: async () => {
        attempts += 1
        throw new Error("lost response")
      }
    },
    source
  )
  await nanny.attach(target, "codex")
  await nanny.settled("pi")
  assert.equal(attempts, 1)
  assert.match(nanny.status, /^Unknown/)
})
await test("detaching during readiness cancels unsubmitted notification", async () => {
  const { port, writes } = fixture()
  let release = () => {}
  const ready = new Promise<void>((resolve) => {
    release = resolve
  })
  const nanny = new Nanny({ ...port, ready: () => ready }, source)
  await nanny.attach(target, "codex")
  const pending = nanny.settled("pi")
  nanny.detach()
  release()
  await pending
  assert.equal(nanny.status, "Detached")
  assert.equal(writes.length, 0)
})
await test("changed process is rejected", async () => {
  const { port, writes } = fixture()
  let pid = 1
  const nanny = new Nanny({ ...port, inspect: async () => ({ pid, name: "codex" }) }, source)
  await nanny.attach(target, "codex")
  pid += 1
  await nanny.settled("pi")
  assert.equal(writes.length, 0)
  assert.match(nanny.status, /process changed/)
})
await test("known empty composer accepts no draft", () => {
  assert.ok(emptyComposer("› Ask Codex to do anything\n────", "codex"))
  assert.ok(!emptyComposer("› Ask Codex to do anything\n› human draft", "codex"))
  assert.ok(!emptyComposer("unrecognized layout", "codex"))
  assert.ok(emptyComposer("❯ \n────", "claude"))
})

await test("compact Codex footer accepts empty composer and refuses drafts and dialogs", () => {
  const prompt = "› Ask Codex to do anything"
  const footer =
    "GPT-6.1-Sol low · ~/work/project · Plan Next Project Steps · Main [default]\n← for agents · ? for shortcuts    ⚠ 5 warnings · f2 to view"
  assert.ok(emptyComposer(`${prompt}\n\n${footer}`, "codex"))
  assert.ok(!emptyComposer(`${prompt}\ncontinued human draft\n${footer}`, "codex"))
  assert.ok(!emptyComposer(`${prompt}\n${footer}\nConfirm this action?`, "codex"))
  assert.ok(!emptyComposer(`${prompt}\nPlease · confirm this\n← for agents · ? for shortcuts`, "codex"))
  assert.ok(!emptyComposer(`${prompt}\n${footer}`, "claude"))
})

await test("multiline drafts and trailing dialogs are refused", () => {
  assert.ok(!emptyComposer("› Ask Codex to do anything\n  continued human draft\n────", "codex"))
  assert.ok(!emptyComposer("› Ask Codex to do anything\n────\nConfirm this action?", "codex"))
  assert.ok(!emptyComposer("❯ Try something\n────", "claude"))
})

await test("source resuming cancels a pending old stop notification", async () => {
  const { port, writes } = fixture()
  let release = () => {}
  const ready = new Promise<void>((resolve) => {
    release = resolve
  })
  const nanny = new Nanny({ ...port, ready: () => ready }, source)
  await nanny.attach(target, "codex")
  const pending = nanny.settled("pi")
  nanny.started()
  release()
  await pending
  assert.equal(writes.length, 0)
})

await test("a late failed write cannot replace newer source status", async () => {
  const { port } = fixture()
  let fail = () => {}
  let entered = () => {}
  const startedWrite = new Promise<void>((resolve) => {
    entered = resolve
  })
  const writing = new Promise<void>((_resolve, reject) => {
    fail = () => reject(new Error("late"))
  })
  const nanny = new Nanny(
    {
      ...port,
      write: () => {
        entered()
        return writing
      }
    },
    source
  )
  await nanny.attach(target, "codex")
  const pending = nanny.settled("pi")
  await startedWrite
  nanny.started()
  fail()
  await pending
  assert.match(nanny.status, /^Attached/)
})

void test("source discovery rejects absent and noncanonical block IDs before invoking Rex", async () => {
  const { resolveSourceContact } = await import("../src/receiver.js")
  await assert.rejects(resolveSourceContact(undefined), /explicit REX_BLOCK/)
  await assert.rejects(resolveSourceContact("focused"), /explicit REX_BLOCK/)
})

await test("notification paste preserves Unicode and keeps Enter outside the paste", () => {
  assert.equal(bracketedPaste("pi stopped — готово"), "\u001b[200~pi stopped — готово\u001b[201~")
})
await test("embedded paste terminator is rejected before transport", () => {
  assert.throws(() => bracketedPaste("prefix\u001b[201~suffix"), /terminator/)
})
