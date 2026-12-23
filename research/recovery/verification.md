# Implementation evidence, December 23, 2026

Partial implementation only: proposed P1 recovery design and initial P2 doctor protocol. P2 does not yet report endpoint, Rex access or registrations or validate peer compatibility. P3 through P9 remain unimplemented. No acceptance scenario is claimed.

Commands run in the dedicated checkout:

- `pnpm typecheck`: passed, zero diagnostics.
- `pnpm build`: passed.
- `pnpm exec tsx --test test/http.test.ts`: blocked by EPERM creating tsx IPC socket.
- `node --import tsx --test test/http.test.ts`: all five tests blocked by EPERM binding loopback, including existing tests.
- `pnpm probe:lifecycle`: blocked by EPERM creating tsx IPC socket.
- `pnpm check`: typecheck passed; lint reached dprint, which reported one formatting difference and an unwritable cache. The reported source formatting difference was corrected afterward; no full pass claimed.
- Formatting with a fresh task-owned cache: blocked fetching the formatter plugin by unavailable DNS. No restriction was weakened.

No live agents, installed dependencies, active controller or user settings were changed. Live trials require separate opt-in. No cost or platform qualification was performed. Recovery remains a proposal and requires evaluation before implementation.

Follow-up implementation:

- User reports all five HTTP tests passed on the host.
- Formatter now runs successfully; typecheck and build passed after discovery changes.
- Doctor now reports version, registration IDs and explicit unprobed Rex access.
- Added pinned Bun 1.3.14 two-target packaging with ambient configuration loading disabled and artifact size/digest manifest, plus integrity verifier.
- `pnpm package`: Mac ARM64 executable compiled; Linux ARM64 runtime download failed extraction. No complete release manifest or Linux qualification claimed.
- Commits are now operator-owned per user instruction.
- Final `pnpm check`: passed, including formatting, restrictions, complexity, cycles, duplication and all 58 offline tests.

P4 follow-up: removed Python subprocesses from Docker inspection and attestation.
Added versioned CLI helper with fixed marker operations and absolute container
executable configuration. Added invalid-operation tests. Typecheck, build and
lifecycle probe pass. Live Docker marker/cleanup/ownership qualification remains
pending. Updated P7 moving-reviewer acceptance was read; it is not implemented.
