---
status: accepted
---

# A retention rule belongs to the user

Only a `prune` by hand gives disk space back, so a machine that runs unattended fills its disk. A rule can delete old
concerts instead. The question is who sets it, as one data root holds the concerts of many projects.

The rule is:

- **Only the user's config file holds `retention`.** A workspace file, a preset or a `-c` that sets it is refused.
- **It is a machine setting, not a concert setting.** No concert records it.
- **Each command reads it as it is now.** So a resume of an old concert follows today's rule.
- **It governs every concert in the data root,** whichever project performed it.

What the rule deletes, and when, is in [CLI README: Retention rule](../../packages/cli/README.md#retention-rule).

## Two kinds of settings

|                      | Concert setting                             | Machine setting             |
| -------------------- | ------------------------------------------- | --------------------------- |
| Governs              | What a concert runs under                   | The data root               |
| Set in               | Any config layer                            | The user's config file      |
| Recorded             | In the [config snapshot][snapshot]          | Never                       |
| Read by a `resume`   | From the snapshot                           | From the file, as it is now |
| When it is malformed | A `perform` and a `resume` are both refused | Only a `perform` is refused |

A snapshot keeps the text of each config file. So `retention` leaves the text of the user's file before a concert sees
it, and the other keys keep their line numbers. A `retention` in an older snapshot meets no schema, so a later change to
the schema never stops a resume.

[snapshot]: 0019-a-concert-records-its-config.md

## The name is reserved

A pack's id is its config namespace, so no pack may have the id `retention`. An older concert may hold params of such a
pack. To ignore them would run other work than was recorded, so its resume or encore is refused. The recorded graph
names the packs it used, which tells those params from a rule.

## Considered options

- **Let each project set a rule.** One project's file would then delete another project's concerts. Rejected.
- **Record the rule with the concert.** A resume would then apply an old rule to the whole data root. Rejected.
- **Make an exception to R-01.** The rule does not change what a concert runs under, so none is needed. Rejected.
- **A key for each protection.** The 24 hours after a settle are fixed, and an open hold counts by what a resume would
  still use. A user protects any other concert with a mark. Rejected.
- **Keep the concerts of landed work for good.** Their number only grows, and the user can mark the ones that matter.
  Rejected.
- **Compress old concerts.** The need is disk space, and deletion meets it. Left out.

## Consequences

- A machine with a rule needs no `prune` by hand.
- The trace of a landed commit goes with its concert
  ([ADR 0029](0029-what-a-result-rests-on-is-computed-from-the-graph.md)). A user who wants to keep it marks the
  concert.
- When a ticket closes, the factory takes its marks off. So its concerts may go at a later settle.
- Marked and protected concerts can alone exceed a limit, which then deletes nothing.
- `maestro config` does not show the rule, as it shows what a concert runs under.
