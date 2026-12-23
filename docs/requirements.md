# maestro: system requirements

For anyone checking what maestro must do and why. Code and docs cite requirements by id. An id keeps one line here; the
home doc named in [the docs map](README.md) states the behaviour. Companion docs: `GLOSSARY.md`, `architecture.md`,
`sdk-spec.md`. The owner's decisions are in [rulings.md](rulings.md) as D-nn.

## Goals and non-goals

maestro validates a whole composition and bounds its size before any model spend, keeps the core free of domain words,
and is agent-operable: machine-readable output, stable exit codes, actionable diagnostics.

Non-goals:

- YAML compositions or an expression language. Code nodes cover what an expression language would.
- Spreading one concert across machines. One machine per concert.
- A hosted service or a web UI. The renderer contract is in scope. A GUI is not.
- Node.js compatibility. Bun is the baseline (D-03).
- Cost accounting and price tables (D-23). Token counts are recorded, and their total is weighted by fixed per-kind
  token weights.
- A secret param type (D-33).
- Extending a lane across concerts (D-27). Forking and reading are supported.
- macOS and arm64 (D-25).
- Publishing to a public package registry (D-31).
- SDKs in languages other than TypeScript. The IR allows them (D-09), and none is built.

## Functional requirements

Priority: **Must** required; **Should** wanted, may slip; **May** optional.

### Core: graph and engine (CORE)

- **CORE-02 (Must).** Ports are typed with schemas that serialize to JSON Schema. Compose type-checks every edge.
- **CORE-03 (Must).** The IR distinguishes edge kinds `data`, `collect` and `control`. Fan-in is an explicit `collect`
  edge or a reducer node, never inferred (D-08).
- **CORE-04 (Must).** Outcomes are `ok`, `rejected`, `failed`, `skipped`; settling and the concert result are in
  [architecture](architecture.md#7-execution-model).
- **CORE-05 (Must).** Every group declares its cardinality, `exact` or `up to N`, so compose can bound node instances.
- **CORE-06 (Must).** Building is symbolic, deterministic and side-effect free. The same inputs and config yield
  byte-identical IR.
- **CORE-07 (Must).** Compose builds, emits the IR, then runs pre-flight. It writes nothing outside a scratch area and
  spends nothing ([pre-flight steps](../packages/core/src/compose/README.md)).
- **CORE-09 (Must).** A failed or killed concert resumes from where it stopped, or from a step the operator names. A
  node instance runs if it has no result to keep, or if one it reads from runs. Every other instance keeps its result.
- **CORE-10 (Must).** Every node-instance state transition emits a durable event with node id and expansion path. A host
  may emit progress events for an instance it is executing under the same keys.
- **CORE-12 (Must).** Core has no domain words (D-06). A lint and the core's own suite enforce it.
  - The suite runs real graphs with only code nodes plus a fake host kind.
  - The lint rejects the words lane, seat, leg, run, review, build and quality in the core packages (`ir`, `core`,
    `sdk`, `testkit` and `render-text`).
  - `build` is allowed in `sdk`, which drives the build phase, and in `testkit`, which tests it.
  - `cli` is held to it too, allowing `run` and `build`; its host modules `hosts`, `agent` and `changeset`, and its own
    tests and fixtures, which drive a host, are exempt ([R-10](rulings.md#cli)).
- **CORE-13 (Must).** A host interface lets a host register node kinds, types, a `validate(graph, setup)` hook, a
  `bounds(node)` hook and an environment, per [Host interface](architecture.md#6-host-interface).
- **CORE-14 (Must).** The worker protocol is defined for code nodes. The TypeScript runtime provides an in-process
  worker. Out-of-process workers are specified and not required.
- **CORE-15 (Must).** Artifacts are first-class: typed file, directory and text, with provenance and optional values.
- **CORE-16 (Must).** The IR carries a version and an explicit compatibility policy. A consumer rejects an unknown major
  version with a clear error.
- **CORE-17 (Should).** Diagnostics carry stable codes, the node id, the source location in the composition, and a
  suggested next step.
- **CORE-19 (Must).** A node instance carries named additive numbers (metrics). The engine sums each name per concert
  and attaches no meaning to a name (D-23), except the weighted token total `limits.tokens` bounds
  ([architecture: Record and events](architecture.md#10-record-and-events)).
- **CORE-20 (Must).** An `approval` node holds its concert until an operator rules `ok` or `rejected`
  ([ADR 0021](adr/0021-a-concert-holds-at-an-approval-node.md)). The first ruling wins, and it counts only for the
  resume key the request was made under. An approval may declare an answer type, one of several options or a text. An
  `ok` then carries an answer of that type to the nodes downstream. Compose bounds the approvals of a concert.

### Configuration (CFG)

- **CFG-01 (Must).** Core config is a small closed schema of engine concerns only: concurrency cap, caps by name, the
  data root (under the user's XDG data home, set by the CLI and by no config), the workspace's name and the concert's
  `limits`.
- **CFG-02 (Must).** Every other top-level config key belongs to a namespace owned by a registrant. The core checks YAML
  syntax, layers the files, and hands each namespace to its owner's schema at compose time (D-07).
- **CFG-03 (Must).** A composition declares typed params with defaults in code (D-17). A param value can end up in the
  IR as a literal, and a concert's record keeps its config values, so secrets belong in the environment or `.env`, never
  in params or config.
- **CFG-04 (Must).** A param's value resolves by the ladder in [Configuration](architecture.md#8-configuration). YAML
  keys live under the pack id and the composition id (D-17).
- **CFG-05 (Should).** An unclaimed config key fails compose with a did-you-mean hint; the unreached-key rule is D-24.
- **CFG-06 (Must).** The `config` command prints the composed config and validates it for a given composition.

### SDK (SDK)

- **SDK-01 (Must).** A TypeScript SDK declares compositions: name, doc, typed params with CLI hints and defaults, and,
  without ports, at least one example input set (D-19).
- **SDK-02 (Must).** Constructors exist for code, the iteration groups, the loops, assert, approval, subcomposition use,
  and for host node kinds contributed by host SDKs.
- **SDK-06 (Must).** What a composition needs (plan node kinds, instance counts, host counts) is derived by compose and
  host `validate`, never declared by hand. No SDK function and no IR field carries it.
- **SDK-07 (Should).** A standard library supplies reducers (`firstOk`, `okOnly`, `allSettled`) and a typed JSON file
  reader (`readJson`).
- **SDK-08 (Must).** A test kit provides a fake host, build and compose assertions, and concerts with stubbed nodes.
- **SDK-09 (Should).** The SDK can emit IR to a file without performing it.
- **SDK-11 (Must).** Build runs with ambient state frozen: no environment, clock or randomness (CORE-06, D-16).
- **SDK-12 (Should).** The loader builds twice and compares the IR to catch nondeterministic build code.
- **SDK-13 (Must).** `parMap` and `parFind` items are identified by key (D-18); the rules are in
  [architecture](architecture.md#7-execution-model).

### IR emitters (IR)

- **IR-01 (Must).** The IR schema is published and independent of the TypeScript SDK. A hand-written IR file is
  performed with no SDK. This proves language neutrality (AC-8).

### Coding-agent host (HOST)

- **HOST-02 (Must).** Lanes are versioned handles, taken as `fresh(base)`, `fork(handle)`, `extend(handle)` or
  `read(handle)`. A version may be extended at most once. A host `validate` hook enforces this
  ([Lanes](../packages/host-repo/README.md#lanes)).
- **HOST-03 (Must).** The repo host writes only its lanes. No host node kind writes the target's checkout, refs or
  commits, and results leave only as a changeset node's output. A code node is the author's code (ADR 0022).
- **HOST-04 (Must).** An agent runs sandboxed: writable only in its lane, its lane's git directory, its outbox, its
  session directory and the writable binds of the checks it may run; read-only binds declared by the node, config or
  those checks, and the artifacts it reads as attachments; secrets never written to logs, events or records.
- **HOST-11 (Must).** The host's compose-time hook enforces lane rules and bind validity.
- **HOST-12 (Should).** The host owns the `target`, `profiles`, `seats` and `sandbox` config namespaces.
- **HOST-13 (Must).** A lane ref param names a lane version left by an earlier concert,
  `<concert id>.<node instance id>` (D-27).
- **HOST-14 (Must).** An apply node applies one changeset to a lane, three-way by default or clean only; a conflict is
  rejected and leaves a version for an agent to resolve.
- **HOST-15 (Should).** An agent can run the target's named checks it names, through the `check` command in its sandbox.
- **HOST-16 (Must).** A target can name `prepare` and `sparse`, both applied to every working copy the host checks out
  from a commit.
- **HOST-17 (Should).** An agent's `writes` patterns limit the paths it may change. A change outside them fails the
  agent and seals no version ([Write scope](../packages/host-repo/README.md#write-scope)).
- **HOST-18 (Should).** A target can name a `seed`, the checkout's working copy or a patch file. The host cuts each
  fresh lane that names no base from it ([Seeds](../packages/host-repo/README.md#seeds)).

### CLI (CLI)

The executable is `maestro`. Commands, flags, aliases and exit codes are in `maestro --help`.

- **CLI-07 (Must).** Aliases are explicit, never inferred from prefixes, so a new verb never changes what an alias
  means. They are unique and stable across versions.
- **CLI-06 (Must).** An error names what the operator or agent should do next.

### Packs and distribution (PACK, DIST)

- **DIST-03 (Must).** The repository is a monorepo of separately versioned packages with an independently versioned IR.
- **DIST-04 (Must).** The engine, the hosts and the CLI use no network beyond harness and model traffic and explicit
  installs. A code node is the author's code (ADR 0022).

### Agent tool (AT)

An adapter loads its harness clean: only the built-in tools it names, no user skills, MCP servers, hooks, context files
or memory. Anything beyond that baseline is opt-in and owned by maestro.

- **AT-01 (Must).** The baseline is fixed in the adapter, not a profile field.
- **AT-03 (Must).** A profile has no tools or permissions field: maestro's sandbox is the one permission boundary. A
  field its harness cannot honour is a pre-flight error naming the profile, the field and the harness.

- **AT-07 (Must).** A profile's `context` block picks one reset strategy, `handoff` or the harness's `compact`, a
  trigger `at` and a total cap `max`, required for `handoff`. There is no chain between strategies. Without a block the
  harness compacts on its own terms.

## Non-functional requirements

- **NFR-01 Determinism.** Build and compose are deterministic. Execution order within a concert may vary inside the
  dependency partial order, and results must not depend on it.
- **NFR-03 Responsiveness.** Targets: compose of a 200-node graph under 1 s; cold start of `ls` under 150 ms.
- **NFR-02 No spend before validation.** A composition that fails compose starts no agent node.
- **NFR-05 Security.** Sandbox by default. Secrets are not logged. Packs run operator-trusted code, and this is
  documented.
- **NFR-07 Observability.** Every node instance is traceable from the CLI by id. The event stream is the single source
  for live views.
- **NFR-08 Portability.** Linux x64 is the only platform (D-25), per [ADR 0003](adr/0003-modern-linux-baseline.md).
- **NFR-09 Leanness.** Each new node kind, edge kind or SDK primitive needs a written justification. The default answer
  is a code node or a stdlib helper.

## Acceptance and risks

- **AC-7.** The package installs and runs on a modern Linux host, as `bunx` or as a single binary.
- **AC-8.** A hand-written IR file is performed without the SDK. Pinned by the CLI test "a golden IR file performs
  through the CLI".
- **RISK-2.** Compose strength is bounded by schemas. Code node bodies are opaque, so their typed ports are all compose
  can check.
