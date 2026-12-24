import { Data, Effect, Schema } from "effect"
import { explain } from "./explain.js"
import { inspectProcess } from "./process-tree.js"
import { command, decodeOutput } from "./transport.js"
export class TargetError extends Data.TaggedError("TargetError")<{ readonly message: string }> {}
const Container = Schema.Struct({ id: Schema.String, name: Schema.String })
const inspection = `{"id":{{json .Id}},"name":{{json .Name}}}`
const takesValue = /^(?:-[dit]*[euw]|--env|--env-file|--user|--workdir|--detach-keys|--checkpoint|--checkpoint-dir)$/u
// Returns the container that a docker client command line names, or undefined when it cannot tell.
export function containerWord(args: string): string | undefined {
  const given = args.trim().split(/\s+/u).slice(1)
  const [verb, ...words] = given[0] === "container" ? given.slice(1) : given
  if (verb === "run") return optionValue(words, "--name")
  if (verb === undefined || !["exec", "attach", "start"].includes(verb)) return undefined
  for (let word = words.shift(); word !== undefined; word = words.shift()) {
    if (!word.startsWith("-")) return word
    if (takesValue.test(word)) words.shift()
  }
  return undefined
}
function optionValue(words: readonly string[], option: string) {
  const index = words.findIndex((word) => word === option || word.startsWith(`${option}=`))
  return words[index] === option ? words[index + 1] : words[index]?.slice(option.length + 1)
}
// Asks Docker about one container only: listing every container can stall on an unrelated one.
export const paneContainer = Effect.fn("paneContainer")(function* (pid: number) {
  const { args } = yield* inspectProcess(pid)
  const word = containerWord(args)
  if (word === undefined)
    return yield* new TargetError({ message: "The pane's docker command does not name its container" })
  const raw = yield* command("docker", ["inspect", "--type", "container", "--format", inspection, word]).pipe(
    Effect.mapError(
      (error) => new TargetError({ message: `Docker cannot inspect container ${word}: ${explain(error)}` })
    )
  )
  const container = yield* decodeOutput("docker inspect", Container)(raw)
  return { id: container.id, name: container.name.replace(/^\//u, "") }
})
