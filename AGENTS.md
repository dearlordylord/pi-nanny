# Contributor instructions

Read [README.md](README.md) for product scope and [CHECKS.md](CHECKS.md) for verification.

- Keep behavior and restrictions in code and executable checks. Do not duplicate fields, state transitions, or call order in prose.
- Use Effect services at I/O boundaries. Do not weaken checks or add exemptions to obtain a green result.
- Do not add durable queues, agent launching, service management, or authorization hierarchies without a new requirement.
- Never message existing user agents, type enrollment challenges into prompts, or mutate shared installed dependencies. Real TUI qualification requires explicit opt-in and disposable, task-owned panes.
- Record a design decision only when its reason is not apparent from the code. See [existing decisions](docs/decisions.md).
