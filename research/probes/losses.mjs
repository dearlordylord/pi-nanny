import assert from "node:assert/strict"
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { nanny, notices, review, root, run, sleep, status, until } from "./lab.mjs"
// Confirmed loss of a worker in the middle of a turn: one notice of the right kind, no success, no input afterwards.
const texts = {
  exited: /The worker process exited\./u,
  disconnected: /The worker lost its terminal; its process may still run in the container\./u
}
// The scripted agent works on this goal until it is killed, so every ended turn in a notice would be false.
export const endless = join(root, "endless.md")
export const prepareLosses = () => writeFileSync(endless, "HOLD\nVerify the recorded page.\n")
// The controller looks for ended workers every 10 seconds. This is long enough for two looks.
export const twoLooks = 22000
const about = (id, log) => notices(log).filter((text) => text.startsWith(`[nanny ${id}]`))
const assign = (reviewer, label, extra) => {
  const result = review(reviewer, `nanny supervise --worker ${label} --goal ${endless} ${extra} --start`)
  assert.equal(result.code, 0, result.text)
  const { assignment, turn, worker } = JSON.parse(result.text)
  assert.deepEqual({ assignment, turn }, { assignment: "handed-off", turn: "started" })
  return { id: worker, identity: status(worker).instance.identity }
}
// `strike` ends the worker, given its process identity. Returns the worker for a later `silent`.
export const loseWorker = ({ ending, extra = "", label, reviewer, strike }) => {
  const { id, identity } = assign(reviewer, label, extra)
  assert.deepEqual(about(id, reviewer.log), [])
  strike(identity)
  until(`loss of ${label}`, () => about(id, reviewer.log).length > 0)
  const [notice] = about(id, reviewer.log)
  assert.match(notice, texts[ending])
  assert.match(notice, /says nothing about success/u)
  assert.equal(status(id).ended, ending)
  assert.notEqual(run(nanny, ["review", id]).status, 0)
  return { expected: 1, id, reviewer }
}
// A detached worker ends without a notice.
export const loseDetached = ({ extra = "", label, reviewer, strike }) => {
  const { id, identity } = assign(reviewer, label, extra)
  assert.equal(review(reviewer, `nanny detach ${id}`).code, 0)
  strike(identity)
  return { expected: 0, id, reviewer }
}
const unchanged = (workers) => {
  sleep(twoLooks)
  for (const { expected, id, reviewer } of workers) assert.equal(about(id, reviewer.log).length, expected, id)
}
// The reviewer hears nothing more about these workers, neither before nor after it detaches them.
export const silent = (workers) => {
  unchanged(workers)
  for (const { id, reviewer } of workers) assert.equal(review(reviewer, `nanny detach ${id}`).code, 0)
  unchanged(workers)
}
