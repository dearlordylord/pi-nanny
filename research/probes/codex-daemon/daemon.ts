import { Effect } from "effect"
import { connect, createServer } from "node:net"
import type { Socket } from "node:net"
import { Duplex, Readable, Writable } from "node:stream"
import { eventually } from "./check.js"
import { gone, listen, mac, pids, run, start, write } from "./host.js"
import type { Host } from "./host.js"

const config = (host: Host, fixturePort: number) => `
model = "fixture"
model_provider = "fixture"
[model_providers.fixture]
name = "fixture"
base_url = "http://${host.loopback}:${fixturePort}/v1"
wire_api = "responses"
requires_openai_auth = false
request_max_retries = 0
stream_max_retries = 0
[features]
plugins = false
apps = false
default_mode_request_user_input = true
`

const end = Effect.fn("end")(function* (host: Host, pattern: string, signal: "KILL" | "TERM") {
  const found = yield* pids(host, pattern)
  if (found.length > 0) yield* run(host, "sh", "-c", 'kill -s "$0" "$@" || true', signal, ...found)
  yield* gone(host, pattern)
})

/** Codex binds the socket in a directory all daemons share and leaves only a link at the path it was given. */
const removeSocket = (host: Host, path: string) =>
  run(host, "sh", "-c", 'bound=$(readlink "$0") && rm -f "$bound" "$bound.lock" "$0" || true', path)

/** The controller observes through a path of its own, so it can be cut off while the owner stays connected. */
const nativeLink = Effect.fn("nativeLink")(function* (daemon: string, path: string) {
  const clients = new Set<Socket>()
  let traffic = ""
  const relay = createServer((client) => {
    const upstream = connect(daemon)
    clients.add(client)
    client.once("close", () => {
      clients.delete(client)
      upstream.destroy()
    })
    upstream.once("close", () => client.destroy())
    client.on("error", () => client.destroy())
    upstream.on("error", () => upstream.destroy())
    upstream.on("data", (chunk) => (traffic += chunk.toString("utf8")))
    client.pipe(upstream).pipe(client)
  })
  yield* listen(relay, { path })
  return {
    sever: Effect.sync(() => {
      relay.close()
      for (const client of clients) client.destroy()
    }),
    restore: Effect.callback<void>((resume) => {
      relay.listen(path, () => resume(Effect.void))
    }),
    observed: Effect.sync(() => clients.size > 0),
    released: eventually(
      "end of the observer's connections",
      Effect.sync(() => (clients.size === 0 ? true : undefined))
    ),
    /** Everything the daemon sent to the observer. Nothing sits between the two in a container. */
    traffic: Effect.sync((): string | undefined => traffic)
  }
})

const containerLink = Effect.fn("containerLink")(function* (host: Host, daemon: string, path: string) {
  const restore = run(host, "ln", "-s", daemon, path).pipe(Effect.asVoid)
  const proxy = `proxy --sock ${path}`
  yield* restore
  return {
    sever: run(host, "rm", path).pipe(Effect.andThen(end(host, proxy, "TERM"))),
    restore,
    observed: pids(host, proxy).pipe(Effect.map((found) => found.length > 0)),
    released: gone(mac, proxy).pipe(Effect.andThen(gone(host, proxy))),
    traffic: Effect.succeed<string | undefined>(undefined)
  }
})

export const makeDaemon = Effect.fn("makeDaemon")(function* (
  host: Host,
  fixturePort: number,
  env: Readonly<Record<string, string>>
) {
  const socket = `${host.root}/daemon`
  const observedSocket = `${host.root}/observed`
  const home = `${host.root}/home`
  const outside = `http://${host.loopback}:${fixturePort}`
  const variables = Object.entries({
    PATH: host.path,
    HOME: home,
    CODEX_HOME: home,
    HTTPS_PROXY: outside,
    HTTP_PROXY: outside,
    NO_PROXY: host.loopback,
    ...env
  }).map(([name, value]) => `${name}=${value}`)
  yield* run(host, "mkdir", home, `${host.root}/work`)
  yield* write(host, `${home}/config.toml`, config(host, fixturePort))
  const launch = Effect.gen(function* () {
    yield* start(host, "env", "-i", ...variables, "codex", "app-server", "--listen", `unix://${socket}`)
    yield* eventually(
      "daemon socket",
      run(host, "test", "-S", socket).pipe(
        Effect.as(true),
        Effect.catch(() => Effect.undefined)
      )
    )
  })
  const crash = end(host, `unix://${socket}`, "KILL").pipe(Effect.andThen(removeSocket(host, socket)), Effect.asVoid)
  yield* Effect.addFinalizer(() => crash.pipe(Effect.orDie))
  yield* launch
  const open = (path: string) =>
    host.containerId === undefined
      ? Effect.sync((): Duplex => connect(path))
      : start(host, "env", `CODEX_HOME=${home}`, "codex", "app-server", "proxy", "--sock", path).pipe(
          Effect.map((child) =>
            Duplex.fromWeb({ readable: Readable.toWeb(child.stdout), writable: Writable.toWeb(child.stdin) })
          )
        )
  return {
    socket,
    open,
    crash,
    launch,
    link: yield* host.containerId === undefined
      ? nativeLink(socket, observedSocket)
      : containerLink(host, socket, observedSocket),
    endpoint: {
      socketPath: observedSocket,
      ...(host.containerId === undefined ? {} : { containerId: host.containerId })
    }
  }
})
