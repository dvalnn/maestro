---
status: accepted
---

# A review measures no coverage per part of a change

A lens replies with findings alone, and the review tallies no parts of a change that no lens covered. Nothing in the
change, or in the lens's own account, tells a part the lens judged from a part it only read. So a clean review claims no
full coverage. The ask for both is dropped. On a bench run a lens answered each checklist item, and the owner ruled that
no arm ships.

## Considered options

- **Self-report.** Rejected: the bench kept the lens reply findings-only.
- **Findings.** Rejected: a clean lens names no part, so the whole change would read as uncovered.
- **Tool calls.** Rejected: they show what a lens opened, not what it judged. Lenses read patch files and search them
  through `Bash`, so a path names a patch file or sits inside shell text. The cost guard also counts this against them.

## Consequences

- A clean review's tally still shows only the `delivered` count.
- A signal that tells a judged part from an unread one would reopen the coverage ask.
