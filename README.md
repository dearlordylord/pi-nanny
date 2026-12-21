# pi-nanny

Purpose: notify one Codex or Claude nanny when pi stops and waits for input.
Status: implemented and qualified with real pi, Codex, and Claude terminal sessions.
Authority: user-authorized small implementation, with limits below and validation evidence kept in the repository.
Expected use: install the extension, attach one nanny, and inspect the status when delivery fails.
Lifecycle: update this guide with behavior, runtime compatibility, or installation changes.

The extension runs inside pi. It uses `agent_settled` and sends through Rex. There is no separate daemon, message broker, or polling loop. Effect 4.0.0 is the sole product runtime dependency.

## Install and attach

Run this command in the source project's directory:

```sh
pi install -l git:github.com/dearlordylord/pi-nanny --approve
```

In the source pi session, use:

```text
/reload
/nanny attach session:FULL-REX-SESSION-ID block:FULL-REX-BLOCK-ID codex
/nanny status
/nanny detach
```

The attachment IDs identify the nanny's Rex session and pane. Choose `claude` for Claude Code. Use full IDs from Rex listings. The nanny can issue these pi commands through the existing Rex text-and-Enter workflow.

Attach replaces the old nanny. It does not immediately report an already idle pi. Reload, resume, fork, or session replacement clears the binding. Reattach after those operations or after moving a pane between Rex sessions.

## Delivery behavior

Only `agent_settled` triggers a notification. Retries and queued follow-ups can produce several `agent_end` events before one final settlement. A stop can be an error or cancellation, so the notification does not imply task success.

The receiver must still be the attached process, publish idle/done status, and show a supported empty composer. Busy agents, human drafts, and unknown layouts fail visibly in pi's nanny status. There is no queue or automatic replay. A source run resuming before submission cancels the old pending ping.

The notification is an explicit bracketed paste followed by a separate Enter key event. Rapid unbracketed input did not submit in the tested Codex. `HandedOff` confirms queued terminal input, not processing by the nanny. A failure after writing begins is `Unknown` and is not retried.

Process/UI checks and input are separate operations. A last-moment agent exit or human edit can race them. One nanny receiving concurrent notifications from several pi sessions has no shared input serialization in this version.

The extension reads `REX_BLOCK` from its own pi process and resolves its session with `rex session inspect <block-id> --json`. It does not require `REX_SESSION` or guess from the Codex operator's shared environment.

## Qualified surfaces

The default extension file was loaded in a real pi 0.85.1 TUI under Rex 1.0.1 on macOS. Its settled event started real Codex 0.179.0 and Claude Code 2.1.353 turns using fixed loopback provider responses. Draft refusal, busy refusal, replacement, and detach were checked within the scopes recorded in [end-to-end evidence](research/evidence/end-to-end.json).

Codex's supported empty composer is `› Ask Codex to do anything`. Claude's supported composer is an empty `❯`, including its nonbreaking space. Claude's initial dim “Try…” hint is refused. Windows and other UI layouts are unqualified. Large captures fail visibly rather than being truncated for a composer check.

A live installed pi → Codex check also confirmed automatic handoff and a new nanny turn reading the source pane. The compact Codex footer without a separator is supported. Attachments are local runtime state and are not included in this repository.

## Development checks

```sh
pnpm install --frozen-lockfile --ignore-scripts
pnpm check
pnpm probe:lifecycle
```

`pnpm check` includes TypeScript, strict Effect diagnostics, lint, formatting, complexity, cycles, duplication, 13 behavioral tests, and the bounded formal model. The lifecycle probe loads the actual extension in real offline SDK sessions. It executes attach/detach commands and checks one notification for normal completion, retry, queued continuation, and an aborted result.

The [formal model](models/nanny.qnt) samples 1,000 bounded traces and requires every observation to be reached. An unsafe replay variant must produce a duplicate receipt. Simulation is not an exhaustive proof or an implementation guarantee.

See [CHECKS.md](CHECKS.md), [verification evidence](research/evidence/verification.json), [tooling provenance](docs/tooling.md), and the earlier [research report](docs/research.md).
