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

## Attach and inspect

Start or resume each agent so its registration hook runs. Then attach the source to the receiver:

```sh
nanny attach worker reviewer
nanny status worker
```

Attachment takes effect on the worker's next stop. The receiver needs an idle, empty prompt. It does not need access to the worker's Rex socket to run `nanny capture worker`.

Detach with `nanny detach worker`. Pi also supports `/nanny attach reviewer`, `/nanny status`, and `/nanny detach` inside its TUI.

## Manual integration

For a custom integration, use `nanny register /absolute/path/instance.json` with a descriptor matching [RegisteredInstance](../src/model.ts).

The low-level commands `nanny hook ID start`, `nanny hook ID working`, `nanny hook ID stop OUTCOME`, and `nanny hook ID settled OUTCOME` accept explicit integration events. Use `runtime-hook` for Codex and Claude payloads. A `Stop` candidate alone does not confirm waiting.

## Delivery failures

Run `nanny status worker` to inspect a failed handoff. See [delivery limits](../README.md#delivery-limits) and [design decisions](decisions.md) before attempting it again.

### Container executable for identity checks

Set `NANNY_CONTAINER_EXECUTABLE` on the controller to the absolute path of the
packaged Linux `nanny` executable inside participating containers. The helper
inspects `/proc` and emits fixed Rex attestation markers; Python is no longer
required. Containers must use that same executable path. The executable must
match the controller's helper protocol. Live Docker qualification of this helper
is pending; existing live installations should retain their qualified release
until that check passes.
