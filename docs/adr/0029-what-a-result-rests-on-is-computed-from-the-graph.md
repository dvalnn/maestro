---
status: accepted
---

# What a result rests on is computed from the graph, not stored as a class

A concert's record holds the results of commands, agents' words and rulings side by side. A reader cannot tell which one
a result rests on. `maestro ls <concert>` lists each step alike, and most of them are plumbing.

The rule is:

- **Each result is checked, claimed or ruled, and maestro computes which.** The class is not stored.
- **A result with a claim behind it is claimed.** Only checked and ruled results count as evidence.
- **`maestro ls <concert> --trace` shows the steps that matter, each with its class.** Nobody writes the trace.
- **A ruling stays in the record, even when a resume takes it back.**
- **The record names the model, harness version and maestro version that each agent ran on.**

## The three classes

| Class   | It means                                        | Example                                  |
| ------- | ----------------------------------------------- | ---------------------------------------- |
| Checked | A tool made it: a command's exit code, a commit | `repo.check`, `repo.changeset`           |
| Claimed | An agent said it                                | A report, a reply field, a verdict       |
| Ruled   | An operator decided it                          | An approval's outcome, answer and reason |

Some results take their class from elsewhere:

- **An agent's lane, session and metrics are checked**, because the host makes them. The rest of its reply is claimed.
- **A `code` or `assert` node takes the class of what it read.** One claim makes it claimed. Else one ruling makes it
  ruled. Else it is checked. So a tally that counts reviews is claimed, though code ran it.
- **A param of the concert is claimed.** The record does not show where it came from.

Two limits hold:

- **Checked means narrow.** A green check proves that one command exited 0 on one tree. That a test covers a requirement
  stays a claim.
- **Ruled does not prove that a person decided.** It means that an operator ruled, and an operator may be an agent
  ([ADR 0021](0021-a-concert-holds-at-an-approval-node.md)).

How far a class reaches:

- A class covers its own step, not the concert. The last row can read claimed below a row that reads ruled.
- Every literal in the graph is claimed. So claimed can mean only a param, a constant, or a `code` or `assert` step that
  a resume kept.
- For its class, a step read only the values that reached it. A guard or an order is no such value. A fan-in input also
  carries the outcome of its source.
- A group's result also rests on what chose it: its condition, its test or its items. A skipped step's outcome rests on
  what it waited on.

## The trace

`--trace` starts at the result, or at the root cause of a concert that did not end `ok`. It follows what each step read,
as `resume` already does, through earlier rounds of a loop. Of those steps it shows, in the order they settled:

- each agent, check and approval
- each other step that ended `rejected` or `failed`

The step that the trace starts at always shows. No other skipped step does.

The rest are plumbing, and plain `ls` still lists them. With `--json`, each row has its class in `basis`.

The trace shows how a run got to its result, and on whose word. It does not find a gap that no step reported.

## What the record gains

- **Three facts for each agent run:** the model that answered, the version of its harness, and the version of maestro. A
  harness that does not report one shows "not known". Core does not read these fields, so the record's version stays.
- **One append-only event for each ruling, `ruled`.** It holds the prompt, the inputs shown, any answer type, the
  outcome, and the answer or reason. A resume that asks again deletes the request, and the event stays until the concert
  is pruned.

The event raises the record's version, and an older maestro then refuses the record. So it ships only in the same
version step as the change of #1515. If #1515 is dropped, the event waits for the next change that needs a step.

The IR does not change.

## From a commit to its concert

A commit on `main` says `Refs: #N`, and the tour that ends in `.iN` holds the concerts of that ticket. The commit's
concert is the last `ok` slice there that settled before the commit. A commit made by hand may have none.

## Example: a late bug

Commit `27c15214` fixed this: an edit to a group around a held approval kept its old ruling. The code came from
`ab365172`, which says `Refs: #1505`. Tour `v0.8.0.i1505` leads to slice `luupynnl`. Its trace has 22 of its 52 working
steps. Some of them:

```text
build/tester                                   ok        claimed
build/build                                    ok        claimed
fix_until_clean/gate/check                     ok        checked
fix_until_clean/tiered_review/top-lens…/lens   rejected  claimed
fix_until_clean/tiered_review/tally            rejected  claimed
fix_until_clean/fixes[0]/gate/check            ok        checked
```

The full check is the only evidence that the code works, and it covers what the tests cover. That they cover every
requirement is the tester's claim. Its reply says of requirement R17: "an edit to the enclosing scope itself is not
isolated." That this gap is the bug is inferred. The trace leads to the tester's step; the reader still has to open it.

## Considered options

- **Store a class on each entry.** It repeats the graph, and can be wrong. Rejected.
- **Give each node kind one class.** It makes an agent's report as good as its lane. Rejected.
- **Show decisions only.** It hides the checks and the agents whose work was judged. Rejected.
- **A command of its own, or the trace as what `ls` shows.** The first is a second way to list a concert's steps. The
  second hides the names that `resume --from` needs. Rejected.
- **Record who ruled.** maestro cannot check the name, so a claim would look like a fact. Rejected.
- **Copy rulings made on the forge into the record.** Two homes for one ruling drift apart. Rejected.
- **Put a `Concert:` line in the commit.** `CLAUDE.md` bans session trailers, and public history cannot be corrected.
  Rejected.
- **Let agents log decisions as they work.** It needs a channel in each harness. A composition that wants a note asks
  for a typed reply field ([ADR 0017](0017-structured-data-travels-in-typed-envelope-fields.md)). Rejected.

Left out, and possible later:

- A digest that shows only exceptions. It rests on the pack's and the factory's own fields, and needs a trial first.
- A trace that starts at a named step.
- Hashes of prompts and attachments, and the exact tree that a check ran on. Certification would need them.
- A note beside a picked option. It belongs with the review rounds of #1327.

## Consequences

- Older concerts can be traced too, without the new facts and without what a resume deleted.
- A trace of a factory slice does not show who approved it, because that approval is on the forge.
- The trace cannot see a file, clock or service that a `code` node reads by itself.
- The trace lasts as long as the concert. The user's retention rule decides how far back a trace can go, and beyond it
  the git history is what remains.
- Whoever owns the record's file can edit it. It supports an audit, and proves none.
