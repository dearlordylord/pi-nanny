import { Data } from "effect"
export class SetupError extends Data.TaggedError("SetupError")<{
  readonly message: string
  readonly cause?: unknown
  readonly refused?: boolean
  // Only the user or the reviewer can decide. Trying again gives the same answer.
  readonly conflict?: boolean
}> {}
