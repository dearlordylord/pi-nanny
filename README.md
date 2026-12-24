<p align="center">
  <img src="assets/mascot/bunny.svg" width="128" alt="RoboNanny's blue plush bunny with a spiked collar and a red ball gag">
</p>

# RoboNanny

Goal supervision for coding agents.

RoboNanny gives Pi, Codex CLI, and Claude Code a supervising agent in [Rex](https://www.superlogical.com/rex). When a worker stops and waits for input, RoboNanny prompts its supervisor to read the worker's terminal. You give the supervisor the goal and ask it to check the result and send the worker back to unfinished work.

For example, attach a Pi worker to a Claude Code supervisor. When Pi stops, Claude receives a prompt with `nanny capture worker`. It can check what Pi did against your goal and use Rex to give Pi the next instruction.

RoboNanny requires Rex and a controller running on your Mac.

![A Pi worker stops before verification; its Codex supervisor sends it back to run checks and reviews the result.](assets/demo/goal-supervision.gif)

*Illustrative workflow: Pi worker, Codex supervisor.*

## Supported agents

| Agent | Worker | Supervisor |
| --- | --- | --- |
| [Pi](https://pi.dev/) | Yes | No |
| Codex CLI, local/direct mode | Yes | Yes |
| Codex CLI, shared daemon | Yes | Yes |
| Claude Code | Yes | Yes |

The same goal-supervision workflow covers every supported worker. Codex CLI and Claude Code can supervise each other or another instance of themselves. Each worker has one supervisor at a time. Self-pairing and notification cycles are rejected.

The controller supports native Mac agents and Docker agents in Rex panes on that Mac. It also supports Codex threads in a shared Codex daemon on that Mac or in one of its Docker containers. Agents on independent remote Rex servers are unsupported. Recognition depends on the agent's process, lifecycle events, and terminal UI. See [setup and runtime requirements](docs/setup.md).

## Why /goal

RoboNanny started as a way to bring back the `/goal` workflow from Codex's Astra sessions and use it with every supported worker. It uses a separate supervising agent in Rex to check the work and decide what remains.

The goal lives in the supervisor's instructions. RoboNanny sends the stop prompt that starts each check. See [how to give the supervisor a goal](docs/setup.md#give-the-supervisor-a-goal). [Supervision timelines](docs/supervision-timelines.md) shows who sends each message and what happens when a worker has subagents.

## Build from source

You need macOS, Node.js 22.19 or newer, pnpm 10.29.3, and the Rex CLI. The package is private and has no npm release.

```sh
git clone https://github.com/dearlordylord/robonanny.git
cd robonanny
pnpm install --frozen-lockfile
pnpm build
node dist/cli.js serve 7391
```

Keep the controller running. Follow [the setup guide](docs/setup.md) to put `nanny` on each agent's `PATH`, register the worker and supervisor, and configure their runtime hooks. The examples use `reviewer` as the supervisor's registration ID.

Once both agents are registered, attach them from another shell:

```sh
nanny attach worker reviewer
nanny status worker
nanny capture worker
nanny detach worker
```

`capture` returns the current terminal screen. It does not retrieve a saved transcript. For a worker in a shared Codex daemon, it returns the thread's status and latest turn. Pi also has `/nanny attach reviewer`, `/nanny status`, and `/nanny detach`.

## Delivery limits

A notification can start a receiver turn and consume its normal model usage. A stopped worker may have failed or been interrupted. RoboNanny does not judge whether the task succeeded.

A supervisor in a terminal pane must be idle with an empty, recognized prompt. A busy receiver or draft produces a visible failure. There is no queue or automatic retry. Terminal input is a best-effort handoff, so a successful write does not confirm that the receiving agent processed it.

A supervisor thread in a shared Codex daemon gets its notification through the daemon, and a draft in its window stays untouched. While the thread is busy or not loaded, the notification waits in the controller's memory. RoboNanny confirms that the text reached the conversation and sends it again if Codex dropped it, up to three times in all. A worker that resumes or is detached cancels its waiting notification.

Registrations, attachments, and waiting notifications stay in memory. After a controller restart, register and attach the agents again. RoboNanny does not launch agents or assign their tasks.

## Adding another agent

Support for another agent requires runtime qualification, including its lifecycle events and terminal UI.

There is no installable agent-plugin API. See [adding an agent](docs/adding-an-agent.md) for the current extension points and required checks.

## Development

```sh
pnpm check
pnpm build
```

See [verification](CHECKS.md), [design decisions](docs/decisions.md), and [brand assets](assets/mascot/README.md).
