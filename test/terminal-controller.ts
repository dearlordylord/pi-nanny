import { Effect } from "effect"
import { makeController } from "../src/controller.js"
import type { TerminalPort } from "../src/delivery.js"
import { terminalDelivery } from "../src/delivery.js"
import { isTerminal } from "../src/model.js"
import type { Participant } from "../src/model.js"
export type ControllerPort = Omit<TerminalPort, "holds" | "route">
export function terminalController(port: ControllerPort) {
  const present = (_participant: Participant): Effect.Effect<void> => Effect.void
  const observation = { verify: present, resting: present }
  const route = (participant: Participant) => (isTerminal(participant) ? participant.address.blockId : undefined)
  return makeController({
    observation,
    delivery: terminalDelivery({ ...port, route, holds: () => Effect.succeed(false) })
  })
}
