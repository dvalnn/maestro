# @maestro/cli

The `maestro` command builds, checks and performs compositions, and reads the record of what it performed. Commands,
flags, aliases and exit codes are in `maestro --help` and `maestro <command> --help`; this README holds what help cannot
say.

```sh
maestro perform demo.greet --name world --tour release-2 --title "first try"
maestro ls --tour release-2
maestro wait <concert> --timeout 15m
```

## Conventions

- The common flags may come before the command, as in `maestro --preset stub compose <composition>`.
- Every command but `changeset` takes `--json`: one JSON document on stdout, never colored. It prints no `warning:`
  lines on stderr, except those of a retention rule and of a folder that [a prune](#pruning) cannot remove. The document
  is indented on a terminal and compact on one line when piped. Primary output goes to stdout, messages to stderr. An
  unexpected error prints `error: unexpected:` and exits 1.
- A path that the system refuses prints `error: cannot use <path>:` with the reason, and exits 1. The codes are
  `EACCES`, `EPERM`, `ENOTDIR`, `EISDIR`, `EEXIST` and `EROFS`. An unhandled error, one that maestro has no message of
  its own for, is unexpected when it has another code or no path.
- Ctrl+C or Ctrl+D at a question counts as a "no", and the command prints what it prints for one, under `--json` too.
  Ctrl+C exits 130 and Ctrl+D exits 0.
- When an older maestro refuses a record that a newer one upgraded, upgrade the older one:
  [Upgrade](../../INSTALL.md#5-upgrade).
- `compose <composition> --help` and `perform <composition> --help` add the composition's params.

### Compositions and params

A composition is a `.ts` or `.js` file that exports exactly one composition, a `.json` IR file, or
`<pack>.<composition>` of an installed pack. Its params are kebab-case flags layered over the config; a boolean takes
`--name` and `--no-name`, and no value. `compose` alone fills params neither gives from the composition's example set.

- A root `File`, `Markdown` or `JsonFile` param takes a path: a flag's relative to the working directory, a config
  value's as other config paths are (see [Config](#config)). A `JsonFile` that is not JSON is refused. The record keeps
  a flag's path absolute.
- A new concert stages a copy of the file. A resume and an encore read it anew. A resume uses the copy when the file is
  gone.
- `perform`, `compose` and `config` refuse a word left over after the composition or IR file and its flags (exit 2).
  After a yes-or-no flag, as in `--words false`, the fix names the form to pass, `--no-words`.
- An IR file is already built and takes no param flags. `perform` refuses one that holds a file param's file: perform
  its composition file instead.
- `compose --out <file>` of a bare file writes its code as `<file stem>.bundle.js` beside the IR, so the IR loads on its
  own. A pack's modules are made relative to the IR.
- `compose --plan` lists each agent in an `agents:` table with its node, its `seat` (`<pack>/<composition>/<seat>`, the
  key a `seats` entry rebinds), its profile and the harness, model and thinking it resolves to; `compose --json` has
  them in `agents`. `--plan --json` prints the lean
  `{ ok, plan: { bounds, expansion, diagnostics, nodes: [{ id, kind, inputs }] }, agents }`; `inputs` are
  `{ node, kind }`, plus `per: "item"` on a `data` source in the same fan-out. `--json` alone prints the full plan. Its
  `plan.ir` and an `--out` file hold each port schema once, in the IR's [shared form](../ir/README.md#shared-schemas),
  and load back as an IR file. [render-text](../render-text/README.md) holds the drawing rules of `--flow`.
- `compose --concert <id>` shows the plan the concert recorded, under its
  [config snapshot](../../docs/architecture.md#config-snapshot), with no pre-flight and no composition code loaded. It
  takes no composition, param flags, `--preset` or `-c`, and refuses a concert recorded before snapshots. When a
  snapshot cannot be read or no longer composes, the plan shows under maestro's built-in defaults, and stderr says why.

The file rules (stem, bare-file params, imports) are in [SDK spec: File rules](../../docs/sdk-spec.md#file-rules).

### Concert ids

A concert's id is a UUIDv7, which the record, its paths, lane refs and every `--json` document hold; `ls --json` adds
the short id as `short`. `ls`, `watch`'s header and the closing block show the short id; `perform`, `--detach` and
`prune -n` print the full id. The short id is the UUID's last 15 hex digits written in jj's reverse-hex letters (`0` to
`f` as `z` to `k`), 8 of them, more when 8 do not tell it apart.

Every `<concert>` is a prefix of either form that no other concert's starts with, as in jj; a short id's letters are no
hex digit, so a prefix is never both. A prefix several concerts start is a usage error (exit 2) naming their short ids.

An `<instance>` or `--node` is any id `ls <concert>` prints, such as `lens[risk]/skeptic`, or a unique ending of whole
segments of a node or scope id, such as `skeptic`.

### Tours and durations

A tour is a slug of one or more dot-separated segments, each lower-case words joined by hyphens, such as
`epic.story.task`, at most 64 characters. `--tour <slug>` on `ls`, `prune`, `keep` and `tour` matches that tour and
every tour under it: `epic` matches `epic` and `epic.story`, not `epic-x`. A duration is a positive whole number and one
unit of `ms`, `s`, `m`, `h` or `d`, such as `500ms` or `7d`.

### Color and paging

Stdout and stderr are each colored when they are a terminal. `--color` or a non-empty `FORCE_COLOR` colors both;
`NO_COLOR`, `TERM=dumb` and `--no-color` win over both. `--json` is never colored.

On a terminal, a path in the home directory starts with `~`, and some tables are cut to the terminal's width. The widest
column that may be cut gives room first, down to a floor. A line that does not fit at the floors runs past the width. A
cut shows `…` and a dim hint to the command that shows the full values as JSON. The hint repeats the filters given and
is never cut, so it runs as printed. Ids, statuses and instance names stay whole. So do the times, tokens and disk in
the list of concerts. Piped output and `--json` are never cut.

On a stderr terminal, some text wraps to its width: the messages of diagnostics and warnings, and the first line of an
error. So do the question of `prune`, the closing line of its dry run and what a retention rule says it freed.
Continuation lines are indented two spaces. A diagnostic's file location, hints and usage lines stay on one line, so you
can click or copy them. The later lines of an error of three or more lines print as given. A tab in wrapped text prints
as `\t`.

When `TERM` is set and not `dumb`, a command that prints a finished document and nothing after it pages it on a
terminal, as `git` does, but not under `--json`. `perform`, `resume`, `encore`, `wait`, `kill`, `keep`, `prune`,
`tour set` and `clear`, `agent ls`, and `changeset apply` and `drop` are never paged: they stream progress, ask, or
print a line after their output. `watch` is paged only for the event lines of a concert that had settled, its closing
row going to stderr after the pager closes. The pager is `$PAGER` run as a shell command, `less -FRX` when `PAGER` is
unset; an empty `PAGER` or `cat` turns paging off. When the shell cannot find it (exit 127), maestro names `PAGER` on
stderr and prints the output as it is, the exit code staying the command's. A pipe is never paged, so
`maestro art show <concert> <instance> review.md | glow -p` works.

## Performing

`perform`, `resume` and `encore` announce `concert <id>`, the full id, on stderr when they start. On a stderr terminal
they then redraw `watch`'s header, `now` and `last` lines under it, erasing them when the concert settles; `--json` and
`TERM=dumb` turn that off. The tour comes from `--tour`, else `MAESTRO_TOUR`.

With `--detach`, `perform`, `encore` and `resume` run the concert in a process of its own session and exit 0 once it
starts, printing its id on stdout, or under `--json` `{"id": <id>, "status": "running"}`. A run that starts no concert
within 2 minutes is stopped. A run that refuses passes its output and exit code through byte for byte, its `--json`
document compact even on a terminal. A concert stopped by Ctrl-C (130) or SIGTERM (143) can be resumed. The first signal
cancels the concert and waits for it to settle; a second stop signal of any kind ends the process at once.

`kill` stops a running concert and gives up waiting for it to settle after 10 seconds. `kill` of a settled concert, or
of one whose process is gone, exits 0 and says `concert <id> already settled <status>` on stderr. It sends no signal to
another process that now has the pid. An open approval stays open after a `kill`, which names each one with the command
that rules on it, as `wait` does.

When `kill` cannot confirm the process, as from outside its container, it settles the concert with no signal. It then
says on stderr that the process may still run. End that process before you resume.

Either way, `kill` names the work a `failed` or `rejected` concert kept, each with the command that shows it:

- the partial work each instance's record names. `changeset show --partial` can also read an earlier one, which a resume
  left behind;
- the changeset with changes that `changeset show` would pick first, with empty ones skipped;
- that neither was saved, when so;
- `maestro resume`, which goes on from the settled steps and their sealed lane versions. It discards what the unfinished
  steps left in their lanes, saved or not.

`kill --json` prints the concert's result document plus `kept: {partials, changeset}`, whatever the status. `partials`
lists the instance names, `[]` when there are none. `changeset` is `{name, path}`, left out when no changeset has
changes.

### The closing block

`perform`, `wait` and `watch` on a terminal end with the closing block:

```text
concert    pwmqwmlu  failed  13s · 29.7k tok
at         repair_until_green/loop[0]/repair
reason     blocked: the failing check contradicts the spec
logs       ~/.local/share/maestro/concerts/01a154e0-0160-7590-ba3d-93de543f1059/artifacts/abuKV1B/check.log
Details: maestro ls pwmqwmlu 'repair_until_green/loop[0]/repair' --json
```

Stderr carries the `concert` row, then for a concert that is not ok `at`, the instance it settled at, and `reason`.
Stdout holds a row per output port of the result node.

- On a terminal a value shows when it is one line and fits the columns after the label. Any other shows as its shape and
  size: `text, 312 lines`, `object, 7 keys` or `list, 12 items`. An artifact stays its path.
- `changes` follows when the concert holds a changeset whose diff can be read, `3 files  +120 −14` as
  `changeset show --stat` counts them. Then a dim hint: `Full outputs: ...` when a value shows as its shape, else
  `Details: maestro ls <concert> --json`, or for a concert that is not ok and ended at a step
  `Details: maestro ls <concert> <instance> --json`, which holds its report.
- Piped or redirected, stdout is a `<port>  <value>` line per output and nothing else, with no color or wrapping and
  paths absolute. A one-line string, a number, a boolean or `null` prints as is, anything else as compact JSON.
- With `--json`, stdout holds the document instead, laid out as [Conventions](#conventions) says, and the id of a
  `perform` stays on its stderr line.

A rejected concert shows its root cause's rejection outputs; a failed one has none. In `--json` they are under
`outputs`, an artifact's `path` relative to `artifacts`; other field names are the record's columns in camelCase, with
sizes in bytes.

### Resume and encore

[Architecture](../../docs/architecture.md#resume-and-encore) holds the behaviour. A recorded value off its schema names
the concert: fix it with a `-c` on the resume, such as `-c <key>=!delete` for a key maestro dropped, or perform anew.
When maestro refuses a recorded layer's text (its YAML, a merge tag or `dataRoot`), no `-c` can repair it: only
`maestro perform` can. A resume builds the composition anew. When an edit touches a finished step, a warning on stderr
says which steps run again and which keep their result:

```text
warning: composition changed since concert 7f3c2a
  runs again: summary
  kept from before the edit: build
  To run a kept step again, name it with --from <step>
```

A second warning names each finished step whose fresh lane started from other files than the target's base or seed has
now:

```text
warning: files changed after build ran
  build and the steps that use its work still have the old files
  To use the new files, run it again: maestro resume 7f3c2a --from build
```

It compares whole trees, so under `target.sparse` a change outside the sparse set warns too. It says nothing in an
encore that recorded where its lanes start, unless the resume types a target.

`resume --from <step>` runs a finished step again too, and all that reads from it. The step is an instance as
`ls <concert>` names it, such as `loop[1]/repair`, or a scope such as `loop[1]`. An unknown one is refused before the
concert restarts.

`encore <concert> <guidance>` takes the words for its agents as one argument, right after the concert and before any
param's flag. It takes `--tour` and `--title`, and no composition. A line on stderr says what code it starts from, and
`--on base|result` picks another: see
[host-repo: Sessions across an encore](../host-repo/README.md#sessions-across-an-encore).

```text
Starts from: the result of concert 7f3c2a, on commit 81260952
```

`ls <concert>` shows the words as `Encore asked`, whatever the state of the config snapshot. `config <concert> --json`
gives the whole request. An agent that starts fresh says why in its `Fresh session` note there.

## Listing and watching

### Listing

`ls <concert>` lists every node instance in graph order: subcompositions, groups and loop rounds nest, and one node's
expansions keep their start order. `ls <concert> <instance>` lists that instance alone: its row, its `Running` section
while it runs, what a settled agent ran on, and its notes. A name that matches none, or several, is a usage error. On a
terminal, when the `ls` limit leaves older concerts out, a dim line names the command that shows more; piped output
never has it.

- **Trace.** `ls <concert> --trace` lists only the steps the result rests on, in the order they settled. Each has its
  class, and an approval has the operator's answer or reason.
  [architecture: The trace](../../docs/architecture.md#the-trace) says how maestro picks and classes them.
- **Spend.** An agent instance's column reads `<harness> · <model> · <effort>  <total> tok`, the model without its
  provider, the effort only when the profile sets `thinking`. The total is the instance's weighted token total, as
  [architecture: Record and events](../../docs/architecture.md#10-record-and-events) sets out.
- **What an agent ran on.** Under the row of a current, settled agent, `ls <concert> <instance>` shows the model that
  answered, the harness version and the maestro version. A fact the record lacks reads `not known`.
  [host-repo: What an agent ran on](../host-repo/README.md#what-an-agent-ran-on) says what each harness reports.
- **Running instances.** Under its table, `ls <concert>` has a `Running` section for the leaf instances that run now:
  - It shows the elapsed time and the tokens of the current attempt, each beside its limit where the profile sets one.
  - It shows what the host adds, such as the lane's changed files and lines, or that the lane could not be read.
  - Ctrl-C, SIGTERM or SIGHUP while it reads them stops `ls` with exit 130, 143 or 129. It then prints no listing, and
    leaves no temporary file and no process.
  - It shows a tool call made twice or more in a row, with its count.
  - It shows the last three events and the age of each. Tool results, usage and context lines are left out.
  - A value can pass its limit, as [host-repo: Limits](../host-repo/README.md#limits) explains.
- **Held concerts.** Under its table, `ls` has a `Held` section. It shows the instance, the prompt and the age of the
  oldest open approval of each listed concert, and `no process` when the concert lost its own.
- **Time.** A concert's time reads `1h02m (+9h00m held, +2h20m stopped)`: first the time it worked, then the time it
  waited, as [architecture](../../docs/architecture.md#working-held-and-stopped-time) defines them.
  - Held time shows from one second and stopped time from one minute. The first time includes a wait that is not shown.
  - Where the record cannot tell the split, the time is the whole elapsed time.
  - The live view and the `concert` row of the closing block use the same form.
  - The list of concerts splits it in two. `waited` holds the sum of the waits shown, and `time` the rest. `waited` is
    there only when a listed concert has a wait to show, and is blank for a concert with none.
- **Concert list.** `disk` is the size the record holds, measured as the concert settled, and `-` for a running concert
  or one the record holds no size for. `prune` measures one the record holds no size for, and keeps it. When `prune` or
  a [retention rule](#retention-rule) fails to delete a concert, it measures that one again. The new size replaces the
  recorded one, or clears it when a part cannot be measured.
- **Tour list.** `maestro tour` lists the tours, the one with the newest concert first: 20 of them, or as `--limit` or
  `--all` says. `maestro ls --tour <slug>` then lists the concerts of one.
  - `tour set` and `tour clear` name the concerts they change on stderr: by short id, wrapped, on a terminal, and by
    full id on one line elsewhere. `--json` prints `{tour, concerts}` with their full ids, `tour` `null` on a clear.
  - `--tour <slug>` lists only that tour and those under it. The `Full values` line and the `Older tours` hint repeat
    it.
  - A row counts the concerts set to that exact slug. `ls --tour epic` also lists the tours under `epic`, so it can show
    more.
  - `concerts` counts them by status, and `newest` is the local time at which the newest one started.
  - `time` is the sum of their elapsed times, less every held and stopped time the record can tell. It can be a little
    less than the times `ls` shows, which include short waits.
  - `disk` is the sum of the sizes the record holds, and `-` when it holds none.
  - On a narrow terminal `newest`, `time`, `tokens` and `disk` are cut, and the slug and the counts stay whole.
- **Notes.** `ls` marks a concert whose instances have notes with `•` after its status. Under its table, `ls <concert>`
  lists the notes its hosts give the current instances, such as an agent's `Obstacles` and `Lessons`.
- **Reports.** `ls --report <field>`, such as `ls --tour epic --report sightings`, lists each entry of that field across
  the concerts `ls` lists. A line holds the concert's short id, the instance and the entry, as compact JSON when it is
  no string. It takes no `<concert>`; `ls <concert> <instance> --json` reads one instance's report.

In `--json` documents a field with no value is left out, except `reason`, `resultNode`, `held`, `repeats`, `lane` and
the fields of `ranOn`, which are `null` then:

- `ls --json` rows hold what places a concert and tells how it fared: `id`, `short`, `status`, `pack`, `composition`,
  `workspace`, `tour`, `title`, `encoreOf`, `startedAt`, `settledAt`, `elapsedMs`, `heldMs`, `stoppedMs`, `tokens`,
  `diskUse`, `facts`, `keep`, `notes` (a count by heading), `held`, `reason` and `resultNode`. A row composes no
  snapshot, so a concert whose snapshot is unreadable is still listed.
- A concert whose stored graph cannot be read is still listed, with `held` as `null` and no open approval. `ls`,
  `approval` and `tour` warn of it once and name `maestro prune <id>`. A command on that concert alone exits 1.
- Damage in the stored params, config, presets or limits of a concert changes no listing and gives no warning. A command
  that needs the value, such as `config <concert>`, exits 1 and names the value and `maestro prune <id>`. Damaged note
  counts are counted again from the instances.
- `heldMs` and `stoppedMs` are the exact parts of `elapsedMs` in which the concert was held and stopped, `0` included.
  Working time is `elapsedMs - heldMs - stoppedMs`. Both are left out where the record cannot tell the split, for a
  concert resumed before the record kept it. Both are also left out where a concert asked an approval and its graph
  cannot be read.
- `reason` and `resultNode` are the concert's own verdict, as the last line of `watch --json` gives them: the reason it
  settled `failed` or `rejected` and the node whose result settled it. Both are `null` while it runs and when it settled
  `ok`; `resultNode` is also `null` when the concert had no result node. A step row keeps its own `reason`.
- `held` is the oldest open approval of the concert, as `{instance, prompt, askedAt, live}`. It is `null` when none is
  open. `live` says whether the concert still reads as running.
- `facts` is on `ls --json` rows and in `ls <concert> --json`. It holds what each host gave the concert's latest attempt
  at its start, by host name. A new concert has it from its first row. A resumed concert has none until its hosts give
  the new attempt's, so a poller never reads the earlier attempt's. It is also left out for a concert recorded before
  facts were kept, or when hosts could not give them. The repo host's `target` is the checkout's absolute path:
  `"facts": {"repo": {"target": "/abs/path", "base": "main", "sparse": null, "revision": "<sha>", "profiles": "<digest>"}}`.
- `ls <concert> --json` is the `ls <concert>` table as one object: the concert's `ls --json` row, `metrics` and
  `instances`, one step row per instance in graph order. `pending` lists the `{id, kind, after}` of each IR node no
  instance names, once each in the watch view's layout order, `[]` when none is left. `after` is the `name` of the
  instance row or the `id` of the pending node the layout puts just before it, `null` when none comes first. The row
  adds `changeset: {name, path}` when the concert has one: the instance `changeset show` would pick, and its artifact
  path relative to the concert's artifacts directory, with no counts: `changeset show <concert> --stat` gives them.
- A step row holds `name`, `node`, `kind` (the recorded IR node's), `expansion`, `status`, `stale`, `startedAt`,
  `settledAt`, `elapsedMs`, `tokens` and `reason`. The `name` is what `ls <concert> <instance>` accepts. An agent's row
  adds `harness`, `model`, `thinking` and `profile`, the profile's name. A row with notes adds `notes`, its entries by
  heading.
- The row of a running instance also has these fields, which go when it settles:
  - `tokens` counts the current attempt so far. The concert's own `tokens` leaves that spend out until the instance
    settles.
  - `limits` is `{timeoutMs, tokens}`, without a limit that is not set or was not recorded.
  - `last` is the latest event that `watch` would show, as `{at, kind, text}`. It is the start, of kind `running` with
    empty text, before any other event.
  - `repeats` is `{count, text}` when the latest tool calls are the same call made twice or more in a row, else `null`.
  - The host adds its own fields. The repo host's `lane` is `{files, added, removed}` since the lane opened. It is
    `null` when the instance has no lane it can write or the lane cannot be read.
- `ls <concert> --trace --json` is `{id, status, steps}`. Each of `steps` is a step row with `basis`, its class:
  `checked`, `claimed` or `ruled`. An approval's row adds `answer`, or holds the operator's words in `reason`. The
  warning about steps that a resume kept is left out.
- `ls <concert> <instance> --json` is that instance's step row plus its contents, each once. A stale instance leaves out
  `report`, `outputs` and the host's additions (an agent's `session`, `ranOn` and `environment`). They are an earlier
  attempt's. Its `inputs` and `artifacts` stay: the paths of what it left.
  - `metrics`, its own.
  - `report`, its full report, for a current instance. An agent's holds `summary`, `gaps`, `obstacles`, `lessons` and
    `sightings`; `maestro ls --help` says what each means.
  - `outputs`, its typed values: an agent's reply fields and a code node's values, without the host's bookkeeping ports
    (an agent's `report`, `staged`, `session` and `lane`).
  - `inputs`, the values a leaf was fed on its wired ports as recorded. A group has none, and literal ports are in the
    IR.
  - `artifacts`, each `{port, path}`. In `artifacts`, `outputs` and `inputs` an artifact is its path relative to the
    concert's artifact directory, which `wait --json` names.
  - An agent adds `session`, `{id, dir}`, and `environment`, `{faults}`: the faults of its latest environment report, by
    part.
  - A settled agent also adds `ranOn`, `{model, harnessVersion, maestroVersion}`. Its `model` is the one that answered,
    and the row's own `model` is the one the profile asked for. A field is `null` when the fact is not known.
- `tour --json` is a list with one row per tour the table shows, in its order: `tour`, `statuses`, `newestAt`,
  `elapsedMs`, `heldMs`, `stoppedMs`, `tokens` and `diskUse`.
  - `statuses` is the number of concerts by status, as `{"running": 1, "ok": 2}`, without a status no concert has.
  - The times, `tokens` and `diskUse` are sums over the concerts of the tour. Working time is
    `elapsedMs - heldMs - stoppedMs`.
  - `heldMs` and `stoppedMs` are always there. A concert whose split the record cannot tell adds nothing to them.
- `ls --report <field> --json` is a list with one `{concert, node, instance, entry}` item per entry of that report
  field. It reads the reports of the concerts `ls` with the same filters, `--limit` or `--all` lists. Items are newest
  concert first, then instances in graph order, then report order. `concert` is the concert's `id`, `instance` the
  `name` that `ls <concert> <instance>` takes, and `entry` the entry as the report holds it: an agent's gap is a string,
  its sighting an object. A field that holds one value, such as `summary`, gives one item. A stale instance, or one with
  no such field, gives none, and none at all gives `[]`.
- `ls <concert>`, `wait`, `watch` and `perform` carry `metrics`, each metric name's total over the concert, and
  `tokens`, the concert's total as the `tokens` column counts it. `ls <concert>` also carries `elapsedMs`,
  `settledAt - startedAt`, or the time since `startedAt` while the concert runs. It has `heldMs` and `stoppedMs` beside
  it, as a row of `ls` has.
- `ls`, `wait`, `watch`, `kill`, `approval`, `tour`, `keep`, `prune`, `artifact` and `config <concert>` read no config
  file, and take no `--preset` or `-c`. `prune` does not use the concert's snapshot either.

### Watching

`watch` replays from the concert's first event, then follows it. Ctrl-C stops watching, not the concert. It exits as
`wait` does, but never stops at an approval hold, which `wait` exits 4 on. [render-text](../render-text/README.md#frame)
holds how the header and footer fit a narrow terminal.

- **Events.** `--events` prints one line per event: the time, the instance, a word for what happened and its detail, cut
  to its first line. A model call's usage reads `context 44.7k · in 2 · out 683 · cache 44.7k`; a usage with no prompt
  size beside it, such as claude's closing tally, stays a `usage` line.
- **`--instance <id>`** takes a group, loop, fan-out or scope id, without keys for every iteration, as everything under
  it. An id the concert has no node for is a usage error.
- **JSON.** With `--json`, or off a terminal without `--events`, `watch` prints a JSON Lines stream: one compact line
  per record event that changes an instance's state (`running`, `settled`, `reused`), or per event of any type with
  `--events --json`, each as the record holds it, ending with the concert document, `wait --json`'s without `approvals`
  and with `"type":"concert"`.
- **Rulings.** Only `--events` and `--instance` print the `ruled` event of a ruling. It holds the request as the
  operator saw it, the outcome, and the answer or reason.
- Otherwise stdout holds the view, then the closing block, or only its `concert` row with `--events`.

### Browsing a concert

When stdin and stdout are both terminals, `watch <concert>` without `--events` or `--json` takes the alternate screen
and draws the graph as a tree to drive with keys; [render-text](../render-text/README.md#browsing-and-keys) holds the
key tables. It follows by default, the cursor on the newest running instance, or once the concert settles on the last
`failed` one. `Enter` inspects the row: its state, times, tokens, actor, a `stale` mark when an earlier attempt left it,
its reason or latest progress and its metrics, a `files` line naming the `maestro art` that serves its artifacts, then
its events.

It stays open after the concert settles, and on a settled concert opens straight into browsing. Quitting gives the
terminal back, then prints the graph with every row and the closing block, and exits with the concert's code, or 130
when it has not settled. A resize redraws. `SIGTERM`, `SIGHUP` and `SIGINT` give the terminal back before exiting with
128 plus the signal's number; after a `SIGKILL`, `reset` restores it.

`watch <concert> --frames '<keys>'` is a debug aid, left out of `--help`, its output liable to change. It prints the
browsed graph, then a `── <key>` line and the graph again after each space-separated key (`j`, `[`, or `down`,
`previous`, `enter`, `esc`), stopping at `q` on the tree or `interrupt`. It needs no terminal.

### Approvals

A concert holds at an [approval node](../../docs/architecture.md#approval-hold) until an operator rules on it.
`approval` with no concert lists the open requests of every concert, oldest first. With none open it prints
`no open approvals` on stderr and exits 0. `wait` returns as soon as its running concert holds at an open approval, exit
4; `--json` adds `approvals`, the open requests as `approval --json` lists them but without `live`, `[]` when none. A
settled concert gives `[]` and the exit code of its outcome. `kill` still waits for the concert to settle.

A hold outlives its process, as after a reboot or a `kill`. The list then marks it `no process`, and it still takes a
ruling. The ruling is stored, nothing performs, and the command prints the `maestro resume` that goes on from it.
[Architecture](../../docs/architecture.md#holds-with-no-process) says when a resume uses the ruling and when it asks
again. To take back a stored ruling, resume with `--from` on the approval. A request's block and every refusal are in
`src/transcripts/approval.txt`, those of an approval that asks for an answer in `src/transcripts/typed-approval.txt`.

- The text lists the inputs under the prompt, but for each one that the author's prompt shows as `{name}`. Before IR 1.7
  a prompt shows no input, so every row stays.
- `approval --json` lists the requests, each with `concert`, `node`, `expansion`, `key`, `prompt`, `inputs`, `askedAt`,
  `instance` and `live`. `live` is `false` for a hold with no process. One that asks for an answer also has
  `answerType`: `{"kind": "text"}`, or `{"kind": "option", "options": [...]}`. Options that another node gave are not
  also in `inputs`. The `instance` is the name the text shows and `--instance` takes. An artifact in `inputs` is its
  path relative to the concert's artifact directory, as in `ls`. A file param that lost its type on the way to the input
  shows as its JSON object ([Refs and mapping between nodes](../../docs/sdk-spec.md#refs-and-mapping-between-nodes)).
- `approval <concert> ok` and `approval <concert> reject <reason>` rule on the one request the concert holds at, and
  exit 0. A concert that holds at more than one needs `--instance`, else it is a usage error.
- `approval <concert> ok <answer>` rules on an approval that asks for an answer: a text that is not blank, or exactly
  one of its options. An answer that is missing or does not fit exits 2 and names the allowed ones. An answer to an
  approval that asks for none exits 2 too. The approval stays open. Flags come before `--`, and an answer that starts
  with a dash after it.
- The ruling line goes to stderr. `--json` prints
  `{concert, node, expansion, instance, key, outcome, answer, reason, live}` instead, with `answer` only where the
  operator gave one and `reason` only for a rejected ruling. With `live` `false`, the ruling waits for a `resume`.
- A refused ruling exits 1. The concert settled `ok`, a prune has it, another ruling came first, or it holds at no open
  request. While a resume runs, an approval that it has not reached refuses a ruling.
- With `--instance`, the refusal for an earlier ruling names its outcome, with the answer or reason on one line.

## Reading what a concert left

### Artifacts

- `art ls --json` is a list of `{instance, port, path, contentHash}`, plus `stale: true` on a stale instance's, with
  absolute paths. Human `art ls` prints the artifacts directory on a first line, then a table whose path column is each
  artifact's path relative to it, cut on a terminal as [Color and paging](#color-and-paging) says.
- `art show <concert> <instance>` prints the bytes of each file as they are (a `.patch` or `.diff` file colored like
  `git diff` when color is on), each after a `══ <file>` line when there are several. A file is named by its artifact's
  basename plus any inner path, such as `staged/prompt.md`; naming one prints only it, so it pipes.
- Printing a stale instance's files (one a resume left from an earlier attempt) adds a `warning:` line on stderr.
- An unknown or ambiguous instance or file, and `--json` with `show` or `--path`, are usage errors. An instance with no
  artifacts yet, or an artifact gone from disk, exits 1.
- To read what an agent is told before any spend, perform a stub concert (`--preset stub`) and read its instance's
  `staged/instructions.md` and `staged/prompt.md`.

### Changesets

`show` and `apply` work in `-C <repo>`, else the `target.repo` of the concert's snapshot; they read no config file and
take no `--preset` or `-c`. A snapshot that no longer composes is named with `-C <repo>` as the fix, and `-C` also reads
a concert recorded before snapshots.

When the recorded checkout is gone, `show` and the closing block's `changes` row read the store of the concert's target
alone. The diff follows the `.gitattributes` committed in the base, so settings kept only in the deleted checkout are
lost. `apply` needs a checkout and names `-C <repo>` as the fix.

`drop` takes no concert and uses the config files, its own flags and `-C` as `-c target.repo=<repo>`. `show` leaves the
checkout untouched, `apply` stages on its `HEAD` and `drop` resets its tracked files.

- The changeset is the result node's when it made one, else the last `ok` instance's that did; `--node <id>` names one.
  Only instances `maestro ls <concert>` lists count. A concert that is not `ok` is warned of on stderr.
- `--partial` (with `--node`, else a usage error) takes the work a failed, blocked or cancelled agent kept, not a
  changeset; an instance with none is refused (exit 1). It stays readable after a resume, until a new one replaces it
  ([Partials](../host-repo/README.md#partials)).
- `show` and `apply` exit 1 for a concert with no changeset or an empty one. They look for the base in the checkout,
  then in the store of the concert's target. When neither holds it, they exit 1 and offer `-C <repo>`. `apply` exits 1
  on uncommitted tracked changes and 3 when a patch leaves conflicts.
- A flag the action does not take is a usage error, and so is `--json`.
- Git runs with the user's own config, and `apply` stages patch by patch with `git apply --index --3way`. A base only
  the store holds is lent to that merge, and the checkout keeps every object it then needs. Nothing is committed unless
  `apply --commit` is given, which commits with the changeset's message (exit 1, nothing staged, when it has none);
  otherwise commit with git or jj to stack the next one.

### Agent profiles

`agent ls` lists a profile that does not resolve too, with its error under its row. An unknown profile is a usage error
naming the nearest one.

`agent show <profile>` prints the profile's sections at one column. A profile whose harness or model is unset shows `-`
for each, says its Environment has `no harness to declare one`, ends with the fix on stderr, naming the presets that set
them when any does, and exits 0.

- A value names its layer in brackets (`[preset high]`, `[-c]`, `[user config]`, `[workspace config]`) only when a layer
  above its `profile.yaml` set it, and each attachment shows the host path and where the agent sees it.
- A profile that sets `harnessExtras` shows an `Extras` section after `Instructions`: the directory with its source, and
  its top-level entries. The [host-repo README](../host-repo/README.md#fields) holds the rule for the directory.
- The environment is the adapter's baseline: what the profile's harness launches with, which its extras may extend.
- `--json` gives the same fields with absolute paths and each value's source, as `config --json` does.
- `agent prompt <composition> <node>` prints the system prompt of an agent node as the agent reads it, without
  performing: the same text as the instance's `staged/instructions.md`. The seat and profile the node is bound to go on
  stderr, with the layer that rebound the seat, if any. With `--json` it prints `{node, seat, prompt}`. A node that is
  no agent node is a usage error naming the nearest one.
- `agent probe <profile>` starts the profile's harness as a concert would and stops it once it has reported its
  environment and its model's window;
  [host-repo README: Environment report and probe](../host-repo/README.md#environment-report-and-probe) holds the check.
  It fails after 60s without a report, a fault exits 1, and a profile with no harness is a usage error naming the fix.
  `--json` adds `environment.observed` and `environment.checks`. Claude reports its window on its closing `result` line,
  so its probe runs one short turn; pi reports through a maestro extension. The window is kept per harness and model,
  and every agent turn refreshes it; `--json` carries it as `window`.
- Every agent session records its harness's report: `ls <concert>` lists the faults of an agent's latest one under an
  `Environment` heading, and `ls <concert> <instance> --json` carries them as `environment.faults`, by part.

### Repertoire

`repertoire <pack>.<composition>` shows its doc, each param as the flag to type with its type and default or `required`,
the config entries its host nodes read by name when built from its example set (a `Config` line, `config` in `--json`),
and a `maestro perform` line with the required flags. A pack that fails to load is named on stderr, the rest are listed,
and the exit is 1.

### Marks to keep

`maestro keep <concert>...` marks concerts to keep, running or settled, such as the evidence behind a commit. `--clear`
takes the mark off, and `--tour <slug>` acts on every concert now on that tour and the tours under it.

- The mark belongs to the concert, not to its tour: a concert that joins the tour later needs its own mark. A resume
  leaves the mark in place, and an encore starts with none.
- One command changes every mark it names or none. An id not in the record exits 2. A concert that a prune has cannot be
  marked, and exits 1.
- `ls <concert>` shows the mark under its table, and every row of `ls --json` has it as `keep`, `true` or `false`.
- `keep` names the concerts on stderr, as `tour set` and `tour clear` do: by short id, wrapped, on a terminal, and by
  full id on one line elsewhere.
- `--json` prints `{keep, concerts}`: whether it marked them, and their full ids.

### Pruning

`prune` deletes a settled concert's files and what its hosts hold, whatever the state of its config snapshot. Each host
measures and frees a concert from its own store under the data root. A concert that a host cannot free stays listed.
Prune then prints the host's reason and exits 1. Without `--before` there is no age cutoff, and `--status running` is
refused. `prune --all` takes no concert ids or filters.

`prune` with `--all` or a filter leaves out each concert [marked to keep](#marks-to-keep). It says on stderr how many it
left out, and `--json` has the count as `marked`. A marked concert named by its id is pruned. A concert marked after the
prune chose it stays, and the prune exits 1. `prune --work` deletes no concert, so it ignores the mark.

While `prune` deletes a concert, with `--work` too, the concert keeps its status in `ls`. A `resume` of it is refused
until the prune ends, and another prune keeps it and exits 1. A concert whose prune was stopped midway stays listed with
its status. Prune it again to delete the rest.

`prune --work` takes the same selection and flags, except the limits of a [retention rule](#retention-rule). It deletes
only what each host can make again, such as the lane working copies an older concert still holds. The concert, its
artifacts, sessions and lane versions stay. It measures each concert afresh, never reading the size the record keeps,
and records the size after, or none when a part cannot be measured. `freed` is the size before minus the size after,
summed over the concerts it pruned. Its dry run lists each concert's fresh size and gives no `wouldFree`.

When a part of a concert cannot be measured, `--json` leaves out each size that counts it: `bytes`, `wouldFree` or
`freed`. The text gives the size it could measure as `at least`, except that `prune --work` says the size it freed is
unknown. The concert still counts as pruned, and the exit code stays the same, except under a
[limit by size](#a-rule-by-hand). The text output of `prune` warns of each part it could not measure, on stderr.

An `encore` is refused while a prune has its concert, or an earlier one that this concert builds on.

Once `prune` or a retention rule has deleted a concert, each host frees what no concert needs. The repo host removes
each [unused repository folder](../host-repo/README.md#the-store-of-a-repository). `--work` and `--dry-run` remove none.
When a folder cannot be removed, maestro warns on stderr, with `--json` too. The concert still counts as pruned, the
exit code stays the same, and a later prune tries again. The sizes that `prune` prints count concerts alone.

### Retention rule

A **retention rule** deletes old concerts by age, count and size. It sets one or more of three limits, in the user's
config file:

```yaml
retention:
  maxSize: 50GiB # a whole number above zero and KiB, MiB, GiB or TiB
  maxAge: 90d # a whole number of days above zero
  maxCount: 1000 # a whole number above zero
```

#### Where the rule lives

Only `$XDG_CONFIG_HOME/maestro/config.yaml` may hold `retention`. The rule governs the whole data root, which many
projects share ([ADR 0030](../../docs/adr/0030-a-retention-rule-belongs-to-the-user.md)). A workspace file, a preset or
a `-c` that sets it is refused. No concert records the rule, and `maestro config` does not show it. Read the user's
config file to see the rule in force.

#### When the rule runs

Each `perform`, `resume` and `encore` applies the rule after it prints its result, without a question. Without a rule,
maestro deletes nothing by itself. A concert that a signal stopped leaves the rule to the next one that settles. So does
a concert that settles while another process applies a rule.

#### What the rule chooses

`maxAge` goes first. Then the oldest concerts go until both `maxCount` and `maxSize` hold. These two limits cover
settled concerts only.

- A concert on a tour is as new as the newest concert on that same tour, running or settled.
- A concert is as new as the newest encore that builds on it. The encore goes first, and a concert stays as long as an
  encore of it does.
- A concert with no recorded size is measured before `maxSize` applies.

#### What the rule leaves whole

The rule deletes none of these:

- a concert with a [mark to keep](#marks-to-keep)
- a running concert
- a concert that settled less than 24 hours ago
- a settled concert with an approval that a resume would still use, ruled or not
- a settled concert whose graph or approvals cannot be read, which the rule warns of until you prune it by its id

All but the running ones still count toward `maxCount` and `maxSize`. When they alone exceed a limit, maestro warns and
deletes nothing for that limit.

While the whole size of a settled concert cannot be measured, nothing goes for `maxSize`. The rule warns with its id and
the reason, and still applies `maxAge` and `maxCount`. The next rule with `maxSize` measures that concert again.

#### What the rule reports

The rule names the concerts it deleted, and the space freed, on stderr. The last report that deleted something or warned
is also in `retention-report.txt` in the data root, as a detached run loses its output.

- A concert that cannot be deleted stays listed, with its size measured again. The rule warns, and the concert still
  counts toward each limit, as do those it builds on.
- After such a failure the rule goes on with the next oldest while the other concerts can still meet the limit.
  Otherwise nothing more goes for that limit, and the warning names the concert that failed.
- The tour of a chosen concert can gain a newer or running concert before its deletion starts. The rule then chooses
  again by the tour's new age. `maxCount` or `maxSize` can still take the concert.
- The rule stops when another prune took a concert that it chose.
- A failed rule only warns. The concert keeps its outcome and exit code.
- The first Ctrl-C or SIGTERM ends the rule after the concert it is deleting. A second one ends maestro at once.
- A `perform` refuses a bad rule before it starts. A `resume` or an `encore` warns of it once it settles.

#### A rule by hand

`prune` with `--max-size`, `--max-age` or `--max-count` applies a rule of those flags alone, with the same protections.
It takes no concert ids, filters, `--all` or `--work` beside them.

- It shows the concerts and asks. Then it deletes only those it showed that the rule still chooses.
- It exits 1 when a limit cannot be met, or when an unmeasured concert stops `maxSize`. It also does when a concert
  could not be deleted, or another prune stopped it. While another process applies a rule, it exits 1 and deletes
  nothing.
- It also exits 1 when the rule now needs a concert that it did not show, such as after a `keep` while it asked. That
  concert stays.
- No other concert goes in place of one that it did not show.
- `--json` has the limits that do not hold, or may not, as `unmet`, a list of `maxSize`, `maxAge` and `maxCount`. It
  judges them by the concerts still in the record at the end, so one that another prune only holds counts. After a
  signal, a concert that was not measured yet leaves `maxSize` in doubt. A rule that fails midway may leave a limit out,
  and stderr says why it failed. The report stays on stderr.

#### Before you set a rule

- A trace or a lane ref into a deleted concert stops working, and that can happen whenever a concert settles.
- A settle takes longer while the rule deletes.
- `maxCount` can cut a tour midway. A small check counts as much as a slice.
- `maxSize` counts neither `record.db` nor the `store.git` of a repository in use, so real disk use is higher.
- The `store.git` of an unused repository goes with a prune. One concert without facts holds back every such removal,
  until you prune it or a resume gives it facts. Such a concert is older than the facts, or failed before its hosts gave
  them. So does a concert whose target path is missing or unreadable and leads to no folder in the host store.
- The recorded size of a concert further up an encore chain can be a little old.
- A clock that jumps forward defeats both `maxAge` and the 24 hours.
- The rule does not check whether a param of a running concert names another concert. The 24 hours cover the usual case.
  A `prune` by hand has the same gap.

#### The reserved pack id

maestro refuses a pack with the id `retention`: rename it. A concert that recorded params of such a pack is neither
resumed nor encored. Perform its composition anew under the new name. A composition file named `retention.ts` is no pack
and still works.

## Config

Layers, lowest first: the defaults, `$XDG_CONFIG_HOME/maestro/config.yaml`, the nearest `.maestro/config.yaml`, the
preset each `--preset <name>` names, in order, then each `-c` in order. The full ladder is in
[architecture: Configuration](../../docs/architecture.md#8-configuration). Maps merge by key and a list is replaced by
the layer above it. A tag changes that: `!replace` on a map, `!append` on a list (a scalar beneath counts as a one-item
list), `!delete` to drop a key. A YAML alias needs its anchor earlier in the same file, preset or `-c` value, and
maestro refuses one without it. `maestro config <composition>` shows where each value came from, naming a preset layer
by its name (`preset high`), each value with its layer, file and line or `-c`. A required param of the composition that
no layer gives shows as an `unset` row, and in `--json` as `layer: "unset"` with `value: null`; `config` runs no
pre-flight, so it exits 0. Presets combine without a merged file: `--preset high --preset stub` layers `stub` over
`high`. A composition's params sit under the id of the pack that declares it, whichever root uses it:
`classics.panel.skeptics` reaches the panel of any root. A `-c` key under a composition the concert does not use is
refused (`CFG.unreached`); the same key in a file or preset is ignored, its value still checked against the param's
schema. A key for a param that the using composition sets itself does nothing there: pre-flight warns of a `-c`
(`CFG.fixed`) and ignores a file's or preset's.

`maestro config <concert>` shows the config the concert was performed under, its recorded snapshot composed as above; it
runs from any folder. A bare file's params are left out.

Its `--json` is the document of `config <composition> --json`, plus these fields:

- `presets` and `flags`: each `--preset` and each `-c` as typed, in order.
- `limits`: the concert's limits, `timeout` in milliseconds, left out when it had none.
- `params`: the root composition's params as given, a bare file's included. It leaves out each recorded param that a
  later `-c` set, unless an encore's flag gave it again. `flags` holds that `-c`. `values` shows what it made of the
  param, maybe nothing after `!delete`.
- `encore`: what an encore was asked, as `{of, guidance, rejected, start}`. It is left out when the record holds no
  request.
- `moduleDir`: the directory the composition's modules load from. `file` is a bare file's name in it.

A concert whose snapshot is missing, unreadable or no longer composes exits 1 and says why.

A preset is `<name>.yaml` in the workspace's `.maestro/presets/`, else in `$XDG_CONFIG_HOME/maestro/presets/`; the
workspace's file wins the name whole. A compose or perform error that a missing setting raised, such as a profile with
no harness or a check config lacks, gets the hint `Pass --preset <name>` when presets set it, each one named.

`-c <key>=<value>` sets one key, checked by the same schemas, and an error names the flag. The key is a dotted path,
with a key holding a `.` in double quotes; the value is YAML, so `=true` is a boolean, `=[a, b]` a list, and the tags
work:

```sh
maestro perform demo.greet --name x -c concurrency=2 -c 'packs=!append [../b]' -c target.checks.lint=!delete
maestro perform demo.greet --name x -c 'profiles.reviewer.runtime=!replace {harness: stub}' -c 'target.checks."a.b"=x'
```

A profile's fields resolve per field, highest first: `-c` and the presets, then the config files' `profiles`, then the
profile directory's `profile.yaml`. So `--preset stub` always means no spend, while
`-c profiles.builder.runtime.model=haiku` changes only the model. A composition sets none of them.

A layer's `profiles."*"` entry applies to every profile that layer does not name, at that layer's precedence, and its
named entries win over it field by field; the tags work on it as on a named entry, and `maestro config` lists it as
`profiles.*`. So a `.maestro/presets/stub.yaml` that sets `"*": { runtime: !replace { harness: stub } }` stubs every
seat; the [host-repo README](../host-repo/README.md#stub-harness) holds the stub harness and its `MAESTRO_STUB_*`
variables.

A concert's record keeps each `--preset` and each `-c` as typed, in order, and the values of every config layer in its
snapshot. Keep secrets out of config files, presets and `-c`: set them in `$XDG_CONFIG_HOME/maestro/.env`. maestro loads
that `.env` when it exists, a variable the shell sets winning; the release binary reads no `.env` or `bunfig.toml` from
the cwd, while a run through `bun` from the repository still does. The Claude Code harness reads its token from
`CLAUDE_CODE_OAUTH_TOKEN`, set there or in the shell; get one with `claude setup-token`.

The core keys are `packs`, `concurrency`, `workspace`, `caps` and `limits`, described in
[architecture: Core keys](../../docs/architecture.md#core-keys); the repo host's `target`, `profiles` and `sandbox` are
in the [host-repo README](../host-repo/README.md#configuration). A pack is operator-trusted code: `maestro` loads and
executes what `packs` lists, and every directory under `$XDG_DATA_HOME/maestro/packs/`, with the user's own permissions.

Past a `limits` value the concert is cancelled as `kill` cancels it, and settles `failed` naming the limit, such as
`passed limits.tokens (2000000): 2104331 tokens`. The token total is checked as each node instance settles, so a long
agent is bounded mid-run by its profile's own `limits`. A resume reads them from the snapshot, its own `-c` on top. Time
in which the concert only holds at approvals does not count against `timeout`, as
[architecture: Approval hold](../../docs/architecture.md#approval-hold) defines it. `timeout` restarts at each attempt,
while the token total counts earlier attempts, so a resume already past `tokens` fails at its next settled instance
unless `-c` raises it.

A relative `packs`, `target.repo` or other path key is relative to the workspace root, the directory that holds
`.maestro/`, in the workspace file, a workspace preset and a `-c`, and to the user config directory in the user file and
a user preset. A `-c` outside a workspace is relative to the cwd. A resume's or encore's `-c` is relative to the
concert's recorded workspace root, else the cwd. A leading `~` or `~/` in a path key expands to your home directory
first; `~user` and `$HOME` do not.
