# RoboNanny

Notify one registered Codex or Claude receiver when a registered Pi, Codex or Claude source stops and waits for input. Delivery uses explicit Rex terminal input, with an empty-composer check, one bracketed paste and a separate Enter. A handoff does not prove agent receipt or task success.

Run one controller on the Mac. Registrations, bindings and pending notifications live only in memory. Restart requires registration and attachment again. Busy receivers and drafts fail visibly; there is no queue or replay.

## Build and run

Requires Node 22.19+, the installed Rex CLI, and the qualified local/direct agent runtimes. Docker enrollment additionally requires Mac Docker CLI access and Python 3 inside the container.

```sh
pnpm build
node dist/cli.js serve 7391
```

Expose this package's `nanny` executable on each participating agent's `PATH`. Notifications use `nanny capture ID`, so receivers need the CLI and their configured `NANNY_URL` too.

The server binds `127.0.0.1`. Clients use `NANNY_URL`, defaulting to `http://127.0.0.1:7391`. A Docker client may explicitly use `http://host.docker.internal:7391`. The controller remains an explicitly started process.

## Automatic source registration

Create a config for each runtime with explicit Rex IDs. For `server`, copy the Mac server's `home.endpoint` from `rex hosts --json`; replace the socket path below. The same config ID must not be used for another live pane.

```json
{
  "id": "my-source",
  "kind": "codex",
  "address": {
    "server": "unix:///absolute/path/to/rex/server.sock",
    "sessionId": "session:FULL-ID",
    "blockId": "block:FULL-ID"
  }
}
```

For Docker add `containerId` containing the full 64-character container ID. The hook locates its actual agent ancestor and proposes the PID/start/executable/TTY. Mac independently verifies the process and container, then proves exact-pane correspondence through an output-only OSC challenge. Inherited `REX_BLOCK` is never identity proof.

Configure Codex `SessionStart` and `Stop` hooks, or Claude `SessionStart`, `UserPromptSubmit`, `Stop` and `StopFailure` hooks, to execute the absolute compiled CLI and config paths:

```sh
node /absolute/path/dist/cli.js runtime-hook /absolute/path/source.json
```

The command reads the runtime's unchanged hook JSON from stdin, waits for storage acknowledgement and returns. Hooks do not wait for the source to become idle. Codex/Claude final waiting is confirmed independently through fresh native Rex events. Shared Codex daemon/remote hooks are rejected because their ancestry does not establish a client pane.

For Pi set `NANNY_CONFIG` to a config with `kind: "pi"` and load this package's `src/extension.ts` through Pi's normal extension mechanism. The extension registers its actual process, sends authoritative lifecycle events to the same controller, and preserves `/nanny attach TARGET_ID`, `/nanny detach` and `/nanny status`. `NANNY_INSTANCE` can select an already registered Pi instance. Each Pi session revalidates that descriptor and obtains a fresh registration token.

Receivers must also be registered current runtimes. They may use the same automatic SessionStart registration. An operator may explicitly register a verified descriptor from a JSON file with `register FILE`; native descriptors include the immutable lsof executable, PID, ps start and TTY, and Docker descriptors include inner process details. Self-binding and known subscription cycles are rejected.

## Commands

```sh
node dist/cli.js attach my-source my-receiver
node dist/cli.js detach my-source
node dist/cli.js status my-source
node dist/cli.js capture my-source
```

Capture runs through the Mac controller after identity verification. A receiver can use this command without accessing the source machine's Rex socket. The low-level `hook ID start|working` and `hook ID stop|settled OUTCOME` commands are available for explicit integration; use the automatic runtime parser for Codex/Claude hooks.

A Stop candidate alone never notifies. New input/working invalidates previous work regardless of logical prompt IDs. Fresh native error means failed waiting; idle after working without explicit interruption evidence remains unknown. Notifications say that task success is not implied. Failures after paste starts are Unknown and never automatically retried.

## Verification

`pnpm check` runs TypeScript/Effect diagnostics, lint/format/complexity/import/duplication checks and offline behavioral tests. Tests use Effect Rex/Identity layers and fail if they execute Rex or process-inspection commands. `pnpm probe:lifecycle` exercises the actual Pi SDK with a deterministic offline provider, separately from terminal qualification. `pnpm build` compiles the CLI.

Real disposable TUI qualification is separate and opt-in. It must use task-owned panes/configuration and preserve user agents. See [the implementation sketch](docs/implementation-sketch.md) for state ownership, identity limits and accepted transport semantics. Same-PID same-binary exec and future human input between separate terminal operations are not covered by an atomic guarantee.
