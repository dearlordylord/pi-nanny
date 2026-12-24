# Supervise an existing agent

Ask an agent that is already running on the controller host:

> Read docs/supervise.md in the RoboNanny checkout. Supervise the existing Codex conversation in the "recorded page" pane toward goal.md. Start it if it is waiting for its first assignment. Leave the method to the worker.

The rest of this guide is for that agent, the reviewer. You judge the result. The worker does the work.

## Requirements

- Reviewer: Claude Code or direct Codex, running in a Rex pane on the machine that runs the controller. macOS is qualified. Linux ARM64 is qualified for native workers only.
- Worker: Codex running directly (`codex --no-daemon`) or Claude Code in a pane of the same Rex server, or direct Codex inside a Docker container whose pane runs the `docker` client. A containerized Claude Code or Pi worker registers through [hooks](setup.md#register-agents-through-hooks). A Codex client on a shared daemon can only be [observed](setup.md#observe-a-daemon-backed-codex-thread).
- For work without the user, both agents need permission beforehand for what they will run: the reviewer for `nanny` and the checks of the goal, the worker for its task. Otherwise the first permission prompt ends the night's work.
- `nanny` on the reviewer's `PATH`. See [installation](setup.md#build-and-install).

Run every `nanny` command from your own shell tool. RoboNanny identifies you by the process that calls it.

## Set up

1. Use the goal file the user named, unchanged. If the user stated the goal in words, save those words to a file and add no criteria. Keep the file in place until supervision ends.
2. Run:

   ```sh
   nanny supervise --worker "recorded page" --goal goal.md
   ```

   Add `--start` only if the user asked you to start idle work. It hands the goal to a worker that waits for its first assignment.

   `--worker` matches part of a pane's label or title, or an exact block ID. The command starts a controller if none is running.
3. Do what `next` in the output says. Tell the user what the output shows, not more.
4. Start the command in `guard` as a background command of your own shell, one that keeps running after your turn. In Claude Code, set `run_in_background`. If the controller stops, it starts a new one, restores the pair and has a missed stop announced. It ends by itself after `nanny detach`. If it ends earlier, [read what it printed](#recover). Skip this step if you cannot keep a background command.
5. End your turn. RoboNanny types each message into your prompt, which must be idle and empty. A running background command does not matter. Do not poll or sleep.

| Output | Meaning |
| --- | --- |
| `worker` | The ID that every later command takes as `WORKER` |
| `attached: true` | The worker's stops will reach you |
| `phase: working` | The worker is busy |
| `phase: review-required` | The worker is stopped. [Review it](#review-a-stop) in this turn. No message will follow for this stop |
| `phase: awaiting-activity` | Input was sent and no turn has been seen yet |
| `phase: blocked` | The worker waits for something else. `message` gives its reported state |
| `assignment: handed-off` | The goal was typed into the worker once. [`turn`](#after-you-continue) says whether it started |
| `assignment: uncertain` | The goal may have arrived. Do not send it again |
| `assignment: already-assigned` | An earlier setup sent the goal. It was not sent again |
| Any other `assignment` | The goal was not sent. If a review shows that the worker does not have it, send it the goal as the gap |

If the command fails, act on its error:

- Several panes or conversations match: choose the one the user described, or show the user the listed choices. `nanny targets` lists all panes. Select a container conversation with `--conversation ID`.
- The container has no compatible nanny: ask the user for consent, then run the printed command from the RoboNanny checkout.
- It asks for `--rebind`: see [Recover](#recover).
- `Worker has prior activity`: repeat without `--start`.

`[nanny WORKER] Turn ended five minutes ago, but a background command of the worker still runs` leaves a decision to you: wait if the goal depends on that command, otherwise review.

An approval, trust or login prompt in either pane belongs to the user. Report it as a [blocker](#report-a-blocker). `[nanny WORKER] The worker has waited for a minute…` reports such a prompt during a turn. Stay attached.

## Review a stop

`[nanny WORKER] Turn ended (OUTCOME)` starts your review. The outcome is often `unknown` and never proves success. Act in the same turn and assume that the user is asleep. A summary or a question such as "Should I continue?" leaves the task open.

1. Run `nanny review WORKER`. In its JSON output, `result.review` is the token for step 3 and `result.goal` names the goal file and its `state`. If the state is not `unchanged`, see [The goal file](#the-goal-file).
2. Read the goal file and `nanny capture WORKER`, which prints the worker's current screen. Inspect the files or results that the goal depends on, inside the container if the worker runs in one. The worker's own report is a claim, not evidence.
3. Take one of these actions:

   - **The goal is met**, and you have checked the evidence: run `nanny detach WORKER` and report that evidence. Send nothing to the worker.
   - **The user paused the work**: see [Pause](#pause).
   - **Work remains that the goal covers**: send the gap once, with the token in place of `REVIEW`. A milestone, a progress report or a worker asking whether to go on belongs here.

     ```sh
     echo "The goal remains unmet: behavior.json predates the current code." | nanny continue WORKER REVIEW
     ```

   - **Nothing can safely proceed without the user**: [report a blocker](#report-a-blocker).

State the gap between the goal and the evidence. The worker chooses how to close it. Do not prescribe files, sample counts, code freezes, experiment order or delegation unless the goal does. If the worker asks which method to use, tell it to choose. Do not do the work yourself.

If your last instruction changed nothing, do not send it again in other words. Report the stalled progress as a blocker.

### After you continue

`nanny continue` waits up to 10 seconds for a turn and reports `turn`:

- `started`: end your turn. The next stop will reach you.
- `not-observed`: do not send again. Run `nanny capture WORKER` once. If the worker is working, end your turn. If not, report as a blocker that the worker did not start, with what its screen shows.

### Report a blocker

Tell the user in your final message:

- the pane and the exact prompt, error or missing decision, quoted;
- what you checked and what you last sent;
- the one action that would unblock it, and who can take it.

Stay attached. If the user unblocks the worker, its next stop reaches you. If the user answers you instead, run `nanny review WORKER` again and continue.

### Pause

A pause holds until the user lifts it. It counts if the user told you, or if the worker's screen shows that the user interrupted it or told it to wait. Send nothing, report the state and stay attached. When the user lifts the pause, review again. If the user wants you to stop supervising, run `nanny detach WORKER`.

## The goal file

After you lose context, the message names the goal file, or tells you to find it with `nanny status WORKER`. `nanny doctor` lists the registered IDs.

`nanny review` and `nanny status` compare the file with the one given at setup:

- `unchanged`: use it.
- `changed` or `unreadable`: if the user agreed to the change, repeat setup with `--rebind` and without `--start`, then review. Otherwise do not judge by the new text and do not overwrite it. If you still have the agreed text in your context, review against that and tell the user about the edit in your report. If not, report the edit as a blocker.

## When the worker is lost

| Message | Evidence |
| --- | --- |
| `The worker process exited` | The process is gone, or its container is stopped |
| `The worker lost its terminal` | The pane's `docker` client is gone. The process may still run in the container |
| `Another process or conversation took this worker's place` | A different agent registered in its pane or under its ID |

You get one message, and `nanny status WORKER` shows `ended` as `exited` or `disconnected`. If the message says that the registration belongs to another agent, `WORKER` now names that agent: do not detach it. Set up supervision again if you have not done so. `capture`, `review` and `continue` are refused from then on. The message says nothing about success.

1. Inspect the files and results the worker left against the goal.
2. If the goal is met, run `nanny detach WORKER` and report the evidence.
3. If not, report the loss as a blocker. RoboNanny never restarts a worker, and neither do you. Ask the user to resume the same conversation in a Rex pane, for example with `codex --no-daemon resume ID`. After a lost terminal, ask them to end the old process first, because it may still be changing files.
4. When the user says that it is resumed, repeat setup with `--rebind` and without `--start`. Use the new `worker` ID, and review the stop it shows.

Temporary Rex or Docker trouble is not reported as a loss. RoboNanny keeps checking and delivers the stop later. `identity: unverified` in `nanny status` means that a check failed, not that the worker is gone.

## What sends no message

- An approval that somebody answers within a minute.
- A worker observed through an App Server that waits for an approval. See [observation](setup.md#observe-a-daemon-backed-codex-thread).
- A controller that stopped while no `nanny guard` runs. `nanny` then reports a refused connection, or `Unknown registration` after a restart. See [Recover](#recover).

If the user asks about a silent worker, run `nanny capture WORKER`.

## When input is refused or uncertain

- An error such as a draft, a busy pane or a stale review means that nothing was sent. Leave a draft alone: it belongs to a person. Run `nanny review WORKER` and try once more. If it is refused again, report the reason as a blocker.
- `No current confirmed review` means that the worker has resumed or already received your continuation. End your turn and wait for its next stop.
- `HandedOff` means that the text and Enter reached the terminal. Only `turn: started` shows a turn.
- `Unknown`, a timeout or a lost connection means that part of the input may have arrived. Never send it again, and do not press Enter for it. Follow `turn` if it is present, otherwise treat it as `not-observed`.

A stop that ends while you are busy, or while your prompt holds a draft, arrives later. `nanny status WORKER` shows it as `deferred`. If you start a turn just as a message is pasted, its text waits in your prompt. RoboNanny sends the missing Enter before any later message, if the prompt still holds exactly that text.

## Recover

When `nanny guard WORKER` ends while you still supervise the worker, its last line says why. If it reports a lost worker, see [above](#when-the-worker-is-lost). If supervision was not restored, handle the reason like a refusal of `nanny supervise` below. Do not restart the guard until the pair is attached again.

After a controller restart, a moved pane or any doubt, repeat the `nanny supervise` command without `--start`. It checks both agents again, reuses what is valid and reports a stop you missed as `review-required`.

It asks for `--rebind` when the worker was detached, the goal changed, another reviewer process owned the worker, the same goal was already given to an earlier agent process in that pane, or the first assignment has an unknown outcome. Nothing was sent. Add `--rebind` if the user's request covers that reason, otherwise report it as a blocker. Leave out `--start`: a rebind forgets the earlier assignment, so it would send the goal again. Then look at `nanny capture WORKER`.

To hand supervision to another agent, it must run the setup itself, because the command pairs whoever calls it. Give it the user's request, the path of this guide and the goal file. If you were paired with the worker, tell it to add `--rebind`, and to leave out `--start`. An agent in another Rex pane receives text like this, once `nanny targets` shows it as `idle` or `done` and its prompt is empty:

```sh
rex capture -s BLOCK -b BLOCK --trim
rex send -s BLOCK -b BLOCK 'Read docs/supervise.md and ...'
rex send-key -s BLOCK -b BLOCK enter
```

You are done when `nanny status WORKER` shows that agent under `binding`.

## Clean up

`nanny detach WORKER` stops the messages and is remembered. Pairings and the controller log are kept in `~/.local/state/robonanny`, or under `XDG_STATE_HOME`. They hold the goal's path and hash, not its text. The guard ends within seconds. The controller runs until it is stopped. [Removal](setup.md#build-and-install) of the executables is separate.
