import { Data, Effect } from "effect"
import { processSnapshot } from "./container-helper.js"
import { nativeExecutable, processField, qualifiedAgent } from "./identity.js"
export class AncestorError extends Data.TaggedError("AncestorError")<{ readonly message: string }> {}
export const ancestorKinds = ["claude", "codex"] as const
export interface AncestorProcess {
  readonly executable: string
  readonly args: string
  readonly parent: number
}
export const findAncestor = Effect.fn("findAncestor")(function* <E, K extends string>(
  kinds: readonly K[],
  parentPid: number,
  inspect: (pid: number) => Effect.Effect<AncestorProcess, E>
) {
  let pid = parentPid
  const seen = new Map<number, string>()
  while (pid > 1 && !seen.has(pid)) {
    const current = yield* inspect(pid)
    const kind = kinds.find((candidate) => qualifiedAgent(candidate, current.executable, current.args))
    if (kind !== undefined) return { kind, pid }
    seen.set(pid, current.executable)
    pid = current.parent
  }
  return yield* Effect.fail(
    new AncestorError({ message: `No qualified ${kinds.join(" or ")} ancestor; saw ${[...seen.values()].join(", ")}` })
  )
})
export const inspectProcess = Effect.fn("inspectProcess")(function* (pid: number) {
  if (process.platform === "linux") return yield* processSnapshot(String(pid))
  // Another user's process, such as login, hides its file. It is never the agent, and only its parent matters.
  const executable = nativeExecutable(pid).pipe(Effect.catch(() => processField(pid, "comm")))
  const [path, args, parent] = yield* Effect.all([executable, processField(pid, "args"), processField(pid, "ppid")], {
    concurrency: "unbounded"
  })
  return { executable: path, args, parent: Number(parent) }
})
