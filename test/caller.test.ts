import assert from "node:assert/strict"
import { Effect } from "effect"
import { effectTest } from "./effect-test.js"
import { connectionOwner } from "../src/caller.js"
effectTest(
  "caller identity binds the client side of the exact TCP connection",
  Effect.sync(() => {
    assert.equal(
      connectionOwner("p100\nn127.0.0.1:7391->127.0.0.1:50000\np200\nn127.0.0.1:50000->127.0.0.1:7391", 50000, 7391),
      200
    )
    assert.equal(connectionOwner("p100\nn127.0.0.1:50001->127.0.0.1:7391", 50000, 7391), undefined)
    assert.equal(
      connectionOwner("p100\nn127.0.0.1:50000->127.0.0.1:7391\np200\nn127.0.0.1:50000->127.0.0.1:7391", 50000, 7391),
      undefined
    )
  })
)
