# Contributor instructions

The accepted product is one general nanny package with one explicit Mac controller. Sources are Pi, local/direct Codex TUI, and Claude; receivers are Codex and Claude through explicit Rex addresses. Shared Codex daemon hooks cannot prove client association and remain unsupported.

- Keep controller state in memory. Restart drops registrations, bindings and pending work. Do not add durable queues, replay, service management, agent launching or permissions hierarchies.
- Register independently verified native PID/start/executable/TTY or full Docker container + inner PID/start/executable/fd0 TTY and separately verified Rex outer owner. Inherited REX_BLOCK and transcript IDs are candidates, never identity proof.
- Docker enrollment uses an output-only fresh OSC challenge on the verified inner terminal and exact selected pane. Never type identity challenges into composers. Always clear only the attestation child.
- Hook clients acknowledge candidate storage before returning. Stop is not settlement. Pi agent_settled is authoritative; Codex/Claude require fresh owner/app-filtered root terminal status. Every input/start/working invalidates previous candidates regardless of logical ID equality. Error and interruption remain distinct from successful completion.
- Keep one optional target per source and one writer per target pane. Guard activity, registration and binding generations across asynchronous work and before paste/Enter. Ambiguous input is Unknown and never retried.
- Keep SDK imports in the Pi adapter and probes. Use Effect services/layers at I/O boundaries, strict schema-derived boundary types, typed errors and scoped resources. Ordinary tests use Rex and Identity test layers; the test runner rejects attempts to execute rex, ps, docker or lsof.
- Read CHECKS.md and the current implementation sketch. Real TUI qualification is explicit, isolated and opt-in. Do not message existing user agents or mutate shared installed dependencies.
