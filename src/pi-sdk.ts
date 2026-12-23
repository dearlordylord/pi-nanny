import { Effect } from "effect"
export const piCommand = (effect: Effect.Effect<void, unknown>) => Effect.runPromise(effect)
