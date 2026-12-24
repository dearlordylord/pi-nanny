import { Effect, Layer } from "effect"
import { AppServer } from "../src/app-server.js"
import { CodexDaemon } from "../src/codex-daemon.js"
import { DaemonThreadsLive } from "../src/daemon-threads.js"
import { DeliveriesLive } from "../src/deliveries.js"
import { ObserversLive } from "../src/observers.js"
import type { Duration } from "effect"
import type { IdentityApi } from "../src/identity.js"
import { Identity } from "../src/identity.js"
import { Rex, RexError } from "../src/rex.js"
import { RexDeliveryLive } from "../src/rex-delivery.js"
import { RexObservationLive } from "../src/rex-observation.js"
import type { RexOperation } from "../src/rex.js"
import type { RexAddress } from "../src/model.js"
import { makeService } from "../src/service.js"
import type { StatusRecord } from "../src/runtime.js"
export const noDaemon = Layer.provide(
  DaemonThreadsLive,
  Layer.succeed(CodexDaemon, { open: () => Effect.die("This test has no Codex daemon") })
)
const noAppServer = Layer.succeed(AppServer, { connect: () => Effect.die("This test has no App Server") })
export function rexFixture(
  hooks: {
    readonly verify?: IdentityApi["verify"]
    readonly ending?: IdentityApi["ending"]
    readonly codex?: CodexDaemon["Service"]
    readonly request?: (address: RexAddress, operation: RexOperation) => void
    // How long the terminal takes to acknowledge Enter after the agent has received it.
    readonly receipt?: Duration.Input
    // How long each terminal request takes to arrive, and its answer to return.
    readonly latency?: () => Duration.Input
  } = {}
) {
  const observe = hooks.request ?? (() => {})
  const accepted = Effect.succeed("{}")
  const acknowledge = hooks.receipt === undefined ? accepted : Effect.delay(accepted, hooks.receipt)
  const { latency } = hooks
  const travel = latency === undefined ? Effect.void : Effect.suspend(() => Effect.sleep(latency()))
  const requests: { address: RexAddress; operation: RexOperation }[] = []
  const watchers: { address: RexAddress; receive: (event: unknown) => void; lost: () => void; closed: boolean }[] = []
  const statuses = new Map<string, readonly StatusRecord[]>()
  const captures = new Map<string, string>()
  const failures = new Map<RexOperation["type"], string>()
  const rexLayer = Layer.succeed(Rex, {
    request: (address, operation) =>
      Effect.suspend(() => {
        requests.push({ address, operation })
        observe(address, operation)
        const failure = failures.get(operation.type)
        if (failure !== undefined) return Effect.fail(new RexError({ operation: operation.type, cause: failure }))
        switch (operation.type) {
          case "status":
            return Effect.succeed(JSON.stringify({ records: statuses.get(address.blockId) ?? [] }))
          case "capture":
            return Effect.succeed(capture(captures, address.blockId))
          case "paste":
            return Effect.succeed(JSON.stringify({ bytes_written: Buffer.byteLength(operation.data) }))
          case "enter":
            return acknowledge
          case "process":
            return Effect.succeed(
              JSON.stringify({ child: { pid: 1, name: "codex" }, foreground: { pid: 1, name: "codex" } })
            )
        }
      }).pipe((answer) => Effect.andThen(travel, Effect.ensuring(answer, travel))),
    watch: (address, receive, lost) =>
      Effect.sync(() => {
        const watcher = { address, receive, lost, closed: false }
        watchers.push(watcher)
        return () => {
          watcher.closed = true
        }
      })
  })
  const identityLayer = Layer.succeed(Identity, {
    verify: hooks.verify ?? (() => Effect.void),
    ending: hooks.ending ?? (() => Effect.succeed(undefined)),
    attest: () => Effect.void,
    // Attestation finds the host process that owns a container terminal. Here it is always 1.
    owner: (instance) =>
      Effect.succeed(
        instance.identity._tag === "Docker"
          ? { ...instance, identity: { ...instance.identity, ownerPid: instance.identity.ownerPid ?? 1 } }
          : instance
      )
  })
  const terminals = Layer.merge(rexLayer, identityLayer)
  const services =
    hooks.codex === undefined
      ? Layer.merge(RexObservationLive, RexDeliveryLive).pipe(Layer.provideMerge(terminals))
      : Layer.merge(ObserversLive, DeliveriesLive).pipe(
          Layer.provide(DaemonThreadsLive),
          Layer.provideMerge(Layer.mergeAll(terminals, Layer.succeed(CodexDaemon, hooks.codex), noAppServer))
        )
  // The adapters live as long as the test scope, like the running controller.
  const service = Effect.flatMap(Layer.build(services), (context) => Effect.provide(makeService, context))
  return { layer: services, service, requests, watchers, statuses, captures, failures }
}

function capture(captures: ReadonlyMap<string, string>, key: string): string {
  return captures.get(key) ?? "❯\n────"
}
