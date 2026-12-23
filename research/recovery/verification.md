# Verification, December 23, 2026

Machine: macOS ARM64, Rex 1.0.1, Codex CLI 0.179.0, Docker, Bun 1.3.14. Every probe uses scripted agents and disposable resources. No model was called, except that `probe:thread` runs the real Codex App Server against a local model fixture.

| Command | Result | Establishes |
| --- | --- | --- |
| `pnpm check` | Passed, 160 tests | Types, lint, restrictions, complexity, cycles, duplication, behavior |
| `pnpm build`, `pnpm package`, `pnpm package:verify` | Passed | Node build; macOS ARM64 and Linux ARM64 executables with verified digests |
| `pnpm probe:lifecycle` | Passed | Pi 0.85.1 extension events |
| `pnpm probe:docker` | 16 of 16 in 2 of 3 runs; the third met a Docker virtual machine too slow for its 15-second limit | One command from a host reviewer to a direct Codex pane in Docker, review, continuation, drafts, moved panes, controller restart, completion, npm Claude Code, repeated `SessionStart` before a stop, after it and after detach |
| `pnpm probe:native` | 7 of 7 | Host pairs in both directions, restart, a notice overtaken by the reviewer's own turn, closed pane |
| `pnpm probe:linux` | 7 of 7 | The native pair on Debian with the official Rex Linux server |
| `pnpm probe:process` | 8 of 8 | Hook and controller identify the same real process under long, spaced and non-ASCII paths, with `COLUMNS=80` and different locales and time zones, on macOS and Linux |
| `pnpm probe:thread` | 9 of 9 | Passive observation of a real App Server: two owners, failure, approval, restart, refused continuation |

In the Docker probe the worker received 5 turns for 1 assignment and 4 accepted continuations, and the reviewer received 5 notices. The unrelated conversation received nothing. No continuation was sent after detach.

## Missed notices

Two separate defects can delay or lose a stop. Both have regression tests that fail without the fix.

- The reviewer starts a turn between RoboNanny's last look at the prompt and Enter. RoboNanny completes such a notice once the reviewer is idle. [handoff-race.test.ts](../../test/handoff-race.test.ts) runs 60 seeded handoffs with random delays and identity timeouts, and each stop is announced exactly once. With the `Withheld` state disabled, 18 of the 60 stops are lost. `probe:native` reproduces the overlap through the real executable.
- Docker's client answers SIGTERM with exit code 0, so a `docker exec` stopped at its time limit looks like an empty success. [transport.test.ts](../../test/transport.test.ts) requires a timeout error. The limit for Docker is 15 seconds.

On a saturated Docker virtual machine, `docker exec CONTAINER true` alone took up to 14.6 seconds. Identity checks then time out, and a stop waits as `deferred` until a check succeeds. Setup fails with the name of the command that timed out. `probe:docker` measures Docker's own speed before and after its checks, and stops as inconclusive when Docker is too slow at the start.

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
