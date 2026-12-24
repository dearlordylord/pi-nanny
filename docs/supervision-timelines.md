# Supervision timelines

RoboNanny tells a supervising agent when its worker stops. This page shows who sends each message, where it goes, and why unfinished work resumes. It covers three cases:

- [A worker that stops](#a-worker-stops-and-gets-its-next-instruction)
- [A worker with background subagents](#a-worker-stops-while-its-subagents-run)
- [A supervised research loop](#a-supervisor-for-karpathys-autoresearch)

To connect two agents, follow [the setup guide](setup.md).

Four programs take part. In these examples, the worker is Claude Code and the supervisor is Codex CLI.

- **The worker** does the task.
- **The supervisor** keeps your goal in its own context and checks the work against it.
- **Rex** runs both agents in terminal panes. It types into a pane, reads a screen, and passes on the status that each agent reports.
- **The controller** is RoboNanny's own process, `nanny serve` on your Mac. It decides when the worker has stopped, then calls the Rex CLI to notify the supervisor.

The controller is a small HTTP server that keeps its state in memory. It is not a message queue. It is also not the shared Codex daemon, which [some Codex threads run in](setup.md#codex-in-a-shared-daemon).

The first two sequences were observed on December 23, 2026 with Claude Code 2.1.357, Codex CLI 0.179.0, and Rex 1.0.1. [The receipt](../research/evidence/claude-background-lifecycle.json) has the counts and limits. The samples are small, and another version can behave differently.

## A worker stops and gets its next instruction

This sequence starts after both agents have registered and you have run `nanny attach worker reviewer`. Claude registers from its `SessionStart` hook. The controller then checks that the registered process runs in the registered pane.

```mermaid
sequenceDiagram
    autonumber
    participant W as Claude Code<br/>worker
    participant H as nanny<br/>runtime-hook
    participant C as Controller<br/>nanny serve
    participant R as Rex
    participant S as Codex CLI<br/>supervisor

    S->>R: rex send, then rex send-key enter
    R->>W: Types the instruction
    W->>H: UserPromptSubmit hook
    H->>C: POST /nanny (start)
    Note over W: Works, then<br/>ends its turn
    W->>H: Stop hook
    H->>C: POST /nanny (stop)
    Note over C: Stores a candidate.<br/>Sends nothing yet.
    W->>R: Reports status "done"
    R->>C: Status changed
    C->>R: Reads the status again and<br/>checks Claude's process
    C->>R: Checks Codex's process,<br/>status, and prompt
    alt Codex is idle with an empty prompt
        C->>R: Pastes the notice, then presses Enter
        R->>S: The notice starts a turn
        S->>C: nanny capture worker
        C->>R: Reads Claude's terminal
        R-->>C: Terminal text
        C-->>S: Terminal text
        Note over S: Compares the work<br/>with your goal
        S->>R: Sends the next instruction, as in step 1
    else Codex is busy, or its prompt is not empty
        Note over C: Keeps the notice and<br/>tries again later
    end
```

For a completed turn, the controller needs two signals before it sends a notice. The `Stop` hook says that Claude finished a turn. That is only a candidate, because Claude can start another turn at once. The `done` status says that Claude is now waiting. Claude waits for the hook command to exit before it reports `done`, so the candidate is already stored. The controller then reads the status again and ignores one that is older than the stop.

The hook command is `nanny runtime-hook /absolute/path/worker.json`. It reads the hook's JSON from standard input and sends one request to `http://127.0.0.1:7391/nanny`.

The notice is one line. It begins with `[nanny worker] Turn ended (completed).` and tells the supervisor to compare the work with the goal and act in the same turn. [The supervision guide](supervise.md#review-a-stop) explains each step.

The notice carries no output and no verdict. Codex has to read the terminal and decide. Unfinished work resumes because a second agent holds the goal. When the first agent stops, the notice starts a turn in the second one.

This exchange is illustrative:

> **You, to Codex:** Supervise `worker`. Goal: the importer accepts empty files. Complete when a test covers an empty file and `pnpm test` passes.
>
> **Codex, to Claude:** Make the importer accept empty files. Add a test for it.
>
> **Claude:** The importer accepts empty files now. I have not run the tests.
>
> **Notice, to Codex:** Source stopped (completed).
>
> **Codex, to Claude:** Run `pnpm test`. Fix any failure and show me the summary line.
>
> **Claude:** All tests pass, including the empty file case.
>
> **Notice, to Codex:** Source stopped (completed).
>
> **Codex, to you:** Complete. The test covers an empty file, and I ran `pnpm test` myself.

### When the notice does not arrive

A notice that was refused before anything was typed is kept and tried again, at most 15 seconds after the pane is free. A supervisor in a shared Codex daemon [works differently](#a-supervisor-in-a-shared-codex-daemon).

| What happens | Result |
| --- | --- |
| Codex is in a turn, or its prompt holds a draft | `deferred`. The notice arrives when the prompt is free. |
| Another worker's notice is being typed into Codex | `deferred`. It follows that notice. |
| The controller does not recognize Codex's prompt, even when it is empty | `deferred`, and it stays so. Nothing is typed. |
| Claude starts another turn, or you detach, before the paste | The notice is dropped, and no failure is recorded. |
| Something happens between the paste and Enter | `Withheld`. Enter follows later if the prompt still holds exactly that text. |
| Rex fails after the paste begins | `Unknown`. The notice is never repeated. |
| Either agent registers again, for example after a compaction | The attachment and a waiting notice stay. Another process or conversation starts without them. |

The controller never repeats an uncertain write, because [a second attempt could start the supervisor twice](decisions.md). To see what happened, run `nanny status worker` and read two fields. `lastAttempt.result` has the outcome of the last notice that the controller tried to send. `deferred` shows a notice that still waits.

Two habits prevent most delays:

- Tell the supervisor to end its turn right after it sends an instruction. A fast worker can stop while Codex is still busy.
- Keep drafts out of the supervisor's prompt.

If you press Esc in Claude, the `Stop` hook does not run. Claude reports `idle`, and the notice says `unknown` instead of `completed`.

### A supervisor in a shared Codex daemon

If the supervisor is a thread in a shared Codex daemon, the controller talks to the daemon instead of typing into a pane. A busy supervisor delays the notice and does not lose it. The notice needs a moment between turns. Codex's own `/goal` starts each turn as soon as the last one ends, so do not run it in the supervising thread.

```mermaid
sequenceDiagram
    autonumber
    participant W as Worker
    participant C as Controller
    participant D as Codex daemon
    participant S as Supervisor<br/>thread

    W->>C: Stopped
    loop While the thread runs a turn or waits for an approval
        C->>D: Is the thread busy?
    end
    Note over C: Checks that the worker<br/>is still stopped
    C->>D: The notice, with an ID
    D->>S: The notice starts a turn
    C->>D: Is the ID in the conversation?
    alt It is there
        Note over C: Records HandedOff
    else The turn was interrupted before the notice entered it
        Note over C: Waits and sends again,<br/>three times at most
    end
```

| What happens | Result |
| --- | --- |
| The supervisor is in a turn or waits for an approval | `deferred`, then `HandedOff`. |
| Several workers stop at the same time | Every notice arrives. Codex can put them in one turn. |
| The connection to the daemon is lost | `deferred`. After it reconnects, the controller looks for the notice before it sends anything. |
| The worker resumes while its notice waits | The notice is dropped, and no failure is recorded. The next stop sends a new one. |
| The worker resumes after its notice was sent and before it was seen in the conversation | `Unknown`. |
| The thread is not loaded, for example after a daemon restart | `deferred`, until an open Codex window reconnects or you resume the thread. |
| Codex refuses the notice, for example while it prepares to restart | `deferred` for about a minute and a half of refusals, then `Unknown` with the reason. |
| Codex drops the notice three times, for example because a prompt hook blocks it | `Unknown`. |
| You remove the turn that took the notice before it was seen there | `Unknown`. It is not sent again. |

## A worker stops while its subagents run

Claude can start background subagents and end its turn before they finish. You might expect Codex to hear about that stop, see the subagents, and wait. It does not hear about it. Claude keeps its status at `working` while a subagent runs, so the controller sends nothing for five minutes. After that it tells the supervisor that the turn is over and something still runs.

```mermaid
sequenceDiagram
    autonumber
    participant A as Subagent A
    participant B as Subagent B
    participant W as Claude Code<br/>worker
    participant C as Controller
    participant S as Codex CLI<br/>supervisor

    S->>W: Instruction, through Rex
    W->>A: Starts in the background
    W->>B: Starts in the background
    W->>C: Stop hook
    Note over W,C: Turn 1 is over. A and B are running.<br/>Status is still "working", so no notice.
    A->>W: Report starts turn 2
    W->>C: UserPromptSubmit hook drops the old candidate
    W->>C: Stop hook
    Note over W,C: Turn 2 is over. B is running.<br/>Status is still "working", so no notice.
    B->>W: Report starts turn 3
    W->>C: UserPromptSubmit hook drops the old candidate
    W->>C: Stop hook
    W->>C: Status "done", through Rex
    C->>S: One notice, through Rex
    S->>C: nanny capture worker
    Note over S: Checks the result<br/>against your goal
```

Each report starts a new turn in the same Claude session, so the registration stays valid. Claude Code runs `UserPromptSubmit` for these turns [as it does for a prompt you type](https://code.claude.com/docs/en/hooks#userpromptsubmit).

RoboNanny does not use the `SubagentStop` hook. That hook says that one subagent finished, not that Claude is waiting. It also runs for [Claude Code's own internal agents](https://code.claude.com/docs/en/hooks#subagentstop-input).

### Background commands can send an early notice

The sequence you might expect does happen with background shell commands. The status then depends on the command and on how the turn began:

| Still running when Claude's turn ends | Observed status | Notice |
| --- | --- | --- |
| A subagent | `working`, 6 of 6 | After the last report is handled |
| A command that this turn started | `working`, 9 of 9 | After the command exits and Claude responds |
| A command from an earlier turn, after a typed prompt | `done`, 3 of 3 | At once, while the command runs |
| `python3 -m http.server` | `done`, 2 of 2 | At once, while the server runs |

A `working` status whose note says that something is still running leads to a notice after five minutes.

In one observed run, a question was typed to Claude while a job was running. Claude answered, and Codex received a notice. The capture showed `1 shell still running`. Codex replied:

> Completion is pending. No instruction sent.

The job then ended and started another Claude turn. Codex received a second notice when that turn stopped.

This is why the supervisor's instructions should say: "If work is still running, send nothing and end your turn." A message to Claude during a job can itself cause an early notice.

Three conditions limit this case:

- Claude Code has reported `working` while it waits on background commands [since version 2.1.326](https://github.com/anthropics/claude-code/blob/main/CHANGELOG.md). Older versions were not tested.
- A subagent or command that never ends can hold the status at `working`. RoboNanny has no timeout, so [the supervisor is not told](https://github.com/dearlordylord/robonanny/issues/8).
- The last notice to a terminal pane is still a single attempt. The [failures above](#when-the-notice-does-not-arrive) apply.

## A supervisor for Karpathy's autoresearch

**This is a proposed workflow.** It has not been run with real training. The notices, the next-run instructions, and the stop at the budget were tested with a script that sleeps and prints a made-up score, under a budget of three runs. The supervisor asked for each run. An agent that loops on its own, a blocked agent, and a time limit were not tested.

[Autoresearch](https://github.com/karpathy/autoresearch/tree/228791fb499afffb54b46200aca536f79142f117) gives one agent a small language model to improve. Its [program.md](https://github.com/karpathy/autoresearch/blob/228791fb499afffb54b46200aca536f79142f117/program.md) sets this loop:

1. Edit `train.py`, the only file the agent may change, and commit.
2. Train for five minutes with `uv run train.py > run.log 2>&1`.
3. Read `val_bpb` from the log. Lower is better.
4. Add a row to `results.tsv`.
5. Keep the commit if the score improved. Otherwise, reset it.

The file tells the agent to loop forever until a human interrupts it. The project has no supervisor, no limit on the number of runs, and no notices. Those parts come from this proposal.

An instruction to never stop does not guarantee that the agent continues. It can end its turn with a summary, a question, or an API error. The supervisor's job is to tell an accidental stop from a real one.

```mermaid
sequenceDiagram
    autonumber
    actor O as You
    participant S as Codex CLI<br/>supervisor
    participant W as Claude Code<br/>research agent
    participant T as Training run

    O->>S: Goal, metric, budget, limits
    S->>W: Follow program.md within this budget
    loop The loop from program.md
        Note over W: Edits train.py<br/>and commits
        W->>T: uv run train.py > run.log
        T-->>W: val_bpb, or a crash
        Note over W: Logs a row, then<br/>keeps or resets
    end
    W->>S: Notice that the agent stopped, through RoboNanny
    Note over S: Reads the capture,<br/>results.tsv,<br/>and git log
    alt Budget remains and nothing is running
        S->>W: Run the next experiment
    else A training run is still going
        Note over S: Sends nothing.<br/>The end of the run<br/>wakes the agent.
    else The agent is blocked
        S->>O: Names the blocker and the decision needed
    else The budget is spent, or you said stop
        S->>O: Compares the best score with the baseline
    end
```

Give the supervisor criteria that it can check from files:

```text
Supervise the agent registered as worker. It follows program.md in ~/autoresearch.
Goal: get val_bpb below the baseline by editing only train.py.
Budget: 12 runs after the baseline, or 08:00, whichever comes first. Both are hard stops.
Evidence: every run has a row in results.tsv, and every kept row has a commit.

When RoboNanny reports a stop, run nanny capture worker, then read results.tsv and git log.
If a run is still going, send nothing and end your turn.
If budget remains and nothing is running, send one instruction for the next run.
If data, the GPU, or a package is missing, tell me. Do not work around it.
At the budget, report the best val_bpb and the baseline. No improvement is a valid result.
```

Suppose that the agent stops with this `results.tsv`. The rows are the first three from the [example in program.md](https://github.com/karpathy/autoresearch/blob/228791fb499afffb54b46200aca536f79142f117/program.md#logging-results):

```text
commit	val_bpb	memory_gb	status	description
a1b2c3d	0.997900	44.0	keep	baseline
b2c3d4e	0.993200	44.2	keep	increase LR to 0.04
c3d4e5f	1.005000	44.0	discard	switch to GeLU activation
```

This exchange is illustrative:

> **Claude:** The higher learning rate helped, and GeLU did not. This is a good place to pause. Should I continue?
>
> **Notice, to Codex:** Source stopped (completed).
>
> **Codex, to Claude:** Two of 12 runs are used, and nothing is running. The best score is 0.9932 against a baseline of 0.9979. Continue from b2c3d4e with one new idea, and log it as run 3.

Set the budget with these limits in mind:

- **Give the budget to both agents.** The supervisor acts only when a notice arrives. An agent that follows "loop forever" inside one long turn sends no notice, so the supervisor cannot stop it. RoboNanny has no timer either.
- **Expect silence during a run.** Five minutes is longer than [Claude's default two-minute command timeout](https://code.claude.com/docs/en/tools-reference#foreground-commands-that-move-to-the-background), so a run can move to the background. If a turn ends while its own run is in the background, no notice is sent until the run finishes.
- **Keep one log per run if you want an audit.** Each run overwrites `run.log`, so the supervisor can check only the newest score.
- **Leave `compact` out of the `SessionStart` matcher.** A long session compacts, and [registering again drops the attachment](https://github.com/dearlordylord/robonanny/issues/10). The [setup guide](setup.md#register-agents-through-hooks) has the matcher.

Supervision can keep the loop going until the budget ends. It does not make the next experiment better than the last one.
