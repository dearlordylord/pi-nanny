# Design decisions

Rex already connects the participating agents. Reusing it avoids another broker and its installation, credentials, and lifecycle.

A terminal write cannot distinguish a lost receipt from a lost message. Retrying would risk starting the supervisor twice. Confirmed delivery would require cooperation from the receiving agent, so it is outside the current scope.

Process checks assume cooperative local agents. They cannot prove which JavaScript module a Node process loaded or detect every same-PID, same-binary exec. A shared Codex daemon cannot establish which client terminal emitted a hook.

A worker in a shared Codex daemon is therefore identified by the daemon's socket and its thread ID, and observed through the daemon's own protocol. RoboNanny only reads. `thread/resume` would also subscribe, but it replays pending approvals to the new client and can load a stopped thread.

The daemon applies an ordinary client's name to the model requests it sends for every thread. RoboNanny connects under the name Codex reserves for its own daemon client, which has no such effect, and gives its own name as the client title.

Pi's SDK requires Promise-returning command handlers. The isolated [SDK bridge](../src/pi-sdk.ts) is the approved exception, checked by [the bridge guard](../scripts/check-pi-sdk.mjs).
