# Requirements and unresolved choices

Purpose: separate the user's requested behavior from implementation assumptions.
Audience: product owners and contributors.
Status: research intake, 2026-12-21.
Authority: U items restate user instructions; P and Q items are proposals and questions, not accepted requirements.
Expected use: use this list when accepting a design and selecting tests.
Lifecycle: update when the user resolves a choice; retain evidence and revise the model before implementation changes its meaning.

## User requirements

| ID | Requirement | Source in the conversation |
| --- | --- | --- |
| U1 | A running pi can have one nanny, Codex or Claude, or none. | Initial request; multiple nannies explicitly excluded. |
| U2 | Notify automatically when pi stops and waits for input. | Clarification that it has stopped completely. |
| U3 | Completion detection and sending must not depend on the model remembering to send a message. | Initial request for automation. |
| U4 | The nanny can attach itself and disable the subscription. | Initial request. |
| U5 | Trust the agents; no separate authorization system for changing the subscription. | Explicit rejection of protections against pi disabling oversight. |
| U6 | Reuse message transmission through Rex. | Existing transport identified by the user. |
| U7 | Keep the feature simple and understandable. | Explicit scope clarification. |
| U8 | Create a local repository under work/typescript; investigate language, code size, residency, performance, corner cases, and a formal model before deciding the implementation. | Current request. |
| U9 | If TypeScript is chosen, use Effect and the applicable code checks from Huly MCP and Jev. | Current request. |

One nanny per pi does not mean one pi per nanny. A nanny supervising multiple pi sessions remains a possible use; no global exclusive pairing is imposed.

## Proposed first-version semantics

| ID | Proposal | Consequence |
| --- | --- | --- |
| P1 | Attach affects the next settled event; attaching to an already idle pi does not immediately notify. | No surprising wakeup merely from connecting. |
| P2 | An explicit new assignment replaces the old one. | There is never a multicast list or an ownership contest. |
| P3 | Detach cancels notifications not yet handed to Rex. | Already inserted terminal input cannot be recalled. |
| P4 | Notify on normal stop, failure, and cancellation, and describe the outcome when known. | A blocked or aborted pi still gets attention. Never call every stop a success. |
| P5 | Keep notifications short, including source identity and a transcript reference. | No repeated terminal capture or entire transcript forwarding. |
| P6 | Never automatically replay an ambiguous terminal write. | Duplicate pings are avoided at the cost of possible missed pings after a crash. |
| P7 | A resumed/forked pi must establish its current runtime identity before using a stored address. | Do not inherit a live subscription merely because transcript history contains one. |
| P9 | If pi resumes work before submission, suppress its unsent old stop notification. | This coalesces events and can omit a ping. It needs explicit acceptance; retaining every stop would need a queue. |
| P8 | No mutual automatic stop-notification routes. | Prevent a notification-only conversation from repeatedly waking both agents. |

P1-P9 are proposed answers for investigation. They need not all become features or validation machinery.

## Choices that change the amount of code

| ID | Choice | Small version | Larger version |
| --- | --- | --- | --- |
| Q1 | Delivery guarantee | One bounded attempt; visible failure/unknown state. | Durable retry, receiver acknowledgement, duplicate suppression at receiver. |
| Q2 | Attach mechanism | Pi command and explicit nanny address. | A cross-process CLI with durable assignment and acknowledgement. |
| Q3 | Busy recipient or human draft | Defer until the recipient is demonstrably ready, or surface failure. | Runtime-specific queue adapters and editor coordination. |
| Q4 | Pi restart | Subscription is re-established; no historical event replay. | Persistent registrations, event IDs and recovery of unfinished delivery. |
| Q5 | Machine boundaries | Same Rex server, possibly a containerized pi. | Explicit host routing and tool installation on each execution host. |
| Q6 | Independent nanny lifetime | No service survives the pi process. | A resident observer can continue retrying after pi exits. |

## Corner cases and expected investigation result

| Case | Why it matters | Required design treatment |
| --- | --- | --- |
| `turn_end` during tool use | Not the final stop. | Use session-level settlement. |
| `agent_end` before retry/compaction/follow-up | Premature pings. | Use `agent_settled`; observed for retry/follow-up. |
| Explicit cancellation or provider error | Settled is not successful. | Preserve known outcome; physical Escape still needs a TUI check. |
| UI question while a tool remains active | May not emit settled yet. | Separate future event if the user wants mid-run questions. |
| Pi merely stalls during a provider/tool call | No settlement event. | Not a stop notification; stall watchdog is additional scope. |
| Attach while working | Current run may finish immediately. | Define the attach linearization point. |
| Attach while idle | There is no new completed run. | Decide whether to notify immediately; P1 proposes no. |
| Replace/detach during a send | A previous recipient may already have bytes. | Generation invalidates unsent work, not accepted input. |
| Two concurrent attachments | Integer read-modify-write can lose an update. | One in-process owner, or atomic store/locking if external writers exist. |
| Same pane, restarted agent | Pane ID survives a process change. | Agent incarnation is distinct from pane address. |
| Pi resumed twice from one transcript | Session ID alone may identify two running processes. | Decide whether a contact names the logical session or one runtime instance. |
| Extension reload or duplicate installation | Duplicate handlers can create duplicate pings. | Dispose the old instance; qualify reload behavior before installation. |
| Codex shared daemon | Parent environment can name another pane. | Explicit source and destination IDs; never `whoami` guessing. |
| Pane moved between sessions | Block ID remains stable, old session may not. | Resolve its current session when dispatching. |
| Nanny exited into shell | Text would go to a different program. | Do not equate an open pane with a connected agent. |
| Foreground child of nanny | Process name alone is insufficient. | Inspect process ancestry/status; acknowledge remaining race. |
| Human has partially typed input | Sending can merge with their draft. | No arbitrary terminal write until the UI behavior is qualified. |
| Failure after text, before Enter | Retry can duplicate text; next human Enter may submit it. | Track unknown outcome; plain two-call delivery is non-transactional. |
| Failure after Enter, before acknowledgement | Sender cannot know whether the nanny woke. | No exactly-once claim through terminal input alone. |
| Duplicate/replayed event | Extra nanny turn and token spend. | Stable event/run ID or process-local deduplication, depending on scope. |
| Source restarts after event but before save | State may be lost. | Recovery policy determines required persistence. |
| Notifications cause another stop notification | A cycle can consume tokens indefinitely. | One-way source subscription; no automatic reverse pairing. |
| Nanny address equals the source pi pane | A self-notification can start another run and notify again. | Reject self-targets or explicitly disable automatic feedback. |
| One nanny and several pi sessions | Concurrent input may interleave. | Recipient serialization or runtime queue is a separate requirement. |
| Foreign stdout, remote/container process | Local paths or IDs may not be valid there. | Contact must include explicit execution/server routing. |
| Multiline/control content | Terminal paste is not an application API. | Generate a bounded fixed-format message; keep transcript text out of the shell path. |

The feature does not launch agents, assign tasks, choose models, judge progress, or decide whether a result is correct. Those remain nanny behavior.
