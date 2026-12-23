# Verification

Run the focused check for your change, then:

```sh
pnpm check
pnpm build
pnpm probe:lifecycle
```

[package.json](package.json) owns the check commands. [The workflow](.github/workflows/check.yml) owns CI configuration. Do not bypass a failing restriction.

Changes to setup, delivery or packaging also need the end-to-end probes, after `pnpm package`:

```sh
pnpm probe:docker
pnpm probe:native
pnpm probe:thread
pnpm probe:linux
pnpm probe:process
```

They use a private Rex server, scripted agents, disposable containers and an isolated Codex App Server with a local model fixture. `probe:linux` downloads Rex into its container. `probe:process` runs real executables under long, spaced and non-ASCII paths on macOS and in a Linux container. Each probe leaves its temporary directory in place and prints the path. Run the probes one or two at a time: they have deadlines, and a loaded machine misses them.

Ordinary tests and the lifecycle probe are offline. No check here establishes real terminal acceptance or physical Escape-key behavior. Live qualification requires explicit opt-in and disposable panes, never existing user agents.

Use [the runtime receipts](research/evidence/end-to-end.json) to identify previously qualified agent versions. Run `pnpm probe:cost` only for an explicitly selected, read-only Rex target.

For a check expected to exceed one minute, record its purpose, deadline, and cheapest sufficient alternative first. Report only verification actually performed.
