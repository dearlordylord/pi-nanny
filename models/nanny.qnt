// Research proposal for one local subscription coordinator.
// Owner approved the state sketch on 2026-12-21, not a production delivery policy.
// Rex handoff is weaker than recipient processing. Network outcomes are abstract.
// Plain Quint: one shared local coordinator, no distributed agreement protocol.
module nannyCore {
  type Option[a] = Some(a) | None
  type NannyId = int
  type Generation = int
  type RunId = int
  type Binding = { nanny: NannyId, generation: Generation }
  type Notice = { runId: RunId, binding: Binding }
  type Delivery = Pending(Notice) | InFlight(Notice) | HandedOff(Notice) | Unknown(Notice)
  type Activity = Waiting | Working(RunId)
  type State = {
    binding: Option[Binding],
    generation: Generation,
    runNumber: RunId,
    activity: Activity,
    notice: Option[Delivery]
  }
  type Audit = {
    seen: Set[str],
    attempted: Set[Notice],
    received: Set[Notice],
    duplicateAttempt: bool,
    duplicateReceipt: bool,
    unauthorizedAttempt: bool,
    prematureAttempt: bool,
    staleOverwrite: bool
  }
  pure val NANNIES = Set(1, 2)
  pure val MAX_GENERATION = 3
  pure val MAX_RUN = 3
  pure val initial_state: State = {
    binding: None, generation: 0, runNumber: 0, activity: Waiting, notice: None
  }
  pure val initial_audit: Audit = {
    seen: Set(), attempted: Set(), received: Set(),
    duplicateAttempt: false, duplicateReceipt: false, unauthorizedAttempt: false, prematureAttempt: false, staleOverwrite: false
  }
  pure def mark(a: Audit, name: str): Audit = { ...a, seen: a.seen.union(Set(name)) }
  pure def clearUnsent(s: State): Option[Delivery] = match s.notice {
    | None => None
    | Some(d) => match d { | InFlight(_) => s.notice | _ => None }
  }
  pure def bindingMatches(s: State, n: Notice): bool = s.binding == Some(n.binding)
  pure def canAttach(s: State, nanny: NannyId): bool =
    NANNIES.contains(nanny) and s.generation < MAX_GENERATION
  pure def applyAttach(s: State, nanny: NannyId): State = {
    ...s, binding: Some({ nanny: nanny, generation: s.generation + 1 }),
    generation: s.generation + 1, notice: clearUnsent(s)
  }
  pure def canDetach(s: State): bool = s.binding != None and s.generation < MAX_GENERATION
  pure def applyDetach(s: State): State = {
    ...s, binding: None, generation: s.generation + 1, notice: clearUnsent(s)
  }
  pure def canStart(s: State): bool = s.activity == Waiting and s.runNumber < MAX_RUN
  pure def applyStart(s: State): State = {
    ...s, runNumber: s.runNumber + 1, activity: Working(s.runNumber + 1), notice: clearUnsent(s)
  }
  pure def canSettle(s: State): bool = s.activity != Waiting
  pure def applySettle(s: State): State = match s.activity {
    | Waiting => s
    | Working(runId) => {
      val notice = match s.binding {
        | None => None
        | Some(binding) => Some(Pending({ runId: runId, binding: binding }))
      }
      { ...s, activity: Waiting, notice: notice }
    }
  }
  pure def pendingNotice(s: State): Option[Notice] = match s.notice {
    | None => None
    | Some(d) => match d { | Pending(n) => Some(n) | _ => None }
  }
  pure def pendingSet(s: State): Set[Notice] = match pendingNotice(s) {
    | None => Set()
    | Some(n) => Set(n)
  }
  pure def canSubmit(s: State, n: Notice): bool = and {
    pendingNotice(s) == Some(n), bindingMatches(s, n), s.activity == Waiting
  }
  pure def applySubmit(s: State, n: Notice): State = { ...s, notice: Some(InFlight(n)) }
  pure def recordAttempt(a: Audit, s: State, n: Notice): Audit = {
    ...a, seen: a.seen.union(Set("submit")), attempted: a.attempted.union(Set(n)),
    duplicateAttempt: a.duplicateAttempt or a.attempted.contains(n),
    unauthorizedAttempt: a.unauthorizedAttempt or not(bindingMatches(s, n)),
    prematureAttempt: a.prematureAttempt or s.activity != Waiting
  }
  pure def ownsResult(s: State, n: Notice): bool = s.notice == Some(InFlight(n))
  pure def applyResult(s: State, n: Notice, uncertain: bool): State =
    if (ownsResult(s, n)) {
      ...s, notice: Some(if (uncertain) Unknown(n) else HandedOff(n))
    } else s
  pure def recordResult(a: Audit, s: State, n: Notice, uncertain: bool, received: bool): Audit = {
    val seen = a.seen.union(Set(if (uncertain) "unknown" else "handoff"))
    val afterStale = if (ownsResult(s, n)) seen else seen.union(Set("stale-result"))
    val afterLate = if (received and not(bindingMatches(s, n)))
      afterStale.union(Set("late-handoff")) else afterStale
    val afterUnknown = if (uncertain)
      afterLate.union(Set(if (received) "unknown-received" else "unknown-lost")) else afterLate
    {
      ...a, seen: afterUnknown, received: if (received) a.received.union(Set(n)) else a.received,
      duplicateReceipt: a.duplicateReceipt or (received and a.received.contains(n)),
      staleOverwrite: a.staleOverwrite or
        (not(ownsResult(s, n)) and applyResult(s, n, uncertain).notice != s.notice)
    }
  }
}
module nanny {
  import nannyCore.*
  var state: State
  var audit: Audit
  var wire: Set[Notice]
  action init = all { state' = initial_state, audit' = initial_audit, wire' = Set() }
  action attach(nanny: NannyId): bool = all {
    canAttach(state, nanny), state' = applyAttach(state, nanny),
    audit' = mark(audit, "attach"), wire' = wire
  }
  action detach = all {
    canDetach(state), state' = applyDetach(state), audit' = mark(audit, "detach"), wire' = wire
  }
  action start = all {
    canStart(state), state' = applyStart(state), audit' = mark(audit, "start"), wire' = wire
  }
  action settle = all {
    canSettle(state), state' = applySettle(state), audit' = mark(audit, "settle"), wire' = wire
  }
  action submit(n: Notice): bool = all {
    canSubmit(state, n), state' = applySubmit(state, n),
    audit' = recordAttempt(audit, state, n), wire' = wire.union(Set(n))
  }
  action finish(n: Notice, uncertain: bool, received: bool): bool = all {
    wire.contains(n), uncertain or received,
    state' = applyResult(state, n, uncertain),
    audit' = recordResult(audit, state, n, uncertain, received), wire' = wire.exclude(Set(n))
  }
  action submitPending = {
    nondet n = pendingSet(state).oneOf()
    submit(n)
  }
  action finishAny = {
    nondet n = wire.oneOf()
    nondet uncertain = Set(false, true).oneOf()
    nondet received = Set(false, true).oneOf()
    finish(n, uncertain, received)
  }
  action step = {
    nondet nanny = NANNIES.oneOf()
    any { attach(nanny), detach, start, settle, submitPending, finishAny }
  }
  observation attached = audit.seen.contains("attach")
  observation detached = audit.seen.contains("detach")
  observation started = audit.seen.contains("start")
  observation settled = audit.seen.contains("settle")
  observation submitted = audit.seen.contains("submit")
  observation handedOff = audit.seen.contains("handoff")
  observation unknownOutcome = audit.seen.contains("unknown")
  observation staleResultIgnored = audit.seen.contains("stale-result")
  observation lateHandoff = audit.seen.contains("late-handoff")
  observation ambiguousButReceived = audit.seen.contains("unknown-received")
  observation ambiguousButLost = audit.seen.contains("unknown-lost")
  val noDuplicateReceipt = not(audit.duplicateReceipt)
  val noStaleOverwrite = not(audit.staleOverwrite)
  val receivedOnlyAfterAttempt = audit.received.forall(n => audit.attempted.contains(n))
  val noDuplicateAttempt = not(audit.duplicateAttempt)
  val noObsoleteDispatch = not(audit.unauthorizedAttempt)
  val noPrematureDispatch = not(audit.prematureAttempt)
  val safety = and {
    noDuplicateAttempt, noObsoleteDispatch, noPrematureDispatch, receivedOnlyAfterAttempt, noStaleOverwrite, noDuplicateReceipt
  }
}
