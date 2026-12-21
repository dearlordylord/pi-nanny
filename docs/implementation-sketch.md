# First implementation unit

Purpose: define the small accepted implementation direction before writing product code.
Audience: contributors and product owner.
Status: implementation sketch, 2026-12-21.
Authority: user authorized implementing the small extension and first connection to the existing existing project pair; specific delivery limitations below are made explicit for this unit.
Expected use: implement and review the feature against this sketch.
Lifecycle: update when an accepted implementation deviation changes an interface or behavior.

## Shape choice

Compared an extension-owned binding controlled by pi commands with an external CLI writing a shared binding file. Choose the extension owner. It avoids filesystem races, durable registration and a second process. Nannies can issue the documented pi commands through existing Rex input. No independent CLI, broker or daemon is introduced.

The data shape is an optional binding `{ target: { sessionId, blockId, kind }, incarnation: { pid, name, path? }, generation }`, an increasing settled-event counter, and a tagged delivery result `Detached | Attached | HandedOff | Failed | Unknown`. There is one binding per extension instance. Session replacement/reload clears it. Fresh attachment replaces it. Self-targets are rejected.

The capabilities are a pure notification/command policy, an Effect-based Rex adapter, and the pi extension entrypoint. Boundary data is decoded; internal records are readonly. Product code has no unchecked casts, global clock reads or shell interpolation. Effect owns bounded subprocess I/O and cancellation. A small injected Rex port supports deterministic tests without test-framework mocks.

## Semantics

- Pi's real `agent_settled` event triggers the notification. Neither `agent_end` nor a model-authored completion message does.
- Attach affects future settled events, with no immediate retroactive ping. Detach/replace invalidates unsubmitted old work; an in-flight write cannot be recalled.
- A stop means stopped, including error/cancel, not successful task completion.
- A generated single-line bounded message identifies the source and tells the nanny how to capture its output. It does not paste the whole answer or transcript.
- Target process identity is checked at attachment and before handoff. An agent exiting into a shell is not a valid target.
- Only qualified idle, empty-composer states are eligible. Busy agents, unknown UI layouts, human drafts and dialogs fail visibly. There is no deferred queue or automatic replay. This first version can miss a notification; it does not promise every stop is eventually delivered.
- Use explicit Rex session/block IDs. Resolve moved blocks when supported, rather than guessing from inherited Codex environment.
- Real-surface deviation accepted by the lead on 2026-12-21: a combined text-plus-carriage-return write remained in the Codex composer and started no turn. Use text write followed by the real Rex Enter key event. It remains best-effort terminal input. A queued byte count is not an application receipt. Any failure after the first write starts, including Enter failure, is Unknown and is not replayed.

## Verification and installation

Deterministic behavioral tests cover attachment, replacement/detach, settlement, stale asynchronous results, empty/busy/draft guards and ambiguous handoff. A real SDK probe exercises the actual extension with fixture model responses. Real disposable Rex/TUI surfaces qualify delivery; preserve user focus and remove task-owned surfaces afterwards. Do not infer end-to-end acceptance from a recording fixture alone.

Install locally only after applicable code/model checks and an independent review pass. First live connection is the explicitly authorized existing existing project pi/Codex pair. Inspect the pane state before issuing reload/attach commands. No task instruction is sent to the agents beyond setup and the automatic stop notification.

Transport update, 2026-12-21: send the notification as an explicit bracketed paste, then send a separate Enter key event. Raw rapid text followed immediately by Enter remained unsubmitted in the observed Codex TUI. The parent observed bracketed-paste submission on Codex 0.179.0; full product delivery to both real Codex and Claude TUIs passed with a loopback fixture provider. See ../research/evidence/end-to-end.json. Windows is unsupported. Byte receipts count the complete wrapped UTF-8 payload, not just the notification. Embedded paste terminators are rejected before writing. No retries or receiver-acknowledgement guarantee are added.
