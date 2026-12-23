import { spawnSync } from "node:child_process"
import { Effect } from "effect"
import { nativeIdentity } from "../../src/enrollment.js"
import { nativeSnapshot, qualifyAgent } from "../../src/identity.js"
import { ancestorKinds, findAncestor, inspectProcess } from "../../src/process-tree.js"
// One program plays the agent, its hook and the controller. Each part runs as its own process.
const [, , role = "", argument = ""] = process.argv
const print = (value: unknown) => Effect.sync(() => process.stdout.write(JSON.stringify(value)))
const agent = Effect.sync(() => {
  const hook = spawnSync("/bin/sh", ["-c", '"$0" hook; exit $?', argument], { encoding: "utf8" })
  if (hook.status !== 0) {
    process.stderr.write(hook.stderr)
    process.exitCode = 1
    return
  }
  const env = { ...process.env, LC_ALL: "C", TZ: "Asia/Tokyo", COLUMNS: "40" }
  const controller = spawnSync(argument, ["controller", hook.stdout], { encoding: "utf8", env })
  process.stdout.write(JSON.stringify({ hook: hook.stdout, controller: controller.stdout, error: controller.stderr }))
})
const roles: Readonly<Record<string, Effect.Effect<unknown, unknown>>> = {
  agent,
  hook: Effect.gen(function* () {
    const { kind, pid } = yield* findAncestor(ancestorKinds, process.ppid, inspectProcess)
    const { executable, start, tty } = yield* nativeIdentity(pid)
    yield* print({ kind, pid, start, executable, tty })
  }),
  controller: Effect.gen(function* () {
    const { kind, pid } = JSON.parse(argument)
    const { args, executable, start, tty } = yield* nativeSnapshot(pid)
    yield* qualifyAgent(kind, executable, args)
    yield* print({ kind, pid, start, executable, tty })
  })
}
Effect.runFork(
  (roles[role] ?? Effect.fail("Unknown role")).pipe(
    Effect.catch((error) =>
      Effect.sync(() => {
        process.stderr.write(String(error))
        process.exitCode = 1
      })
    )
  )
)
