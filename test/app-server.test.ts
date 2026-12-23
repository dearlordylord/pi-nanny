import assert from "node:assert/strict"
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Effect, Result } from "effect"
import { effectTest } from "./effect-test.js"
import { ownSocket } from "../src/app-server.js"
effectTest(
  "an App Server endpoint may be a link to an owned socket and nothing else",
  Effect.gen(function* () {
    const directory = yield* Effect.acquireRelease(
      Effect.sync(() => mkdtempSync(join(tmpdir(), "nny-"))),
      (path) => Effect.sync(() => rmSync(path, { recursive: true, force: true }))
    )
    const path = (name: string) => join(directory, name)
    yield* Effect.acquireRelease(
      Effect.callback<ReturnType<typeof createServer>>((resume) => {
        const server = createServer()
        server.listen(path("socket"), () => resume(Effect.succeed(server)))
      }),
      (server) => Effect.sync(() => void server.close())
    )
    writeFileSync(path("file"), "")
    symlinkSync(path("socket"), path("link"))
    symlinkSync(path("missing"), path("dangling"))
    symlinkSync(path("file"), path("disguised"))
    for (const name of ["socket", "link"]) yield* ownSocket(path(name))
    for (const name of ["file", "disguised", "dangling", "missing"])
      assert.ok(Result.isFailure(yield* Effect.result(ownSocket(path(name)))), name)
  })
)
