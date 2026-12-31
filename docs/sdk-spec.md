# maestro: SDK specification

For a composition author, and for whoever implements a host SDK: what you write, and what you can rely on. Terms and
requirement ids are in [requirements](requirements.md); system structure is in [architecture](architecture.md). Type
signatures are in TSDoc.

## Principles

The SDK is the only thing an author learns. It builds a graph (CORE-06) and nothing else.

1. **Lean.** A small set of constructors, each added with a written justification (NFR-09). The default answer to
   "should the SDK have X" is "that is a code node or a stdlib helper".
2. **Symbolic over results.** While building, a node's output is a Ref, never a value. Whatever can be known before any
   spend is checked before any spend.
3. **Author API alone at the root.** `@maestro/sdk` exports what an author writes. The engine's loader uses the
   `@maestro/sdk/loader` and `@maestro/sdk/stdlib` subpaths, and host SDKs wrap `hostNode` from `@maestro/sdk/host`. The
   packages are in [architecture: Layers and packages](architecture.md#3-layers-and-packages).

## Writing a composition

A **composition** has a name (a pack-scoped id), a doc string, an optional `pack` (the id of the pack that declares it,
which routes its config keys and claims nothing), **params** with defaults and CLI hints (D-17), at least one **example
input set** unless it declares ports, and a **build function** `(params, ports)`, or `(params)` without ports.

The build function runs once per compose, as the first step of the stage, and is a pure function of params and composed
config. An example set serves `compose` only: it gives the params that no YAML layer or flag gives, an optional param's
only when they give none of the root's optional params, and `perform` never uses it (D-19). A file param's path in an
example set resolves against the composition file's directory for a bare file, and the pack's directory for a pack's
composition, so a sample file ships beside it.

A **subcomposition** is a composition that also declares typed **ports**. Params are plain values known at build time;
ports are Ref-typed arguments fed by upstream node outputs (D-16), so a composition with ports runs only through `use`
and declares no examples.

### File rules

- One file, one exported composition, named `<stem>.<name>`. The stem is the pack id: lower case, starting with a
  letter, then letters, digits, `_` or `-`, and no installed pack's id.
- A bare file's own compositions get params from flags, their example set and defaults, never config; make it a pack to
  configure them.
- A file imports `@maestro/sdk`, `@maestro/host-repo-sdk`, `node:` builtins and relative files; the binary supplies the
  two SDKs. `@maestro/classics` needs Bun and a `bun install`, by
  [INSTALL: Authoring packs](../INSTALL.md#7-authoring-packs-needs-bun).
- A bundle is one file that holds all its source imports. Import a stylesheet, page or other text file with
  `type: "text"`, and a binary file with `type: "base64"` or `type: "bytes"`. A plain import of a font, stylesheet or
  page leaves a file outside the bundle, as `type: "file"` does. Compose, perform and the pack build refuse it. A file
  that code opens by path as a node runs is not checked, nor is a `type: "sqlite"` import.
- A prompt longer than a line is a Markdown file beside the composition, by
  [Prompts](../packages/host-repo/README.md#prompts).
- A composition with several prompt texts keeps one `TASKS` table near its top: each call's task file, then the
  fragments it rules by. A fragment joins as a whole paragraph, never spliced into a sentence. `fill(text, values)` from
  `@maestro/classics` replaces each `{name}` with a one-line value and throws on a `{name}` without a value or a value
  without a `{name}`. A branch on a flag stays TypeScript choosing which files to join.
- A code node's function is exported by the composition file itself or by a relative file it imports, or compose refuses
  it with `SCOPE.export`. The file's own export names it first. Else the IR names the relative file's export, such as
  `lib/util%2Ets.tally`, taking the first name in sorted order.

## Types

Every port, param and config value has a schema that serializes to JSON Schema (CORE-02); the vocabulary is in the SDK's
exports. Rules:

- An optional value is a record field left out of `required`. An artifact (`File`, `Dir`, `JsonFile(T)`, `Markdown`) has
  provenance and a content hash, and large payloads are always artifacts. An artifact param takes a description and no
  default. A root `File`, `Markdown` or `JsonFile` param takes a file path, and its build-time value is the
  `ArtifactRef` of a copy that perform stages into the concert's artifact area, so build code sees the reference, never
  the content, and the IR holds it as a literal. A `Dir` param is refused.
- `Outcome` and `Settled(T)` shapes are in [IR: Outcomes and Settled](../packages/ir/README.md#outcomes-and-settled).
- Core treats host types, such as a lane handle, as opaque, named and serializable. Artifacts and host types are named
  in schemas by `x-maestro-type` (ADR 0007).
- A dependent never reads a skipped node's outputs, since it is skipped too (CORE-04), so a guarded output needs no
  default. `ref.or(default)` gives one where a value must flow on.

Refs: ADR 0006.

## Nodes and their results

Every node constructor returns a Result handle: the ports `ok` and `reason`, one port per output under `out`, and any
ports its kind adds. Every node takes `label`, `when` and `tolerate`.

### Node constructors

`code`, `iter.parMap`, `iter.map`, `iter.find`, `iter.parFind`, `iter.fold`, `loop.while`, `loop.doWhile`, `assert`,
`approval` and `use`. Options and results are in the TSDoc of `packages/sdk/src/nodes.ts`; run-time behaviour is in
[architecture: Execution model](architecture.md#7-execution-model), and a group's IR fields are in
[IR: Groups](../packages/ir/README.md#groups). Beyond the TSDoc:

- **`iter.fold`.** A node's id takes the phase after the fold's, `fold/first/merge` or `fold/step/merge`, so a helper
  called in both needs no label.
- **State.** A loop or fold carries one node's outputs, so state of several values comes from one node, usually the
  step's last, that takes the others in and passes them out. A reviser loop's state is its scorer, with outputs `draft`
  and `good`: `loop.while((s) => not(s.out.good), ...)`. A state port named `ok`, `reason` or `index` (a fold's also
  `item`) is a build error.
- **Groups.** A list of unknown length comes from a code node (D-16).

Refs: CORE-05, D-18, SDK-13, ADR 0006, ADR 0009.

### Guards and tolerance

- **`when: Ref<Bool>`** on any node. A false guard makes the node `skipped`.
- **`tolerate: "rejected"`** on a consumer lets it run after a `rejected` upstream whose declared outputs it reads. On a
  `loop` or an `iter.fold` it carries a `rejected` state or accumulator, `init`'s or `first`'s included, into the next
  step; without it the group ends on that one. `failed` and `skipped` are never tolerable.

What a consumer does after each upstream outcome is in
[architecture: Execution model](architecture.md#7-execution-model).

### Approvals

An `approval` holds the concert until an operator rules on it. Each `{name}` in its prompt shows the value of that input
([architecture: Approval hold](architecture.md#approval-hold)). With `answer`, `ok` carries the operator's answer to
`out.answer`.

```ts
const pick = approval("{count} designs: which one?", {
  in: { count: drawn.out.count },
  answer: drawn.out.names, // or a written list, ["plain", "bold"], or Text()
});
// Runs after `ok <answer>` only.
const drawnPage = code(drawPage, { in: { design: pick.out.answer }, out: { page: Text() } });
// Runs after `reject <reason>` only.
const revisedPage = code(revisePage, {
  in: { why: pick.reason },
  when: not(pick.ok),
  out: { page: Text() },
});
return firstOk([drawnPage.out.page, revisedPage.out.page]);
```

- **After `ok`.** A node that reads `pick.out.answer` runs only after `ok`, and is skipped after a rejection.
- **After `reject`.** A node that reads only `pick.reason`, guarded by `when: not(pick.ok)`, runs only after a
  rejection. Without such a node, the rejection ends the concert `rejected`.
- **Answer types.** A written list types the answer as the union of its options. A `Ref` to a list of texts, or
  `Text()`, types it as a string. Any other type is `TYPE.answer`, `Enum` included. A `Ref` takes the input name
  `options`.
- **Options.** An option list holds at least one option and repeats none. An option is not blank, has no white space at
  either end and holds no control character. A written list that breaks this is `TYPE.answer`; a `Ref` to such a list
  settles the approval `failed`.
- **Prompts.** A `{name}` that is no input, or an input that is or holds an artifact, is `TYPE.prompt`. There is no
  escape, so pass text from outside, or a literal `{word}`, through `in`. Braces around anything but a port name, as in
  `{3}`, are plain text.

### Result of a composition

A build function returns a Result handle or a Ref to a node's port; a subcomposition's may return an object of named
outputs for `use`, and a root build that returns no node is `TYPE.result`. The concert result and its exit-code category
follow from the returned node by the result rule (CORE-04), in
[architecture: Execution model](architecture.md#7-execution-model).

## Refs and mapping between nodes

A **Ref** is a symbolic handle to a typed value that will exist at perform time.

- **No branching.** A Ref where a plain value is required (`if (ref)`, string concatenation, indexing by a Ref) throws a
  build diagnostic that names the lifting alternative. This keeps the graph decidable (D-04).
- **Lifting combinators** build a new Ref from a Ref, each as a visible node: `ref.get(path)` (a dotted path of up to 8
  fields), `when(cond, value)`, `ref.or(default)`, `lookup(table, key)` and `not(ref)`. `or` gives the default when its
  node settled `rejected` or `skipped`, and fails when it failed, as `firstOk` does (ADR 0006). A lift's id names its
  source node and what it does, so it needs no label: `review.out.result.get("summary")` is `review_summary`, `x.or(d)`
  is `x_or`, `not(x.ok)` is `x_not`, and `readJson(planner.out.plan)` is `planner_plan_json`. Every lift also takes
  `label` for the rare clash.
- **Mapping between ports** is by typed assignment. A mismatch is a compose-time type error (CORE-02) naming both ports
  and schemas.
- **Known at build (D-16).** Params and composed config are plain values; node outputs and file contents are Refs. A
  plain value may feed a port, and a Ref never feeds a param. An input given `undefined` leaves its port unfed, so an
  optional input is written `key: value`.
- **File params.** A node input fed a file param keeps the type the param declares, also inside a list or an object. In
  a subcomposition, its own declaration counts, so a file passed to a `Json` param is plain JSON.
  - `when` passes a file param on as plain JSON. State its type with `when(cond, literal(notes, Markdown()))`.
  - A `lookup` table and written group items take plain values only. An approval shows a file from them as JSON.
  - A copy, such as `{ ...notes }`, loses the type. State it with `literal(value, type)`.
- **Build twice.** Build runs the author's code as compose's first step, on plain values: a build-time `if` changes the
  graph's shape, and ambient state (environment, clock, randomness) is frozen (SDK-11). The loader builds twice and
  compares the IR (SDK-12), byte-stable for identical params and composed config (CORE-06). Compose resolves the guards
  that depend only on known values, and perform settles the rest. A `when` guard on a Ref keeps both branches.

## Code nodes

A code node is the SDK's answer to "this needs real code". It runs only at perform, never at build or compose (ADR
0009). Its function is an exported `(inputs, ctx) => outputs`, sync or async, with inputs and outputs keyed by port name
(ADR 0008).

- **Typed in and out.** Schemas are checked against the function's type at compile time; a return that fails its schema
  makes the node `failed`. Every output is required: an `Optional` output fails to compile and is `TYPE.ports` at
  compose. Return a sentinel value where an output has none.
- **Timeout.** None unless the author sets `timeout`, in milliseconds or as a duration such as `90s`. A node that runs
  past it settles `failed`.
- **Trusted.** The node reads and writes what its function does. Files it hands on travel by artifact ports, and nothing
  checks other access (RISK-2).
- **Outside the concert.** A code node may write outside the concert and reach the network. The author answers for it.
  Such a node sits behind an approval and checks for its effect before it acts, so a resume leaves an existing effect as
  it is. The composition's `doc` says what it writes outside the concert (ADR 0022).
- **Context.** `ctx` offers the concert id, the clock, the instance's scratch directory, `log(line)` and `signal`, plus
  what hosts add (`env`, from the [host interface](architecture.md#6-host-interface); the type is in
  [IR: Code-function contract](../packages/ir/README.md#code-function-contract)). A file written in the scratch
  directory and returned at an artifact output becomes an artifact (ADR 0007). A node that settles `failed` keeps its
  scratch directory, and core logs its path.
- **Cancellation.** `signal` aborts on cancel or timeout. Pass it to `Bun.spawn({ signal })` or `fetch`: a process the
  function spawned without it outlives the node. The worker protocol is in
  [architecture: Workers and code nodes](architecture.md#9-workers-and-code-nodes).
- **Errors.** A thrown error settles the node `failed`. `reject(reason, outputs?)` settles it `rejected`, with its
  outputs when given, checked like an `ok` node's.
- **Runtime.** A worker reference names the runtime. The initial runtime is `ts`, in-process (CORE-14).

## Subcompositions

- **Scope.** Each use produces a named scope in the IR with the subcomposition's id. Renderers can collapse it, and
  diagnostics name it.
- **Reuse.** A pack that uses another's subcomposition imports its source, and its bundle includes it (ADR 0002, ADR
  0008).
- **Params.** A subcomposition owns its params. The use site sets them for that instance and wins over every other layer
  (D-17). The scope lists the names it sets, so compose can warn of a config key that they override.
- **Optional ports.** A port declared `Optional(type)` may be left out of a `use` feed, or fed `undefined`. Its entry in
  the body's ports is then `undefined` at build time, so the body skips what depends on it, and no node or edge is added
  for it. A missing required port, a required port fed `undefined` and an undeclared key are `TYPE.ports`.

## Params and the CLI

- A param declaration is the single source for a composition's CLI flags (SDK-01) and its tunables; a flag is the
  param's name in kebab-case.
- Params live in config under the id of the pack that declares the composition, whichever root uses it; an untagged
  composition's sit under its root's pack. A seat is addressed by the root's pack instead, as
  `seats.<pack>/<composition>/<seat>`.
- Host types may be param types, the host reading each value from its text. The coding-agent host adds the lane ref,
  written `<concert id>.<node instance id>` (D-27).
- A param declared `Optional(type)` is neither required nor defaulted: its build value is `undefined` when nothing gives
  it, and `rep` shows it as `optional`. A rule across params, such as two of which exactly one is given, is the build's,
  refusing with `CFG.param`.
- The CLI validates params before build. An absent required param, or a constraint violation, is a usage error (exit 2)
  with a next-step message (CLI-06) when the command line gave the value. A value a config file, a preset, the example
  set or a default gave is a config fault, which exits 1.

### Config

Params carry defaults declared in code (CFG-03), and composed config reaches the build function. Precedence, layers and
presets are in [architecture: Configuration](architecture.md#8-configuration). Compositions never read engine settings.

Refs: CFG-04, D-17.

## Standard library

Built only from the constructors above (NFR-09); each helper's TSDoc is in `stdlib.ts`. `firstOk` returns its Result
handle and, with no `ok` input, settles `failed` if any input failed, else `rejected`. `okOnly`, `allSettled`,
`readJson` and `not` are the others (SDK-07).

## Host SDK contract

A host SDK is a package that exports typed constructors and types for its host's node kinds. It must:

1. Produce the same Result handle shape as core constructors.
2. Declare each constructor's ports with schemas, including ports whose schema depends on the node's configuration.
3. Contribute host types, such as a lane handle, with serialization into the IR.
4. Provide builders for host-specific references (`fresh`, `fork`, `extend`) that return typed handles, never raw
   strings.
5. Register its compose-time `validate` and `bounds` hooks with the core through the
   [host interface](architecture.md#6-host-interface).
6. Contribute param types and their CLI resolution.
7. List each build error code it adds in `BuildCodes`, under a prefix of its own.

Its constructors wrap `hostNode(kind, opts)` from `@maestro/sdk/host`, which emits a node of a host kind.
`literal(value, type)` from `@maestro/sdk` makes a plain value an input of a declared type, so a param read from its
text can feed a host node's port of that type.

A host SDK lists its codes by declaration merging, each with its cause:

```ts
import { BuildError } from "@maestro/sdk";

declare module "@maestro/sdk" {
  interface BuildCodes {
    /** A region the ACME host does not serve. */
    "ACME.region": unknown;
  }
}

export function checkRegion(region: string) {
  if (region !== "eu")
    throw new BuildError({
      code: "ACME.region",
      message: `ACME does not serve region '${region}'`,
      hint: "Set the region to eu",
    });
}
```

The type check then accepts `ACME.region` and refuses a mistyped code such as `ACME.regoin`. The compiler cannot stop a
host from listing a code under a prefix of the SDK, such as `TYPE`. Each host must keep to its own prefix. A host's
codes are valid in every file type-checked together with it. Compose does not type-check, so it does not refuse an
unlisted code.

### Repo host SDK

`@maestro/host-repo-sdk` builds the [repo host's](../packages/host-repo/README.md) nodes. It imports only the SDK and
the IR, since packs bundle it; its `yaml` subpath also imports `yaml`. Its exports (`Lane`, `fresh`, `fork`, `read`,
`extend`, `seat`, `check`, `changeset`, `commits`, `apply`, `JsonOut`, `MarkdownOut`, `Session`, `yamlOf`) are
documented in TSDoc; lanes and their versions are in [Lanes](../packages/host-repo/README.md#lanes). Seat options are in
[Profiles and prompts](../packages/host-repo/README.md#profiles-and-prompts) and
[Agent node](../packages/host-repo/README.md#agent-node).

A plain value where a `seat` call needs a Ref is a build error: a relay value (`TYPE.relay`) or an attachment's artifact
(`TYPE.attachments`). The hint names the ways through: a code node that reads a file param, or `literal`. An undefined
relay entry is an omission.

A `seat` call's reserved names are build errors:

- A `reply` field named `report`, `blocked`, `outcome`, `ok`, `reason`, `lane`, `staged` or `session`, or an output's.
- An attachment or relay named `prompt`, `lane` or `session`; an attachment named `previous`; a relay named after an
  attachment; an output named `lane`, `report`, `staged` or `session`.

N lanes merge by folding `apply` over their changesets with `iter.fold`, a resolver agent extending on conflict (the
`fold` fixture below).

## Diagnostics catalogue

Stable code prefixes (CORE-17); each code is `<prefix>.<case>`. `BuildCode` is the list of build error codes, and
`BuildCodes` describes the cause of each. Every diagnostic carries node id, scope, source location, message and a
suggested next step. Severity is `error` or `warning`, and any error stops before any concert starts (NFR-02).

- `IR` schema violation, unknown version.
- `REF` a Ref used as a value or escaped its scope.
- `TYPE` edge schema mismatch, a build that returns no node, a bad `readJson`, a bad answer type or prompt placeholder
  of an approval.
- `BOUND` a group without a bound, a bound over a cap, a bad code node `timeout`.
- `CFG` unclaimed or unreached key, a key a `use` overrides (a warning), schema violation, missing key or examples,
  params refused together.
- `HOST` anything a host `validate` hook reports, such as a lane extended twice.
- `BUILD` an ambient read during build (SDK-11), two builds with different IR (SDK-12), or an error of the author's own
  code (`BUILD.threw`). That code covers a throw while the file or pack loads and one in the build function. For a bare
  file, the location is the innermost line of the file or of a relative import, where the stack holds one. The hint is
  the thrown message after its first line, if it has more.
- `ASSERT` an `assert` that fails at build.
- `SCOPE` duplicate ids or item keys, an unresolved subcomposition, a code node function not exported.

## Worked examples

The fixtures are type-checked and built by the suite:

- `packages/host-repo-sdk/src/fixtures/examples.ts`: `review` (lens, skeptic and consolidator), `buildThenRepair`
  (build, then repair while the check is red, bounded by a param) and `fold` (N lanes merged).
- `packages/sdk/src/fixtures/examples.ts`, over the fake host: `fixUntilGreen` (the same loop as a subcomposition),
  `escalate` (an `iter.find` over a `models` list that stops at the first `fixUntilGreen` to end green), `fanout` (an
  `iter.parMap` over it, reduced by `firstOk`) and `planPanel` (a `parMap` of plans, then a synthesis that falls back to
  a plan that succeeded).

A model belongs to a profile, so a group item cannot pick one. Escalating over models takes one seat per profile, as in
[architecture: Execution model](architecture.md#7-execution-model) (Groups).
