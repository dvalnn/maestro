---
status: accepted
---

# A check learns its share of the machine

A check's command sizes itself to the whole machine, because nothing tells it what else runs there. Several concerts at
once then ask for many times the cores there are. Tests that spawn subprocesses pass their timeouts on correct code, and
a check goes red for load. The host knows when a check starts, and the record store knows which concerts run. A
project's command sees neither.

The rule is:

- **The host sets `MAESTRO_CORES` in the environment of each check that a check node runs.** It sits next to
  `MAESTRO_CHECK_OUTPUT`, and a configured `env` cannot override it. It is a whole number of cores, at least 1.
- **The share is the machine's cores divided by its running concerts, rounded down.** The cores are those the maestro
  process may use. The default of `concurrency` counts the same cores. The concert that runs the check counts as one. On
  16 cores, 3 concerts give 5 each, and 18 concerts give 1 each.
- **The count comes from the record store.** Every maestro process of one data root shares that store, so the count
  spans processes. It takes the concerts that are `running` with a live process, so a dead process holds no share.
  `liveInstances` in `live.ts` cannot serve: it holds the node instances of one kind in one process.
- **Core counts, and the host divides.** Core gives the count to the host through `HostContext`. The host does not open
  the record store, which belongs to core (ADR 0010).
- **The share is counted once, as each check starts, and holds until that check ends.** All lines of the check see the
  same value. A concert that starts or ends meanwhile changes only the checks that start after it. The environment of a
  running process cannot change from outside, and a test runner picks its workers once.
- **The share is advice.** Maestro does not enforce it, and a command that ignores it runs as it does today. The value
  is not part of a resume key, so a command uses it for its size and never for its verdict.

## What a check's command does with it

A command passes the share to the flag that sizes its workers, such as `--jobs` or `--parallel`. When the variable is
unset, the command ran outside a check node, and it keeps its own default.

`just test` is the worked example. Today `scripts/parallel.sh` prints the worker flag from the free cores: `nproc` minus
the load, and at least 2. The share does not replace that number, because each sees what the other misses:

- The load counts work outside maestro, but it lags. Checks that start together all see the same free cores.
- The share counts concerts whose load has not risen yet, but it sees nothing outside the record store.

So `just test` takes the smaller of the two, and the share is a ceiling on the free cores:

| `TEST_WORKERS` | `MAESTRO_CORES` | Free cores | Workers           |
| -------------- | --------------- | ---------- | ----------------- |
| unset          | unset           | 12         | 12, as today      |
| unset          | 5               | 12         | 5                 |
| unset          | 5               | 3          | 3                 |
| unset          | 1               | 2          | 1                 |
| unset          | 5               | unreadable | 5                 |
| 2              | 5               | 12         | 2, as an override |

The least of 2 applies to the free cores alone, so a share of 1 gives one worker. `TEST_WORKERS` still wins over both. A
project that wants a fixed size sets a variable of its own like that one in the check's `env`.

## Considered options

- **A machine-wide cap on concurrent checks.** Rejected here, and left open in #1157. A cap decides when a check may
  start, not how large it is. A check that holds a slot would still size itself to the whole machine. It also needs a
  queue across processes, a way to free the slot of a dead process, and a rule for time spent waiting. The share needs
  none of these, and a later cap can work beside it.
- **The load alone.** It needs no change to maestro, but it lags, and each project would write its own reading of it.
  Rejected.
- **A count of running checks.** It follows the use of cores more closely. But the first check to start would count only
  itself and take the whole machine until it ends. A concert outlives its checks, so its count warns earlier. Rejected.
- **A share that changes while the check runs.** The host would keep a file up to date and the command would read it
  again. Common test runners do not resize, so few commands could use it. Rejected.
- **A limit the kernel enforces, by CPU affinity or quota.** A command that ignores the share would be held to it. But
  the limit would leave idle cores unused, and distinct core sets need coordination across processes. Rejected.

## Consequences

- A project's check can size itself to its share with one variable and no knowledge of maestro's record.
- The shares can add up to more than the machine for a while. A check that started alone keeps its large share until it
  ends, and with more concerts than cores each share is still 1.
- A check that started in a crowd keeps its small share after the other concerts end, so it runs slower than it could.
- Every running concert counts, even one that holds for a ruling or waits on a model. The share is then smaller than it
  could be, which costs time.
- Checks of one concert that run at the same time each get that concert's whole share. `concurrency` still bounds them.
- Concerts under another data root, such as another user's, are not counted. A command that also reads the load sees
  them.
- A check that an agent runs by its `check` command gets no `MAESTRO_CORES`. Its script is written once, before the
  agent's first turn, so a share in it would be stale. Its command keeps its own default.
