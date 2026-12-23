# Design decisions

Rex already connects the participating agents. Reusing it avoids another broker and its installation, credentials, and lifecycle.

A terminal write cannot distinguish a lost receipt from a lost message. Retrying would risk starting the supervisor twice. Confirmed delivery would require cooperation from the receiving agent, so it is outside the current scope.

Process checks assume cooperative local agents. They cannot prove which JavaScript module a Node process loaded or detect every same-PID, same-binary exec. Shared Codex daemons also cannot establish which client terminal emitted a hook.

Pi's SDK requires Promise-returning command handlers. The isolated [SDK bridge](../src/pi-sdk.ts) is the approved exception, checked by [the bridge guard](../scripts/check-pi-sdk.mjs).

Recovery must preserve intent without replaying uncertain terminal input: a lost receipt cannot distinguish input that was accepted from input that was lost. The proposed [recovery design](../research/recovery/design.md) keeps live ownership and review capabilities ephemeral. It is not yet implemented or approved.
