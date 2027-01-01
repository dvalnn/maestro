# Recover

How to pick a stopped or finished concert back up, and how to clear concerts away.

## Resume

`maestro resume <id>`, after fixing what stopped it, goes on from where the concert stopped and keeps every finished
step. `--from <step>` runs a finished step again too, with all that reads from it. It runs from any folder under the
concert's recorded config with its own `-c` on top, which the concert keeps. No config file changes what it runs under.
That `-c` also sets a param first given as a flag, as in `-c <pack>.<composition>.<param>=<value>`, except for a
composition file.

- It takes no `--preset`. A concert performed before config snapshots cannot be resumed: perform it anew.
- An error naming the concert gives its fix. A recorded value off its schema takes a `-c` on the resume
  (`-c <key>=!delete` drops a recorded key). A refused recorded text (YAML, merge tag, `dataRoot`) takes no `-c`:
  perform anew.
- `--from` takes a name from `ls <id>`, such as `build` or `loop[1]/repair`, or a scope such as `loop[1]`.
- It takes no composition, `--tour` or `--title`, and is refused for a running concert (wait or kill it first) or an
  `ok` one (encore it, or perform anew).
- It builds the composition anew, so an edit to it, its code or a file param reaches each step that runs. A finished
  step keeps its result unless that no longer fits the edited graph. A `warning:` on stderr names the finished steps an
  edit runs again and those it keeps: name a kept one with `--from` to run it as edited.
- A fix to the target's files reaches only the fresh lanes that the steps it runs open. A kept step's lane stays as it
  was, also for a check that runs on it. A `warning:` names the kept steps on older files: bring the fix in with
  `--from <step>`.
- An approval that lost its process, as after a reboot or a kill, still takes a ruling with `maestro approval`. The
  resume then goes on from that ruling. It asks again when there was no ruling, or when a step that the approval reads
  runs again or an edit changed what it asks. A second ruling is refused, and with `--instance` the refusal names the
  first. To take back a stored ruling, name the approval with `--from`; `watch <id> --events` still shows it.
- A file param whose file is gone uses the concert's copy, with a `warning:`. A concert performed from an IR file runs
  its recorded graph.

## Encore

`maestro encore <id> "<guidance>"` improves a finished concert's result as a new linked concert. The guidance says what
to improve, in one quoted argument. Each agent continues its counterpart's session and is told the words. Its param
flags and `-c` go on top of the concert's recorded ones, and a flag wins over a `-c`. It takes no `--preset`: a new
preset or seat is a new perform. Every node runs again.

- Its lanes start from the earlier result, on the target's base as it is now; `Starts from:` on stderr names both. Its
  changeset holds the earlier change and the new one, or the new part alone once the earlier one is on the base.
- When the base changed the same lines, it is refused before any agent runs. `--on base` starts from the base without
  the earlier change, `--on result` from the earlier code on its old base.
- A `-c target.base=<rev>` on the encore starts exactly there.
- The session continued is the same node's at the same keys, a loop's last iteration, unless its seat says
  `encore: false` or it takes a `session`.
- An agent whose counterpart's session is gone or on another harness starts fresh, saying why in its `Fresh session`
  note in `ls <id>`.
- With nothing to improve, perform the composition anew. A `failed` concert goes on with `resume`.

## Continue a cut-off build

Use this when an agent stopped on a token cap or a timeout. Resume and encore do not fit: resume reruns the agent
without its partial work, and encore starts from the last finished changeset. The recipe makes the lane's own work the
new base.

- Take the work with `maestro cs show <id> --node <instance> --partial`, then apply it to a checkout with
  `maestro cs apply <id> --node <instance> --partial`. Apply on the user's yes, as `changesets.md` says.
- Commit the applied work on a new branch, such as `git switch -c <branch>` then `git commit`.
- Perform the composition again with `-c target.base=<branch>`, so its lanes cut from the committed work.
- The request must tell the agent to continue the work in the base, not to start over.

## Kill

`maestro kill <id>` stops a running concert and waits up to 10 s for it to settle `failed` ("the concert was
cancelled"). A concert whose `perform` process died settles `failed` ("process exited") when the record is next read.
Either resumes, and an open approval of either still takes a ruling. `kill` names each open approval with the command
that rules on it. A concert that already settled, or that has no process, exits 0 and says so on stderr.

When `kill` cannot confirm the process, as from outside its container, it settles the concert with no signal. It then
warns that the process may still run: end that process before a resume.

Run `maestro ls <id>` first: it shows each running agent's spend, last events and lane changes. After the stop, `kill`
names each instance whose record names partial work and the changeset with changes, with the command that shows each.
After a resume, `cs show --partial` can still read an earlier partial that `kill` does not list. `kill` gives the same
account for a concert already `failed` or `rejected`. `--json` has it as `kept`, `{partials, changeset}`.

## Prune and tours

`maestro prune` deletes concerts with their records and lanes. It selects by id, by the filters in `prune --help`, or
with `--all`, every settled concert, asks before deleting (`--yes` without a terminal), and takes the lane refs into a
pruned concert with it. It refuses a running concert named by id or `--status running`. It leaves running ones out of a
filter. When it cannot measure all of a concert, its sizes read `at least` and `--json` leaves them out.

It deletes a concert whatever the state of its config snapshot, with all that the hosts hold for it. A concert that a
host cannot free stays listed, and prune prints the reason and exits 1. Fix that, then prune it again.

A prune or a rule that deleted a concert also removes each repository folder that nothing uses, with its `store.git`. A
folder opened in the last 24 hours stays for a later prune, as does one that cannot be removed, with a warning. One
concert without facts holds back every such removal, until you prune or resume it. Such a concert is older than the
facts, or failed before its hosts gave them. So does one whose target path is missing or unreadable and leads to no
folder in the host store. The removal can lose work in two cases:

- A target path led to two repositories over time, as you changed a link in it or moved a repository. The store of one
  may go, although a changeset or encore needs it. Before you prune, put a changed link back and mount the target's
  disk.
- You resumed a concert onto another repository, after it made a changeset from another concert's lane. Once that other
  concert is pruned, a resume back to the first repository may no longer recover the changeset.

`maestro keep <id>...` marks concerts to keep, such as the evidence behind a commit, and `--clear` takes the mark off.
`maestro keep --tour <slug>` marks each concert now on that tour and the tours under it; a later one needs its own mark.
A prune with `--all` or a filter leaves marked concerts out and says how many. A prune by id still deletes one, and
`prune --work` ignores the mark. A resume leaves the mark in place, and an encore starts with none.

A `resume` or an `encore` of a concert that a prune is deleting is refused until the prune ends. If a prune was stopped
midway, prune the concert again rather than resume it: some of its files are gone.

`maestro prune --work` takes the same selection and flags, except the limits of a rule, and deletes only the lane
working copies that an older concert still holds. The concert, its artifacts, sessions and lane versions stay, and
`cs show` still prints its changeset. It measures each concert afresh and reports what it freed. When it cannot measure
all of a pruned concert, the freed size is unknown and `--json` has no `freed`.

### Delete old concerts by a rule

A `retention` rule in the user's config file ([config.md](config.md#retention)) deletes old concerts each time a concert
settles. So a concert, its trace or its lane refs can be gone when you look for them. The last report is in
`retention-report.txt` in the data root, `$XDG_DATA_HOME/maestro`.

- The rule leaves whole each concert that is marked with `maestro keep`, runs, or settled less than 24 hours ago. It
  also leaves one with an approval that a resume would still use. Mark a concert whose trace you need later.
- When those concerts alone exceed `maxSize` or `maxCount`, maestro warns and deletes nothing for that limit. Raise the
  limit, or clear marks.
- `maestro prune --max-size 50GiB --max-age 90d -n` shows what a rule of those flags would delete. Without `-n` it asks,
  then deletes. The flags do not combine with ids, filters, `--all` or `--work`.
- While a concert cannot be measured, nothing goes for `maxSize`. One that could not be deleted still counts toward each
  limit. The warning names it with the reason.
- A concert whose graph cannot be read stays, and each rule warns of it. Delete it with `maestro prune <concert>`.
- `prune` with a limit exits 1 when the limit cannot be met, when a concert could not be deleted, or while another
  process applies a rule.

### Tours

Give one task's concerts a tour at perform time, so `ls --tour <slug>` finds them (and tours under it, `epic` matching
`epic.story`) and `prune --tour <slug> --yes` clears them. `maestro tour set <slug> <id>...` and
`maestro tour clear <id>...` change it later. `maestro tour` lists the tours, newest first, when you do not know the
slug; `--limit`, `--all` and `--json` work as on `ls`.
