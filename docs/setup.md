# Set up goal supervision

Run the controller on a Mac. Give each participating Rex pane its own registration ID and configuration file. This guide uses `worker` for the source and `reviewer` for its supervising agent, which receives notifications.

## Requirements

- macOS with Node.js 22.19 or newer, pnpm 10.29.3, and the [Rex CLI](https://www.superlogical.com/rex/docs/automate/cli).
- A source running Pi, local/direct Codex CLI, or Claude Code in a Rex pane.
- A receiver running local/direct Codex CLI or Claude Code in another Rex pane on the same Mac Rex server.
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

Use local/direct execution. The qualified Codex runtime supports `codex --no-daemon`. Shared daemon and remote hooks cannot prove which client pane they belong to.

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

Keep hook configuration scoped to the intended pane. Two Codex instances that share one `CODEX_HOME` also share its hook configuration. Use separate runtime configurations when those panes need different registration IDs. Approve the configured hook commands through Codex's normal trust flow.

### Claude Code

Configure `SessionStart`, `UserPromptSubmit`, `Stop`, and `StopFailure` as synchronous command hooks. Each event runs the same command with that pane's config path:

```sh
node /absolute/path/robonanny/dist/cli.js runtime-hook /absolute/path/reviewer.json
```

For each event, use the command-hook structure shown in the Codex JSON example. Store the hooks in a dedicated settings file and launch that pane with `claude --settings /absolute/path/claude-hooks.json`. Preserve existing hooks. See the [Claude Code hooks reference](https://code.claude.com/docs/en/hooks) for settings scope and hook fields.

### Pi

Use `kind: "pi"` in the source config. Set `NANNY_CONFIG` before launching Pi and load the extension:

```sh
export NANNY_CONFIG=/absolute/path/worker.json
pi -e /absolute/path/robonanny/src/extension.ts
```

The extension registers its process and sends lifecycle events to the controller. Pi is a source only. Its `agent_settled` event confirms waiting but does not establish whether the task succeeded.

`NANNY_INSTANCE` can select an already registered Pi instance instead of a config file. Each Pi session revalidates that descriptor and obtains a fresh registration token.

### Docker agents

Add `containerId` with the full 64-character container ID to the pane config. Use the Mac Rex server and the pane containing the container's terminal. The Mac controller must be able to inspect that container with its Docker CLI.

In a container that can reach the Mac's loopback service, configure:

```sh
export NANNY_URL=http://host.docker.internal:7391
```

The client accepts this hostname, but reachability depends on the Docker networking setup. The controller still binds Mac loopback. This configuration does not add support for another machine's Rex server.

Enrollment verifies the inner agent process, its terminal, and the Mac pane's outer owner. It then emits a temporary output-only OSC challenge to prove correspondence with that exact Rex pane. It does not type a challenge into the agent's prompt.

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

## Attach and inspect

Start or resume each agent so its registration hook runs. Then attach the source to the receiver:

```sh
nanny attach worker reviewer
nanny status worker
```

Status returns JSON with the registered instance, binding, and delivery result. Attaching an already idle source does not send a notification. After the source next stops and waiting is confirmed, RoboNanny attempts one notification to an idle receiver with an empty prompt.

The receiver gets a prompt in this format:

```text
[nanny worker] Source stopped (unknown); task success is not implied. Read: nanny capture worker
```

The outcome can be `completed`, `failed`, `interrupted`, or `unknown`. `capture` reads the current pane through the Mac controller after identity verification. It does not require the receiver to access the source's Rex socket.

Detach with `nanny detach worker`. Pi also supports `/nanny attach reviewer`, `/nanny status`, and `/nanny detach` inside its TUI.

## Manual integration

`nanny register /absolute/path/instance.json` registers a descriptor with an explicit process identity. The file must match [RegisteredInstance](../src/model.ts). Native identity includes PID, process start time, the executable reported by `lsof`, and TTY. Docker identity includes the container ID and inner process details. The controller independently verifies the descriptor.

The low-level commands `nanny hook ID start`, `nanny hook ID working`, `nanny hook ID stop OUTCOME`, and `nanny hook ID settled OUTCOME` accept explicit integration events. Use `runtime-hook` for Codex and Claude payloads. A `Stop` candidate alone does not confirm waiting.

## Delivery failures

A busy receiver, a draft, or an unrecognized prompt produces a visible failure in `nanny status`. There is no queue or automatic retry. Failures after input may have reached the terminal are recorded as `Unknown` and are never replayed automatically.

User input can race the separate paste and Enter operations. A successful terminal handoff does not confirm agent receipt. Same-PID, same-binary exec is outside the qualified identity guarantee. See [the implementation sketch](implementation-sketch.md) for process and delivery boundaries.
