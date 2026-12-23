# Check selection

Purpose: define sufficient, reproducible checks without adopting unrelated repository machinery.
Audience: contributors and build maintainers.
Status: active local implementation checks.
Authority: maintained workflow guidance adapted from Huly MCP and Jev/Hapsland.
Expected use: select checks for the changed artifact and report only checks actually run.
Lifecycle: review on product-boundary or dependency changes.

`pnpm check` also exercises restriction sensitivity fixtures and verifies the exact Pi SDK bridge. The AST rules reject async functions, await, throw, authored Promise APIs, Promise runners outside the bridge, throwing Schema decoders, unsafe assertions, business classes, and static alias escapes. Lint suppressions are rejected by an independent check. These checks cover source, tests, research, and scripts.

GitHub Actions runs the same checks, build, and offline lifecycle probe on Node 22.19.0 and 24.20.0. It never runs paid Hapsland audits or live Rex qualification.

`pnpm check` runs TypeScript, strict Effect diagnostics, Oxlint with warnings rejected, formatting, cyclomatic complexity, import cycles, duplication, and behavioral tests. It checks product source, tests, and research tooling. `pnpm test` runs deterministic behavioral cases through Effect Rex and Identity test layers. Its PATH sentinels reject rex/ps/docker/lsof execution, including accidental live fallbacks. It never contacts a real terminal.

`pnpm probe:lifecycle` exercises real pi 0.85.1 session and extension dispatch with a deterministic offline provider. It covers normal completion, follow-up queued at `agent_end`, automatic retry, and an aborted provider result. It loads the actual product extension with an injected common controller, issues real attach/detach commands, and asserts one product notification in each case. It makes no live model calls and does not establish terminal UI delivery or physical Escape behavior.

`pnpm probe:cost` is a read-only startup/CLI timing instrument. It does not send messages. Read its recorded workload and limits before interpreting results.

For later changes, extend deterministic transition tests, generated event histories, stale-binding cases, and real process/PTY delivery tests. Include abrupt shutdown and ambiguous handoff tests when recovery is in scope. Do not write tests that merely repeat implementation helpers.

Use focused checks first. Before a check expected to exceed one minute, record its risk, cheapest sufficient alternative, time budget, and absolute stopping point. A full coverage or CRAP analysis is opt-in once there is enough product code to make it meaningful. Do not report empty-source coverage as quality evidence.

These commands do not install or message user agents. They do not establish CI, release, or publication status. Real receiver acceptance and the authorized project-local installation are recorded separately in research/evidence/end-to-end.json.
