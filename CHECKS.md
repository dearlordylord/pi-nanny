# Verification

Run the focused check for your change, then:

```sh
pnpm check
pnpm build
pnpm probe:lifecycle
```

[package.json](package.json) owns the check commands. [The workflow](.github/workflows/check.yml) owns CI configuration. Do not bypass a failing restriction.

Ordinary tests and the lifecycle probe are offline. They do not establish real terminal acceptance or physical Escape-key behavior. Live qualification requires explicit opt-in and disposable panes, never existing user agents.

Use [the runtime receipts](research/evidence/end-to-end.json) to identify previously qualified agent versions. Run `pnpm probe:cost` only for an explicitly selected, read-only Rex target.

For a check expected to exceed one minute, record its purpose, deadline, and cheapest sufficient alternative first. Report only verification actually performed.
