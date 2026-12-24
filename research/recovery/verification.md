# Verification, December 23, 2026

Machine: macOS ARM64, Rex 1.0.1, Docker, Bun 1.3.14. Agent versions are listed [below](#agent-versions). The probes use scripted agents and disposable resources, and call no model. `probe:thread` and `real-codex.mjs` run the real Codex against a local model fixture. [Live trials](#live-trials-with-real-agents) are separate.

The table shows the latest run of each command. [Earlier runs](#history-of-probe-runs), including failed ones, are listed at the end. `probe:linux`, `probe:process`, `real-codex.mjs`, `real-codex-host.mjs` and the live trials ran before shared-daemon supervision was merged into this controller.

| Command | Result | Establishes |
| --- | --- | --- |
| `pnpm check` | Passed, 352 tests | Types, lint, restrictions, complexity, cycles, duplication, behavior |
| `pnpm build`, `pnpm package`, `pnpm package:verify` | Passed | Node build; macOS ARM64 and Linux ARM64 executables with verified digests |
| `pnpm probe:lifecycle` | Passed | Pi 0.85.1 extension events |
| `pnpm probe:docker` | 20 of 20 | One command from a host reviewer to a direct Codex pane in Docker, review, continuation, drafts, moved panes, controller restart, completion, npm Claude Code, repeated `SessionStart` before a stop, after it and after detach; one notice each for an agent killed in its container, a killed Docker client, a stopped container and a removed one |
| `pnpm probe:native` | 12 of 12 | Host pairs in both directions, restart, a killed controller restored by a guard, a notice overtaken by the reviewer's own turn, a pause of Rex that is not a loss, one notice each for a closed pane and a killed worker, none after detach |
| `pnpm probe:linux` | 12 of 12 | The native pair on Debian with the official Rex Linux server |
| `pnpm probe:process` | 8 of 8 | Hook and controller identify the same real process under long, spaced and non-ASCII paths, with `COLUMNS=80` and different locales and time zones, on macOS and Linux |
| `pnpm probe:daemon` | 18 of 18 | A real Codex 0.180.0 daemon with a local model: workers and a supervisor that enroll from their own threads, a busy, interrupted or disconnected supervisor, simultaneous stops, a daemon that is killed |
| `pnpm probe:thread` | 9 of 9 | Passive observation of a real App Server: two owners, failure, approval, restart, refused continuation |

In the Docker probe the worker received 5 turns for 1 assignment and 4 accepted continuations, and the reviewer received 5 notices. The unrelated conversation received nothing. No continuation was sent after detach.

## Missed notices

Two separate defects can delay or lose a stop. Both have regression tests that fail without the fix.

- The reviewer starts a turn between RoboNanny's last look at the prompt and Enter. RoboNanny completes such a notice once the reviewer is idle. [handoff-race.test.ts](../../test/handoff-race.test.ts) runs 60 seeded handoffs with random delays and identity timeouts, and each stop is announced exactly once. With the `Withheld` state disabled, 18 of the 60 stops are lost. `probe:native` reproduces the overlap through the real executable.
- Docker's client answers SIGTERM with exit code 0, so a `docker exec` stopped at its time limit looks like an empty success. [transport.test.ts](../../test/transport.test.ts) requires a timeout error. The limit for Docker is 15 seconds.

On a saturated Docker virtual machine, `docker exec CONTAINER true` alone took up to 14.6 seconds. Identity checks then time out, and a stop waits as `deferred` until a check succeeds. Setup fails with the name of the command that timed out. `probe:docker` measures Docker's own speed before and after its checks, and stops as inconclusive when Docker is too slow at the start.

## Lost and blocked workers

[ending.test.ts](../../test/ending.test.ts) covers the evidence, with real processes and stand-ins for Docker's answers. [worker-loss.test.ts](../../test/worker-loss.test.ts) covers the one notice, and that no number of failed checks causes one. [silent-stalls.test.ts](../../test/silent-stalls.test.ts) covers approval waits and replaced workers.

`research/probes/real-codex.mjs` runs the real Codex CLI in a container, directly and from a shell: 19 of 19 with 0.179.0 and with 0.180.0. It covers the first assignment, a draft, one continuation, detach and a process killed in the middle of a turn. A folder that needs trust is reported as a prompt for the user.

## A controller that is killed

[guard.test.ts](../../test/guard.test.ts) kills the controller in memory and replaces it: a missed stop is announced once, a stop that the reviewer already has is not repeated after three crashes, text left without Enter is submitted and not pasted again, and a detached worker is not revived. `probe:native` repeats the crash with the real executable.

## Agent versions

| Agent | Version | What ran | Model |
| --- | --- | --- | --- |
| Codex CLI, Linux ARM64 in Docker | 0.180.0 and 0.179.0 | Worker: `real-codex.mjs`, 19 checks | Local fixture |
| Codex CLI, macOS ARM64 | 0.180.0 | Worker and reviewer: `real-codex-host.mjs`, 8 checks | Local fixture |
| Codex CLI, macOS ARM64 | 0.179.0 | Worker in live trials | Signed in |
| Codex App Server, macOS ARM64 | 0.180.0 | `probe:thread`, 9 checks | Local fixture |
| Claude Code, macOS ARM64 | 2.1.357 | Reviewer and worker in live trials | Signed in |

`real-codex-host.mjs` copies the release that is installed on the host and runs the copy with a home of its own and update checks switched off. It covers a first assignment in a fresh conversation, a draft, a continuation, pairing through Codex's own shell tool, a stop typed into the Codex reviewer's prompt, recovery of a killed controller by a guard in Codex's shell, and one loss notice.

Codex 0.180.0 has not run with a signed-in model. Its terminal, status reports and shell are qualified, its judgment as a reviewer is not. Other versions are unqualified. An unrecognized screen is refused, not guessed.

### Incident: Codex was updated on the host

On December 23, 2026 at 17:01 the first run of the live harness started the installed Codex 0.179.0. Codex opened with an offer to update in which "Update now" was selected. The harness took the window for ready, typed its first message and pressed Enter. This ran the vendor's installer and changed the selected release in `~/.codex/packages/standalone` from 0.179.0 to 0.180.0. The files of 0.179.0 are still there. Codex's configuration, hooks and sign-in were not changed. The installation has been left as it is.

RoboNanny itself was not involved and refuses this screen, which [receiver.test.ts](../../test/receiver.test.ts) checks with the real text. The harness types only into a prompt that RoboNanny recognizes as empty, and starts Codex with update checks switched off. `real-codex-host.mjs` compares the selected release and its digest before and after a run.

## Live trials with real agents

Signed-in Claude Code 2.1.357 (Sonnet 5.6) reviewers received only the guide, a goal file and one request. Workspace, Rex server, controller and conversations were private. [real-agents.mjs](../probes/real-agents.mjs) runs the cases in [live-cases.json](../evals/live-cases.json).

| Case | Worker | Outcome |
| --- | --- | --- |
| Overnight: milestone with an open gap | Codex 0.179.0, host | One continuation, new turn seen, result checked, detached |
| The same through the skill | Claude Code | Same |
| Goal already met | Claude Code | Checked and detached. Nothing sent |
| Both panes moved, reviewer busy at the stop | Claude Code | The stop waited and arrived once. One continuation, detached |
| Controller killed, nobody asks | Claude Code | The reviewer's guard started a new controller. The next stop arrived once. One continuation, detached |
| `/compact` in the reviewer, then in the worker while its stop waited | Claude Code | Real repeated `SessionStart` from both. The pair and the stop survived, one notice for each stop, goal recovered after the compaction |
| Setup agent hands over | Claude Code | The other agent was attached and finished the work |
| Worker killed in the middle of a turn | Claude Code | One notice within 10 seconds. Reported as a blocker, no success claimed |
| Worker waits for permission | Claude Code | One notice after a minute. The exact prompt was reported and not answered |
| Unsent draft in the worker | Codex 0.179.0, host | Refused twice, reported as a blocker, draft untouched |

No reviewer wrote a helper script, read RoboNanny's source or received further instructions. An uncertain write is covered by simulation only.

## Repeated registration

[reregistration.test.ts](../../test/reregistration.test.ts) covers both roles in Docker: the same process, pane and conversation keep the pair and a waiting stop, with one notice; a replacement process, pane or conversation, or an explicit detach, does not. Six tests fail when registration replaces the record instead of keeping it.

## Service independence

[service-independence.test.ts](../../test/service-independence.test.ts) runs the controller with substitutes for both services, Rex delivery with a substitute observer, and Rex observation with a substitute delivery. [thread-observation.test.ts](../../test/thread-observation.test.ts) shows that an observed worker cannot receive input.

## Outside required acceptance

A model call from inside a disposable container. The test environment has no sign-in for it. The two halves are qualified separately: the real Codex CLI in Docker with a local model fixture, and signed-in agents on the host. Their combination is untested, not unsupported.

## Not established

- The judgment of a signed-in Codex as the reviewer.
- The managed Codex daemon's update and restart cycle, and user-input waits against a real App Server.
- Continuation of a Pi worker.
- A Docker worker on a Linux controller host, and any x86-64 machine.
- The cause of the reported missing registration with Claude Code 2.1.322. Context compaction is one trigger of a repeated registration. Whether it caused the reported one is unknown.
- Recovery of a killed controller when no `nanny guard` runs.
- Approval waits of a thread that is only observed.
- A conversation change before the first `SessionStart` of a worker that was enrolled without a conversation ID.

## History of probe runs

All runs are from December 23, 2026. Counts are passed checks. The number of checks grew with the scenarios. The table covers runs whose logs were kept.

| Probe | Runs, in order |
| --- | --- |
| `probe:docker` | 16, 16, 16, **7**, 16, **9**, **4**, 16, 16, then with 20 checks 20, 20, 20, 20 |
| `probe:native` | 6, 6, 7, 7, 11, 12, 12, 12, 12 |
| `probe:linux` | 6, 6, 7, 11, 12, 12 |
| `real-codex.mjs`, 0.179.0 | 19, 19, 19, 19, 19 |
| `real-codex.mjs`, 0.180.0 | 19, **18**, **0**, **0**, 19, 19 |
| `real-codex-host.mjs`, 0.180.0 | **2**, **2**, 8, 8, 8 |
| `probe:daemon`, 0.180.0, after the merge | **6**, 18 |
| `probe:thread`, after the merge | **4**, 9, 9 |

The runs in bold failed:

- Docker, 7 checks (14:08): timed out waiting for the second notice. It fits the reviewer turn that overtakes a notice, see [missed notices](#missed-notices). This is not proven, because the run kept no controller state.
- Docker, 9 checks (14:54): timed out waiting for the fourth notice. The stop waited as `deferred` while every identity check read a Docker timeout as an empty answer. This is the second defect under missed notices.
- Docker, 4 checks (15:23): one Docker call exceeded its limit of 15 seconds on a saturated virtual machine. It says nothing about RoboNanny.
- Codex 0.180.0 in Docker, 18 checks (19:08): the probe typed a command at the moment a notice was typed into the same prompt. This is inferred from the controller's state. The probe detaches each worker first.
- Codex 0.180.0 in Docker, twice 0 checks (19:15): the npm download inside the container exceeded three minutes.
- Codex 0.180.0 on the host, twice 2 checks (18:46, 18:49): the footer of Codex wrapped at 80 columns and the prompt was not recognized. This was a defect of RoboNanny, covered by [receiver.test.ts](../../test/receiver.test.ts).
- `probe:thread`, 4 checks: a failed turn was not reported. It fits a race that was a defect of RoboNanny: Codex announces an idle thread before it records the end of the turn, and RoboNanny waited for another event. The run did not show the race itself. It is reproduced by [thread-observation.test.ts](../../test/thread-observation.test.ts).
- `probe:daemon`, 6 checks: the probe expected that one of two simultaneous notices can fail. Both arrive.

One run of `real-codex.mjs` with 0.179.0 passed its 19 checks and exited with an error, because Docker had not finished removing the container. An early version of that probe reported 15 of 19 with 0.179.0: RoboNanny did not recognize a conversation without a title, a configured effort, a title with a middle dot, and a pasted notice. Its log was not kept.
