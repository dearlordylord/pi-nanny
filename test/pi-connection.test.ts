import assert from "node:assert/strict"
import { test } from "node:test"
import { PiConnection } from "../src/extension.js"
import type { PiController } from "../src/extension.js"
function controller(): PiController {
  return { attach: async () => {}, detach: async () => {}, event: async () => {}, status: async () => "fixture" }
}
void test("late Pi connection cannot resurrect a shutdown session", async () => {
  const connection = new PiConnection()
  let release = () => {}
  const waiting = new Promise<void>((resolve) => {
    release = resolve
  })
  let entered = () => {}
  const enteredConnect = new Promise<void>((resolve) => {
    entered = resolve
  })
  let detached = 0
  const pending = connection.start(async () => {
    entered()
    await waiting
    return {
      ...controller(),
      detach: async () => {
        detached += 1
      }
    }
  })
  await enteredConnect
  await connection.clear()
  release()
  assert.equal(await pending, false)
  assert.equal(connection.current, undefined)
  assert.equal(detached, 1)
})
void test("session replacement detaches prior binding and rejects late older connect", async () => {
  const connection = new PiConnection()
  let detached = 0
  await connection.start(async () => ({
    ...controller(),
    detach: async () => {
      detached += 1
    }
  }))
  let release = () => {}
  const waiting = new Promise<void>((resolve) => {
    release = resolve
  })
  let entered = () => {}
  const enteredConnect = new Promise<void>((resolve) => {
    entered = resolve
  })
  let staleDetached = 0
  const old = connection.start(async () => {
    entered()
    await waiting
    return {
      ...controller(),
      detach: async () => {
        staleDetached += 1
      }
    }
  })
  await enteredConnect
  const newest = controller()
  assert.equal(await connection.start(async () => newest), true)
  release()
  assert.equal(await old, false)
  assert.equal(connection.current, newest)
  assert.equal(staleDetached, 1)
  assert.equal(detached, 1)
})
