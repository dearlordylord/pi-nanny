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

Losing a worker needs positive evidence: the operating system or the container helper finds the process gone or its number reused, Docker says that the container is not running, or the pane's Docker client is gone. "No such container" counts only when that client is gone too, because another Docker context gives the same answer. A false report would end the supervision of a worker that is still running. A missed one only delays the news.

Failed checks never end supervision, however many there are. A timeout looks the same for a live and a dead worker, and a loaded machine can fail every check for minutes. Giving up would lose the stop that follows.

The notification itself carries the instructions. It is the only text certain to be in the reviewer's context, which may have been compacted or never have held the guide. It names the goal file instead of quoting it, because an agent's TUI collapses long input and RoboNanny could then not check what the prompt holds.

Rex accepts a block ID in place of a session. Addressing by block keeps a pair working when a pane moves between sessions.

Identity compares what the kernel reports about a process: its executable file, start time and terminal. The command line is not evidence, since a path in it can contain spaces and a process can rewrite it. A hook and the controller run with different locales and time zones, so both read process data in one fixed environment.

A killed controller cannot report its own end, and RoboNanny installs no service that could. The reviewer therefore runs `nanny guard` in its own shell. It exists only while the reviewer supervises the worker, holds no authority of its own and repeats the setup that the user already asked for. It never decides what setup would ask about. It remembers the latest stop that the reviewer received, so that a new controller announces only a newer one.

Claude Code reports `working` while a background command runs, although its turn is over. A reviewer in that state can receive messages. A worker in that state is reported after five minutes, because the command may be the test that it waits for.

Codex wraps its footer when the directory and title are wider than the pane. A line counts as a continuation only if its first word did not fit on the line above. Any other extra line can be a dialog, in which Enter would confirm something.

The command line uses Effect's CLI module, with stand-ins for the platform services that only its prompts and path options need.
