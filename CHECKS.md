# Verification

Run the focused check for your change, then:

```sh
pnpm check
pnpm build
pnpm probe:lifecycle
```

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

They use a private Rex server, scripted agents, disposable containers and an isolated Codex App Server with a local model fixture. `probe:linux` downloads Rex into its container. `probe:process` runs real executables under long, spaced and non-ASCII paths on macOS and in a Linux container. Each probe leaves its temporary directory in place and prints the path. Run the probes one or two at a time: they have deadlines, and a loaded machine misses them.

Each lab probe prints the duration of every check and a summary of where the time went, and keeps the spans in `trace.jsonl` in its directory. A probe that times out also prints the controller's state. [`NANNY_TRACE`](docs/setup.md#controller) writes the same spans for any `nanny` process.

Ordinary tests and the lifecycle probe are offline. No check here establishes real terminal acceptance or physical Escape-key behavior. Live qualification requires explicit opt-in and disposable panes, never existing user agents.

Use [the runtime receipts](research/evidence/end-to-end.json) to identify previously qualified agent versions. Run `pnpm probe:cost` only for an explicitly selected, read-only Rex target.

For a check expected to exceed one minute, record its purpose, deadline, and cheapest sufficient alternative first. Report only verification actually performed.
