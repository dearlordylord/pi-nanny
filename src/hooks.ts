import { isAbsolute, join } from "node:path"
import { Effect, Schema } from "effect"
import { SetupError, SetupFiles } from "./setup.js"
const Config = Schema.Struct({
  logicalSessionId: Schema.String.check(Schema.isNonEmpty()),
  kind: Schema.Literals(["codex", "claude"])
})
function quote(value: string) {
  return `'${value.replaceAll("'", "'\\''")}'`
}
export function hookSettings(executable: string, config: string, kind: "codex" | "claude") {
  const command = `${quote(executable)} runtime-hook ${quote(config)}`
  const events =
    kind === "codex"
      ? ["SessionStart", "UserPromptSubmit", "Stop"]
      : ["SessionStart", "UserPromptSubmit", "Stop", "StopFailure"]
  return { hooks: Object.fromEntries(events.map((event) => [event, [{ hooks: [{ type: "command", command }] }]])) }
}
export function prepareHooks(configPath: string, executable: string, directory: string) {
  return Effect.gen(function* () {
    if (![configPath, executable, directory].every(isAbsolute))
      return yield* Effect.fail(
        new SetupError({ message: "Use absolute task-owned config, executable and output paths" })
      )
    const files = yield* SetupFiles
    const config = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Config))(yield* files.read(configPath))
    const path = join(directory, config.kind === "codex" ? "hooks.json" : "claude-hooks.json")
    yield* files.save(path, JSON.stringify(hookSettings(executable, configPath, config.kind)))
    return {
      path,
      session: config.logicalSessionId,
      trust: "runtime-approval-required",
      liveInstallation: "not-performed"
    }
  })
}
