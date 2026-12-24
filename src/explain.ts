import { Option, Schema } from "effect"
const Detail = Schema.Struct({
  _tag: Schema.optional(Schema.String),
  message: Schema.optional(Schema.String),
  cause: Schema.optional(Schema.Unknown)
})
const maximumDepth = 6
const maximumLength = 1500
export function explain(error: unknown): string {
  return parts(error, 0).join(": ").slice(0, maximumLength)
}
function parts(error: unknown, depth: number): readonly string[] {
  if (typeof error === "string") return [error]
  const decoded = Schema.decodeUnknownOption(Detail)(error)
  if (depth === maximumDepth || Option.isNone(decoded)) return []
  const { _tag, cause, message } = decoded.value
  const own = [_tag, message].filter((part) => part !== undefined && part !== "")
  return [...own.filter((part) => part !== undefined), ...(cause === undefined ? [] : parts(cause, depth + 1))]
}
