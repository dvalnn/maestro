---
status: accepted
---

# A skip names its cause

A review's held node counts a lens as delivered when its member settled ok, rejected with a value, or skipped. A member
skips when its skeptic stands down, which delivers. It also skips when an input its lens reads is unavailable, and then
no review ran. A skipped `Settled` carries only an optional free-text reason (ADR 0006), so a fan-in node cannot tell
the two apart. The review closed the gap by wiring every lens input into the held node as an unread input. That list is
kept by hand, and a lens input left out of it reopens the hole.

The rule is:

- **A skipped `Settled` may carry a `cause`.** It is one of a closed set, `SkipCause` in `packages/ir`:
  - `upstream`: an input is unavailable. An upstream settled other than ok and nothing tolerates it, or it rejected
    without the output read.
  - `guard`: the instance's own `when` guard is not true, whatever made it so.
  - `cancelled`: a sibling ended the group (ADR 0006).
  - `no-items`: a group had no items.
- **The executor sets the cause it finds today.** It keeps its order of skips. A blocking upstream comes first, then the
  own guard, then an output an upstream rejected without. A guard that reads the status of a non-ok upstream gives
  `guard`, since the guard decided.
- **A group skipped through a member takes that member's cause.** A member takes the cause of its first worst result.
- **IR 1.5 gates the cause.** IR before 1.5 embeds a `Settled` schema closed to it, which the executor checks inputs
  against. So under older IR the executor sets no cause. An older maestro refuses 1.5 IR.
- **The outcome, reason and concert result of a skip stay as they were** under every IR version.
- **A new cause needs an ADR.** The set is a contract that fan-in nodes branch on.

A review counts a member skipped with `guard`, or with no cause, as delivered. Any other cause makes its lens
unreviewed, as a failed member does. The held node then waits on the lens groups and on `earlierRound`, which numbers
the held findings in the round after it. `earlierRound` is fed with `earlier`, so it is unavailable only when the round
before failed.

## Considered options

- **An object naming the upstream.** The reason already names it, and no consumer needs it. Rejected.
- **A new outcome for each cause.** It would break the one order `worstOutcome` follows (ADR 0006). Rejected.
- **A skipped member carries the outputs its results did produce.** The held node would still infer the cause from which
  outputs are missing. Rejected.
- **Keep the gate by wiring.** It works while the list is complete, and nothing checks that it is. Rejected.

## Consequences

- A fan-in node tells a stood-down skip from a fault without parsing a reason.
- A new lens input cannot reopen the hole.
- A review whose lens inputs failed may now reject rather than skip. Its concert result then names the review, not the
  failed upstream.
- Where only `earlier` is unavailable, the held node runs and lists every lens unreviewed. The consolidator still skips,
  since it reads `earlier` too.
- The IR minor makes an older maestro refuse new compositions until the operator upgrades.
- A skip with no cause settled under older IR, or was kept by a resume. The record and `maestro ls` keep the reason text
  only.
