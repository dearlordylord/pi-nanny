# Install and configure RoboNanny

To have an existing agent supervise another one, install `nanny` and follow [the supervision guide](supervise.md). The [hook setup](#register-agents-through-hooks) below is for Pi workers, containerized Claude Code, and pairs that you attach by hand.

## Requirements

- macOS on ARM64 with the [Rex CLI](https://www.superlogical.com/rex/docs/automate/cli). A Linux ARM64 controller host is qualified for native agents only.
- To build: Node.js 22.19 or newer, pnpm 10.29.3 and Bun 1.3.14. The installed `nanny` needs none of them.
- For Docker workers: the Docker CLI on the controller host, a Linux ARM64 container, and a pane whose outer process is `docker` or `docker-tools`.

The controller, both panes and their Rex server run on one machine. The Pi integration targets Pi 0.85.1. The [terminal qualification](../research/evidence/end-to-end.json) covers Pi with Rex 1.0.1, Codex CLI 0.179.0 and Claude Code 2.1.353. Supervision is qualified with Codex CLI 0.179.0 and 0.180.0 and with Claude Code 2.1.357, see [agent versions](../research/recovery/verification.md#agent-versions). Terminal recognition is version-specific. Recheck a changed agent UI before relying on notifications.

## Build and install

```sh
git clone https://github.com/dearlordylord/robonanny.git
cd robonanny
pnpm install --frozen-lockfile
pnpm package
node scripts/install.mjs install "$HOME/.local/bin"
```

The directory must be on the `PATH` of each participating agent. The installer refuses to overwrite an existing `nanny`.

For a Docker worker, also install the matching executable in its container:

```sh
node scripts/install.mjs install-container CONTAINER
```

It is placed at `/opt/robonanny/nanny`. To use another location, set `NANNY_CONTAINER_EXECUTABLE` to its absolute path for the controller and for `nanny supervise`. Recreating the container removes it. Keep the controller and the container executable on the same build.

Remove them from the same build that installed them. A changed file is left in place:

```sh
node scripts/install.mjs remove-container CONTAINER
node scripts/install.mjs remove "$HOME/.local/bin"
```

## Controller

`nanny supervise` and `nanny observe` reuse a running controller or start one. To run it yourself:

```sh
nanny serve 7391
```

It listens on `127.0.0.1`. Clients use `NANNY_URL`, which defaults to `http://127.0.0.1:7391`. `nanny doctor` shows the endpoint, version, instance, registrations and Rex access without changing anything. If the endpoint answers with an incompatible controller, `nanny supervise` reports it and does not start a second one.

Registrations and attachments are held in memory, so a stopped controller reports nothing. `nanny guard` starts it again and restores its pair. Without a guard, repeat `nanny supervise` [without `--start`](supervise.md#recover), or attach hook-based agents again. They register themselves with their next hook.

To see where time goes, set `NANNY_TRACE` to a file path before starting `nanny`. Each finished operation adds one JSON line with its name, start, duration and success, without any message text.

`NANNY_*` variables are read when a process starts, and empty values count as unset.

## Register agents through hooks

Read `rex hosts --json` on the controller host and copy its server's `home.endpoint`. Use Rex's explicit session and block IDs for the intended agent pane. A background process can serve several panes, so inherited `REX_BLOCK` and `rex whoami` do not establish the pane's identity.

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

A repeated `SessionStart` from the same process, pane and conversation keeps the attachment. Another process, pane or conversation under the same ID starts without one. If the conversation ID was unknown at registration, the first `SessionStart` supplies it.

### Codex CLI

Use local/direct execution. The qualified Codex runtime supports `codex --no-daemon`. For a thread in a shared daemon, follow [the next section](#codex-in-a-shared-daemon) instead.

Enable hooks in that pane's Codex configuration:

```toml
[features]
hooks = true
```

Merge the following events into that runtime's `hooks.json` under its `CODEX_HOME`. Use the config path for that pane. `nanny prepare-hooks CONFIG EXECUTABLE DIRECTORY` writes the same structure to a separate file for a config that names its `logicalSessionId`; it changes no runtime settings.

```json
{
  "hooks": {
    "SessionStart": [
      {
        "hooks": [
          { "type": "command", "command": "/absolute/path/nanny runtime-hook /absolute/path/worker.json" }
        ]
      }
    ],
    "UserPromptSubmit": [
      {
        "hooks": [
          { "type": "command", "command": "/absolute/path/nanny runtime-hook /absolute/path/worker.json" }
        ]
      }
    ],
    "Stop": [
      {
        "hooks": [
          { "type": "command", "command": "/absolute/path/nanny runtime-hook /absolute/path/worker.json" }
        ]
      }
    ]
  }
}
```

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

RoboNanny does not know which Rex pane displays the thread. It types nothing to such a worker, and `nanny continue` is refused. In the supervisor's goal, name the pane to use for the next instruction.

A supervising thread gets each notification as a message in its conversation. It runs with the thread's own settings, and its approval requests appear in the thread's window. After a daemon restart, notifications wait until the thread is loaded again. An open Codex window does that when it reconnects. Otherwise, resume the thread in Codex.

The controller reconnects after the daemon restarts, however long that takes. A stop that it missed is reported then. The registration ends with `nanny remove` or with the controller.

A new conversation is a new thread. Run `nanny remove` with its registration ID, then enroll and attach again. Until then, a supervisor's notifications keep going to the old thread.

### Claude Code

Configure `SessionStart`, `UserPromptSubmit`, `Stop`, and `StopFailure` as synchronous command hooks. Each event runs the same command with that pane's config path:

```sh
/absolute/path/nanny runtime-hook /absolute/path/reviewer.json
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

Add `containerId` with the full 64-character container ID to the pane config. Use the host's Rex server and the pane containing the container's terminal. The hook command inside the container is `/opt/robonanny/nanny runtime-hook /absolute/path/worker.json`.

In a container that can reach the host's loopback service, configure:

```sh
export NANNY_URL=http://host.docker.internal:7391
```

The client accepts this hostname, but reachability depends on the Docker networking setup.

### If an agent does not register

A runtime may hide a failing hook. Run the hook by hand from that agent's own shell and read the error:

```sh
echo '{"hook_event_name":"SessionStart","session_id":"SESSION","transcript_path":""}' | nanny runtime-hook /absolute/path/worker.json
```

`No qualified ancestor` names the executables it saw. After an agent updates itself, its running process may use a deleted executable; restart the agent. A refused connection means that `NANNY_URL` does not reach the controller.

A failed hook leaves an earlier registration under the same ID in place. `nanny status worker` shows its process and session, and `identity` says whether that process is still verified. `nanny attach` refuses an agent that is not.

## Attach and inspect

Start or resume each agent so its registration hook runs. Then attach the source to the receiver:

```sh
nanny attach worker reviewer
nanny status worker
```

Attachment takes effect on the worker's next stop. The receiver needs an idle, empty prompt. It does not need access to the worker's Rex socket to run `nanny capture worker`.

`nanny attach` records no goal file. Tell the supervising agent the goal and point it to [reviewing a stop](supervise.md#review-a-stop). It is also told once when the worker [is lost](supervise.md#when-the-worker-is-lost).

Detach with `nanny detach worker`. `nanny remove worker` also deletes the registration. Pi also supports `/nanny attach reviewer`, `/nanny status`, and `/nanny detach` inside its TUI.

## Observe a daemon-backed Codex thread

Codex clients that share a daemon have no verifiable terminal of their own, so `nanny supervise` refuses them. A thread can [enroll itself](#codex-in-a-shared-daemon). A reviewer in a Rex pane can also observe one without a configuration file:

1. The worker offers its thread by running this in its own shell. Codex sets `CODEX_THREAD_ID` there.

   ```sh
   nanny observe --endpoint /path/to/codex.sock --offer
   ```

2. The reviewer attaches to the thread ID contained in the reported `worker` value, after `codex-thread-`:

   ```sh
   nanny observe --endpoint /path/to/codex.sock --thread THREAD_ID
   ```

The reviewer receives each new finished turn once, with its real outcome, across App Server restarts. Turns that finish while the server is unreachable or the reviewer is busy are reported together, by the latest one. Earlier turns are not reported. Approval requests stay with the thread's own client and appear as `phase: blocked`. A thread is never reported as lost.

Observation records no goal file, so keep the goal in the reviewer's context. It cannot send work: `nanny continue` is refused, and remaining work is a blocker. For continuations, ask the user to reopen the conversation with `codex --no-daemon resume THREAD_ID` and supervise that pane.

The endpoint must be a socket owned by the controller's user on the controller's machine. A socket inside a container is not reachable. Behavior is qualified against isolated Codex 0.180.0 App Servers, not against the managed daemon's own update and restart cycle.

## Manual integration

For a custom integration, use `nanny register /absolute/path/instance.json` with a descriptor matching [RegisteredInstance](../src/model.ts).

The low-level commands `nanny hook ID start`, `nanny hook ID working`, `nanny hook ID stop OUTCOME`, and `nanny hook ID settled OUTCOME` accept explicit integration events. Use `runtime-hook` for Codex and Claude payloads. A `Stop` candidate alone does not confirm waiting.

## Delivery failures

Run `nanny status worker` to inspect a failed handoff. See [delivery limits](../README.md#delivery-limits) and [design decisions](decisions.md) before attempting it again.
