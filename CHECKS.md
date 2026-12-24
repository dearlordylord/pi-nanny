# Verification

Run the focused check for your change, then:

```sh
pnpm check
pnpm build
pnpm probe:lifecycle
```

For changes to shared-daemon workers, also run the qualification against the installed Codex. It starts its own daemon and a local model, and records [a receipt](research/evidence/codex-daemon-native.json). With `--container` it runs the daemon and the worker in that running container, which needs Codex, Node.js, `pgrep`, `tar`, and a route to the Mac through `host.docker.internal`:

```sh
pnpm probe:daemon
pnpm probe:daemon --container NAME
```

The supervisor's pane is simulated there.

Prefer unit tests. Every I/O boundary is an Effect service, so timing, races and failures can be tested with substitutes. `virtualTest` runs on a virtual clock and suits a test in which every service is a substitute. `effectTest` keeps the real clock for sockets, files and processes. [The race test](test/handoff-race.test.ts) runs the handoff with seeded random delays.

[package.json](package.json) owns the check commands. [The workflow](.github/workflows/check.yml) owns CI configuration. Do not bypass a failing restriction.

The end-to-end probes are slow. Run the ones a change to setup, delivery or packaging can affect, once, after `pnpm package`:

```sh
pnpm probe:docker
pnpm probe:native
pnpm probe:thread
pnpm probe:linux
pnpm probe:process
```

They use a private Rex server, scripted agents, disposable containers and an isolated Codex App Server with a local model fixture. `probe:linux` downloads Rex into its container. `probe:process` runs real executables under long, spaced and non-ASCII paths on macOS and in a Linux container. Each probe removes what it created, also after a failure. Set `NANNY_PROBE_KEEP=1` to retain it for diagnosis. Run the probes one or two at a time: they have deadlines, and a loaded machine misses them.

Each lab probe prints the duration of every check and a summary of where the time went, and writes the spans to `trace.jsonl` in its directory, which `NANNY_PROBE_KEEP=1` keeps. A probe that fails also prints the controller's state. [`NANNY_TRACE`](docs/setup.md#controller) writes the same spans for any `nanny` process.

Two complementary checks cover real agents. The Docker workflow (registration, terminal input, stops and continuation) is qualified with the real Codex CLI and a local model fixture. A reviewer's own decisions are qualified with signed-in models on the host. A model call from inside a disposable container is outside required acceptance, because the container has no sign-in of its own. Never copy credentials into it. The combined case is untested, which says nothing against Docker workers that are signed in.

These probes run a real agent and are started by hand. Never type into an agent window before its empty prompt is recognized: a dialog can have an update or a permission selected.

- `node research/probes/real-codex.mjs [VERSION]` drives a release of the real Codex TUI in a container against a local model fixture. It needs no account.
- `node research/probes/real-codex-host.mjs` does the same with a private copy of the Codex that is installed on this machine, as worker and as reviewer. Run it when that Codex has changed.
- `node --import tsx research/probes/real-agents.mjs CASE NEW_DIRECTORY` runs a [live case](research/evals/live-cases.json) with signed-in agents. It uses model quota and needs explicit opt-in. The directory must be new, below a folder that Claude Code trusts, and it is kept as evidence. Set `NANNY_LIVE_CODEX` to the qualified Codex executable.

Ordinary tests and the lifecycle probe are offline. No check here establishes real terminal acceptance or physical Escape-key behavior. Live qualification requires explicit opt-in and disposable panes, never existing user agents.

Use [the runtime receipts](research/evidence/end-to-end.json) to identify previously qualified agent versions. Run `pnpm probe:cost` only for an explicitly selected, read-only Rex target.

For a check expected to exceed one minute, record its purpose, deadline, and cheapest sufficient alternative first. Report only verification actually performed.
