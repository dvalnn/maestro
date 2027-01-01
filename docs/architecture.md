# maestro: architecture and system view

For engine contributors and host authors: how the packages fit, how a concert runs and is recorded, and how config
resolves. Read `requirements.md` for goals and ids (CORE-xx and so on), `rulings.md` for D-nn and R-nn, and
`GLOSSARY.md` for terms.

## 1. Overview

maestro executes **compositions**: TypeScript code that, built symbolically, yields a **graph** of typed nodes and
edges, serialized as a language-neutral **IR**. The **core** validates, bounds, schedules, records and resumes graphs
and knows nothing about what nodes do. A **host** teaches it new node kinds, and **packs** carry a domain's
compositions, prompts and code nodes.

```mermaid
flowchart LR
  subgraph author["author time"]
    comp["composition.ts"]
    emit["other-language emitters (later)"]
  end
  subgraph compose["compose stage"]
    ir(["IR"])
    plan(["plan"])
    hooks["host validate and bounds"]
  end
  subgraph perform["perform stage"]
    rec(["record and events"])
    workers["workers: code nodes"]
    hostrt["host runtime: agent nodes"]
  end
  comp -->|build| ir
  emit --> ir
  ir -->|"validate, expand, bound"| plan
  hooks --> plan
  plan -->|perform| rec
  plan --> workers
  plan --> hostrt
```

## 2. System context

The **operator** is a person or a **conductor**, an agent session that drives the CLI. **Harnesses** (pi, Claude Code,
Antigravity) are reached through the host's adapters, and model providers only through harnesses. The host reads a
**target repository** to cut lanes and writes only its lanes (HOST-03). Renderers consume the IR and events.

## 3. Layers and packages

A monorepo of separately versioned packages, named by workspace and never published.

| Layer            | Package          | Responsibility                                                                                                                                   |
| ---------------- | ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| IR               | `ir`             | The IR and the formats maestro emits: schema, version, validators, plan and event shapes. No runtime.                                            |
| Core             | `core`           | Graph model, compose checks, executor, resume, record, config layering, events, worker protocol, host interface.                                 |
| SDK              | `sdk`            | Authoring API: node constructors, Refs, types, subcompositions, stdlib.                                                                          |
| Test kit         | `testkit`        | Fake host, build and compose-time assertions, stub concert.                                                                                      |
| Transcript       | `transcript`     | What a terminal shows, held in committed files by tests ([README](../packages/transcript/README.md)). Imports no package; tests alone import it. |
| CLI              | `cli`            | Commands, derived input flags, output formats, exit codes, host and pack loading.                                                                |
| Repo host        | `host-repo`      | Agent and check node kinds, lanes, sandbox, harness adapter interface.                                                                           |
| Repo host SDK    | `host-repo-sdk`  | Typed constructors for the repo node kinds and lanes, output declarations, `seat()`.                                                             |
| Harness adapters | `harness-<name>` | One adapter per coding-agent runtime.                                                                                                            |
| Packs            | `packs/<id>`     | Compositions, Markdown prompts, schemas, code nodes, params.                                                                                     |
| Renderers        | `render-<form>`  | Static graph render, live view.                                                                                                                  |

Each package imports only what it sits above in the graph. `core` and `ir` never import a host, a pack or an adapter.
Biome import restrictions and a domain-word scan enforce this in `just check`.

```mermaid
flowchart TD
  cli["cli"] --> core["core"]
  cli --> sdk["sdk"]
  cli --> rend["render-*"]
  cli --> host["host-repo"]
  cli --> hsdk["host-repo-sdk"]
  cli --> harness["harness-*"]
  testkit["testkit"] --> core
  testkit --> sdk
  packs["packs/*"] --> sdk
  packs --> hsdk
  harness --> host
  host --> core
  host -->|"/yaml only"| hsdk
  hsdk --> sdk
  core --> ir["ir"]
  sdk --> ir
  rend --> ir
```

Every package but `harness-*` and `packs/*` may also import `ir`; those edges are omitted.

Refs: DIST-03, D-31, CORE-12.

## 4. Lifecycle of a concert

**Compose** is steps 1 to 4 and spends nothing; **Perform** is steps 5 to 7 and starts a concert.

```mermaid
flowchart TD
  cc(["compose"]) --> resolve
  pc(["perform composition"]) --> resolve
  pi(["perform IR file"]) --> resolve
  subgraph compose["Compose"]
    resolve["1 Resolve"] --> params["2 Params"] --> build["3 Build"] --> pre["4 Pre-flight"]
    resolve -->|"IR file"| pre
  end
  pre -->|"no error diagnostic"| plan(["plan"])
  pre -.->|"error diagnostic"| halt(["stop, nothing started"])
  plan -->|"perform only"| exec
  subgraph perform["Perform"]
    exec["5 Perform"] --> rec["6 Record"] --> obs["7 Observe and resume"]
  end
```

1. **Resolve.** The CLI loads layered config, every host the binary embeds (config has no `hosts` key), and the pack
   that owns the composition.
2. **Params.** A composition's declared params become CLI flags, validated before build. They are plain values; a Ref
   never feeds a param.
3. **Build.** The build function runs once with symbolic Refs and produces the graph. It is deterministic and
   side-effect free, with ambient state (environment, clock, randomness) frozen. The loader builds twice and compares
   the IR.
4. **Pre-flight.** Checks, code loading, expansion of groups sized by plain values, host `validate` and `bounds`, then
   the **plan**: diagnostics, counts, bounds and a renderable graph. The steps and their order are in the
   [compose README](../packages/core/src/compose/README.md#steps). Compose runs no author code.
5. **Perform.** The executor schedules node instances ([Execution model](#7-execution-model)), dispatching code nodes to
   workers and host nodes to their host.
6. **Record.** Events and results go to the record store as they happen, and the concert's result follows the
   [result rule](#result-rule).
7. **Observe and resume.** `ls`, `wait`, `watch` and renderers read the record and events. `resume` and `encore` are in
   [Resume and encore](#resume-and-encore).

Refs: D-12, D-13, D-16, D-17, D-19, CORE-06, CORE-09, SDK-11, SDK-12, NFR-02, ADR 0009.

## 5. The IR (contract)

The IR is the contract between authors and the engine: versioned, language-neutral JSON (contents and wire format:
[`@maestro/ir` README](../packages/ir/README.md#format)). The same params, composed config and code give the same IR,
and node ids derive from scope path and label, so renders, events and resume stay stable.

- **Fan-in is explicit**: a `collect` edge from a group's member-result port, or a reducer node marked `fanin`. A node
  with several distinct upstreams is a **barrier** and shows as a multi-edge join.
- **Lanes are not fan-in.** A host node takes exactly one lane. Results from several lanes reach the next node as
  values.

Refs: D-08, D-09, CORE-06.

## 6. Host interface

A host is a package the core loads, and the only way node kinds beyond the core's set exist. The core calls the hooks
below and records what they return, never inspecting a host's types or rules (ADR 0010).

| Member                | Called by                                                               | Gives                                 |
| --------------------- | ----------------------------------------------------------------------- | ------------------------------------- |
| `name`                | Core, always: it namespaces kinds, types, facts.                        |                                       |
| `kinds`, `types`      | Core, at compose and perform start.                                     |                                       |
| `config`              | Core, at config compose: a schema per namespace.                        |                                       |
| `paths?`, `deferred?` | CLI, for config paths and late bases.                                   | Key paths.                            |
| `needs?(graph)`       | CLI, for `rep`, from the example set.                                   | Config entries its nodes read.        |
| `kind.name`           | Core, at compose.                                                       |                                       |
| `kind.config`         | Core, at compose.                                                       | `HOST.config` diagnostics.            |
| `kind.ports(node)`    | Core, at compose, per node.                                             | The node's `in` and `out`.            |
| `kind.execute(...)`   | Core, per instance, when its inputs are ready.                          | `HostNodeResult`.                     |
| `kind.cancel(i)`      | Core, on cancel or halt: releases resources, killing the process tree.  | Nothing; `execute` then settles.      |
| `kind.resultBy?`      | Core, for a [trace](#the-trace); without it a step shows, as claimed.   | The class of the kind's results.      |
| `validate(graph, s)`  | Core, at compose, once per graph, after core's checks.[^validate]       | `HOST.`-prefixed diagnostics.         |
| `bounds(node)`        | Core, at compose, per node of the host's kinds.                         | Named counts per instance.            |
| `environment(s)`      | Core, at perform start, once per concert.                               | Facts for code nodes' `env`.          |
| `resume?(concert, s)` | Core, as a concert resumes, after `environment`, before any instance.   | Nothing; a throw fails the concert.   |
| `running?(i, d, sig)` | CLI, for `ls <concert>`, per running instance.[^running]                | Usage, limits, repeats, own fields.   |
| `param?(type, text)`  | CLI: reads a param of one of the host's `types`.                        | A value, or diagnostics.              |
| `resources?.release`  | CLI, for `prune` or a retention rule, on a settled concert.             | Nothing.                              |
| `resources?.usage`    | Core, at a settle and its encore's; CLI, for a prune or a rule.[^usage] | Bytes on disk.                        |
| `resources?.dropWork` | Core, as a concert settles, before `usage`; CLI, for `prune --work`.    | Nothing; a throw keeps the outcome.   |
| `resources?.sweep`    | CLI, once after a prune or a retention rule has deleted concerts.       | Warnings; a throw only warns.         |
| `text?.*`             | CLI, for `watch`, `ls`, `ls --json`, `ls --help`.                       | Words, actor, notes, report, details. |
| `text?.notes`         | Core too, as a concert settles, to keep the counts `ls` lists.          | Notes; a throw keeps the outcome.     |

[^validate]:
    It sees the whole graph, where host rules live: the lane extension rule, the profile and checks a node names, bind
    validity.

[^usage]: When the record holds no size for the concert, at each `prune --work`, and after each deletion that failed.

[^running]:
    It gets the events of the current attempt and `d`, the host's store, and only reads. The CLI passes the host's own
    fields on unread, except a name the row already has. Ctrl-C, SIGTERM or SIGHUP aborts `sig`, and the CLI waits for
    the read to clean up.

The `resources` hooks and `running` get the host's store, not a setup. `sweep` also gets a way to read the facts of
every recorded concert, and the others get the concert's id. `HostSetup`, `HostContext` and the naming rule are in the
`Host` TSDoc.

Refs: CORE-10, CORE-12, CORE-19, D-23, ADR 0007.

## 7. Execution model

### Node instances and outcomes

A node instance is a node id plus an expansion path ([IR README](../packages/ir/README.md#expansion-paths)), shown
merged into the id, as `parMap[risk]/skeptic`.

A node instance is ready when all `data` and `collect` inputs are settled and its `control` edges allow it, and runs up
to the concurrency cap. A held approval takes no place under the cap. A false `when` guard makes it `skipped`; compose
resolves guards that depend only on known values.

Outcomes are `ok`, `rejected`, `failed` and `skipped`:

- A dependent over an `ok` edge runs only after `ok`. A dependent over a tolerant edge, or one that reads only status
  ports (`ok` or `reason`) of that upstream, also runs after `rejected` and receives the reason, and its outputs when
  the rejection carried them. On a `loop` or `fold`, `tolerate` carries a `rejected` state or accumulator, `init`'s or
  `first`'s included, into the next step; without it the group ends on that one.
- `failed` and `skipped` are not tolerable. The dependent is `skipped` and its own dependents follow the same rule.
- A node that failed with all its declared outputs, each valid, delivers them only as the `value` of a `Settled`, beside
  the reason. The repo host does so for a
  [read-only agent cut off at its limit](../packages/host-repo/README.md#limits).
- A declared output an upstream did not produce, as when it rejected without outputs, is never a crash. A data read of
  it skips the reader, with that upstream as its cause, and a condition (a guard, a `cond` or a loop test) reading it
  reads not true. `failed` stays for crashes and broken contracts.
- A skip delivered as `Settled` names its cause (ADR 0023); a group skipped through a member takes that member's.

Refs: CORE-04, ADR 0006, ADR 0023.

### Groups

A group's member value is the outputs of its body's one result, or a record of them by result name when the body returns
several. The fields are in the [IR README](../packages/ir/README.md#groups).

- `parMap` runs its body once per item, in parallel up to the cap. `map` does so one at a time, in item order.
- `find` runs the body per item in order and stops at the first member meeting the condition, else ends on the last
  member. Escalation over models unrolls at build into `use` tries, one seat per profile, guarded by `when` and ending
  in `firstOk`.
- `parFind` runs every item at once. The first member to settle meeting the condition is the result and the others are
  cancelled as `skipped`, with the reason `cancelled: <instance> met the condition`; else it ends on the last member to
  settle.
- `fold` seeds an accumulator from the first item through the body nodes its `first` lists, and steps it with each next
  item through the others. It ends on its last accumulator, and over no items it is `skipped`.
- `loop` carries typed state and goes on while its test reads true, read at `start` before each step (`0 to N` steps) or
  at `end` on each step's result (`1 to N`). However it stops, it ends with its last state's outcome, reason and
  outputs.

In `find` and `parFind` a member or condition node that fails fails the group, as a failed test node fails a `loop`. The
group never takes the outputs of a failed condition or test node.

**Keying.** A `parMap` or `parFind` item with a primitive value is keyed by value and any other item by index, or by an
author-supplied key function. A duplicate key is a compose error when the list is known at build, and fails the group at
perform when the list is known only there.

**`onError`.** A `parMap` or `map` declares it. With `continue`, a non-ok member becomes a `Settled` value and the group
is `ok`. With `stop`, the worst member outcome becomes the group's, running members are cancelled and a `map` starts no
further item, so `results` hold the members that ran.

Refs: D-18, SDK-13, ADR 0006.

### Result rule

The concert's result derives from the node the composition returns, by this walk:

```mermaid
flowchart TD
  start(["returned node"]) --> ok{"ok?"}
  ok -->|yes| done(["it is the result"])
  ok -->|no| guard{"skipped by its own false guard?"}
  guard -->|yes| status{"guard reads status port of a non-ok node?"}
  status -->|yes| follow["follow that node"]
  status -->|no| rej(["it is the result, counted rejected"])
  guard -->|no| cause{"non-ok input or result member not tolerated?"}
  cause -->|yes| first["follow the first to settle"]
  cause -->|no| root(["root cause: its outcome and reason"])
  follow --> guard
  first --> guard
```

A tolerated rejection and a `Settled` input are tolerated. The root cause is the node with no such input. A concert that
fails before any node runs, is cancelled, or loses its process has a result with no node.

### Resume and encore

Both run from any folder, under the concert's [config snapshot](#config-snapshot) with their own `-c` on top, validated
against the running maestro. [Configuration](#8-configuration) says where the params they were given as flags rank.

**Resume** keeps the concert's id. It builds the composition again, so an edit to it, its code or a file param reaches
the steps that run. Its `-c` stays with the concert. It goes on from where the concert stopped, or from the step
`--from` names.

**The rule: a resume runs what did not finish, each failure or rejection that nothing went on from, and all that reads
from those. It keeps the rest.** A step went on from a rejection by starting on it, and from a failure only if that step
is kept. So the red checks of a finished repair round stay as they are. A rejection that nothing has read yet is kept
too, unless it is the concert's result. So a finished review is not paid for twice after a kill.

A resume that is cut short changes nothing of this. A stale step still counts as having gone on from a rejection when it
started after that rejection settled. So the next resume keeps each finished round that a later round started on.

- **What an instance reads** is its data, guard, lane and session. In a loop, fold or find, a step also reads the round
  before it.
- **Free steps** are `code`, asserts and skips. One went on from what it read only if a later step went on from it.
- **A resume can stop again at the same step.** [ADR 0026](adr/0026-resume-goes-on-and-encore-does-the-work-again.md)
  lists the cases. The CLI then prints a hint that names `--from`.
- **`--from` adds its step to those that run,** or each instance under a scope it names.
- **An edit runs a finished step again only where its result no longer fits.** The step then has other outputs, is an
  approval that changed or whose prompt now shows input values, is in a list whose items changed, or moved into or out
  of a loop or list. A step that reads a new step, or a changed loop or list, runs again too.
- **Any other edit keeps the finished step.** Before it starts, the CLI warns which finished steps an edit runs again,
  and which it keeps.
- **A fresh lane that a running step opens** starts from the target as it is now, or in an encore from where that encore
  recorded. A kept step's lane stays as the step left it, also for the steps that run on it. Before it starts, the CLI
  warns which kept steps started from other files.
- **A file param whose source is gone** uses the concert's copy, with a warning. The concert's last config and params
  must name no other file of that name. A path the resume's own `-c` gives never uses the copy.
- **A concert performed from an IR file** has no composition to build, so it runs its recorded graph.
- **Readers run even when a new result equals the old one.** Nothing compares results, and nothing is reused across
  concerts.
- A session that a kept instance continued goes on from its latest turn. The host does not take it back.
- Before any instance runs, core calls each host's `resume?`, so the host can free what the earlier attempt's stale
  instances hold. A host that fails it fails the concert.
- **An approval request** is kept only while the resume would keep its approval, had that approval settled `ok`.
  [Holds with no process](#holds-with-no-process) says what becomes of it.
- A concert whose process is still alive cannot be resumed.

**Encore** (`encore <concert> <guidance>`) starts a new concert, its row recording `encoreOf`, that improves the earlier
concert's result. It performs that concert's composition again: every instance runs again and nothing is reused. A
resumed encore stays one.

- Guidance: the words for its agents. An encore without them is refused, a changed param or config value alone included.
  They follow the words of the encores before it, and words said again count once, in the last place.
- Request: the record keeps what an encore is asked whole, in a row of its own. That is the words of its chain, the
  rejection it answers and where its work starts. So a prune of an earlier concert loses none of it. A resume keeps the
  request, but one that types a target drops the start for good.
- Params and config: the earlier concert's recorded params and snapshot, the encore's own `-c` and flags on top, as
  [Configuration](#8-configuration) ranks them. An encore takes no `--preset`; a new preset or seat is a new `perform`.
- Refusal: an encore is refused before it is recorded while its concert or another in its encore chain is running. It is
  also refused while a prune has its concert or one that this builds on.
- Hosts: a host tells its agents the words, and may start their work from the earlier result. The repo host does both:
  [host-repo: Sessions across an encore](../packages/host-repo/README.md#sessions-across-an-encore).
- Hosts: core passes the request as `HostContext.encore` to each host instance. It never reads the start, whose form is
  the host's own.

Refs: CORE-09, ADR 0008, `rulings.md` "Resume".

### The trace

`ls <concert> --trace` shows the steps that a concert's result rests on, each with its class: checked, claimed or ruled.
[ADR 0029](adr/0029-what-a-result-rests-on-is-computed-from-the-graph.md) holds the classes and the reasons. Core
computes the trace on each read, from the graph and the instance rows, and stores nothing.

**The path** starts at the concert's result or root cause. It follows what each step read by the walk that a resume
uses, so it includes guards, orders and the whole round before. It leaves out stale rows.

- A running concert, or one that ended at no step, has no trace.
- A group shows only where it failed and no step inside it failed, or where the trace starts at it.
- Rows stand in the order of their `settled` events, as a group and its last member can settle in the same millisecond.

**The class** counts only values, so it reads less than the path does:

- **A host kind** states its class in `resultBy`. A claimed kind lists the outputs that the host makes itself in
  `checkedOutputs`. `plumbing` shows a step only when it ended `rejected` or `failed`, or when the trace starts at it.
- **An approval** that failed with no ruling is checked.
- **A step whose inputs did not fit** is classed as if it ran, because those inputs made it fail.
- **A carried value** has the class of the step that gave it, and an item the class of its group's items.
- **A group** rests on the members that gave its result, on its items, and on what its condition or test read. Where no
  round ran, it also rests on what it started on.
- **A `parFind`** counts every item that was not cancelled, as the record does not name the one that won. This can add a
  claim, but never hides one.
- **A skipped step** rests on the outcome of each step it waited on, and on its guard.

A `code` or `assert` step that a resume kept is claimed. An edit can rewire a finished step that the resume keeps, and
the record holds only the graph of the latest attempt. So it may no longer show what the step read. `ls` then warns on
stderr, but not with `--json`.

A step counts as kept unless the record shows that it settled after the latest resume. An older record does not say
where that resume began. There, the second result of a step outside every group shows it.

Refs: CORE-12, ADR 0029.

### Lifecycle of a node instance

```mermaid
stateDiagram-v2
  [*] --> pending
  pending --> skipped: guard, input or halt
  pending --> failed: input type mismatch
  pending --> ok: resume keeps the record
  pending --> running
  running --> ok
  running --> rejected
  running --> failed: failed or cancelled
  running --> skipped: halted or empty
  ok --> [*]
  rejected --> [*]
  failed --> [*]
  skipped --> [*]
```

Cancelling a concert cancels running instances through their kinds' cancel hook, in reverse dependency order, and
settles them as `failed` with a cancellation reason. A code node that runs past the timeout its author set settles
`failed`. It has none by default.

### Approval hold

An approval instance holds as `running` until an operator rules (ADR 0021). It writes an approval request under its
resume key, with its prompt and every input value, literals included, but for an upstream option list. It then emits one
`awaiting` event and reads the record at a fixed interval for the ruling. It takes no place under the concurrency cap,
and it has no timeout of its own.

**Held time** is the time in which at least one approval holds and no other leaf instance runs. A group does not count
as running. The clock of `limits.timeout` stands still in held time, so a concert that only holds waits until it is
ruled or killed. While any other leaf runs, the clock runs too, so a stuck agent beside a hold still ends. A concert's
shown time counts held time by the same rule, and also while no process performs it, as
[Working, held and stopped time](#working-held-and-stopped-time) says.

The request holds the prompt with each `{name}` replaced by the value of that input. A text fills in as it is, and any
other value as JSON. Before IR 1.7 the prompt stays as written.

The request of a typed approval also holds its answer type, with the options themselves. An option list from another
node is held there alone, and is no input of the request. Such a list may be empty, repeat an option or hold one that an
operator cannot type. The approval then settles `failed` with that reason and never holds.

A ruling of `ok` settles it `ok`. For a typed approval the ruling carries an answer, which becomes the output `answer`.
An answer that does not fit the request is refused, and the approval stays open. A `rejected` ruling settles it
`rejected`, and the reason becomes the concert's root cause.

#### Holds with no process

The end of a concert settles a held approval `failed`, but its request stays open (ADR 0028). A kill, a lost process and
a passed limit act alike. The request takes one ruling, which the record stores. Nothing performs until a resume. A
concert that finished `ok`, or that a prune has, takes no ruling.

A thick arrow is the operator's ruling. A dotted arrow means that the approval asks again.

```mermaid
flowchart LR
  ask(["approval asks"]) --> held["open, with a process"]
  held ==>|"[operator] ruling"| done(["approval settles"])
  held -->|"process ends"| lost["open, no process"]
  lost ==>|"[operator] ruling"| stored["stored ruling"]
  stored -->|"[resume] same key"| done
  stored -.->|"[resume] other key, or dropped"| ask
  lost -.->|"[resume]"| ask
```

A resume treats the request by these rules:

- **It treats the request as if the approval had settled `ok`,** and drops it when it would not keep that approval. An
  edit to the approval drops the request and its ruling. So does `--from` on the approval or a scope around it, and a
  step it reads that runs again. The write that starts the resume drops them, before any step runs.
- **An edit around the approval counts too.** One to the inputs, guard or items of a group around it drops them. So does
  an edit to a skipped step behind it. That step may now run.
- **A failed step that a held approval went on from is kept with it.** Name that step with `--from` to run it again.
- **A stored ruling with the same resume key settles the approval,** which does not ask. With another key, or with no
  ruling, the approval asks again and its new request replaces the old one.
- **A ruling that already settled its approval is never used twice.** If that approval runs again, it asks again.
- **While the resume runs, a request it has not reached is not open.** If the resume ends first, the request opens
  again. A stored ruling is still stored.

A request also counts as closed when a step that its approval reads settled after the request was asked. The order of
the events decides that, not the clock.

Refs: CORE-20, ADR 0021, ADR 0028.

## 8. Configuration

Params and config resolve by one ladder, highest precedence first:

1. The use site, for a subcomposition, or the CLI flag, for a root composition.
2. Each `-c <key>=<value>`, last first.
3. Each `--preset`, last first.
4. The workspace file, `.maestro/config.yaml`.
5. The user file, `$XDG_CONFIG_HOME/maestro/config.yaml`.
6. The example set, for `compose` only.
7. The declared default.

A **recorded param** is one a performed concert was given as a flag. On a resume or encore it goes on top of the `-c`.
The command's own `-c` can set it, by its key, a key inside it or a mapping that holds it. The param then goes beneath
that `-c`, leaving the recorded params for the config snapshot. So `!append`, `!delete` and `!replace` act on it, and
later commands keep the result. No `-c` reaches the params of a composition file.

A flag typed on an encore wins over its `-c`. A typed mapping replaces the param whole if the encore's own `-c` sets it.
It does so too after an earlier resume or encore moved the param beneath its `-c`. A `-c` of the perform does not count,
so its value merges with the flag.

A profile's fields are the other exception, resolved per field
([host-repo README: Lookup](../packages/host-repo/README.md#lookup)). A command on a performed concert composes its
[config snapshot](#config-snapshot) in place of the files.

### Layers, presets and `-c`

Files are YAML. Merge tags, presets, `-c` syntax, secrets and relative paths are in the
[CLI README](../packages/cli/README.md#config).

### Core keys

The core validates a closed schema for `concurrency`, `dataRoot`, `workspace`, `caps` and `limits`, each described in
`CoreConfig` and `ConcertLimits` in `packages/core/src/config/index.ts`; the CLI adds `packs` ([Packs](#11-packs)). Only
the CLI's defaults set `dataRoot`, to the [data root](#data-root): a config file, preset or `-c` that sets it is
refused. The host's namespaces (`target`, `profiles`, `seats`, `sandbox`) are in the
[host-repo README](../packages/host-repo/README.md#configuration).

### Who owns what

The core parses and layers config, validates the core keys and hands each other top-level namespace to the
**registrant** that owns it, a host or a pack, for validation at compose time. The schema that checks a key is always
the one of the code that runs.

- **Core.** The core keys, and **CLI.** `packs`.
- **Machine.** `retention`, in the user file only. It governs the data root and not a concert, so no concert records it
  and each command reads it as it is now ([ADR 0030](adr/0030-a-retention-rule-belongs-to-the-user.md)).
- **Host.** `target`, `profiles` and its other namespaces.
- **Composition.** One param declaration in code covers CLI inputs and tunables, with defaults. A repair-loop
  subcomposition owns its maximum iteration count.
- **Pack.** Its id, holding its compositions' params, and no other namespace. A composition's params sit under the pack
  that declares it, under any root, while a seat is addressed by its root's pack (`seats.<pack>/<composition>/<seat>`).

A key that no installed registrant claims is a compose error with a did-you-mean hint, as is a `-c` key under a
composition the concert does not use (`CFG.unreached`). A key a file or preset gives to an installed but unused
registrant or composition is ignored, its value still checked against the param's schema (D-24).

A key for a param that a `use` sets does nothing there, as the use site wins. Compose warns of it from a `-c`
(`CFG.fixed`), and goes on; from a file or preset it is ignored, as another composition may need it. The warning names
the key and each composition whose `use` sets the param. A param that a build empties by another of its params, as
`gated` empties the `checks` of `tiered_review`, gives no warning by itself.

Refs: CFG-01, CFG-02, CFG-04, CFG-05, CFG-06, D-17, D-19, D-24, HOST-12.

## 9. Workers and code nodes

A **code node** is the author's function, with typed inputs and typed outputs. It runs at perform, in a **worker** of
its declared runtime. The only worker today is an in-process TypeScript one. The **worker protocol** is specified so
other runtimes and out-of-process workers can follow:

- **Handshake.** Runtime name and version, supported IR version.
- **Invoke.** Node id, expansion path, input values and their port schemas, artifact references and context. The reply
  carries outputs and an outcome (`ok`, or `rejected` with a reason and optional outputs), or an error.
- **Cancel and timeout.** A worker must stop work and reply promptly. A code function gets `ctx.signal`, aborted on
  cancel or timeout; a process it spawned without the signal outlives the node.
- **Logs.** A worker can emit log lines tagged with the node instance, stored in the record (`ctx.log(line)`).
- **Freeze.** The worker freezes `ctx.env` before it calls the code, and leaves the rest of the context unfrozen.
- **Isolation.** A worker is operator-trusted and not sandboxed by the core.

The in-process worker cannot stop a running function: a cancelled or timed-out invocation settles at once and its
function is abandoned. A synchronous function that never returns blocks the process, so long work belongs in a host.

Refs: CORE-14, NFR-05, ADR 0009.

## 10. Record and events

The **record store** is local and embedded: SQLite in WAL mode through `bun:sqlite`. Concerts may run concurrently with
no coordination beyond lane isolation. It holds concerts (the IR, the performing process, config snapshot, params,
`limits` and host facts), node instances (outcomes, reasons, metrics, artifact references) and events. It also holds the
latest approval request of each approval instance, with its ruling, and the request of each encore. The tables are in
`packages/core/src/perform/record.ts`.

- **Stale rows.** A resume marks **stale** each instance row it does not keep. The ones it keeps are not marked, and one
  it replaces stops being stale. The metrics of a replaced attempt still count towards the concert's.
- **Dead process.** A concert whose process is gone while still `running` settles `failed`, by whichever reader finds
  it, so `wait` ends and resume can continue. The record names the process by its boot, pid namespace, pid and start
  time. So a reused pid, a restart of the machine or a zombie counts as gone.
- **Process out of sight.** A concert whose process is in another pid namespace reads as `running`, and so does one that
  the reader cannot check. Without a recorded identity, the pid alone decides. A pid that another program reused then
  keeps the concert `running` until a `kill`.
- **Kill.** `kill` signals only a process that it confirms, or without an identity any maestro that has the pid. Else it
  settles the concert, and warns when the process may still run.
- **Attempts.** A write lands only while its attempt has the running concert. An attempt that lost it stops at its next
  write, and leaves its lanes and saved work alone. It may still record the disk use of the concert it encores.
- **Pruning.** A process that prunes a settled concert first claims it, by writing its own pid in the row's `pruner`.
  While that process lives, a resume, another prune and an encore that builds on the concert are refused. The files go
  with no lock on the record held, and the record goes last. A dead process's claim counts for nothing, unless another
  program reused its pid.
- **Sweep.** After its last deletion, a prune asks each host to free what no concert needs. The repo host removes
  [unused repository folders](../packages/host-repo/README.md#the-store-of-a-repository). A retention rule does so under
  its lock and before its report, which holds the warnings.
- **Retention.** A [retention rule](../packages/cli/README.md#retention-rule) deletes concerts by the same steps, one at
  a time. Its claim also checks, in the same write, that nothing protects the concert, no encore builds on it and its
  tour became no newer. The process that applies a rule holds a file lock in the data root, which the kernel frees when
  the process dies.
- **Mark to keep.** `keep` in a concert's row holds the operator's mark:
  [CLI README: Marks to keep](../packages/cli/README.md#marks-to-keep).
- **Metrics** are named additive numbers per node instance. The engine sums each name per concert and attaches no
  meaning to a name, except the token total `limits.tokens` bounds.
- **Token total.** `tokensOf` in `@maestro/ir` weighs each token metric by its price relative to fresh input (the
  weights are `TOKEN_WEIGHTS`), sums them and rounds to the nearest whole token, one set of weights for every model. The
  agent and concert caps, the `--json` `tokens` field and the `tok` and `tokens` columns all read this total. A
  concert's and a group's total weighs the summed metrics, so it rounds once.
- **Events** are append-only, keyed by node id and expansion path. They are the single source for `watch` and renderers.
  A `settled` event is stored without its enrichment, which a reader takes from the instance row. The event of an
  attempt a resume replaced has none, unless it was recorded before schema version 12.
- **A running instance** has no metrics in its row until it settles. `ls <concert>` takes its spend and activity from
  the events of its current attempt.
- **Scratch.** An instance's scratch directory is removed when it settles, except a failed code node's, which is kept
  and logged. What lasts is in artifacts, lanes and events.
- **Rulings.** One write rules on a request, and the first ruling wins. It refuses a request that was ruled, or was
  replaced under another resume key. It also refuses one that no longer holds. A request can hold
  [with no process](#holds-with-no-process). The write adds a `ruled` event with the request as shown and the ruling.
  The event stays when a resume drops the request.
- **Artifacts** are files under the concert's area, referenced by content hash and provenance (the node instance that
  produced them). Large values are artifacts, not inline.

### Working, held and stopped time

The record splits a concert's elapsed time, from its first start to its latest settlement or to now, into three parts
with no remainder. A **gap** is a part of that time in which no process performs the concert.

- **Held time** is [held time](#approval-hold) while a process performs the concert. In a gap it is the time in which an
  approval request is open without a ruling.
- **Stopped time** is the rest of a gap. It starts at the last ruling, or with the gap when no such request is open.
- **Working time** is all other time, with the short time between two steps.

A gap starts where an attempt ended and lasts until the resume. After a lost process it starts at the last event which
that process recorded, or at the start of an attempt that recorded none. It then ends at the settlement that a later
reader writes, or goes on to the resume.

- **Resume.** A resume replaces what the split is read from. So it first saves the held and stopped time up to then,
  with its own time and the last event before it.
- **Unknown split.** A concert resumed before schema version 14 saved no split. Where its record shows that resume, only
  its elapsed time is known, and a later resume does not change that.
- **Cost.** A listing reads only the events that change an instance's state, through the index `events_by_change`. It
  decodes the graph only of a concert with an approval request.

### Config snapshot

`perform` records a concert's **config snapshot**, which later commands on it compose in place of the config files
([ADR 0019](adr/0019-a-concert-records-its-config.md)).

- **What it holds.** The text of each config layer `perform` parsed, lowest first: a config file's or preset's YAML, or
  a `-c`'s, without the user file's `retention`. Beside each text is how it was read: its layer, file or flag, path
  keys, and the directory its relative paths resolve against. A later command parses each text again, so it resolves the
  files `perform` resolved. The snapshot also holds the workspace directory, whose `.maestro/` profiles are read. A
  `retention` in a snapshot is ignored, unless it set the params of a pack of that name. A resume or encore of that
  concert is refused.
- **How it composes.** The code defaults of the running maestro, with the data root of `$XDG_DATA_HOME` and the recorded
  workspace name, then the snapshot. A resume or encore adds its own `-c`, relative to the recorded workspace root. A
  resume records it in the snapshot, with each recorded param that `-c` moved [beneath it](#8-configuration).
- **Who reads it.** The [CLI README](../packages/cli/README.md) lists the commands and what each does when the snapshot
  is missing, unreadable or no longer composes.

### Data root

`$XDG_DATA_HOME/maestro` (default `~/.local/share/maestro`). Set `$XDG_DATA_HOME` to move it; no config key does.

| Path                   | Holds                                                                    |
| ---------------------- | ------------------------------------------------------------------------ |
| `record.db`            | The record of concerts, node instances and events.                       |
| `concerts/<id>/`       | One concert's artifacts, at `artifacts/<path>`, and scratch directories. |
| `hosts/<host name>/`   | A host's store, which the host creates on first write.                   |
| `retention.lock`       | The lock of the process that applies a retention rule.                   |
| `retention-report.txt` | What a retention rule last deleted or warned of.                         |

Refs: CORE-19, D-23, D-26, NFR-07.

## 11. Packs

A pack is a directory, or a release tarball whose top directory is the pack id, holding a manifest and one pre-bundled
entry file that includes its own SDK copy. A pack contributes compositions (named `<id>.<name>`), prompts, schemas, code
nodes and params, and everything domain-specific lives here. Hard-coded environment facts (a repository path, a change
number, a commit SHA) are inputs or round-folder data, never constants in a pack.

**Manifest.** `maestro-pack.json`:

| Field     | Holds                                                                                           |
| --------- | ----------------------------------------------------------------------------------------------- |
| `id`      | Lower case, a letter first, then letters, digits, `_` or `-`. Also the pack's config namespace. |
| `version` | The pack's version.                                                                             |
| `entry`   | The bundle file inside the pack directory.                                                      |
| `sdk`     | A semver range. A maestro whose SDK is outside it refuses the pack and says to rebuild.[^sdk]   |

[^sdk]:
    A prerelease SDK is admitted when the range admits its release, so `^0.4.0` admits `0.4.0-rc.2`. A range that names
    a prerelease of that same release, such as `>=0.4.0-rc.2`, compares the exact version.

The entry imports nothing but builtins and `@maestro/sdk`, and maestro refuses one that does. Nothing is resolved
through `node_modules`. Compose consumes only IR JSON, so a second SDK copy is harmless.

**Discovery.** Every directory under `$XDG_DATA_HOME/maestro/packs/` is installed with no config, and the `packs` config
key lists others by path.

**Trust.** A pack is operator-trusted code: its code nodes run in maestro's process with the user's permissions, outside
the sandbox that confines agents and checks.

Refs: D-30, ADR 0002.
