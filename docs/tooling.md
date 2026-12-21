# Quality tooling provenance

Purpose: record which checks were reused and what they establish.
Audience: contributors and build maintainers.
Status: research tooling baseline.
Authority: implementation evidence and workflow guidance, not a product runtime decision.
Expected use: maintain the checks when adding actual product code.
Lifecycle: review on tool upgrades, source-baseline changes or first production implementation.

Checks were adapted from [Huly MCP](https://github.com/dearlordylord/huly-mcp) and a private development baseline. Private checkout paths and revisions are omitted.

| Check | Reuse | Current scope |
| --- | --- | --- |
| Strict TypeScript, exact optionals, unchecked index access, unused checks | Huly MCP and Hapsland | Research TypeScript probes. |
| Effect diagnostics, strict, warnings and errors blocking | Huly MCP | Same pinned Effect 4.0.0 and @effect/tsgo 0.36.4 baseline. |
| Oxlint, type-aware checks, no floating promises, no unchecked assertions | Huly MCP | Research code and tooling. |
| Custom assertion, clock, schema, mock, destructuring and property-test-placement rules | Huly MCP project plugin copied into scripts | Rule namespace remains `hulymcp` for traceability; no runtime Huly dependency. |
| Formatting | Both projects | dprint with OXC 0.32.0 plugin. |
| Cyclomatic complexity <= 8 | Huly MCP | Research probes; borrowed linter implementation itself is excluded. |
| Dependency cycle detection | Huly MCP | Research TypeScript imports. |
| Duplicate-code threshold 2% | Huly MCP | Research TypeScript. |
| Model typecheck and simulation | Huly MCP precedent, Quint skill workflow | Proposal model; simulations have bounded, non-proof claims. |
| Focused checks, process-boundary evidence, finite deadlines | Hapsland CHECKS.md | Do not replace terminal acceptance tests with mocks or typechecks. |

The borrowed plugin is formatted locally. Its negative-index literals are exempted from magic-number warnings only in that plugin file; authored product/research TypeScript keeps the rule. The plugin's Huly-domain schema message is unused because this phase defines no product schema. Rename/adapt it when introducing the actual domain schema owner.

No Huly SDK parity, MCP catalog, account certification, native bridge, release signing, or Hapsland review-engine checks were copied. They validate different products. Vitest, property-test coverage, CRAP, mutation and package-install conformance remain future checks until their required behavior and artifact exist. A green research check is not an empty claim of product coverage.

Tools are exact-version dev dependencies. Registry queries showed newer versions exist; this work deliberately retains the user's local baseline. The pi fixture dependency is pinned to the installed runtime for reproducibility. `--ignore-scripts` was used for installation. No prepare hook modifies the user's existing repositories.
