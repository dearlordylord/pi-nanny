import { isEnding, isTerminal } from "./model.js"
import type { Outcome, Participant, RegisteredInstance, SourceState } from "./model.js"
import type { Activity, ObservationEvent } from "./observation.js"
import { atPrompt, stopped } from "./runtime.js"
// Reads a turn's end or start out of what an agent reports about itself.
type SourceOutcome = Outcome | undefined
export type WaitingEvent = Extract<ObservationEvent, { readonly type: "waiting" }>
// A worker that has ended is not followed, so its candidate is always a turn's outcome.
export const reported = (candidate: SourceState["candidate"]): SourceOutcome =>
  isEnding(candidate?.outcome) ? undefined : candidate?.outcome
// A finished status that is newer than the last reviewed stop shows a turn that nobody observed.
export function missedTurn(
  row: { readonly active: boolean; readonly floor: string },
  { activity, resumed }: WaitingEvent
) {
  return resumed === true && !row.active && row.floor !== "" && ["done", "error"].includes(activity.state)
}
export function stopOutcome(instance: Participant, active: boolean, activity: Activity, candidate: SourceOutcome) {
  if (activity.outcome !== undefined) return active ? activity.outcome : undefined
  return waitingOutcome(activity.state, active, candidate, isTerminal(instance) ? instance.stopSource : undefined)
}
// A hook-reported stop follows its terminal status. Without hooks, the terminal status is the only stop signal.
export function waitingOutcome(
  state: string,
  active: boolean,
  candidate: SourceOutcome,
  stopSource: RegisteredInstance["stopSource"] = "hooks"
): Outcome | undefined {
  if (state === "done" && candidate !== undefined) return candidate
  if (!active) return
  if (state === "idle" && candidate === "interrupted") return candidate
  const outcomes = new Map<string, Outcome>([
    ["background", "background"],
    ["blocked", "blocked"],
    ["error", "failed"],
    ["idle", "unknown"],
    ...(stopSource === "terminal" ? ([["done", "unknown"]] satisfies [string, Outcome][]) : [])
  ])
  return outcomes.get(state)
}

// An idle status alone can be a redrawn prompt. It ends a turn only if the event stream saw one.
export function startedTurn(before: Activity | undefined, now: Activity | undefined, ran: boolean): boolean {
  if (now?.state === "working") return true
  if (now === undefined || before === undefined || now.updated_at === before.updated_at) return false
  return (ran ? atPrompt : ["done", "error", "background"]).includes(now.state)
}
export function sameActivity(left: Activity | undefined, right: Activity | undefined): boolean {
  return left?.updated_at === right?.updated_at && left?.state === right?.state
}
export function sameStop(before: SourceState, after: SourceState): boolean {
  return (
    after.registration === before.registration &&
    after.activity === before.activity &&
    after.generation === before.generation
  )
}
// Whether the reviewer has the latest confirmed stop. An uncertain delivery counts, because it is never repeated.
export const handledStop = ({ candidate, deferred, lastAttempt, result, reviewed }: SourceState): boolean =>
  candidate === undefined &&
  deferred === undefined &&
  lastAttempt?.result._tag !== "Attached" &&
  (reviewed === true || result._tag === "HandedOff" || result._tag === "Unknown")
export const outcomeOf = (state: string): Outcome => waitingOutcome(state, true, undefined, "terminal") ?? "unknown"
export interface Phase {
  readonly phase: "working" | "review-required" | "awaiting-activity" | "blocked"
  readonly message?: string
  readonly review?: string
}
export function workerPhase(state: string | undefined, { continuation }: SourceState): Phase {
  if (state === "working" || state === "background") return { phase: "working" }
  if (continuation !== undefined)
    return { phase: "awaiting-activity", message: `Input was ${continuation._tag}; the worker has not started a turn` }
  if (state !== undefined && stopped.includes(state)) return { phase: "review-required" }
  return { phase: "blocked", message: `Worker reports ${state ?? "no single status"}` }
}
