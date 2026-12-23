import { Data } from "effect"
export class SetupError extends Data.TaggedError("SetupError")<{
  readonly message: string
  readonly cause?: unknown
  readonly refused?: boolean
}> {}
