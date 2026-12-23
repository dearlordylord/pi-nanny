import { createServer } from "node:http"
import { Effect } from "effect"
import { verifyCaller } from "../../src/caller.js"
import { command } from "../../src/transport.js"
const probe = Effect.gen(function* () {
  const server = createServer((request, response) => {
    Effect.runFork(
      verifyCaller(request, {
        _tag: "Native",
        pid: process.pid,
        start: "task-owned fixture",
        executable: process.execPath,
        tty: "fixture"
      }).pipe(
        Effect.match({
          onFailure: (error) => {
            response.statusCode = 403
            response.end(String(error))
          },
          onSuccess: () => {
            response.end(JSON.stringify({ verified: true }))
          }
        })
      )
    )
  })
  yield* Effect.acquireRelease(
    Effect.callback<void, Error>((resume) => {
      server.once("error", (error) => resume(Effect.fail(error)))
      server.listen(0, "127.0.0.1", () => resume(Effect.void))
    }),
    () =>
      Effect.sync(() => {
        server.close()
        server.closeAllConnections()
      })
  )
  const address = server.address()
  if (address === null || typeof address === "string") return yield* Effect.die("No fixture address")
  const script = `const response = await fetch("http://127.0.0.1:${address.port}"); process.stdout.write(await response.text());`
  const result = yield* command(process.execPath, ["--input-type=module", "-e", script])
  process.stdout.write(result)
  if (result !== JSON.stringify({ verified: true })) return yield* Effect.die("Caller fixture rejected")
})
Effect.runFork(
  Effect.scoped(probe).pipe(
    Effect.catchCause((cause) =>
      Effect.sync(() => {
        process.stderr.write(String(cause))
        process.exitCode = 1
      })
    )
  )
)
