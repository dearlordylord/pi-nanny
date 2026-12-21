// Deliberately unsafe variant: blindly replay a write with an unknown outcome.
// A counterexample is expected. This is an investigation instrument, not policy.
module retry_counterexample {
  import nannyCore.* from "./nanny"
  import nanny.* from "./nanny"
  action unsafeReplay = {
    nondet n = audit.attempted.oneOf()
    all {
      state.notice == Some(Unknown(n)),
      state' = { ...state, notice: Some(Pending(n)) },
      audit' = audit,
      wire' = wire
    }
  }
  action badStep = any { step, unsafeReplay }
}
