# Pi nanny

Purpose: keep the vocabulary for the proposed notification feature consistent.
Audience: product owners and contributors.
Status: research vocabulary.
Authority: terminology guidance, not a delivery guarantee.
Expected use: use these terms in requirements, models, and reports.
Lifecycle: update when the user changes a domain meaning.

## Language

**Nanny**: the one agent session currently selected to receive a pi session's stop notifications.
_Avoid_: orchestrator, fleet manager.

**Subscription**: the current assignment of a nanny to one pi session, or its absence.
_Avoid_: team membership.

**Settled run**: pi has stopped automatic work and awaits new input. This does not imply task success.
_Avoid_: successful task, process exit.

**Stop notification**: an automatically generated report that a subscribed pi run has settled.
_Avoid_: worker completion report.

**Handoff**: notification input has been accepted by Rex for the addressed terminal. This alone does not establish that the nanny processed it.
_Avoid_: confirmed delivery.
