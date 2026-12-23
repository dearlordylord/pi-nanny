import { Config, Data, Effect, Schema } from "effect"
import { client } from "./http.js"
class DiscoveryError extends Data.TaggedError("DiscoveryError")<{
  readonly message: string
  readonly cause?: unknown
}> {}
const Health = Schema.Struct({
  result: Schema.Struct({
    service: Schema.String,
    protocol: Schema.Number,
    version: Schema.String,
    instanceId: Schema.String,
    registrations: Schema.Array(Schema.String),
    rexAccess: Schema.String
  })
})
export function validateHealth(raw: string) {
  return Effect.gen(function* () {
    const health = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Health))(raw).pipe(
      Effect.mapError((cause) => new DiscoveryError({ message: "Wrong service or malformed health response", cause }))
    )
    if (health.result.service !== "robonanny")
      return yield* Effect.fail(new DiscoveryError({ message: "Wrong service" }))
    if (health.result.protocol !== 1)
      return yield* Effect.fail(new DiscoveryError({ message: "Incompatible controller protocol" }))
    return health.result
  })
}
export const doctor = Effect.gen(function* () {
  const endpoint = yield* Config.String("NANNY_URL").pipe(Config.withDefault("http://127.0.0.1:7391"))
  const response = yield* client({ op: "doctor" }, endpoint).pipe(
    Effect.mapError((cause) => new DiscoveryError({ message: "Controller unreachable or rejected discovery", cause }))
  )
  return { endpoint, ...(yield* validateHealth(response)) }
})
