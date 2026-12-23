import assert from "node:assert/strict"
import { EventEmitter } from "node:events"
import { PassThrough } from "node:stream"
import { Effect, Ref } from "effect"
import { makeRexLayer, Rex } from "../src/rex.js"
import { effectTest } from "./effect-test.js"
const address = { server: "local", sessionId: "session:test", blockId: "block:test" }
function fixture() {
  const events = new EventEmitter()
  const stdout = new PassThrough()
  const kills = Effect.runSync(Ref.make(0))
  const lost = Effect.runSync(Ref.make(0))
  const received: unknown[] = []
  const layer = makeRexLayer(() => ({
    stdout,
    on: (event, receive) => {
      events.on(event, receive)
    },
    kill: () => {
      Effect.runSync(Ref.update(kills, (count) => count + 1))
      events.emit("exit")
    }
  }))
  return { events, stdout, kills, lost, received, layer }
}
effectTest(
  "Rex unsubscribe is idempotent and ignores late lines without loss",
  Effect.gen(function* () {
    const f = fixture()
    yield* Effect.provide(
      Effect.gen(function* () {
        const rex = yield* Rex
        const close = yield* rex.watch(
          address,
          (event) => f.received.push(event),
          () => {
            Effect.runSync(Ref.update(f.lost, (n) => n + 1))
          }
        )
        f.stdout.write('{"valid":true}\n')
        assert.deepEqual(f.received, [{ valid: true }])
        close()
        close()
        f.stdout.write('{"late":true}\n')
        assert.equal(f.received.length, 1)
      }),
      f.layer
    )
    assert.equal(yield* Ref.get(f.kills), 1)
    assert.equal(yield* Ref.get(f.lost), 0)
  })
)
effectTest(
  "Rex unexpected exit reports loss once and scope drains active watches",
  Effect.gen(function* () {
    const f = fixture()
    yield* Effect.scoped(
      Effect.provide(
        Effect.gen(function* () {
          const rex = yield* Rex
          yield* rex.watch(
            address,
            () => {},
            () => {
              Effect.runSync(Ref.update(f.lost, (n) => n + 1))
            }
          )
          f.events.emit("error")
          f.events.emit("exit")
          assert.equal(yield* Ref.get(f.lost), 1)
          yield* rex.watch(
            address,
            () => {},
            () => {
              Effect.runSync(Ref.update(f.lost, (n) => n + 1))
            }
          )
        }),
        f.layer
      )
    )
    assert.equal(yield* Ref.get(f.kills), 2)
    assert.equal(yield* Ref.get(f.lost), 1)
  })
)
effectTest(
  "Rex stream errors close the watch once without an unhandled error",
  Effect.gen(function* () {
    const f = fixture()
    yield* Effect.scoped(
      Effect.provide(
        Effect.gen(function* () {
          const rex = yield* Rex
          yield* rex.watch(
            address,
            () => {},
            () => {
              Effect.runSync(Ref.update(f.lost, (count) => count + 1))
            }
          )
          f.stdout.destroy(new Error("fixture stream failure"))
          yield* Effect.callback<void>((resume) => {
            setImmediate(() => resume(Effect.void))
          })
          f.events.emit("error")
          assert.equal(yield* Ref.get(f.lost), 1)
        }),
        f.layer
      )
    )
    assert.equal(yield* Ref.get(f.kills), 1)
  })
)
