# Add support for another coding agent

1. Establish how the agent proves that automatic work has stopped and it awaits input. Silence, tool completion, and process exit are insufficient.
2. Extend [the agent kinds](../src/model.ts) and the [identity](../src/identity.ts), [enrollment](../src/enrollment.ts), [observation](../src/observation.ts) and [delivery](../src/delivery.ts) adapters. Observation alone is a valid integration. Use the agent's actual process and lifecycle contract.
3. For receiver support, qualify its empty terminal prompt in [receiver.ts](../src/receiver.ts). Include drafts and unsupported layouts in the refusal tests.
4. Add offline cases for resumed work, stale events, process replacement, and interrupted delivery. Use the existing [controller](../test/controller.test.ts) and [service](../test/service.test.ts) tests as the behavioral reference.
5. Run [verification](../CHECKS.md). Qualify the real runtime in disposable, task-owned Rex panes before updating the README's supported-agent table.

There is no installable agent-plugin API. Supporting another terminal or an independent remote Rex server also requires transport qualification.
