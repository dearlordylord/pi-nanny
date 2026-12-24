import { appendFileSync } from "node:fs"
import { Config, Effect, Exit, Option, Tracer } from "effect"
const nanosPerMillisecond = 1_000_000
const recorded = (path: string) =>
  Tracer.make({
    span: (options) => {
      const span = new Tracer.NativeSpan(options)
      const end = span.end.bind(span)
      span.end = (endTime, exit) => {
        end(endTime, exit)
        const row = {
          name: span.name,
          span: span.spanId,
          parent: Option.getOrUndefined(span.parent)?.spanId,
          start: Number(span.startTime) / nanosPerMillisecond,
          ms: Number(endTime - span.startTime) / nanosPerMillisecond,
          ok: Exit.isSuccess(exit)
        }
        appendFileSync(path, `${JSON.stringify(row)}\n`)
      }
      return span
    }
  })
// NANNY_TRACE names a file that receives one line per finished span. Lines hold names and times, never content.
export const traced = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.flatMap(Effect.option(Config.String("NANNY_TRACE")), (path) =>
    Option.isNone(path) ? effect : Effect.withTracer(effect, recorded(path.value))
  )
