# Set up goal supervision

Run the controller on a Mac. Give each participating Rex pane its own registration ID and configuration file. This guide uses `worker` for the source and `reviewer` for its supervising agent, which receives notifications.

## Requirements

- macOS with Node.js 22.19 or newer, pnpm 10.29.3, and the [Rex CLI](https://www.superlogical.com/rex/docs/automate/cli).
- A source running Pi, local/direct Codex CLI, or Claude Code in a Rex pane, or a Codex thread in a shared daemon.
- A receiver running local/direct Codex CLI or Claude Code in another Rex pane on the same Mac Rex server, or another Codex thread in a shared daemon.
- For Docker, Mac Docker CLI access, Python 3 inside the container, and a Rex pane whose outer process is `docker-tools`.

The Pi integration targets Pi 0.85.1. The [initial terminal qualification](../research/evidence/end-to-end.json) records Rex 1.0.1, Codex CLI 0.179.0, and Claude Code 2.1.353. Terminal recognition is version-specific. Recheck a changed agent UI before relying on notifications.

## Build and expose the CLI

Clone the repository and install its pinned dependencies:

```sh
git clone https://github.com/dearlordylord/robonanny.git
cd robonanny
pnpm install --frozen-lockfile
pnpm build
```

Expose the compiled CLI as `nanny` on each participating agent's `PATH`. For a local checkout, replace `/absolute/path/robonanny` with its location:

```sh
chmod +x /absolute/path/robonanny/dist/cli.js
mkdir -p "$HOME/.local/bin"
ln -s /absolute/path/robonanny/dist/cli.js "$HOME/.local/bin/nanny"
export PATH="$HOME/.local/bin:$PATH"
```

If `nanny` already exists, check its destination before changing it. Reapply executable permission after rebuilding if the build replaces the file. Docker agents need their own accessible build, Node.js, and CLI on `PATH`.

The receiver needs `nanny` too. Notification prompts ask it to run `nanny capture worker` through the controller.

## Start the controller

Run this command on the Mac and keep it running:

```sh
nanny serve 7391
```

The server listens on `127.0.0.1`. Clients use `NANNY_URL`, which defaults to `http://127.0.0.1:7391`. The controller stores registrations and attachments in memory. After a restart, register and attach both agents again.

Set `NANNY_*` before launching the agent. Environment configuration is captured on its first read, and empty values count as unset. Restart the process to reload it.

## Configure each pane

Read `rex hosts --json` on the Mac and copy the Mac server's `home.endpoint`. Use Rex's explicit session and block IDs for the intended agent pane. A background process can serve several panes, so inherited `REX_BLOCK` and `rex whoami` do not establish the pane's identity.

Create `worker.json` with the source's kind and address:

```json
{
  "id": "worker",
  "kind": "codex",
  "address": {
    "server": "unix:///absolute/path/to/rex/server.sock",
    "sessionId": "session:FULL-ID",
    "blockId": "block:FULL-ID"
  }
}
```

Create `reviewer.json` with `id: "reviewer"`, `kind: "codex"` or `kind: "claude"`, and the receiver's address. An ID must identify only one live pane. Both agents must register before attachment.

### Codex CLI

Use local/direct execution. The qualified Codex runtime supports `codex --no-daemon`. For a thread in a shared daemon, follow [the next section](#codex-in-a-shared-daemon) instead.

Enable hooks in that pane's Codex configuration:

```toml
[features]
hooks = true
```

Merge the following events into that runtime's `hooks.json` under its `CODEX_HOME`. Use the config path for that pane:

```json
{
  "hooks": {
    "SessionStart": [
      {
        "matcher": "startup|resume|clear|fork",
        "hooks": [
          { "type": "command", "command": "node /absolute/path/robonanny/dist/cli.js runtime-hook /absolute/path/worker.json" }
        ]
      }
    ],
    "Stop": [
      {
        "hooks": [
          { "type": "command", "command": "node /absolute/path/robonanny/dist/cli.js runtime-hook /absolute/path/worker.json" }
        ]
      }
    ]
  }
}
```

The `SessionStart` matcher leaves out `compact`, because registering again after a compaction [drops the attachment](https://github.com/dearlordylord/robonanny/issues/10).

Keep hook configuration scoped to the intended pane. Two Codex instances that share one `CODEX_HOME` also share its hook configuration. Use separate runtime configurations when those panes need different registration IDs. Approve the configured hook commands through Codex's normal trust flow.

### Codex in a shared daemon

A thread in a shared Codex daemon can be a worker or a supervisor. The daemon's hooks cannot identify one thread's terminal, so this setup uses no hooks and no Rex address. Each thread registers itself.

Create `worker.json` with the absolute path of the daemon's control socket:

```json
{
  "id": "worker",
  "kind": "codex",
  "daemon": {
    "socketPath": "/Users/you/.codex/app-server-control/app-server-control.sock"
  }
}
```

For a daemon in a Docker container, give the socket path inside the container. Add `containerId` with the full 64-character container ID to `daemon`. The controller runs `codex app-server proxy` through `docker exec`, so the container's default user needs `codex` on its `PATH` and access to the socket.

Ask the worker to run this command in its main conversation:

```sh
nanny enroll /absolute/path/worker.json
```

Codex tells each command which thread runs it, and `nanny enroll` registers that thread. Commands get their environment from the daemon, so `nanny` must be on the `PATH` of the shell that starts the daemon. A login profile that replaces `PATH` must include it too. Set `NANNY_URL` there too if you use it, as a [Docker agent](#docker-agents) must. The command needs network access to the controller. Approve it if the Codex sandbox asks.

For a supervisor, create `reviewer.json` in the same form with `"id": "reviewer"`, and ask the supervising thread to enroll with it. The worker and the supervisor can share one daemon, use different ones, or run on different sides: a thread can supervise an agent in a Rex pane, and the reverse.

The supervisor is notified when a turn completes, fails, or is interrupted. A worker that waits for an approval or an answer has not stopped, so it sends no notification. `nanny capture worker` shows the wait.

RoboNanny does not know which Rex pane displays the thread. In the [supervisor's goal](#give-the-supervisor-a-goal), name the pane to use for the next instruction, because `nanny status worker` has no address for it.

A supervising thread gets each notification as a message in its conversation. It runs with the thread's own settings, and its approval requests appear in the thread's window. After a daemon restart, notifications wait until the thread is loaded again. An open Codex window does that when it reconnects. Otherwise, resume the thread in Codex.

The controller reconnects after the daemon restarts. If the daemon stays away for ten minutes, or the thread has no turns for that long, the registration ends and `nanny status worker` reports it as unknown. Enroll and attach again.

A new conversation is a new thread. Run `nanny remove` with its registration ID, then enroll and attach again. Until then, a supervisor's notifications keep going to the old thread.

### Claude Code

Configure `SessionStart`, `UserPromptSubmit`, `Stop`, and `StopFailure` as synchronous command hooks. Each event runs the same command with that pane's config path:

```sh
node /absolute/path/robonanny/dist/cli.js runtime-hook /absolute/path/reviewer.json
```

For each event, use the command-hook structure shown in the Codex JSON example. Keep the same matcher on `SessionStart`. Store the hooks in a dedicated settings file and launch that pane with `claude --settings /absolute/path/claude-hooks.json`. Preserve existing hooks. See the [Claude Code hooks reference](https://code.claude.com/docs/en/hooks) for settings scope and hook fields.

### Pi

Use `kind: "pi"` in the source config. Set `NANNY_CONFIG` before launching Pi and load the extension:

```sh
export NANNY_CONFIG=/absolute/path/worker.json
pi -e /absolute/path/robonanny/src/extension.ts
```

`NANNY_INSTANCE` can select an already registered Pi instance instead of a config file.

### Docker agents

Add `containerId` with the full 64-character container ID to the pane config. Use the Mac Rex server and the pane containing the container's terminal. The Mac controller must be able to inspect that container with its Docker CLI.

In a container that can reach the Mac's loopback service, configure:

```sh
export NANNY_URL=http://host.docker.internal:7391
```

The client accepts this hostname, but reachability depends on the Docker networking setup. The controller still binds Mac loopback. This configuration does not add support for another machine's Rex server.

## Give the supervisor a goal

Give the supervising agent the worker's goal and criteria for completion before attaching the pair. For example:

```text
Supervise the agent registered as worker toward this goal: <your goal>.
The work is complete when: <observable completion criteria>.

When RoboNanny reports that worker stopped, run nanny capture worker.
Compare the work with the goal and check the evidence for completion.
If work remains, use Rex to send worker a concrete next instruction.
Use nanny status worker to read its explicit Rex server, session and block address.
If the worker is blocked, report the blocker and what decision is needed.
Call the work complete only when the completion criteria are met.
```

The supervisor keeps the goal in its own context and uses its normal Rex tools to send follow-up instructions. RoboNanny's CLI manages registration, attachment, status, and capture. It does not add a `/goal` slash command to the worker.

This workflow applies to Pi, Codex CLI, and Claude Code workers. Codex CLI or Claude Code can be the supervisor.

[Supervision timelines](supervision-timelines.md) shows the order of messages, including for workers with subagents and for long research runs.

## Attach and inspect

Start or resume each agent so its registration hook runs. Then attach the source to the receiver:

```sh
nanny attach worker reviewer
nanny status worker
```

Attachment takes effect on the worker's next stop. A receiver in a Rex pane needs an idle, empty prompt. A receiver thread in a shared daemon can be busy, and `nanny status worker` shows `Waiting` until the notification arrives. The receiver does not need access to the worker's Rex socket to run `nanny capture worker`.

Detach with `nanny detach worker`. `nanny remove worker` also deletes the registration. Pi also supports `/nanny attach reviewer`, `/nanny status`, and `/nanny detach` inside its TUI.

## Manual integration

For a custom integration, use `nanny register /absolute/path/instance.json` with a descriptor matching [RegisteredInstance](../src/model.ts).

The low-level commands `nanny hook ID start`, `nanny hook ID working`, `nanny hook ID stop OUTCOME`, and `nanny hook ID settled OUTCOME` accept explicit integration events. Use `runtime-hook` for Codex and Claude payloads. A `Stop` candidate alone does not confirm waiting.

## Delivery failures

Run `nanny status worker` to inspect a failed handoff. `Failed` means that nothing was sent. `Unknown` means that the text may have arrived. See [delivery limits](../README.md#delivery-limits) and [design decisions](decisions.md) before attempting it again.
