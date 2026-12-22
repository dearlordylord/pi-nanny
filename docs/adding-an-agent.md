# Add support for another coding agent

RoboNanny supports Pi, local/direct Codex CLI, and Claude Code. Agent kinds are an explicit schema union. Adding a name to that union does not provide runtime support.

A new source needs process identification and a reliable event that proves it has stopped automatic work and waits for input. A new receiver also needs a way to recognize an idle, empty terminal prompt before RoboNanny submits a notification.

## Source integration

| File | Responsibility |
| --- | --- |
| [model.ts](../src/model.ts) | Add the agent kind to `AgentKind`. |
| [identity.ts](../src/identity.ts) | Verify the agent executable, process incarnation, terminal, and pane ownership. Cover native and Docker forms that the adapter supports. |
| [enrollment.ts](../src/enrollment.ts) | Register the actual runtime process and normalize its hook payloads. Pi uses [extension.ts](../src/extension.ts) for SDK lifecycle events. |
| [runtime.ts](../src/runtime.ts) | Match Rex status to the registered owner and app, and normalize relevant terminal events. |
| [service.ts](../src/service.ts) | Confirm waiting from fresh runtime evidence and invalidate a pending stop when work resumes. |

Pi's `agent_settled` event enters the controller directly. Codex and Claude store stop candidates and require newer, owner-filtered Rex status. Use a lifecycle event with equivalent meaning for another agent. A tool completion, silent terminal, or process exit does not by itself prove that a live agent waits for input.

## Receiver integration

Extend `Kind` and prompt recognition in [receiver.ts](../src/receiver.ts). Add readiness checks in [runtime.ts](../src/runtime.ts) that verify the correct agent is idle and its prompt is empty. Reject unsupported UI layouts and drafts.

Keep terminal I/O in the Effect [Rex service](../src/rex.ts) and process checks in the [Identity service](../src/identity.ts). The existing controller owns one receiver per source, stale-binding checks, and serialized writes to a receiver pane. The adapter must preserve those rules.

## Verification

Use injected Rex and Identity layers for ordinary tests. Cover resumed work, duplicate and stale events, process replacement, busy receivers, drafts, and failures between paste and Enter. Source-only support does not require a receiver adapter.

Qualify each supported runtime and terminal layout separately in disposable, task-owned Rex panes. Real terminal tests are opt-in and must preserve user sessions. Run [the repository checks](../CHECKS.md) before changing the supported-agent table.

RoboNanny has no installable agent-plugin API or runtime discovery registry. The Rex boundary can be replaced in tests, but the production transport is Rex. Supporting another terminal or an independent remote Rex server requires transport and identity work as well as an agent adapter.
