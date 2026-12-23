# Verification, December 23, 2026

Machine: macOS ARM64, Rex 1.0.1, Codex CLI 0.179.0, Docker, Bun 1.3.14. Every probe uses scripted agents and disposable resources. No model was called, except that `probe:thread` runs the real Codex App Server against a local model fixture.

| Command | Result | Establishes |
| --- | --- | --- |
| `pnpm check` | Passed, 149 tests | Types, lint, restrictions, complexity, cycles, duplication, behavior |
| `pnpm build`, `pnpm package`, `pnpm package:verify` | Passed | Node build; macOS ARM64 and Linux ARM64 executables with verified digests |
| `pnpm probe:lifecycle` | Passed | Pi 0.85.1 extension events |
| `pnpm probe:docker` | 16 of 16 in 3 of 4 runs | One command from a host reviewer to a direct Codex pane in Docker, review, continuation, drafts, moved panes, controller restart, completion, npm Claude Code, repeated `SessionStart` before a stop, after it and after detach |
| `pnpm probe:native` | 6 of 6 | Host pairs in both directions, restart, closed pane |
| `pnpm probe:linux` | 6 of 6 | The native pair on Debian with the official Rex Linux server |
| `pnpm probe:process` | 8 of 8 | Hook and controller identify the same real process under long, spaced and non-ASCII paths, with `COLUMNS=80` and different locales and time zones, on macOS and Linux |
| `pnpm probe:thread` | 9 of 9 | Passive observation of a real App Server: two owners, failure, approval, restart, refused continuation |

In the Docker probe the worker received 5 turns for 1 assignment and 4 accepted continuations, and the reviewer received 5 notices. The unrelated conversation received nothing. No continuation was sent after detach.

One Docker run timed out waiting for the second notice. The cause is not established. The controller had confirmed that stop, and the probe was submitting a new reviewer turn at the same moment. 36 native repetitions around that step lost no notice; one arrived about 9 seconds late. The machine ran at a load average of 30 to 58 during these runs.

## Repeated registration

[reregistration.test.ts](../../test/reregistration.test.ts) covers both roles in Docker: the same process, pane and conversation keep the pair and a waiting stop, with one notice; a replacement process, pane or conversation, or an explicit detach, does not. Six tests fail when registration replaces the record instead of keeping it.

## Service independence

[service-independence.test.ts](../../test/service-independence.test.ts) runs the controller with substitutes for both services, Rex delivery with a substitute observer, and Rex observation with a substitute delivery. [thread-observation.test.ts](../../test/thread-observation.test.ts) shows that an observed worker cannot receive input.

## Not established

- Real Codex and Claude Code TUIs through the setup command. The scripted agents reproduce their status reports and prompts, not their full interfaces, hook trust prompts or model behavior.
- Fresh agents following the guide or the skill. The [policy cases](../evals/reviewer-policy.json) need model-backed reviewers.
- The managed Codex daemon's update and restart cycle, and user-input waits against a real App Server.
- Continuation of a Pi worker.
- A Docker worker on a Linux controller host, and any x86-64 machine.
- The cause of the reported missing registration with Claude Code 2.1.322, and the event that triggers a repeated registration.
- A notice when the worker process exits in the middle of a turn.
- A conversation change before the first `SessionStart` of a worker that was enrolled without a conversation ID.
