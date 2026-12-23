# Design decisions

Rex already connects the participating agents. Reusing it avoids another broker and its installation, credentials, and lifecycle.

A terminal write cannot distinguish a lost receipt from a lost message. Retrying would risk starting the supervisor twice. Confirmed delivery would require cooperation from the receiving agent, so it is outside the current scope.

Process checks assume cooperative local agents. They cannot prove which JavaScript module a Node process loaded or detect every same-PID, same-binary exec. Shared Codex daemons also cannot establish which client terminal emitted a hook.

Pi's SDK requires Promise-returning command handlers. The isolated [SDK bridge](../src/pi-sdk.ts) is the approved exception, checked by [the bridge guard](../scripts/check-pi-sdk.mjs).

Recovery must preserve intent without replaying uncertain terminal input: a lost receipt cannot distinguish input that was accepted from input that was lost. The [recovery design](../research/recovery/design.md) persists intent and keeps ownership and review capabilities in memory.

A notification pasted without Enter is the one interrupted write with a known outcome: RoboNanny itself did not send the Enter. Completing it is not a replay, because the text is never pasted again and any change to the prompt cancels it.

A command that reaches its time limit is killed with SIGKILL. Docker's client answers SIGTERM by exiting with code 0, which would turn a timeout into an empty success.

Observation and delivery are separate services because evidence for one is not evidence for the other. A Codex thread can be observed reliably while no terminal is known to show it, so an observer never supplies a destination.

A notification refused before any write is kept until the supervisor is free. Dropping it would lose the first stop whenever the worker finishes during the supervisor's setup turn. This is one pending fact per worker in memory, not a queue.

Rex accepts a block ID in place of a session. Addressing by block keeps a pair working when a pane moves between sessions.

Identity compares what the kernel reports about a process: its executable file, start time and terminal. The command line is not evidence, since a path in it can contain spaces and a process can rewrite it. A hook and the controller run with different locales and time zones, so both read process data in one fixed environment.

The command line uses Effect's CLI module, with stand-ins for the platform services that only its prompts and path options need.
