import { Effect } from "effect"
import { resolve } from "node:path"
import { serve } from "../../../src/http.js"
import { makeService } from "../../../src/service.js"
import { rexFixture } from "../../../test/rex-fixture.js"
import { fail } from "./check.js"
import { run } from "./host.js"
import type { Host } from "./host.js"

/** The real controller on a port of its own, with a recorded terminal in place of Rex. */
export const makeNanny = Effect.gen(function* () {
  const rex = rexFixture()
  const service = yield* makeService.pipe(Effect.provide(rex.layer))
  const address = (yield* serve(0, service)).address()
  if (address === null || typeof address === "string") return yield* fail("The controller has no port")
  return { rex, service, port: address.port }
})

/** The built CLI where the worker can run it. A container has no mount of this repository. */
export const installCli = Effect.fn("installCli")(function* (host: Host) {
  if (host.containerId === undefined) return `node ${resolve("dist/cli.js")}`
  const bundle = `${host.root}/nanny`
  yield* run(host, "mkdir", bundle)
  yield* run(
    { prefix: [] },
    "sh",
    "-c",
    'tar -chf - dist package.json node_modules/effect/package.json node_modules/effect/dist node_modules/ws | docker exec -i "$0" tar -xf - -C "$1"',
    host.containerId,
    bundle
  )
  return `node ${bundle}/dist/cli.js`
})
