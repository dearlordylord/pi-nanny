import { Data, Effect } from "effect"
import { isDaemonThread, isObservedThread, isTerminal } from "./model.js"
import type { DaemonThread, Participant, RegisteredInstance } from "./model.js"
import type { Service } from "./service.js"
import { sameOrigin } from "./service.js"
export class PairingError extends Data.TaggedError("PairingError")<{ readonly message: string }> {}
const registered = (service: Service, candidate: Participant) =>
  Effect.gen(function* () {
    const states = yield* Effect.forEach(yield* service.registrations, (id) => service.controller.status(id))
    return states.map((state) => state.instance).find((instance) => sameParticipant(service, instance, candidate))
  })
export function enroll(service: Service, candidate: Participant) {
  return Effect.gen(function* () {
    const known = yield* registered(service, candidate)
    // An agent that registered through its own hooks keeps that registration and its bindings.
    if (known !== undefined) {
      if (!sameConversation(known, candidate))
        return yield* new PairingError({
          message: `Pane is registered as ${known.id} for another conversation; detach it first`
        })
      yield* service.verify(known)
      return { id: known.id, reused: true }
    }
    yield* service.register(candidate)
    return { id: candidate.id, reused: false }
  })
}
// A repeated SessionStart hook describes the same live agent, so its supervision continues.
// Pi orders its own enrollments.
export function register(service: Service, candidate: RegisteredInstance | DaemonThread) {
  return Effect.gen(function* () {
    const known =
      candidate.kind === "pi" || isDaemonThread(candidate) ? undefined : yield* registered(service, candidate)
    if (known !== undefined && isTerminal(known) && isTerminal(candidate) && sameConversation(known, candidate))
      yield* service.adopt(known, candidate)
    else yield* service.register(candidate)
  })
}
function sameParticipant(service: Service, known: Participant, candidate: Participant) {
  if (!isTerminal(known) || !isTerminal(candidate)) return sameThread(known, candidate)
  return (
    service.route(known) === service.route(candidate) &&
    known.kind === candidate.kind &&
    sameOrigin(known.identity, candidate.identity)
  )
}
function sameThread(known: Participant, candidate: Participant) {
  if (isDaemonThread(known) && isDaemonThread(candidate)) return known.threadId === candidate.threadId
  if (!isObservedThread(known) || !isObservedThread(candidate)) return false
  return known.thread.endpoint === candidate.thread.endpoint && known.thread.threadId === candidate.thread.threadId
}
function sameConversation(known: Participant, candidate: Participant) {
  if (!isTerminal(known) || !isTerminal(candidate)) return true
  const sessions = new Set([known.logicalSessionId, candidate.logicalSessionId].filter((id) => id !== undefined))
  return sessions.size <= 1
}
