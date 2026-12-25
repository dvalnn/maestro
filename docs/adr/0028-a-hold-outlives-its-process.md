---
status: accepted
---

# A hold outlives its process, and a resume uses the ruling it was given

[ADR 0021](0021-a-concert-holds-at-an-approval-node.md) lets a concert take a ruling only while its process is alive.
That suits a release held for minutes. It does not suit a person who answers days later, on a machine that rebooted in
between. Under ADR 0021 alone the hold then settles `failed`, nothing can rule on it, and a resume asks again. This ADR
amends ADR 0021. [Architecture: Approval hold](../architecture.md#approval-hold) describes the behaviour.

Two rules of ADR 0021 change:

| Rule in ADR 0021                                      | Rule now                                                |
| ----------------------------------------------------- | ------------------------------------------------------- |
| A settled or killed instance refuses a ruling.        | A hold that lost its process still takes a ruling.      |
| A hold ends when the concert passes `limits.timeout`. | Time at a hold does not count against `limits.timeout`. |

## A ruling with no process

- **`maestro approval` stores a ruling with no process running, and only `resume` continues the concert.** The ruling
  verb performs nothing. The operator runs `resume` when they choose to.
- **The end of the process does not close the request.** The concert and the held instance settle `failed`, as they do
  today, with no new state. The request stays open when it has no ruling and the end of the concert settled its instance
  `failed`. Only a resume can drop it, as the next section says. A killed concert and a lost process accept a ruling
  alike, and so does a concert that passed a limit.
- **A concert that cannot resume still refuses a ruling.** It finished `ok`, or a prune has it.
- **While a process performs the concert, ADR 0021 stands.** Only a hold that the process has reached takes a ruling. A
  resume that has not reached its approval yet refuses one.
- **The other checks stay.** The first ruling wins, a rejection needs a reason, and an answer must fit its type.
- **`maestro approval` marks a hold with no process**, in its text and under `--json`. After a ruling on one, it prints
  the `resume` command as the next step.
- **`maestro ls` marks it too.** Its `Held` section and its `held` field show the oldest open request of a concert, so
  they also show a hold with no process.

The request row on `main` needs no new column. It holds the prompt as shown, the inputs, the resume key and the answer
type, with the options written out. So a typed answer is checked against the row alone, and no composition is built. The
row also holds the ruling, its answer or reason, and its time.

## What a resume does with it

A **stored ruling** is one that has not settled its approval yet. It landed with no process running, or the process
ended before it read the ruling. The resume performs that approval again, as it does any step that did not finish.

- **A resume keeps a stored ruling only while its key matches.** The resume first drops some rows, as the next rules
  say. Any other row stays until the approval has its new resume key. If the keys match, the approval settles by the
  stored ruling at once and does not ask. If they differ, a new request replaces the row.
- **Each step the approval reads from must also be kept.** If one performs again, the approval asks again. The key alone
  is not enough here. A lane that is built again keeps its name, so a ruling could pass content that the operator never
  saw.
- **`--from` on the approval asks again.** This is how an operator takes back a stored ruling.
- **Those two cases drop the request for good.** Any stored ruling on it goes too, but its `ruled` event stays until the
  concert is pruned. The drop is in the write that starts the resume and marks the stale rows, before any step runs. A
  resume that is cut short before the approval asks thus leaves nothing to rule on or to use. The next resume finds the
  rebuilt steps kept, and the approval still asks.
- **An approval that a ruling settled follows [ADR 0026](0026-resume-goes-on-and-encore-does-the-work-again.md)
  unchanged.** A resume keeps an `ok`, and a rejection that a later step went on from. It asks again after a rejection
  that ended the concert.
- **A hold with no ruling asks again.** The new process writes the request anew and holds.

### Details of these rules

- **A resume treats a request as if its approval had settled `ok`.** If it would not keep that approval, it drops the
  request. So a moved edge and changed list items drop it too, which the resume key alone would miss.
- **An edit counts for more here.** The request also goes when an edit reaches the inputs, guard or items of a group
  around the approval. So it does for an edit to a skipped step behind it. That step may now run, and the operator never
  saw what it does.
- **A settled approval that performs again loses its request too.** The write that starts the resume drops it. A crash
  then cannot make a used ruling look stored.
- **The order of the events decides what came first, not the clock.** Two times can tie within a millisecond, and a
  clock can step back.
- **Each step that the approval reads must have settled before it asked.** Else the request is closed. An older record
  can hold an old request beside a rebuilt step. A group does not count, and a skipped step counts by the steps it read.
- **A stale step that started after a rejection settled went on from it.** This keeps the rounds before it. It also
  holds for a second resume, after the first was cut short. A stale step that started before it read an older result,
  and does not count.

## The clock, `kill` and compose

- **The clock of `limits.timeout` stops only while held approvals are the only running instances.** A group around a
  hold does not count as running work. While any other step runs, the clock runs too, so a stuck agent beside a hold
  still ends. Each attempt starts its clock at zero, as before. A leaf instance runs from its recorded start to its
  recorded settlement. A step that waits for a slot has not started.
- **`kill` has nothing to stop when no process runs, and it does not withdraw the hold.** It reports the concert as
  settled and exits 0. A `kill` of a live hold ends the process and leaves the request open. Where the record identifies
  the process, `kill` signals only a process that it confirms, and else settles the concert. Without an identity, it
  signals any maestro that has the pid.
- **A reused pid reads as a live process elsewhere only where no identity can be used.** This shows in `approval`, `ls`
  and `wait`. A `kill` settles such a concert.
- **`wait` exits 4 only for a hold that has a process.** With none the concert has settled, and `wait` says so.
- **Compose still reports `up to N approvals`, and nothing new.** No concert ends at a hold by design. It ends there
  only when its process is lost or killed.

## Example: one review round

A composition runs bounded review rounds. Each round is revise, render, approval. The next round reads the rejection
reason as data. The owner rejected round 1, and round 2 has revised and rendered.

1. The approval of round 2 holds. Its request shows the rendered page. The machine reboots.
2. The next day the owner runs `maestro approval`. This read finds the process gone and settles the concert `failed`.
   The list still shows the request, marked as a hold with no process.
3. The owner runs `maestro approval 7f3c2a reject "the header hides the total"`. The record stores the ruling and its
   reason. The command prints `maestro resume 7f3c2a` as the next step. Nothing performs yet.
4. The owner runs `maestro resume 7f3c2a --detach`. It keeps all of round 1, because round 2 went on from that
   rejection. It keeps the revise and the render of round 2, because both finished `ok`.
5. The approval of round 2 performs again. Its prompt and its page are the same, so its resume key matches. It settles
   `rejected` with the stored reason, and does not ask.
6. Round 3 starts. Its revise reads "the header hides the total", its render makes a new page, and its approval holds
   with a new request.

Had the owner changed the prompt of the approval before step 4, the key would differ. The approval of round 2 would then
ask again.

## Considered options

- **The ruling verb resumes the concert.** Rejected, as in ADR 0021. The verb becomes a second way to perform, with its
  own config, harness and exit code.
- **A driver watches for rulings and resumes.** Rejected here. The engine would need a process that is always alive,
  which is the need this ADR removes. An outside driver can still call both verbs.
- **The concert ends at the approval, and the ruling starts the next one from its results.** Rejected here. That is the
  fork of [ADR 0015](0015-concert-fork.md), which stays proposed. It spreads one piece of work over several concerts,
  which ADR 0026 rejects.
- **A state for a hold with no process.** Rejected, as ADR 0021 rejected `awaiting`: each reader of states would change.
  The request and its instance already say it.
- **Time at a hold counts against `limits.timeout`.** Rejected: the limit bounds work, and a person's answer time is no
  work. A limit long enough for days would no longer catch a stuck agent.
- **Stop the clock at any hold.** Rejected: an agent that runs beside the hold would then have no time limit.

## Consequences

- A concert with an approval no longer needs a process that stays alive until the ruling. `--detach` still suits it, as
  the ruling then takes effect with no resume.
- `limits.timeout` no longer ends a concert that only holds. Such a concert waits until it is ruled or killed.
- A killed concert stays in the list of `maestro approval` until its hold is ruled, or it is resumed or pruned.
- A concert that is ruled and not resumed is in no list of holds. `ls` shows it as `failed`.
