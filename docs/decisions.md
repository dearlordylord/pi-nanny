# Design decisions

Rex already connects the participating agents. Reusing it avoids another broker and its installation, credentials, and lifecycle.

A terminal write cannot distinguish a lost receipt from a lost message. Retrying would risk starting the supervisor twice. Confirmed delivery to a pane would require cooperation from the receiving agent, so it is outside the current scope.

Delivery to a thread in a shared Codex daemon can be confirmed, because the conversation is readable. Codex accepts a text before it enters the conversation, and drops it if the turn is interrupted first. It does not reject a text that it already has. RoboNanny therefore marks each notification with an ID and looks for that ID in the conversation. Only a turn that is over without the ID is a reason to send again. A prompt hook that blocks the text looks the same as a dropped text, so the number of sends is limited.

A waiting notification has no queue of its own. A worker has at most one, and the attempt to deliver it is what waits.

Process checks assume cooperative local agents. They cannot prove which JavaScript module a Node process loaded or detect every same-PID, same-binary exec. A shared Codex daemon cannot establish which client terminal emitted a hook.

A worker in a shared Codex daemon is therefore identified by the daemon's socket and its thread ID, and observed through the daemon's own protocol. The only thing RoboNanny writes there is a supervisor's notification, sent without a model, sandbox, or approval setting because those would stay in effect for the user's later turns. `thread/resume` would also subscribe, but it replays pending approvals to the new client and can load a stopped thread.

The daemon applies an ordinary client's name to the model requests it sends for every thread. RoboNanny connects under the name Codex reserves for its own daemon client, which has no such effect, and gives its own name as the client title.

Pi's SDK requires Promise-returning command handlers. The isolated [SDK bridge](../src/pi-sdk.ts) is the approved exception, checked by [the bridge guard](../scripts/check-pi-sdk.mjs).
