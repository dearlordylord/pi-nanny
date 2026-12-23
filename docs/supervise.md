# Supervise an existing agent

Ask an agent that is already running on the controller host:

> Read docs/supervise.md in the RoboNanny checkout. Supervise the existing Codex conversation in the "recorded page" pane toward goal.md. Start it if it is waiting for its first assignment. Leave the method to the worker.

The rest of this guide is for that agent, the reviewer.

## Requirements

- Reviewer: Claude Code or direct Codex, running in a Rex pane on the machine that runs the controller. macOS is qualified. Linux ARM64 is qualified for native workers only.
- Worker: Codex running directly (`codex --no-daemon`) or Claude Code in a pane of the same Rex server, or direct Codex inside a Docker container whose pane runs the `docker` client. A containerized Claude Code or Pi worker registers through [hooks](setup.md).
- `nanny` on the reviewer's `PATH`. See [installation](setup.md#build-and-install).

## Set up

1. Save the user's goal to a file, in the user's words. Do not add criteria.
2. Run `nanny doctor`. It never starts anything. A refused connection means that no controller is running, which the next step handles.
3. Run:

   ```sh
   nanny supervise --worker "recorded page" --goal goal.md --start
   ```

`--worker` matches part of a pane's label or title, or an exact block ID. `nanny targets` lists the panes, and `nanny COMMAND --help` explains a command. Omit `--start` unless the user asked you to start idle work.

If several panes or conversations match, the command lists them and sends nothing. Choose the one the user described, or show the user the choices. Pass a container conversation with `--conversation`.

If it reports that the container has no compatible nanny, run the installation command it prints from the RoboNanny checkout. Adding software to the user's container needs the user's consent.

Report what the command returned, not more:

| Field | Meaning |
| --- | --- |
| `attached` | The worker's stops will reach you |
| `phase: working` | The worker is busy. Its next stop will reach you |
| `phase: review-required` | The worker is stopped. Review it now |
| `phase: awaiting-activity` | Input was sent and no turn has been seen yet |
| `phase: blocked` | The worker waits for something else, named in `message` |
| `assignment: handed-off` | The goal was typed into the worker once. It does not prove that a turn started |

An approval, trust or login prompt in either pane belongs to the user. Name the pane and the prompt, and wait.

## Review a stop

A message such as `[nanny WORKER] Source stopped` starts your review. It says nothing about success. If the worker finished while you were busy, the message arrives after your turn; `nanny status WORKER` shows such a stop as `deferred`.

A worker process that exits in the middle of a turn sends no message. If a worker stays silent longer than its task explains, repeat the `nanny supervise` command.

1. Read the goal file and `nanny capture WORKER`, which prints the worker's current screen. Inspect the files or results that the goal depends on.
2. If the goal is met, tell the user why, run `nanny detach WORKER`, and send nothing to the worker.
3. If it is not met, run `nanny review WORKER` and send the gap once:

   ```sh
   echo "The goal remains unmet: behavior.json predates the current code." | nanny continue WORKER REVIEW
   ```

State the gap between the goal and the evidence. The worker chooses how to close it. Do not prescribe files, sample counts, code freezes, experiment order or delegation unless the goal does.

Ask the user when the goal itself needs to change, or when consecutive reviews show the same gap.

## When input is refused or uncertain

- A refusal sends nothing. A draft in the worker's prompt belongs to a person, so leave it. Try again after it is gone, with the same review if the worker has not run since.
- `HandedOff` means the text and Enter reached the terminal.
- `Unknown` means that part of the input may have arrived. Never send it again, and do not press Enter for it. Look at the pane and wait for the worker's next stop.
- `Withheld` means that a notification reached your prompt but Enter was not sent, because something else happened first. RoboNanny sends that Enter once you are idle and the prompt still holds exactly that text. After `nanny detach`, delete leftover text yourself.
- `Worker is observation-only` means there is no verified way to send input. See [below](#observe-a-daemon-backed-codex-thread).

## Recover

Repeat the same `nanny supervise` command after a controller restart, a moved pane or any doubt. It checks both agents again, reuses what is valid, reports a stop you missed as `review-required`, and does not assign the goal twice.

It stops without sending anything when the worker was detached, the goal changed, another reviewer owned the worker, the same goal was already given to an earlier agent process in that pane, or the first assignment has an unknown outcome. Look at the worker first. Then add `--rebind` to confirm. A rebind forgets the earlier assignment, so leave out `--start` unless the goal should be sent again.

To hand supervision to another agent, have that agent run the command with `--rebind` and without `--start`. You are done when its output shows `attached`.

## Observe a daemon-backed Codex thread

Codex clients that share a daemon have no verifiable terminal of their own, so `nanny supervise` refuses them. You can still observe one of their threads without joining it:

1. The worker offers its thread by running this in its own shell. Codex sets `CODEX_THREAD_ID` there.

   ```sh
   nanny observe --endpoint /path/to/codex.sock --offer
   ```

2. You attach to the thread ID contained in the reported `worker` value, after `codex-thread-`:

   ```sh
   nanny observe --endpoint /path/to/codex.sock --thread THREAD_ID
   ```

You receive each new finished turn once, with its real outcome, across App Server restarts. Turns that finish while the server is unreachable or you are busy are reported together, by the latest one. Earlier turns are not reported. Approval requests stay with the thread's own client and appear as `phase: blocked`.

Observation cannot send work, so `nanny continue` is refused. For continuations, ask the user to reopen the conversation with `codex --no-daemon resume THREAD_ID` and supervise that pane.

The endpoint must be a socket owned by the controller's user on the controller's machine. A socket inside a container is not reachable. Behavior is qualified against isolated Codex 0.179.0 App Servers, not against the managed daemon's own update and restart cycle.

## Clean up

`nanny detach WORKER` stops the notifications and is remembered. Pairings and the controller log are kept in `~/.local/state/robonanny`, or under `XDG_STATE_HOME`. They hold the goal's path and hash, not its text. The controller runs until it is stopped. [Removal](setup.md#build-and-install) of the executables is separate.
