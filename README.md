<p align="center">
  <img src="assets/mascot/bunny.svg" width="128" alt="RoboNanny's blue plush bunny with a spiked collar and a red ball gag">
</p>

# RoboNanny

Goal supervision for coding agents.

RoboNanny gives Pi, Codex CLI, and Claude Code a supervising agent in [Rex](https://www.superlogical.com/rex). When a worker stops and waits for input, RoboNanny prompts its supervisor to check the result against your goal and send the worker back to unfinished work. You make one request and can leave.

Ask an agent that is already running:

> Read docs/supervise.md in the RoboNanny checkout. Supervise the existing Codex conversation in the "recorded page" pane toward goal.md. Leave the method to the worker.

It finds the worker, connects both agents and reviews each stop. It finishes when the goal is met, or reports what blocks it. You do not need to look up IDs, edit hooks or relay messages. See [the supervision guide](docs/supervise.md).

RoboNanny requires Rex and a controller on the machine that runs both panes.

![A Pi worker stops before verification; its Codex supervisor sends it back to run checks and reviews the result.](assets/demo/goal-supervision.gif)

*Illustrative workflow: Pi worker, Codex supervisor.*

## Supported agents

| Agent | Worker | Supervisor |
| --- | --- | --- |
| [Pi](https://pi.dev/) | Yes | No |
| Codex CLI, local/direct mode | Yes | Yes |
| Codex CLI, shared daemon | Yes | Yes |
| Claude Code | Yes | Yes |

Codex CLI and Claude Code can supervise each other or another instance of themselves. Each worker has one supervisor at a time. Self-pairing and notification cycles are rejected.

| Worker | Setup | Stops | Continuation |
| --- | --- | --- | --- |
| Codex or Claude Code in a host pane | One command | Yes | Yes |
| Direct Codex in Docker | One command | Yes | Yes |
| Claude Code in Docker | Hooks | Yes | Yes |
| Pi | Extension | Yes | Unqualified |
| Codex thread on a shared daemon | One command in that thread | Yes | No |

The controller is qualified on macOS ARM64, and on Linux ARM64 for native agents. Agents on independent remote Rex servers are unsupported. Recognition depends on the agent's process and terminal UI. See [requirements](docs/setup.md#requirements). [Supervision timelines](docs/supervision-timelines.md) shows who sends each message.

## Why /goal

RoboNanny started as a way to bring back the `/goal` workflow from Codex's Astra sessions and use it with every supported worker. It uses a separate supervising agent in Rex to check the work and decide what remains.

The goal stays in a file that the supervisor reads. RoboNanny sends the stop prompt that starts each check, names that file and carries the supervisor's reply.

## Install

```sh
git clone https://github.com/dearlordylord/robonanny.git
cd robonanny
pnpm install --frozen-lockfile
pnpm package
node scripts/install.mjs install "$HOME/.local/bin"
```

The package is private and has no npm release. See [installation](docs/setup.md#build-and-install) for build requirements, Docker workers, hooks and removal.

## Delivery limits

A notification can start a supervisor turn and consume its normal model usage. A stopped worker may have failed or been interrupted. RoboNanny does not judge whether the task succeeded.

The receiver must be idle with an empty, recognized prompt. A notification refused because the supervisor is busy or has a draft is delivered once it is ready, unless the worker resumed or the supervisor has already reviewed that stop. If the supervisor starts a turn just as the text arrives, RoboNanny sends the missing Enter later, provided that the prompt still holds exactly that text. Input that may have been partly written is never repeated. Terminal input is a best-effort handoff, so a successful write does not confirm that the receiving agent processed it.

If the worker's process exits or its container terminal is lost, the supervisor is told once. Temporary Rex or Docker trouble is not reported as a loss. A worker that waits for an approval, a login or an answer for a minute is reported too.

A supervisor thread in a shared Codex daemon gets its notification through the daemon, and a draft in its window stays untouched. RoboNanny confirms that the text reached the conversation and sends it again if Codex dropped it, up to three times in all.

Registrations stay in memory. While the supervisor keeps `nanny guard` running in its shell, a stopped controller is started again and the pair restored. Otherwise, repeating the setup command restores it. RoboNanny does not launch or restart agents.

## Adding another agent

Support for another agent requires runtime qualification, including its lifecycle events and terminal UI.

There is no installable agent-plugin API. See [adding an agent](docs/adding-an-agent.md) for the current extension points and required checks.

## Development

```sh
pnpm check
pnpm build
```

See [verification](CHECKS.md), [design decisions](docs/decisions.md), and [brand assets](assets/mascot/README.md).
