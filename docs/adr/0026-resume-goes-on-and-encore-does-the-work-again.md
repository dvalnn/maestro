---
status: accepted
---

# A resume goes on from the stopping point, and an encore does the work again

A concert can be continued in two ways, `resume` and `encore`, and [ADR 0015](0015-concert-fork.md) proposes a third, a
fork. An operator has to know which one to use, and what will run, before spending on it. Matching each instance by a
hash of its inputs gave no such answer. A resume ran finished checks again, and kept a review of code that had changed.

The rule is:

- **A resume picks up from the stopping point, or from a step the operator names with `--from`.** It keeps the concert.
  It runs what did not finish, each failure or rejection that nothing went on from, and all that reads from those. It
  keeps the rest.
- **An encore does the work again, and is told what to improve.** It is a new concert, and always takes guidance. Each
  agent that has a session from the earlier concert goes on in it, with a new turn.

| The operator wants to                          | Command         | Concert | Carried over                       |
| ---------------------------------------------- | --------------- | ------- | ---------------------------------- |
| Finish this work, after fixing what stopped it | `resume`        | Same    | Each result the stop did not touch |
| Improve finished work                          | `encore`        | New     | Each agent's session, and the code |
| Start other work from a result                 | Fork, not built | New     | The results the command names      |

**A step that runs sees the composition and the target as they are now, and a kept step keeps its result:**

- A step that runs reads the composition, its code and its file params as they are now. A fresh lane it opens starts
  from the target as it is now.
- A kept step's lane stays as the step left it, also for the steps that run on it. So a fix to the target's files does
  not reach a check on a kept build. The resume warns, naming the kept steps whose files are older.
- The config stays as the concert recorded it, with the resume's own `-c` on top. A fresh lane in an encore starts where
  that encore recorded, unless a `-c` names a target.

Limits of a resume:

- **It does not search for what stopped the concert.** So it can perform nothing and stop at the same step. A hint then
  names `--from`, which gets past each case:
  - A guard read a false value from a step that finished `ok`.
  - One step accepted a failure or a rejection, and another needed that same step to be `ok`.
  - A code step in a loop, or over a list, judged an earlier rejection.
  - A kill came after a needed step went red, before the steps it blocks were recorded. A second resume also gets past
    this one.
- **An edit does not reach a kept instance whose result still fits.** The resume builds the composition again and warns,
  naming the kept steps. `--from` runs an edited step with all that reads from it.
- **Readers run even when a new result equals the old one.** Nothing compares results.

## Considered options

- **Search the record for what stopped the concert.** It gets past most of those cases without `--from`. It took nearly
  twice the code, and each review round found another shape it missed. Rejected.
- **Keep comparing a hash of each instance's inputs.** A rebuilt lane keeps its name, so a review of the old content was
  kept. A red check of a finished round ran again, and so did the repair that read it. Rejected.
- **Mark the rejections a loop has gone past, on their rows.** The graph and the rows already say which instance went on
  from which. Rejected.
- **One command for both.** A new concert that keeps earlier results spreads one piece of work, its spend and its limits
  over several concerts. Rejected.
- **Perform the recorded graph.** A fix to the composition would then need a new concert, which pays for the finished
  work again. Rejected.
- **A fork in place of either.** To resume, it would need a composition that starts at the point of failure. To encore,
  it would need a port for each agent's session. Rejected for these two uses. ADR 0015 stays proposed for the third row.

## Consequences

- An edited file or code node no longer runs again by itself on a resume. ADR 0008 and ADR 0011 relied on that.
- An encore with nothing to ask is refused. To do the work again as it was, perform the composition anew.
