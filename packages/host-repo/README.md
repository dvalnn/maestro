# @maestro/host-repo

The repo host: the coding-agent concepts that run in lanes cut from a target repository. Read it to learn what an agent,
a check or a lane does at run time, what the host config keys mean, and how a profile, a sandbox and a harness fit
together. The host interface it implements is in [architecture](../../docs/architecture.md#6-host-interface); how an
author writes these nodes is in [sdk-spec](../../docs/sdk-spec.md). The vocabulary is fixed in D-21 and
[GLOSSARY](../../GLOSSARY.md).

The host contributes:

- the node kinds `repo.agent`, `repo.check`, changeset, commits and apply;
- lanes, versioned working copies cut from a target, and the changesets that leave them;
- the sandbox every agent, check and prepare line runs in, and the harness adapters that drive a coding agent in it;
- profiles, named agent setups a seat draws on, and the config namespaces `target`, `profiles`, `seats` and `sandbox`.

## Node kinds

### Agent node

An agent node takes a `task` (text staged by the host, with no argument-length limit), a profile and seat, a `lane`
(`fresh`, `fork`, `extend` or `read`, see Lanes), typed outputs (a JSON file with a schema, or Markdown), `reply` fields
(see Envelope), `relay` values (each inlined in the task under `## <name>`), `attachments` (each with a required `hint`,
mounted read-only at `/in/<name>`[^mount]), the checks it may run, and optionally a `session` to continue (see
Sessions), `verdict` and `encore: false`. Its `writes` limits the paths it may change (see Write scope). The seat call's
options are in the TSDoc of `@maestro/host-repo-sdk`.

[^mount]:
    A file mounts at `/in/<name>.<ext>`, `<ext>` its source's extension (a name has no dot); a source without one and a
    directory mount at `/in/<name>`.

Outputs: the declared files as typed artifacts, the typed `reply` fields as values, `report` and outcome from its
envelope[^outcome], `metrics`, `staged` (the staged text), its latest `session` and the resulting lane version.

[^outcome]:
    `rejected` is a verdict agent's negative verdict, its reason the report's summary. `failed` is a run that did not
    complete, or a blocked agent (ADR 0012).

The profile gives the agent its runtime (harness, model, thinking level), instructions, limits, context policy,
read-only binds and own attachments. An attachment is a recorded input, and a bind is not (ADR 0011).

### Check node

Runs deterministic commands in a lane: one named check of the target, every named check, or an inline
`{ run, hint?, timeout }` (D-22). Every check's failure is reported unless the node stops early, below. It is not a code
node: it runs untrusted target commands in the sandbox.

- Each line runs through `sh -c` in the sandbox, in order, and the first failing line stops its check.
- With `stopOnFail: true` on the node, the first check that ends failed or rejected stops the node, and `check.log`
  names the checks it skipped. Unset, every check runs.
- Every line, of a check or of prepare, sees `MAESTRO_LANE_BASE`, the commit its lane was cut from, which overrides a
  configured `env` entry of that name.
- `MAESTRO_CHECK_OUTPUT` names a writable directory outside the lane, which a configured `env` cannot override. As the
  check left it, possibly empty, it is the `output` artifact, kept whether the check passed or failed (ADR 0011).
- `MAESTRO_CORES` is the check's share of the machine, which a configured `env` cannot override (ADR 0025). It is the
  cores maestro may use divided by the running concerts of its data root, rounded down and at least 1. It is counted
  once, as the check starts. It is advice: pass it to the flag that sizes the command's workers.
- Logs, holding each line and its output, are an artifact.

| Exit                     | Outcome    |
| ------------------------ | ---------- |
| 0                        | `ok`       |
| 3, 124, 127, 137[^exits] | `failed`   |
| any other non-zero exit  | `rejected` |

A rejection's reason names the check and the line number. A line's failing reason ends with the last non-blank line of
its output.

[^exits]: 124 is also a timeout, 127 a command not found, 137 a SIGKILL.

### Changeset node

Takes one lane version and outputs its patch series as a changeset directory (see Changesets). It opens no lane and
spends no extension. An optional `since` input, declared only when wired, takes an earlier version of the same lane: the
series is then the patches after it, and `base` is its commit. It fails when `since` is not an ancestor of the version,
naming both.

### Commits node

Config `revs`, git revisions of the target: `A..B`, `C^!`, or a bare `B` from `target.base`, else the target's `HEAD`.
It takes no inputs, so it runs as the concert starts and a resume reuses it. It records a version of refs only, opens no
lane, and `failed` on a revision git cannot resolve, a range with no commit in it, or anything but one linear series.

### Apply node

Takes a lane input (`fresh`, `fork` or `extend`) and one changeset on its `changeset` input port, and applies it with a
strategy, `3way` by default or `clean` (HOST-14).

A clean apply is `ok` with the new lane version. A conflict is `rejected`, the reason naming the files, with a version
holding the markers for an agent to extend and resolve. Under `clean` nothing is applied. A changeset that is not one,
or one the store cannot apply, is `failed`.

## Agent run

The host stages the run and reads the outbox itself, after every turn. A reply that claims `ok` with a declared file
missing or invalid gets a correction turn rather than an end. The harness process is what the sandbox confines; the
adapter runs on the host and only builds the sandbox spec.

```mermaid
sequenceDiagram
    participant host
    participant adapter
    participant harness
    host->>host: stage prompt, instructions, outbox
    host->>adapter: turn
    adapter->>harness: start in sandbox
    harness-->>adapter: events, final reply
    adapter-->>host: events, envelope
    opt malformed envelope, or ok with a bad declared file, at most 2 times
        host->>adapter: correction turn
        adapter->>harness: same session
        harness-->>adapter: final reply
        adapter-->>host: envelope
    end
    host->>host: blocked check
    host->>host: read outbox, check schemas
    host->>host: outcome
```

## Staging, outbox and envelope

### Staging

The staged system-prompt file holds the profile's instructions, when it has any, then the host's **frame**, headed
`# Your run`, then the sections below in this order, each left out when it has nothing to say.

| Section           | Says                                                        |
| ----------------- | ----------------------------------------------------------- |
| `## Working copy` | the lane's write state, what git allows, the shell[^wc]     |
| `## Write scope`  | each `writes` pattern, on a lane the agent changes          |
| `## Checks`       | each check as `check <name>` with its `hint`[^frame-checks] |
| `## Context`      | only under a `handoff` policy[^frame-context]               |
| `## Reply`        | the output contract, each JSON schema pretty-printed        |

[^wc]:
    A write lane is left uncommitted, a read lane is a discarded fork the agent may change freely. git writes work, but
    only the working copy is recorded. A commit there is by `maestro`, the identity the host seals under.

[^frame-checks]: Never the command itself; the agent runs them and writes no new ones (HOST-15).

[^frame-context]: A full context ends the session in a handoff; the section gives the sessions the task allows.

The file is appended to the harness's own system prompt, never replacing it. A fresh start's user message is the task on
stdin, laid out as below. The `staged` artifact holds the exact text: `prompt.md`, `instructions.md`, `correction-N.md`
for each correction turn and `session-N.md` for the message that opens session N after a handoff. An agent that returned
`reply` fields also has `outputs.yaml` there, the fields as YAML, for `maestro art show`.

### Task layout

The task is the call's text, then its relays, then its attachments, each part left out when the call has none. A relay
is a `## <name>` section, in the order of the call's `relay`: a Markdown output as its text, a string as it is, any
other typed value as `yamlOf` renders it. Attachments, the graph's then the profile's, are a one-level tree under a
must-read lead.

```text
Read-only files your task needs. Read a file whole; browse and grep a directory.

/in/
├── spec.md    84 lines, 6 KB: first, for the requirements to pin
└── patches/   12 files, 140 KB: the fix's patches, by round
    ├── round-1.diff   diff, 210 lines, 9 KB
    └── … 2 more entries
```

A file shows its lines and size, a directory its file count and size, then lists one level, capped at
`MAX_LISTED_ENTRIES` before `… N more entries`. A file without an extension also shows its artifact's declared format
first. The host measures them at mount time.

### Outbox

Declared outputs are files the agent writes in its **outbox**, a per-instance directory at `/out` outside the lane. The
host reads only regular files there and checks each against its schema. The contract tells the agent to write every
declared file, a verdict agent even when it rejects. A file that is missing, not a regular file, not JSON or off its
schema, in an `ok` reply that is not blocked, gets the same correction turns as a malformed envelope, and the node is
`failed` once they are spent. A rejection or a blocked reply is not corrected.

### Envelope

The agent's final reply is its **envelope**:

| Agent   | Envelope                                                             |
| ------- | -------------------------------------------------------------------- |
| work    | `{ report, ...fields, blocked? }`                                    |
| verdict | `{ report, ...fields, outcome }`, or `{ report, blocked }`[^verdict] |

[^verdict]: `outcome` is `ok` or `rejected`. A rejection's reason is the report's summary, the agent's ruling.

- The report is `{ summary, gaps?, obstacles?, lessons?, sightings? }`: a one-line summary, then only what the record
  cannot show. A sighting is `{ path, text, cites }`: where a defect outside the task's scope is, what is wrong and what
  it breaches. It rides the enrichment too, so a blocked or failed agent keeps it.
- `fields` are the typed fields the seat call declares with `reply`, each named for its output port and given a JSON
  schema (`reply: { map: TestMap }`). The host's reply template shows each schema, and the envelope is checked against
  them. Every field is required unless the agent is blocked, a rejection included. A field's name must not collide with
  a reserved one, as [sdk-spec: Repo host SDK](../../docs/sdk-spec.md#repo-host-sdk) lists. A valid field is the output
  of its name.
- A rejection missing a field is corrected like any malformed envelope and then fails: its fields are what the next seat
  acts on.
- A malformed envelope, such as one with a key its kind does not list, a work agent's with an `outcome`, a field missing
  or off its schema, a verdict agent's with neither, or one both blocked and giving a verdict, gets at most two
  correction turns in the same session, then `failed`. Declared-file problems draw on the same two.
- A blocked agent ends `failed` with the reason `blocked: <cause>` and no outputs, its declared files unread (ADR 0012).
- A rejection with declared files missing or invalid ends `rejected` with its reason and no outputs.

### Handing work on

Structured data takes the envelope, and files take the outbox:

| The data is                                      | It goes in                    |
| ------------------------------------------------ | ----------------------------- |
| Structured: a verdict, a map, a list of findings | a typed `reply` field         |
| Markdown a reader browses or a later agent reads | an outbox file, `MarkdownOut` |
| Large, or browsed as a file, in any format       | an outbox file                |

A `reply` field is checked with the envelope's correction turn, and the agent writes no file for it. A later agent reads
a typed field or a Markdown file as a `relay`, inlined in its task, and a large file as an attachment. An attachment's
hint says when to read the file and for what, not what it is, and not what the file says.

### Agent-run checks

An agent that names checks gets a `check <name>` command on its `PATH`, staged read-only; one that names none gets none.
It runs the check in `/lane` under the check's timeout, sets the check's `env` inside that command alone, gives it a
fresh `MAESTRO_CHECK_OUTPUT` discarded with the run, prints the tail of the output and ends by the exit table above. It
sets no `MAESTRO_CORES`. Pre-flight refuses an agent given a check with no `hint`. The agent's sandbox gets the checks'
binds, which bind paths cannot scope to one command.

### Write scope

An agent's `writes` is a list of glob patterns relative to the repository root, such as `tests/**`, matched with Bun's
glob. A seat's and a call's lists are unioned, and an empty union means no scope. Pre-flight refuses an entry with an
empty, `.` or `..` segment, such as `/x`, `./x` or `tests/`, or with a `\`, naming its position in `writes`. Bun's glob
matches no changed path against such a segment, and reads a `\` as an escape. To cover a directory, write `tests/**`.

An agent with a scope may seal a lane it does not `read`. Before it does, the host matches each changed path against the
patterns. It matches an added, modified, deleted or untracked file by its path as written, and a renamed file by both
paths. A path that matches none fails the agent with a reason naming the first ten such paths and how many more. No
version is sealed, and the changes stay as a partial (see Partials). A file the repository ignores is never sealed, so
the scope does not check it.

## Context policy

A profile takes an optional `context: { strategy, at, max }` (AT-07). Without one the harness compacts on its own terms.

| Field      | Meaning                                                                                |
| ---------- | -------------------------------------------------------------------------------------- |
| `strategy` | `handoff` or `compact`                                                                 |
| `at`       | a prompt size in tokens, or a `"<n>%"` share of the model's window, 1 to 99            |
| `max`      | a whole number of at least 1, required for `handoff`: the most resets (or compactions) |

### Handoff

```mermaid
flowchart LR
    turn["turn"] -->|result| settled(["settled"])
    turn -->|at reached| left{"reset left?"}
    left -->|yes| note["handoff turn"]
    left -->|"no, past max"| failed(["failed"])
    note -->|note written| fresh["fresh session"]
    note -->|no note| failed
    fresh -->|new session| turn
    turn -.->|"passed limit ¹"| failed
    classDef fault stroke:#e5534b,stroke-width:3px
    class failed fault
```

1. A turn that fails for good, or a reply that arrives after a limit passed, ends the agent `failed`. One stopped by its
   own limit first gets [one last turn](#limits).

- A model call whose prompt reaches `at` cancels the turn, unless the turn settles with its result first, which then
  stands. A passed limit or a cancel ends the agent before the handoff.
- One more turn in the same session asks for a handoff note at `/session/handoff.md`; `at` does not apply to it. A
  handoff turn that fails, or leaves no regular file there, fails the agent.
- A fresh session then takes the task: `# Handoff` (session k of up to `max`+1, the note in `<handoff-note>`, its claims
  to verify), then `# Task` as first given.
- A reset past `max` fails the agent, naming `profiles.<name>.context.max`. An agent continuing a session counts only
  its own resets. Each session's end is recorded as a `session` progress event.
- Claude's compaction is off under `handoff`. pi's stays at its near-full default, so `at` must sit below it; a
  compaction is recorded as a fault, never failing the agent.

### Compaction

Under `compact`, `at` sets the harness's compaction point: claude's `--autocompact`, and on pi a `reserveTokens` of the
window less `at`, which a high `at` leaves small and which also bounds the compaction's summary. A compaction past `max`
fails the agent.

### The window and pre-flight

Pre-flight turns a percentage into tokens, rounded down, of the window kept for the profile's harness and model, and
refuses, naming the profile, the field and the harness:

- a percentage, or `compact` on pi, of a model whose window is not kept; the fix is `maestro agent probe <profile>`, or
  `at` in tokens;
- a capped `compact` on a harness that reports no compaction, or a claude `at` outside its compaction window of 100000
  to 1000000 tokens;
- an `at` not below the window kept.

`agent probe` and every agent turn keep the window the harness reports. Pre-flight never probes, so it spends nothing
(ADR 0014). Prompt size, the window and each compaction reach the record as progress events.

## Sessions

A session is a value of type `repo.session`: `<concert id>.<node instance id>` of the agent that started it, with `#<k>`
after it for session k a handoff started. An agent with no `session` input mints one under `sessions/` in the host
store; one given a session continues it in place. Each outputs its latest session, the last a handoff started if any.

- Compose refuses a session that crosses harnesses, one that two agents continue, and one an agent inside a `parMap` or
  `parFind` body takes from outside it: a session has one runner at a time. An agent a sequential `loop` or `fold`
  repeats may continue one.
- An agent's enrichment carries `sessionDir`, the session's host directory `sessions/<id>/harness`, where the harness
  writes its transcript. A session lasts until its concert is pruned; continuing a pruned one fails the agent.

### What a continuing agent is told

A continuing agent's user message opens with what changed since the session's last turn, then the task under `# Task`.
An encore may send the operator's words instead: see [Sessions across an encore](#sessions-across-an-encore). Each line
is unchanged or says what changed:

| Line                | Says                                                                                                                                                                                                                                                                                                                                                                              |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Task`              | the task, changed or not, laid out as above                                                                                                                                                                                                                                                                                                                                       |
| `Attachments`       | by content hash, each changed, new or dropped[^previous]                                                                                                                                                                                                                                                                                                                          |
| `Working copy`      | the commits it stood on then and now, with the `git diff` between them; a lane checked out anew says so, and that a file outside the commit is gone; a working copy that neither holds the last commit nor is held by it says it stands on another history and names the `git diff` from its lane's cut commit instead, or from the last commit when it stands on that cut commit |
| `Outbox`            | present only when outputs are declared: the outbox is empty, each file written whole                                                                                                                                                                                                                                                                                              |
| `/tmp`              | always: scratch files under `/tmp` are gone, as it starts empty each turn                                                                                                                                                                                                                                                                                                         |
| `Contract: changed` | present only when the frame's `## Reply` section differs                                                                                                                                                                                                                                                                                                                          |

[^previous]:
    A changed one's earlier copy is at `/in/previous/<name>` (the mounted name, see the footnote on attachments), so no
    attachment, of the graph or of a profile, may be named `previous`.

The system prompt is staged anew for every turn. The host keeps the last completed turn in the session's home, so a
resumed concert compares against it. A resume goes on from the session's latest turn, also when it runs an earlier step
again. A fresh session's message is the task alone, outside an encore.

### Sessions across an encore

In an encore an agent with no `session` input continues its counterpart's session: the instance of the same node at the
same keys in the concert the encore repeats, in a `loop` its last iteration. An agent's own session input wins over any
counterpart, and a seat saying `encore: false` starts fresh. With no usable counterpart session the agent starts fresh
and its enrichment's `encoreFresh` says why, which `ls <concert>` shows as a `Fresh session` note.

What each agent is told of the encore's guidance:

| Agent                                                          | Its message                                      |
| -------------------------------------------------------------- | ------------------------------------------------ |
| Continues a session that finished this same task, no `verdict` | The words, then what changed since its last turn |
| Any other: a `verdict` seat, a new task, a fresh session       | Its task, then `## What the operator now asks`   |
| Goes on in the `session` of an agent of this encore            | Its task alone, as that agent has the words      |

The section quotes the words, and those of earlier encores this agent has not had. When the earlier concert was
rejected, the reason follows. A verdict seat judges against the words too. Later iterations of a `loop` that go on in
one session get the task and the section again.

A fresh lane at the target's base or seed starts from the earlier result instead:

- The result is the work of the lane that the default changeset of `maestro cs apply` came from. The host commits it
  onto the base or seed as that is now, in its own store, and the lanes start there. An encore that failed before it
  made a changeset passes on the result it started from. A changeset still diffs against the base, so it holds the
  earlier change and the new one.
- When both changed the same lines, the encore is refused before any agent starts. `--on base` starts from the current
  base without the earlier change. `--on result` starts from the earlier code, on its old base.
- A `target.repo`, `target.base` or `target.seed` typed on the encore, or on a resume of it, starts the lanes exactly
  there.
- maestro keeps the words and the start in the [record](../../docs/architecture.md#resume-and-encore), not in the
  config. An encore with no recorded request continues the earlier sessions, and its agents are told no words.
- `Starts from:` on stderr names the code. A concert that made no changeset starts from the base.

## Lanes

A lane is an isolated working copy cut from a target at a base. Every node's lane output is an immutable version. Lanes
live in the host store, under `<data root>/hosts/repo/<target id>/`. Lane versions stay until `prune`, and `ls` shows
their disk use.

A lane's working tree is at its path only while its concert runs. As the concert settles, the host drops each of its
lane directories, working copy and git directory. It leaves those of the concert an encore continues. A fork, a read or
a changeset reads the store, and an extend checks the version out again and runs the prepare.

```mermaid
flowchart LR
    base(["target base"]) -->|fresh| v1["version 1"]
    v1 -->|extend, once| v2["version 2"]
    v1 -->|fork| w1["version 1 of a new lane"]
    v1 -.->|read| view["view, writes discarded"]
```

`fresh(base)` makes a new lane from the node's `base`, else the [seed](#seeds), else `target.base`, else the target's
`HEAD`. `fork(v)` copies version `v`, `extend(v)` continues the lane from it and yields the next version, and `read(v)`
sees `v` with its writes discarded, yielding no version.

A version may be extended at most once (HOST-02) and forked or read any number of times. A node whose lane input is not
a `read` outputs its lane version. A commits node's version has no working copy, so it is forked or read, never
extended.

A lane belongs to its node instance. A failed or cancelled instance drops its lane, and a resume takes back whatever an
earlier run left, its sealed version included. Before any instance runs, a resume also releases every extension the
earlier attempt holds, so a version stays extended at most once per attempt. Sealed versions stay, so a reused extender
keeps its output. An extend of a version whose working copy is gone checks the version out from its sealed commit.

### The store of a repository

Each target repository has one folder in the host store, named by the real path of the repository. Its `store.git` holds
the versions of every concert on that repository. After a prune or a retention rule has deleted a concert, the host
removes each unused folder. A folder is unused when all of these hold:

- Every recorded concert has facts, and the target path of none leads to the folder.
- Each recorded target path that cannot be followed to something that exists leads to a folder in the host store.
- Its store holds no ref, such as a lane version.
- It holds no file beside the store, such as a session or a partial.
- No step, encore or changeset command opened it in the last 24 hours. The modification time of the store's `HEAD` says
  when one last did.

The names are those the store has in its folder while a prune removes it. The dotted edge is the way back.

```mermaid
flowchart LR
    use(["store.git"]) -->|unused| aside["store.aside"]
    aside -->|still unused| marked["store.marked"]
    marked -->|delete| gone(["gone"])
    aside -.->|needed or opened| use
```

Each move is one rename, so a prune and a concert that opens the folder cannot both win. The host checks again once the
store is aside. The concert puts an aside store back and goes on. A marked store may be half deleted, so nothing uses it
again, and the concert makes a new one from the target.

A removal that stopped midway is finished by the next prune that deletes a concert. Two kinds of leftovers keep a
folder: scratch files of a killed process, and refs of a concert that the record no longer has. Delete them by hand.

[ADR 0005](../../docs/adr/0005-lanes-live-in-a-maestro-owned-store.md#consequences) names the two cases that can lose
work.

### Nested repositories

A new nested repository is a git repository inside a lane that its target does not track and git does not ignore. The
host never records one, with or without a commit, and runs no git inside it.

- It counts as a changed path of the lane, so a [write scope](#write-scope) must cover it.
- A seal refuses it and names its path. Remove its `.git` directory, and the next seal of that lane takes its files as
  plain files.
- A changeset, a partial's included, leaves it out and holds the other changes. A tracked file that it replaced counts
  as deleted.

### Counting a running lane

`ls <concert>` shows how many files and lines a running agent's lane has changed since it opened. The host records the
commit a lane it can write opened at, and a resume records it again.

The read works on a copy of the host's index, which it deletes once git has ended, also when a signal stops it. It
records new files there by name alone, then compares the working copy with that commit. So it copies no file's content,
and changes neither the lane nor the version sealed from it. Its time still grows with the size of the changed files. It
runs no command, filter or hook that the lane or a nested repository names.

- A new file counts with its lines, unless git ignores it.
- A binary file counts as a file with no lines. So does a nested repository that is new, removed or at another commit.
- Uncommitted edits inside a nested repository do not count.
- A lane that an older maestro opened has no recorded commit, so it has no count.
- A read that fails or takes more than 10 seconds gives `lane: null`, and the text says that the lane could not be read.
  The read does not retry.

### Seeds

`target.seed` cuts each fresh lane that names no `base` from content that no commit of the target holds. A commits node
takes no seed.

- `working-copy` is the checkout's `HEAD` with its tracked changes and its untracked files that git does not ignore. It
  holds each file as it stands on disk, staged or not. A file that a sparse checkout leaves out is as `HEAD` holds it.
- `{ patch: <path> }` is `target.base`, else the target's `HEAD`, with the patch file applied.

The host builds a seed commit in its store, on that base, and makes it the lane chain's base. So a changeset and
`MAESTRO_LANE_BASE` hold only the agents' work. `maestro cs apply` refuses a checkout with uncommitted changes, so
commit the seeded work before it, and do not stash it: the changeset builds on it. The same content on the same base
gives the same commit, and a seed with no change gives the base itself.

The host takes the seed again as each fresh lane opens, on a resume too. So an edit during a concert reaches its later
fresh lanes. A node fails when its patch is unreadable or does not apply. It also fails when the working copy holds a
nested repository that is neither tracked nor ignored: ignore its path or move it.

Taking a working copy leaves the checkout as it was (HOST-03). The operator's ignore rules and line-ending settings
apply, but no filter, hook or file monitor that git config names runs. So a touched file that a filter manages enters as
it stands on disk, a git-crypt one in plain text. Run `git status` first, so that a file you did not edit keeps its
committed form.

An untracked file git does not ignore, such as a stray `.env`, enters too, and agents can read it.

### Partials

An agent that fails, is blocked or is cancelled after changing a lane it does not `read` first keeps those changes as a
changeset directory (no message) under `partials/` in the target's store, named as `partial` in its enrichment. It is no
lane version, so a re-run starts from its input. A later failed run that changed its lane replaces it; one that changed
nothing leaves it. `maestro cs show|apply --node <instance> --partial` reads it for manual recovery, and a resume alone
keeps it within reach. An agent that changes a path outside its write scope fails, so it keeps a partial too.

Each partial has its own directory, `partials/<concert>.<instance>/<n>/`, written aside and then moved there whole. Its
number is higher than that of any earlier one in any target's store. The command takes the path the instance's record
names, else the newest whole partial in any target's store. A partial an older maestro wrote straight into
`partials/<concert>.<instance>/` is read only while the record names it.

### Lane refs

A **lane ref** param, written `<concert id>.<node instance id>`, lets a concert fork, read or make into a changeset a
version left by an earlier concert (D-27, HOST-13). There is no cross-concert extension.

## Changesets

A concert leaves a **changeset** (a patch series) attached to the record only by ending in a changeset node. The
changeset is a directory: `base`, the target or seed commit the lane chain was cut from (with `since`, the commit of
that version), then `0001.patch`, `0002.patch` and on, one commit each, subject the lane version that wrote it, and a
`message` file when made with one. Each patch opens with `git format-patch`'s `From <sha>` line, naming the commit it
was made from: a target commit for a Commits node's version. An empty changeset holds `base` alone. A changeset made
with `since`, or from a [seed](#seeds), has a base that exists only in maestro's store. `cs show` and `cs apply` look
there for a base the checkout lacks, and `cs show` reads from the store alone when the checkout is gone.

- `maestro cs` takes the `result` node's changeset, else the last `ok` instance's, or the one a flag picks: another
  instance, or a failed, blocked or cancelled agent's kept work.
- Applying or committing is a separate, operator-owned step. The target's checkout, refs and commits are never written
  by the host (HOST-03); the user's `cs apply` writes them. It refuses an empty changeset.

Flags and exit codes are in the [CLI README](../cli/README.md) and `--help`.

## Profiles and prompts

A **profile** is a named agent setup. A composition sets no model: a seat names a profile, and config gives the profile
its runtime (ADR 0013).

### Fields

A profile is a directory whose `profile.yaml` holds:

| Field           | Holds                                                        |
| --------------- | ------------------------------------------------------------ |
| `runtime`       | `harness`, `model`, optional `thinking`                      |
| `instructions`  | a path inside the namespace directory, or a list of them     |
| `harnessExtras` | a directory inside the namespace directory                   |
| `attachments`   | paths inside the namespace directory, attached to every call |
| `limits`        | `{ timeout, tokens }`                                        |
| `context`       | the context policy above                                     |

A path may leave the profile directory but not its **namespace directory**, the directory that holds it:
`<root>/profiles/` for a bare name, `<root>/profiles/<pack id>/` for a pack's name in the workspace or user root, the
bundle's `profiles/` for a pack's own. So profiles of one level share a file, and a shadow made by copying a pack's
`profiles/` keeps its paths. A link cannot escape the bound, and neither the profile directory nor the namespace
directory is a valid path. The profiles digest covers the shared files a winning profile names.

A list under `instructions` is joined in order into the system prompt, so profiles of one namespace share a file
(`[instructions.md, ../testing.md]`) without copying it. A listed path outside the namespace directory is refused by
name at resolution.

Config may set or append (`!append`) `instructions` files from anywhere, as an alternative to shadowing a pack's
`profiles/`. A relative path resolves against its config layer's base directory (see the CLI README, Config). A file
that is missing or no file is refused at pre-flight. The refusal names `profiles.<name>.instructions`, the path and the
config line. The profiles digest covers a config-set instruction file only inside the winning profile's directory. One
elsewhere, such as the workspace's `.maestro/instructions/`, is left out, so an edit to it does not change the digest.

`harnessExtras` names the **harness extras**: one directory, in the harness's own layout, that the harness adapter
copies into the config dir it owns for the session, the one way past the baseline. The host binds nothing for it; the
adapter picks where the copy goes and when.

- The directory is self-contained: each link in it is relative and resolves inside it. An absolute, dangling or cyclic
  link, or one that resolves outside it, is refused by name, so a pack's extras never lean on a `node_modules` above
  them. A pack build copies each link as written.
- A `harnessExtras` set in config replaces the profile's directory whole; it must exist and be a directory, and need not
  sit in the namespace directory. The profiles digest covers the extras directory that wins, its files and the text of
  its links, when it sits inside the namespace directory, whether the file or config sets it; never one outside it.
- At pre-flight, a harness without an extras check refuses the field, naming `profiles.<name>.harnessExtras` and the
  harness; pi and claude have one, and refuse an entry named like a file their adapter writes itself.
- A session records the extras path its profile gave when it started, and each run in it, after a handoff or a continue,
  is given that path, never its current profile's: the agent can write its harness's config dir, but not the record.

Guidance a seat follows goes into its `instructions`, never an attachment
([ADR 0018](../../docs/adr/0018-the-graph-gives-guidance-and-the-agent-never-picks-it.md)). `skills` is no profile
field: resolution refuses it by name, with `instructions` as the fix.

`readOnly` paths are set only in config, as `profiles.<name>.readOnly`, never in the file.

`model` is an alias such as `sonnet` or a full id on `claude`, `provider/model` on `pi`, and any string on `stub`;
`thinking` passes as `--effort` on `claude` and `--thinking` on `pi`, and `stub` ignores it. maestro passes both through
unchecked: confirm an id with the harness's own CLI.

### Lookup

A profile is found by a bare name or `<pack>/<name>`, in these roots, highest first. The highest root holding the name
wins whole, and the others are its shadows.

1. the workspace's `.maestro/profiles/<name>/`
2. the user's `$XDG_CONFIG_HOME/maestro/profiles/<name>/`
3. a pack bundle's `profiles/`, named `<pack>/<name>`

`profiles.<name>` in config tunes it. Per field, `-c` and `--preset` beat the config files' `profiles`, which beat the
profile's own `profile.yaml`, so `--preset stub` always means no spend. A seat names one profile, defaulting to its own
name; `seats.<pack>/<composition id>/<seat>` in config rebinds it to another. Resolution happens at pre-flight and again
on a resume.

`maestro agent ls` and `maestro agent show` list and resolve profiles; `maestro agent probe` is under Harness adapters.

### Limits

A profile takes optional `limits`, none by default; config tunes them per field.

| Limit     | Value                                                                                                   |
| --------- | ------------------------------------------------------------------------------------------------------- |
| `timeout` | a duration or whole milliseconds, wall clock from the first turn's start, retry waits included          |
| `tokens`  | a whole number of at least 1, the running weighted token total[^weighted] of the harness's usage events |

Both cover every turn, correction, handoff turn, compaction and retry of the instance. A bad value is refused at
compose. Passing one stops the running turn and ends the agent `failed`, its partial kept as for any failed agent. The
reason names the limit, such as `passed its timeout of 45m`.

Before it ends, the agent gets one last turn in the same session, which asks for its reply now with what it has:

- The turn ends at 5 minutes. With a `tokens` limit it also ends once it spends, on top of what was spent, the larger of
  10% of that limit and a floor. No setting changes any of these.
- The floor follows the context size that the turn's first response reports. It is the weighted cost of writing that
  context to the cache once, reading it from the cache once and 2,000 output tokens. It can pass the limit itself.
- Until the turn reports a context size above zero, only the 5 minutes bound it.
- A turn that spends past its allowance hands in nothing, declared files included.
- The reply is checked as always, declared files included, but gets no correction turn. The agent ends `failed` with the
  limit as its reason, whatever the turn returns.
- A valid reply's report stays in the record. A read-only agent's outputs also travel with the failure, as the `value`
  of its `Settled`. Those of an agent with a lane it may change never pass on (ADR 0012).
- A reply that is not valid, or is `blocked`, changes nothing.
- An agent that was cancelled, that crashed or that compacted past its `max` gets no last turn.

The agent's start event, of kind `agent`, records the limits in force as `limits: {timeoutMs, tokens}`, without one that
is not set. `ls <concert>` shows them beside what the agent has spent. That value can pass the limit, for two reasons:

- The last turn spends time and tokens on top.
- The elapsed time of the instance also counts `target.prepare`, which the timeout does not.

[^weighted]:
    Each kind of token weighed by its relative price, as
    [architecture: Record and events](../../docs/architecture.md#10-record-and-events) sets out.

### Prompts

An agent reads two messages, each top to bottom, general before specific. Each layer has one home and restates no other
layer's text.

| Layer       | From                                                             | Holds                                                                          |
| ----------- | ---------------------------------------------------------------- | ------------------------------------------------------------------------------ |
|             | **System prompt**, the same in every call of the profile         |                                                                                |
| Profile     | the profile's first `instructions` file, its `instructions.md`   | who the agent is, how it works and what it never does, true in every call      |
| Shared      | the profile's further `instructions` files, such as `testing.md` | guidance several profiles share                                                |
| Repo files  | config's `!append` to `instructions`, such as a coding standard  | the target's own rules, which agree with the fragments where both cover a rule |
| Frame       | the host                                                         | working copy, checks, the reply contract                                       |
|             | **User message**, one per call                                   |                                                                                |
| Task        | one Markdown file per call, then the fragments joined to it      | what this call asks, its inputs by name, its outputs and its bar               |
| Relays      | the host, a `## <title>` section per relayed value               | the relayed values                                                             |
| Area        | a preset's profile `attachments`                                 | what is true of one area or run, added to a profile                            |
| Attachments | code nodes and the profile's `attachments`                       | the run's data and its reference material, never instructions                  |

- A profile lists its own `instructions.md` first, before any shared fragment.
- A layer points at an earlier layer's text only by its heading, such as "by `# Tests`". It never points at a later
  layer's text or headings, nor at a file the agent does not read.
- A shared file names no seat: each profile that loads it reads it as written.

`maestro art show <id> <instance> staged/instructions.md` shows an agent's system prompt, and `staged/prompt.md` its
user message. `maestro agent prompt <composition> <node>` shows the system prompt before any run.

A task file is one `.md` file per call, named for its `label`, in `.maestro/<id>/prompts/` beside a bare file or
`src/prompts/` in a pack. Import it as text: `import task from "./prompts/build.md" with { type: "text" }`. The
attribute is mandatory, or Bun imports Markdown as HTML. For `tsc`, declare the type once:
`declare module "*.md" { const text: string; export default text; }`.

A fragment shared by several tasks starts with `_` (`_gate.md`); where a call picks between texts, each is the label
plus a plain suffix (`reviewer-again.md`). A JSON shape example is a fenced `json` block with its field rules as prose
under it, so a formatter does not reflow it.

Prompt text lives where its scope says:

| Scope                  | True of                            | Home                                                       |
| ---------------------- | ---------------------------------- | ---------------------------------------------------------- |
| Profile                | the agent, in every call           | `profiles/<name>/instructions.md`                          |
| Shared                 | several profiles of one namespace  | a further `instructions` file in the namespace directory   |
| Area                   | one part of the target or one run  | a preset's profile `attachments`                           |
| Task                   | one call                           | `<label>.md` in its owner's prompts directory              |
| A task fragment        | several tasks of one composition   | `_<name>.md` in `.maestro/<id>/prompts/` or `src/prompts/` |
| A shared task fragment | tasks of more than one composition | `_<name>.md` in `.maestro/prompts/`                        |

A composition imports prompts only from its own prompts directory or the shared `.maestro/prompts/`; a pack only from
its `src/prompts/`. A composition owns `.maestro/<id>.ts`, its tests and everything under `.maestro/<id>/`. A module
outside every composition, such as a shared helper, imports only from `.maestro/prompts/`. When a second composition
needs a composition's fragment, the fragment moves to `.maestro/prompts/`.

A review seat's task is one job, the one concern it reviews, and a numbered checklist it rules on item by item: met, or
broken with its `file:line`. Who the seat is stays in its profile, and no guidance reaches it as an attachment
([ADR 0018](../../docs/adr/0018-the-graph-gives-guidance-and-the-agent-never-picks-it.md)).

## Configuration

The host owns four namespaces, and a code node sees its target as `env.repo`.

| Key                                    | Holds                                                                     |
| -------------------------------------- | ------------------------------------------------------------------------- |
| `target.repo`                          | absolute path of the repository lanes are cut from                        |
| `target.base`                          | optional default `base`; else the target's `HEAD`                         |
| `target.seed`                          | `working-copy` or `{ patch }`: what a fresh lane adds[^seed]              |
| `target.checks`                        | the named checks                                                          |
| `target.prepare`                       | lines that set a lane up, in any form a check takes                       |
| `target.sparse`                        | directories, or `{ patterns }`, a lane checks out                         |
| `profiles.<name>`                      | the fields that tune a profile[^profiles]                                 |
| `seats.<pack>/<composition id>/<seat>` | the profile a seat runs[^seats]                                           |
| `sandbox.readOnly`                     | host paths bound read-only into every agent, check and prepare[^readonly] |
| `sandbox.path`                         | host directories first on every sandboxed `PATH`[^path]                   |

[^seed]: See [Seeds](#seeds). `working-copy` stands on `HEAD`, so pre-flight refuses it together with `target.base`.

[^profiles]: Over its `profile.yaml`; `profiles."*"` covers every profile a layer does not name.

[^seats]:
    Rebinds the seat's own profile. `<pack>` is the pack of the composition the concert runs, a subcomposition's seat
    taking its root's, and a bare composition file's name less its extension. `<composition id>` is the innermost
    composition holding the seat. Pre-flight refuses a key in any other form, and a key naming this concert's pack and
    composition but no seat of it.

[^readonly]:
    A sandbox gets `/etc/resolv.conf`, `/etc/hosts`, `/etc/nsswitch.conf`, `/etc/passwd` and `/etc/group` as copies made
    when it starts, each where the host has it and the user can read it. So a host that replaces one breaks no nested
    sandbox, and later host edits do not show. An entry naming a copied file at its own path adds nothing.

[^path]:
    Each is bound read-only. It is machine-specific, so it belongs in the user config. `PATH` is `sandbox.path` in
    order, then `/usr/bin:/bin`; a check's or prepare's own `env.PATH` wins over it.

Layers, presets, `-c` and the core keys are in [architecture](../../docs/architecture.md#8-configuration); the
[CLI README](../cli/README.md#config) shows `-c` examples. A relative path key is relative to the workspace root in the
workspace file, to the user config directory in a user file, and to the cwd for a `-c` outside a workspace. A leading
`~` or `~/` expands to the home directory. The path keys are `target.repo`, `target.seed.patch`, `sandbox.readOnly`,
`sandbox.path`, the `readOnly` and `writable` of `target.prepare` and each `target.checks` entry, and a profile's paths.
Quote a YAML value that would read as another type or break the line: `"true"`, `"3"`, a line holding `: ` or ` #`.

```yaml
target:
  prepare:
    run: bun install --frozen-lockfile
    cache: { path: ~/.bun/install/cache, at: /cache, env: BUN_INSTALL_CACHE_DIR }
  checks:
    build:
      run: cargo build
      hint: the release build
      timeout: 20m
      writable: [/home/me/.cargo/registry]
      readOnly: [/opt/sdk]
      env: { CARGO_TERM_COLOR: never }
```

`env.repo`: a code node sees `target`, `base`, `sparse` (`null` when unset), `revision` (the commit `base` names, `null`
when unresolved) and `profiles`, a digest over the files of every profile the roots hold. With `target.seed` set it also
sees `seed`, the seed's commit as the concert started, `null` when the host could not take it. It is empty without a
target. A code node reads it typed with `repoEnv(ctx)` from `@maestro/host-repo-sdk`, which throws without a target. The
worker freezes it with the rest of `ctx.env` before it calls the code, so copy a `sparse` list to sort it.
`sparseDirs(sparse)` tells the list from the patterns.

Pre-flight refuses a node that names a profile, harness or check that does not exist, the message listing those that do;
an agent names only checks config has.

### Checks

A check is a shell line, a list of them, or the long form `{ run, hint, timeout, readOnly, writable, env }`. `hint` is
what an agent is told the check covers, and is required for a check an agent runs. `timeout` is a duration such as `10m`
(ms, s, m, h or d); none means no limit, in the agent's `check` command as on the node. `readOnly` and `writable` bind
host paths at their own paths, and `env` sets variables for that check.

A toolchain, cache or lock file shared across lanes goes in `readOnly` or `writable`. Each line runs in its own `sh -c`,
so shell variables and `cd` do not carry to the next; the exit codes are in Check node. Nor does git's state: the lane's
git directory is made anew before each line. A check judging only the change runs `git diff $MAESTRO_LANE_BASE`, which
misses an agent's new untracked files: list them with `git ls-files --others --exclude-standard`.

### Prepare and sparse

`target.prepare` takes a check's shape and sets a lane up, with a dependency sync or the like (HOST-16). It runs in the
sandbox, network included, in every working copy checked out from a commit, before the node's own work: `fresh`, `fork`,
`read`, and an extension that is re-opened or whose version's working copy is gone, for every kind. An in-place `extend`
keeps its ignored files and git state, so prepare runs once per working copy.

- Its lines run as a check's do, each emitting a `prepare` progress event. A line that does not exit 0 fails the node,
  never rejects it, the reason ending with the line's last output, as
  `target.prepare line 1 exited 7: registry unreachable`.
- What it makes must be ignored by the repository's `.gitignore`, and is never sealed; any other change fails the node,
  naming the files.
- Prepare is environment, not input, so neither it nor its binds are recorded as one (ADR 0011).
- The long form alone takes `cache: { path, at, env }`: the host directory `path` (absolute, or `~/`), overlaid at `at`
  (not in `/lane`) with writes that die with the sandbox, and `env` set to `at` for its lines. It is mounted only when
  `path` exists and the installed bwrap can overlay (0.10 or later); otherwise prepare runs without it. The cache is
  trusted as it stands, because a package manager may not re-verify its entries.

`target.sparse` lists cone-mode directories, relative to the repository root, or is `{ patterns: [...] }`, a non-empty
list of gitignore-style patterns applied in non-cone mode: `/*`, `!/b/`, `/b/keep.txt` leaves the root files and
`b/keep.txt`. The host narrows every working copy it checks out to it before prepare runs, so checks and agents see
nothing else, and a sealed version still holds the full tree. If narrowing fails, the node fails and leaves no lane.

## Sandbox

The agent process is confined:

- writable only in its lane's directory, its outbox, its session directory and the writable binds of the checks it may
  run;
- read-only for declared binds and attachments;
- no secrets in its environment beyond what the harness needs, and none written to logs;
- able to reach its own harness's credentials, such as Claude's token, pi's `auth.json` and agy's token file.

The backend is bubblewrap behind a pluggable interface, on Linux x64 only (D-25). Prepare runs in a check's sandbox.

- Sandbox policy is host config. A node can add read-only binds. Config or a check node may name writable binds; an
  agent node never does (ADR 0011).
- Every bind, read-only or writable, is absolute once config anchors it, exists and is not inside a lane. An inline
  check on a `repo.check` node is not config, so its binds must be absolute as written. A writable bind also neither
  contains nor lies inside the lanes or the target repository.
- A sandbox may write its lane's git directory. The host never reads what it leaves there, and seals through an index of
  its own (ADR 0027).

## Harness adapters

An adapter starts an agent session for a runtime, feeds it the prompt, streams events, reports the final reply and
supports cancel. The adapters are pi, Claude Code, `antigravity` and the built-in `stub` harness below. An adapter
drives the harness as a sandboxed subprocess over its JSON event stream (D-20, ADR 0001); an in-process agent cannot be
confined by bubblewrap.

- Events: text, thinking, tool calls, usage, and each tool result as a size only, never its text.
- Usage keeps one meaning per metric across adapters. `tokens_in` is fresh input alone, `tokens_out` includes reasoning,
  and the context an agent uses is its whole prompt with each cached token counted once. agy counts thinking apart from
  output, so its adapter adds it into `tokens_out`.
- Secrets the sandbox is given are masked in the harness's output before the adapter parses it. They are Claude's token
  and the credential values in pi's `auth.json` and agy's token file.
- Claude's harness reads its token from `CLAUDE_CODE_OAUTH_TOKEN`, as [INSTALL](../../INSTALL.md#1-requirements) sets
  out. The release binary reads no `.env` or `bunfig.toml` from the cwd; a run through `bun` from the repository still
  does.
- Nothing of the user's pi dir but `auth.json` reaches an agent.
- An adapter's parser gets the run's request, so it can keep what the harness reports in the session dir.

### Antigravity

The `antigravity` harness runs Gemini models through Google's `agy` CLI, on a Google AI Pro login.

- agy reads its token from `~/.gemini/antigravity-cli/antigravity-oauth-token`, written by the login in
  [INSTALL](../../INSTALL.md#1-requirements). A run without that file fails before agy starts.
- Of the user's `~/.gemini`, only the token file reaches the agent, bound read-write so a refresh writes through.
- The effort is part of the model id, as in `gemini-4-neon-high`, so pre-flight refuses `runtime.thinking`. agy reports
  no window, so pre-flight refuses a `compact` policy.
- agy's self-update is off, through `AGY_CLI_DISABLE_AUTO_UPDATE=1`.

### Harness extras

A profile's `harnessExtras` directory is copied into the config dir the adapter owns for the session, when that dir is
new. What each harness reads from it:

| Harness | Reads                                                                                      |
| ------- | ------------------------------------------------------------------------------------------ |
| pi      | `models.json`, its catalogue; each script in `extensions/`, loaded in name order           |
| claude  | `settings.json` and its hooks, as `--setting-sources user`; each plugin in `plugins/`[^cl] |

[^cl]: With extras, claude drops `disableAllHooks` and passes `--plugin-dir` when `plugins/` exists.

- pi refuses an entry named `auth.json` or `settings.json`, which it writes itself; claude refuses none.
- antigravity takes no extras, so pre-flight refuses `harnessExtras` on it.
- An extension may replace a built-in tool, and maestro adds no check: the extras are the user's opt-in code, and the
  sandbox stays the boundary. pi drops an extension's own tools, so extras bring providers, catalogues and hooks.
- Claude's named tools, strict MCP config and slash commands off still hold, so extras bring settings, hooks and plugin
  hooks, never a tool, skill or MCP server.

### Environment report and probe

An adapter also streams the harness's startup report as an `environment` event: what it loaded, each part by name. The
host records it and never enforces it. It checks each agent's report against the declared environment and stores the
checks on the node, which `ls <concert>` shows as `Environment` notes.

`maestro agent probe` starts a profile's agent as a concert would and stops it once it has that report and the model's
window, to check the report against the adapter's declared baseline and keep the window. Of pre-flight it runs only the
harness extras checks, failing before the harness starts on a finding, and it fails with the run's reason when the run
fails on its own, even after a partial report. A mismatch is a fault of inspection, never of a concert. It marks each
part `✓`, `✗` or `?` (not reported) and exits 1 on a fault. It spends a startup, and on claude one short turn.

The baseline pins the tools an agent gets, so a tool a harness release adds never reaches one. A probe faults each tool
loaded beyond it and each one in it not loaded.

### What an agent ran on

The record of each agent run holds the model that gave the latest answer, the version of the harness and the version of
maestro. The host takes the first two only from what the harness reports, never from the config. A fact the harness does
not report is not known.

| Harness     | Model that answered               | Harness version               |
| ----------- | --------------------------------- | ----------------------------- |
| pi          | on some answers, as set out below | from maestro's own extension  |
| claude      | on each answer                    | at startup                    |
| antigravity | never                             | never                         |
| stub        | only as `events.jsonl` scripts it | only as the environment gives |

- pi names a model only when it differs from the one the profile asks for. A pi run whose latest answer names none has
  no known model: the requested model answered, or the provider named none.
- A model a harness names only at startup, as agy does, is not one that answered.
- An error that a harness prints in place of an answer is no answer, whatever model its message names. The model of the
  last answer before it stays recorded. claude marks its own errors with the model `<synthetic>`.

[CLI: Listing](../cli/README.md#listing) says how `ls` shows the three facts.

## Stub harness

The built-in `stub` harness rehearses a composition with no spend: it proves config, profiles, lanes and checks before
any agent runs. A preset giving every seat the `stub` runtime selects it, so `--preset stub` means no spend:

```yaml
profiles:
  "*": { runtime: !replace { harness: stub } }
```

- A stub agent changes nothing and replies with an ok envelope of the agent's kind; checks run for real. A check needing
  an agent's change stays red; one already green on the target passes.
- It writes a placeholder for each declared output and gives one for each `reply` field: the smallest value meeting the
  schema, `"stub"` for text. A schema beyond the keywords it reads fails the agent, naming the output.
- Instructions and prompt are staged as for a real run. A profile on `stub` needs no `model`.

Environment variables rehearse a branch a placeholder never takes. A resume needs them set again.

| Variable                   | Effect                                                                        |
| -------------------------- | ----------------------------------------------------------------------------- |
| `MAESTRO_STUB_OUTPUTS`     | a directory scripting what agents deliver[^outputs]                           |
| `MAESTRO_STUB_DELAY`       | each turn waits that long before it settles[^delay]                           |
| `MAESTRO_STUB_ENVIRONMENT` | a JSON object whose parts replace what the stub reports loading[^environment] |

[^outputs]:
    A stub agent copies `<dir>/<instance id>/<file>` for each declared output, else `<dir>/<node id>/<file>`, else
    writes the placeholder. The instance id is as `maestro ls <id>` prints it, such as `loop[0]/review`; the node id
    drops the `[n]` indices and serves every round. A `verdict` file found the same way holds `ok` or
    `rejected <reason>`, absent `ok`. An `events.jsonl` found the same way holds harness events emitted first, one JSON
    object per line, such as `{"type":"tool","id":"t1","name":"Bash","input":{"command":"ls"}}`,
    `{"type":"tool_result","id":"t1","bytes":120,"error":false}`, `{"type":"context","used":18000}` or
    `{"type":"answer","model":"m1"}`. The host validates a scripted file like any output; a missing directory or other
    text fails the stub agent. A `reply` field is taken the same way from `<field>.json`, parsed as JSON and validated
    like any reply; an output file of that name fails the agent.

[^delay]: A duration such as `2s` or `500ms`; unset, it answers at once. It applies to scripted events too.

[^environment]:
    Such as `{"mcp":["github"]}`, to rehearse a fault for `agent probe` or the `Environment` notes of `ls`; `null`
    leaves a part unreported, `window` reports a model's window, and `version` the version of the harness.

## Validation rules

The host checks these at compose, naming the offending node, profile or path: the rules in [Lanes](#lanes),
[Sessions](#sessions), [Configuration](#configuration), [Sandbox](#sandbox) and [Agent-run checks](#agent-run-checks),
and a refusal of config `roles` (`HOST.roles`) and of an agent node naming a `role` (`HOST.legacy`): profiles replace
roles, so perform the composition anew.

The classics pack's review compositions take their models from the profiles in config. Picking different model families
for a lens and its skeptic is guidance in its README, not a check.
