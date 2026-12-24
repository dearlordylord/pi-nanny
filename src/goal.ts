import { createHash } from "node:crypto"
import { readFile } from "node:fs"
import { Effect, Schema } from "effect"
export const Goal = Schema.Struct({ path: Schema.String, revision: Schema.String })
export type Goal = typeof Goal.Type
export const revisionOf = (text: string) => createHash("sha256").update(text).digest("hex")
// The goal is agreed at setup. An edit after that is not agreed, whoever made it.
export const describeGoal = ({ path, revision }: Goal) =>
  Effect.callback<{ readonly path: string; readonly state: "unchanged" | "changed" | "unreadable" }>((resume) => {
    readFile(path, "utf8", (error, text) =>
      resume(
        Effect.succeed({
          path,
          state: error !== null ? "unreadable" : revisionOf(text) === revision ? "unchanged" : "changed"
        })
      )
    )
  })
