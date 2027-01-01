# Rulings

The decision register: what the owner settled and why. A decision that weighed alternatives is an ADR in [`adr/`](adr/),
indexed [below](#adr-index).

D-01, D-02, D-10, D-11, D-14, D-28 and D-32 are retired. Numbers are never reused.

## Decisions

A decision sets direction. A ruling settles a question the requirements left open.

- **D-03** TypeScript on Bun, distributable and tied to no workspace, machine or checkout. Why: code nodes in the
  authoring language tip the balance, and a Rust core would still need a TypeScript runtime for them.
- **D-04** Compositions are code in a lean SDK that builds a graph, never YAML; YAML is for configuration only. Why: the
  leanest API that can express the DAG lets the whole graph be checked before spend, while code handles the plumbing.
- **D-05** Code nodes are a first-class node type and node I/O is typed. A code node names an exported function
  ([ADR 0008](adr/0008-code-nodes-name-exported-functions.md)), and a port schema names its artifact and host types
  ([ADR 0007](adr/0007-port-schemas-name-their-types.md)). Why: hand-rolled data plumbing was the largest source of code
  in a workflow.
- **D-06** The core is domain-free ([CORE-12](requirements.md#core-graph-and-engine-core)). Its tests run real graphs
  with only code nodes and a fake host node kind. Why: it stays extendable to other domains.
- **D-07** Core config is decoupled from composition config: a composition declares its own typed config, and the core
  passes values through to the owner's validation at compose time ([CFG-02](requirements.md#configuration-cfg)). Why:
  the core should not need to know any composition's settings.
- **D-08** Fan-in is first-class in the IR ([CORE-03](requirements.md#core-graph-and-engine-core)). Why: a renderer can
  draw a composition's graph before it is performed.
- **D-09** The IR is language-neutral and versioned, as a flat graph with explicit group ports
  ([ADR 0004](adr/0004-ir-flat-graph-and-version-policy.md)). It names each port schema once
  ([ADR 0020](adr/0020-port-schemas-are-named-once-in-the-ir.md)). Why: future authoring languages can feed the same
  core.
- **D-12** The lifecycle has two stages, **compose** (ending in **pre-flight**, the full validation) and **perform**
  (which starts a **concert**), replacing "launch" and "execution". Compose runs no author code
  ([ADR 0009](adr/0009-compose-runs-no-author-code.md)). Why: a hard boundary at which spend begins.
- **D-13** The CLI verbs are `compose` and `perform` (`maestro --help`). Why: the names mirror the lifecycle stages, and
  validation stays usable on its own.
- **D-15** A run is a **concert**; "performance" keeps its plain meaning, execution speed. Why: engineers read it that
  way, and it completes the theme.
- **D-16** Composition params and composed config are plain values during build, so build code may loop, branch and
  compute bounds on them. Node outputs and file contents are Refs. A subcomposition takes plain params and Ref ports. A
  plain value may feed a port, and a Ref never feeds a param. Why: the graph stays a deterministic function of params
  and composed config, and everything else stays checkable before spend.
- **D-17** A composition declares one set of typed params for CLI inputs and tunables alike; the precedence is
  [CFG-04](requirements.md#configuration-cfg) and [architecture 8](architecture.md#8-configuration). Why: one
  declaration instead of separate inputs and config, which keeps D-07.
- **D-18** `parMap` and `parFind` item keys: [SDK-13](requirements.md#sdk-sdk). Why: readable, stable ids in events,
  `ls` and lane refs.
- **D-19** Every composition without ports declares at least one example input set, and one with ports declares none
  ([SDK-01](requirements.md#sdk-sdk)). `compose` fills the params no YAML layer or flag gives from the first example,
  and an optional param only when they give none of the root's optional params. A file param's path in an example
  resolves against the composition file's directory for a bare file, and the pack's directory for a pack's composition,
  not the cwd. See [Writing a composition](sdk-spec.md#writing-a-composition). `perform` never uses examples. Why:
  `compose` can validate a bare composition file.
- **D-20** Harness adapters are sandboxed subprocesses, not in-process SDKs:
  [ADR 0001](adr/0001-sandboxed-subprocess-adapters.md).
- **D-21** The coding-agent host vocabulary is final: agent node, profile, seat, lane (`fresh`, `fork`, `extend`,
  `read`), target, changeset node, apply node, commits node, harness, check node, sandbox. A seat names a profile, and a
  profile is a directory ([ADR 0013](adr/0013-a-seat-names-a-profile-and-a-profile-is-a-directory.md)).
- **D-22** A check node is its own host node kind. Why: it runs untrusted target commands and needs the sandbox, lane
  staging, process-tree kill and logs, which trusted in-process code nodes provide none of.
- **D-23** The engine stores named additive numbers (metrics) per node instance and sums each name per concert
  ([CORE-19](requirements.md#core-graph-and-engine-core)). The token total weighs each token kind by one fixed weight
  for every model ([architecture: Record and events](architecture.md#10-record-and-events)). The weights are not a
  provider price table, and maestro keeps no cost in dollars. Bounds:
  [CORE-05](requirements.md#core-graph-and-engine-core) and the profile's `limits` set agent limits, a concert's
  `limits` set time and tokens, and compose bounds count node instances, approvals and named counts a host reports, such
  as agent runs, with caps in the [compose README](../packages/core/src/compose/README.md). Why: cost is host policy
  that v1 does not need, and weighted tokens are enough.
- **D-24** An unclaimed config key fails compose when no installed registrant claims it, and so does a `-c` key under an
  installed pack's composition the concert does not use; the same key from a file or preset is ignored
  ([CFG-05](requirements.md#configuration-cfg)). Why: typos are caught, and a shared workspace config does not break
  compositions that use only some of its keys.
- **D-25** Maestro targets Linux x64 only, with the sandbox backend behind an interface; arm64 and macOS come later. The
  baseline is [ADR 0003](adr/0003-modern-linux-baseline.md).
- **D-26** Several concerts may run in one workspace with no coordination beyond lane isolation. The record store is one
  SQLite file in WAL mode and the concurrency cap is per concert. Why: it keeps the first version simple.
- **D-27** Cross-concert lanes are forked, read or made into a changeset only, never extended
  ([HOST-13](requirements.md#coding-agent-host-host)). Why: earlier concerts stay immutable and extend-at-most-once
  never needs cross-concert tracking; an encore continues sessions, and starts from a copy of the earlier result.
- **D-29** CLI details that `--help` does not show: `compose --out <file>` saves the IR; `compose` prints diagnostics
  and a one-line plan summary by default, with `--graph` and `--plan` for more; `perform` tells a composition from an IR
  file by extension, and resume is `resume <concert id>`.
- **D-31** Distribution is public and registry-free: package names are workspace names (`@maestro/*`), the license is
  MIT and the binary is `maestro`. Why: users install from GitHub releases and outside contributors send PRs there, and
  a release needs no registry.
- **D-33** A secret param type is out of v1, and secrets are never params; a design where the host resolves secret
  handles at perform time is deferred. Why: YAGNI.
- **D-36** A review's depth comes from the size of the change and risk only sets a floor; each tier's behaviour and
  standards lenses rule on their halves of a checklist whose sections the changed paths pick, and a consolidator rules
  at every tier above `tiny` with no skeptic stage. A tiny change gets one lens on the whole checklist and its findings
  stand as held. Why: size is measured while risk is a judgement, so risk may raise a review's depth and never lower it.
  Two lenses on half a checklist each caught defects the one lens passed on the bench. Only behaviour lenses count
  toward delivered, since a review with no correctness ruling proves nothing. Whether one lens serves a small change as
  well as two is unmeasured ([classics README](../packs/classics/README.md)).
- **D-50** The classics pack's patch reader, `mailDiff`, alone decides where a patch mail's diff starts and ends, and
  the factory reads through it. Why: two rules for git's signature drifted apart, and one took a real trailing deletion
  for a signature.

- **D-51** The graph is a static skeleton plus bounded regions (CORE-05). Why: compose needs bounds, so a region shaped
  at perform time declares a maximum. Rejected: fully dynamic graphs built at perform time.
- **D-52** Lanes are versioned handles that a host hook checks (HOST-02, HOST-11). Why: a symbolic graph has no program
  order, so versions put the order in the data. Rejected: program order implying correctness.
- **D-53** Resume goes on from where the concert stopped, or from a step the operator names (CORE-09). Why: it does what
  its name says, and finished work is not paid for twice. Rejected: reuse by a content hash of each instance. A rebuilt
  lane keeps its name, and a red check of a finished round ran again. Also rejected: a result cache across concerts,
  which would hit only code nodes upstream of every agent node, since agent nodes are never reused across concerts.
- **D-54** An outcome has four states, with tolerance per edge (CORE-04,
  [ADR 0006](adr/0006-outcomes-aggregate-by-one-rule.md)). Why: a gate's rejection differs from an infrastructure
  failure, and a red check is useful input to a repair. Rejected: pass and fail only.

## Rulings

### Resume

- **R-01 Resume runs under the recorded config, then its own `-c`.** `resume` composes the code defaults, the concert's
  config snapshot and its own `-c`, which the concert then records. It builds the composition as it is now, and re-runs
  pre-flight under the running maestro. No config file changes what a resumed concert runs under
  ([ADR 0019](adr/0019-a-concert-records-its-config.md)). A machine setting is not part of a concert's config: it is
  never recorded, and each command reads it as it is now ([ADR 0030](adr/0030-a-retention-rule-belongs-to-the-user.md)).
  A changed profile or an edited step reruns no kept instance whose result still fits; `--from` does. Why: an operator
  edits the composition to fix what stopped the concert, and the snapshot keeps the config it was performed with.

### Profiles

- **R-02 The command line has the last word on a profile.** Why: the person running the concert answers for the spend.
  The ladder is in [architecture 8](architecture.md#8-configuration).

### IR files

- **R-04 Hand-written IR proves IR-01 through the golden fixtures.** It runs when it is correct. No effort goes to edge
  cases only hand-written IR can express. The loader still refuses an IR-file module that imports anything but builtins
  and `@maestro/sdk`, since the same check guards pack entries.

### CLI

- **R-05 `config` prints values as they are, secrets included.** It writes to the operator's own stdout, not to a log.
  The record does keep config values, in each concert's snapshot, so secrets belong in `.env`. Masking waits for secret
  handling (D-33).
- **R-06 Each command reads and writes one record store**, the one under `$XDG_DATA_HOME/maestro`. `--all` on `ls` and
  `prune` stays within it: listing other stores needs workspace discovery, which maestro does not do. A host-specific
  `ls` column, such as a target, would come through the host's hooks, never from `cli`.
- **R-07 A pack listed under `packs:` wins over an installed pack of the same id**, on every command that loads packs.
  Why: the operator named it on purpose, and an installed copy of an older release must not shadow a pack under
  development. Two installed packs of one id are still refused.
- **R-09 A command that only reads shows what it can; one that spends or writes refuses on any gap.** A reading view,
  such as `compose --graph`, `config` or `agent show`, shows a gap in place (an `unset` row, a `-`) or reports it on
  stderr. `config` shows only an unset required param, and `agent` the gaps of its profile; both exit 0. `compose`
  previews the pre-flight `perform` runs, so it prints its view, then the gaps on stderr, and exits non-zero on an
  error-severity gap. `perform`, `resume`, `encore` and `changeset apply` keep refusing before they start. Why: a view
  is how the operator finds a gap, so refusing it hides the very thing they came to see.
- **R-10 `cli` speaks a host's words only where it wires the built-in hosts and in their commands.** Its `hosts` module
  wires them, and `agent` and `changeset` are the repo host's commands. What a host's view holds, such as a profile's
  sections, is the host package's to say, and `cli` renders it as `HostText` is rendered. The rest of `cli` is
  domain-free, except its own tests and fixtures, which drive a host
  ([CORE-12](requirements.md#core-graph-and-engine-core)). Why: there is one host, and a `Host` hook for commands would
  add a core contract no second host uses yet.

### Agents

- **R-08 An agent gets a named tool list, never a harness's defaults.** claude runs with `Bash`, `Read`, `Write`, `Edit`
  and pi with `read`, `bash`, `edit`, `write`; no profile adds tools until one needs them. Why: a harness's defaults
  change between releases, and claude 2.1.318's include tools that spawn subagents, schedule work past the concert or
  reach other sessions.

## ADR index

Decisions that weighed alternatives, each with its D-nn where it has one.

- [ADR 0001](adr/0001-sandboxed-subprocess-adapters.md): harness adapters are sandboxed subprocesses (D-20).
- [ADR 0002](adr/0002-pack-bundles.md): a pack is a pre-bundled directory (D-30).
- [ADR 0003](adr/0003-modern-linux-baseline.md): the modern Linux baseline (D-34).
- [ADR 0004](adr/0004-ir-flat-graph-and-version-policy.md): the IR is a flat graph under a version policy (D-09).
- [ADR 0005](adr/0005-lanes-live-in-a-maestro-owned-store.md): lanes live in a maestro-owned store (D-38).
- [ADR 0006](adr/0006-outcomes-aggregate-by-one-rule.md): outcomes aggregate by one rule (D-39).
- [ADR 0007](adr/0007-port-schemas-name-their-types.md): port schemas name their types (D-05).
- [ADR 0008](adr/0008-code-nodes-name-exported-functions.md): code nodes name exported functions (D-05).
- [ADR 0009](adr/0009-compose-runs-no-author-code.md): compose runs no author code (D-12).
- [ADR 0010](adr/0010-host-shape.md): the host shape (D-40).
- [ADR 0011](adr/0011-artifacts-versus-binds.md): artifacts versus binds (D-41).
- [ADR 0012](adr/0012-blocked-agents-fail-and-only-verdict-agents-reject.md): a blocked agent fails, a verdict agent
  rejects (D-42).
- [ADR 0013](adr/0013-a-seat-names-a-profile-and-a-profile-is-a-directory.md): a seat names a profile, a profile is a
  directory (D-21).
- [ADR 0014](adr/0014-the-context-window-is-kept-in-the-host-store.md): the host store keeps each model's context window
  (D-43).
- [ADR 0015](adr/0015-concert-fork.md): starting a concert from an earlier one's results, proposed (D-35).
- [ADR 0016](adr/0016-a-check-enters-as-a-tool-and-a-seat-earns-its-place.md): a check enters as a tool, a seat earns
  its place (D-44).
- [ADR 0017](adr/0017-structured-data-travels-in-typed-envelope-fields.md): structured data travels in typed envelope
  fields (D-45).
- [ADR 0018](adr/0018-the-graph-gives-guidance-and-the-agent-never-picks-it.md): the graph gives guidance, the agent
  never picks it (D-46).
- [ADR 0019](adr/0019-a-concert-records-its-config.md): a concert records its config (R-01).
- [ADR 0020](adr/0020-port-schemas-are-named-once-in-the-ir.md): port schemas are named once in the IR (D-09).
- [ADR 0021](adr/0021-a-concert-holds-at-an-approval-node.md): a concert holds at an approval node (D-47).
- [ADR 0022](adr/0022-a-code-node-may-write-outside-the-concert.md): a code node may write outside the concert (D-48).
- [ADR 0023](adr/0023-a-skip-names-its-cause.md): a skip names its cause (D-49).
- [ADR 0024](adr/0024-a-review-measures-no-coverage-per-part-of-a-change.md): a review measures no coverage per part of
  a change (D-37).
- [ADR 0025](adr/0025-a-check-learns-its-share-of-the-machine.md): a check learns its share of the machine.
- [ADR 0026](adr/0026-resume-goes-on-and-encore-does-the-work-again.md): a resume goes on from the stopping point, and
  an encore does the work again (R-01).
- [ADR 0027](adr/0027-a-lane-s-git-directory-is-the-sandbox-s-to-write.md): a lane's git directory is the sandbox's to
  write.
- [ADR 0028](adr/0028-a-hold-outlives-its-process.md): a hold outlives its process, and a resume uses the stored ruling
  (D-47).
- [ADR 0029](adr/0029-what-a-result-rests-on-is-computed-from-the-graph.md): what a result rests on is computed from the
  graph.
- [ADR 0030](adr/0030-a-retention-rule-belongs-to-the-user.md): a retention rule belongs to the user (R-01).
