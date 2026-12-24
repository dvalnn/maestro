# @maestro/ir

For anyone who emits IR in any language, implements an engine or renderer over it, or imports the package's shared
contracts. Read it for the IR format, the plan format, and the helpers every consumer shares.

The IR is the language-neutral, versioned JSON form of a graph, the contract between emitters (the TypeScript SDK, or
any other language) and the engine. ir also holds what the SDK, core and renderers must all see, since the SDK imports
nothing else and renderers import ir alone. It depends on nothing beyond Ajv and fixes only formats, not how compose
computes a plan or perform produces events.

Contents:

- `ir.schema.json`: the published JSON Schema (draft 2020-12), usable with any validator.
- `src/`: `parseIr`, `IR_VERSION`, `irSchema`, the TypeScript types and the shared contracts below. `src/index.ts` is
  the export list.
- `fixtures/`: golden hand-written IR files, each accepted by `parseIr`, with its worker modules beside it. A
  `plans/<name>.json` is the plan compose gives the IR of that name, which the renderers' tests read.
- `fixtures/matchers.ts`: the test matchers every package's tests share, imported as `@maestro/ir/fixtures/matchers`.
  `carrying(...needles)` matches a non-blank text that holds every needle literally, in any order. The pack leaves this
  file out, since it imports `bun:test`.
- `test/read_ir.py`: an independent reader (Python standard library only), which proves the format is readable without
  maestro code.

```ts
import { parseIr } from "@maestro/ir";

const result = parseIr(JSON.parse(text));
if (!result.ok) console.error(result.diagnostics); // [{ code, severity, message, hint, path }]
```

`parseIr` never throws on bad input: it runs its checks in order and returns the first failure's diagnostics. Between
the schema and the structural rules it resolves [shared schemas](#shared-schemas), so the IR it returns holds every port
schema inline and no `schemas` table:

```mermaid
flowchart LR
  in(["JSON"]) --> v{"version"}
  v -- "malformed, newer or other major" --> ev(["IR.version"])
  v --> s{"schema"}
  s -- "bad shape" --> es(["IR.schema"])
  s --> k{"schema keys"}
  k -- "unknown key" --> ek(["IR.ref"])
  k --> g{"structural rules"}
  g -- "rule broken" --> eg(["IR.graph"])
  g --> ok(["ok"])
  classDef fault stroke:#e5534b,stroke-width:3px
  classDef done stroke:#57ab5a,stroke-width:3px
  class ev,es,ek,eg fault
  class ok done
```

Red nodes are the failing exits, each returning `error` diagnostics.

`Diagnostic` (`src/types.ts`) is the one diagnostic type of ir, the SDK and core. Every diagnostic `parseIr` returns is
an `error` with a hint and a path, and one whose path points into a node with a string `id` also names that node in
`node`. Its `code` is one that `IrCode` (`src/graph.ts`) lists. `BuildCodes` in `@maestro/sdk`
([`diagnostic.ts`](../sdk/src/diagnostic.ts)) gives the cause of each.

Refs: CORE-17.

## Versioning

`irVersion` is `"<major>.<minor>"`. This package reads `1.0` to `1.7`, and emits `1.7`. The rationale is in
[ADR 0004](../../docs/adr/0004-ir-flat-graph-and-version-policy.md).

- **Minor** changes are additive and optional: a new optional field, or a new value where readers already reject the
  unknown, such as a new engine node kind. IR written for `1.n` keeps its meaning under every later `1.m`. A breaking
  change to the node config of a host that ships with maestro also bumps the minor, and that host refuses a node of the
  older shape by name.
- A minor that adds a field or a node kind also gates it on the version: the schema refuses it under an older
  `irVersion` with an `IR.schema` diagnostic at the field or the node.
- **Major** changes are anything else: a removed or renamed field, a new required field, a changed meaning, a new edge
  kind.
- A reader that supports `M.n` accepts `M.0` to `M.n`. It rejects another major, and a newer minor, with an `IR.version`
  diagnostic and a hint, before the schema check.
- The schema's `irVersion` enum lists exactly the versions this package reads, bumped together with `IR_VERSION`.
- A reader gates a later minor's meaning with `readsFrom(irVersion, minor)`. It compares the minor as a number, so 1.10
  is later than 1.5.
- Any change to the IR updates the schema, the fixtures, `IR_VERSION` and the [Changelog](#changelog).

Refs: CORE-16, ADR 0004, D-30.

## Format

### Document and ids

| Field         | Content                                                                                                                                     |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `irVersion`   | See [Versioning](#versioning).                                                                                                              |
| `composition` | `id`, `version`, `pack`, optional `doc`.                                                                                                    |
| `emitter`     | `name` and `version` of what produced the IR, optional `sourceHash`. Hand-written IR uses `"hand"`.                                         |
| `scopes`      | One per subcomposition use: `id`, `composition`, optional `pack`[^scope-pack], its `ports` with schemas and optional `fixed`[^scope-fixed]. |
| `nodes`       | Flat list. Nesting is by id.                                                                                                                |
| `edges`       | Flat list, port to port.                                                                                                                    |
| `result`      | `{ "node": id }`, the node the build returned, where the result rule starts.[^result]                                                       |
| `schemas`     | Optional. Port schemas by key, which ports name: see [Shared schemas](#shared-schemas).                                                     |

Nodes and scopes share one id space. An id is a path of `[A-Za-z0-9_-]` segments joined by `/`. Anything inside a scope
or a group has the id `<enclosing id>/<segment>`, so every proper prefix of an id is a declared scope or group node, its
parent is the id minus the last segment, and that last segment is its name. Scopes serve renderers and diagnostics and
do not change execution; groups do.

Every schema inside the IR is a JSON Schema document that the IR treats as opaque, except for the `x-maestro-type`
annotation that names artifacts and host types ([Type markers and ArtifactRef](#type-markers-and-artifactref)). Edge
type checks are pre-flight's job, not this package's.

Refs: D-09, IR-01, CORE-02.

### Shared schemas

Any port map, a node's `in`, `out` and `inner` and a scope's `ports`, may hold a string key in place of a schema. The
key names an entry of the top-level `schemas` table, which maps each key to a JSON Schema document. A string is never an
inline schema, so a key cannot be mistaken for one. A port may also hold its schema inline, and one IR may mix both.

```json
{
  "schemas": { "s0": { "type": "string" } },
  "nodes": [{ "id": "greet", "kind": "code", "in": { "name": "s0" }, "out": { "text": "s0" } }]
}
```

- `parseIr` replaces each key with its entry and drops the table, so a shared-form IR and its inline twin load as one
  IR. A key the table does not hold is an `IR.ref` error at its port, naming the key.
- `shareSchemas(ir)` writes the shared form: every port names a key, and schemas with equal canonical JSON share one
  entry. The keys are the writer's choice and not part of the format, and the same IR gets the same keys. It keeps the
  IR's own `irVersion`, raised to 1.3 when older, so the shared IR means what the IR meant.
- Schemas inside a host node's opaque `config` stay where they are.

The rationale is in [ADR 0020](../../docs/adr/0020-port-schemas-are-named-once-in-the-ir.md).

### Nodes

Common fields: `id`, `kind`, `source`, `in` and `out` (port name to schema), and `literals` (port name to a plain
value). The own fields of each kind are in `ir.schema.json`: `code` (`worker`, `fanin`[^fanin], `timeout`[^timeout]),
`assert`, `approval` (a non-empty `prompt`, `answerType`[^approval]) and a group kind ([Groups](#groups)). Any kind with
a dot is a host kind, `<host>.<kind>`, with an optional opaque `config` object.

A worker's `module` is relative to the IR file's directory. `codeHash` is `sha256:` plus 64 lowercase hex digits, the
hash of the module file's bytes, or `maestro:stdlib@<semver>` on the reserved module `maestro:stdlib` alone.

Every node also has two implicit outputs, its status ports `ok` and `reason`, whose schemas are `IMPLICIT_OUT`. They,
and `outcome`, may not be declared in `out`. `outputValue(settled, outputs, port)` reads any port of a settled node,
implicit or declared.

Refs: D-16, D-08, ADR 0008, ADR 0021.

### Groups

A group's body is the nodes whose nearest enclosing group is the group, a template instantiated per item or iteration.
What a group does when it runs is in [architecture: Execution model](../../docs/architecture.md#7-execution-model).
Every group has:

- `members`: result name to body node id. A member's value is its one entry's outputs, or a record of each entry's
  outputs by result name when it has several. A `parMap` and a `map` may have several. A `find`, a `parFind` and a
  `loop` take exactly one, because their ports mirror that member's outputs, and a `fold` exactly `first` and `step`.
  Allowing more later is a minor change.
- `cardinality`: `{ "exact": n }` or `{ "upTo": n }`.
- `inner`: ports the body reads, in addition to `in` and `out`. A `parMap`, `map`, `find` and `parFind` give the body
  `item`; a `fold` gives `item` and `index`; a `loop` gives `index`. A `fold` and a `loop` also give their state ports.
- `out`: `results` for a `parMap` and a `map`; every other kind mirrors its member's outputs.

Field shapes and rules:

- `items` is either a literal array on the node or an `items` input port fed by an edge, never both.
- A `parMap` over literal items, and any group over an empty literal list, is `exact` with the item count. Every other
  group is `upTo`, equal to the item count for literal items. A `fold`, `find` or `parFind` over no items settles
  `skipped`.
- `key` is an optional worker reference for an author key function of a `parMap` or `parFind`.
- `onError` is `stop` or `continue`, and has no default.
- `cond` is a body port `{node, port}` holding a boolean, read on each member.
- A `fold`'s `first` lists the body nodes that run on item 0, with inner `item` and `index` 0, its `first` member among
  them. The other body nodes run on each next item, with inner ports holding the previous accumulator's outputs, `ok`
  and `reason`, and the item and its index. No `first` node reads an accumulator port, no other body node reads a
  `first` node, and both members have the same outputs. A body node's id may put `first` or `step` after the fold's id,
  a phase segment that needs no declared scope. The fold ends on its last accumulator, or on one that is not `ok` unless
  `tolerate: "rejected"` carries it.
- `test` is `{ at, port }`, `port` holding a boolean. A `loop` fails when its test node failed. Where `test` is read
  decides what `port` may be:
  - at `start` it is read before each step, and is a state port of the loop or a body port. A body port's node and the
    body nodes that node reads run first. They may not read the member, so a test at `start` reads only the loop state.
  - at `end` it is a body port, read after each step.
- `tolerate: "rejected"` on a `loop` or `fold` lets rejected state, including the initial state, carry into the next
  iteration.
- A `loop`'s inner state ports hold the previous iteration's member outputs, `ok` and `reason` (absent when `ok`), or
  for the first iteration its inputs, `ok` unless a node feeding it rejected, the first such to settle giving its
  `reason`.

Refs: CORE-05, D-18, ADR 0006.

### Edges

Every input port is fed exactly once, by a `data` or `collect` edge or by a literal.

| Kind      | From                        | To             | Meaning                                                                       |
| --------- | --------------------------- | -------------- | ----------------------------------------------------------------------------- |
| `data`    | `{node, port}`              | `{node, port}` | A value or artifact flows.                                                    |
| `collect` | `results` (`parMap`, `map`) | `{node, port}` | The settled member results flow: explicit fan-in.                             |
| `control` | `{node, port}`              | `{node}`       | A guard: the target runs only if the port is true, else it is skipped.        |
| `control` | `{node}`                    | `{node}`       | Ordering. May carry `tolerate: "rejected"`, which admits a rejected upstream. |

A dependent starts only after every upstream it has an edge from is `ok`, unless its edges from that upstream tolerate
`rejected`. `tolerates(node, edges)` is this rule for every edge from one upstream into `node`. They tolerate it when:

- one is a control edge whose own `tolerate` says so, or any other edge into a `loop` whose `tolerate` says so;
- or each reads a status port, `ok` or `reason`.

The edge source decides which ports a group exposes. Seen from inside its body, a group exposes `inner`. From anywhere
else, it exposes `out` and the implicit outputs.

Refs: CORE-03, CORE-04, D-08.

### Structural rules and diagnostics

Enforced by `parseIr` after the schema:

1. Ids are unique across nodes and scopes (`SCOPE.duplicate`).
2. Every proper prefix of an id is a declared scope or group node, or a fold's id and phase segment.
3. Every edge endpoint, port, literal, member, `cond`, `test` and result node resolves (`IR.ref`).
4. An edge never leaves a group body: only the group's `out` ports reach outside it.
5. Every input port is fed exactly once.
6. `collect` edges start only at a `parMap` or `map`'s `results` port, and that port feeds nothing else.
7. Group ports, `members`, `first`, `cond`, `test`, `items` and `cardinality` follow the [Groups](#groups) rules.
8. The result node is not inside a group body.
9. Edges form no cycle. An edge into a body counts as an edge into its group.

Violations of rule 2 and rules 4 to 9 are `IR.graph`. Shape violations are `IR.schema`, and version problems are
`IR.version`.

### Outcomes and Settled

A node settles `ok`, `rejected`, `failed` or `skipped` (`Outcome`). A settled value is `Settled<T>`:

```ts
type Settled<T> =
  | { outcome: "ok"; value: T }
  | { outcome: "rejected" | "failed"; value?: T; reason: string }
  | { outcome: "skipped"; value?: T; reason?: string; cause?: SkipCause };

type SkipCause = "upstream" | "guard" | "cancelled" | "no-items";
```

A `value` never means success: a `rejected` or `failed` one may carry one too, such as a review cut off at its limit.
Read `outcome` first.

A skip's `cause` lets a fan-in node tell a stood-down skip from a fault without parsing the reason. The causes and when
the executor sets one are in [ADR 0023](../../docs/adr/0023-a-skip-names-its-cause.md).

`worstOutcome(outcomes)` is the one rule wherever several outcomes collapse into one: `failed` > `rejected` >
`skipped` > `ok`, and an empty input is `ok`. It decides a member with several results and a `parMap` or `map` with
`onError: "stop"`. `firstOk` with no `ok` input first counts `skipped` inputs as `rejected`, then takes the worst.

`settledSchema(T)` is the JSON Schema of `Settled<T>`, closed to `outcome`, `value`, `reason` and `cause`:

- `ok` requires `value` and has no `reason` or `cause`.
- `rejected` and `failed` require `reason`, `value` is optional, and they have no `cause`.
- `skipped` has all three optional, its `cause` one of `SKIP_CAUSES`.

T sits at `properties.value`. Port schemas describe the delivered value, so:

- a `parMap` or `map`'s `results` port, and every input fed by a `collect` edge, declare an array whose `items` is
  `settledSchema(T)`,
- a fan-in node's input fed by a `data` edge declares `settledSchema(T)`.

The golden fixtures declare them with T `{ "type": "object" }`, a member's value. The outcome constants equal
`settledSchema`'s output, which a test checks.

A `data` edge into a fan-in input checks the upstream port's schema against the input's `properties.value` subschema,
not against the whole `Settled` schema.

Refs: CORE-04, ADR 0006.

### Type markers and ArtifactRef

The `x-maestro-type` annotation names an artifact or host type on any subschema of a schema in the IR:

```json
{ "type": "array", "items": { "x-maestro-type": "core.file" } }
```

- **Namespaces.** A name is `<namespace>.<type>`, the pattern host node kinds use (`$defs/qualifiedName` in
  `ir.schema.json`). Core owns `core.file`, `core.dir`, `core.json-file` and `core.markdown` (`CORE_TYPES`). Each host
  owns the names it lists in its `types`. Compose rejects a name that neither core nor an installed host owns.
- **Registration.** Ajv's strict mode rejects unknown keywords, so whatever compiles port schemas calls
  `registerMaestroType(ajv)`. A name outside the pattern then fails to compile.
- **Matching.** A marked type matches only the same name. A `core.json-file` also compares its content schema. Unmarked
  values match by schema. An artifact never feeds a value port: a reader node turns it into one.
- **Content versus reference.** A marked artifact subschema's other keywords describe the file's content. The runtime
  value is an `ArtifactRef`, the reference to the file. The SDK's artifact port types, the worker protocol and the
  record all use it.

```ts
type ArtifactRef = {
  path: string;
  contentHash: string;
  producer?: { node: string; expansion: string };
};
```

- `path` is relative to the concert's artifact area. It uses forward slashes, has no leading `/`, and has no empty, `.`
  or `..` segment. It names a file or, for `core.dir`, a directory.
- `contentHash` is `sha256:` plus 64 lowercase hex digits. How a directory is hashed is the executor's, behind the same
  form.
- `producer` is the node instance that wrote the artifact: the node id and its [expansion path](#expansion-paths). It is
  absent only for an artifact from outside the concert, such as a param.

`artifactRefSchema` is its JSON Schema, closed to these fields and enforcing the path, hash and expansion rules. Every
boundary that reads a reference parses it against this one definition. `ARTIFACT_TYPES` are the names whose runtime
value is an `ArtifactRef`: every core type. `artifactsAsRefs(schema)` replaces each subschema one of them marks with
`artifactRefSchema`, so a validator checks a port's runtime value rather than the file's content.

Refs: ADR 0007.

### Pattern rules

`violations` words a failed `pattern` as `must be <rule>` when the same subschema carries an `x-maestro-rule` string
(`PATTERN_RULE`), and otherwise quotes the regex. A key that `propertyNames` refuses prints as
`<key path> is not an allowed name`, followed by `: it must be <rule>` when the `propertyNames` subschema carries the
annotation. `validator()` registers the annotation.

`just lint` refuses a `pattern` with no rule beside it in the schemas of the repo host's config, its profiles and the
pack manifest. Any other schema may leave a pattern bare.

### Errors of a failed `anyOf`

`violations` reports a value that fails an `anyOf` by the shapes that have the type of the value:

- When some shapes have another type, it prints only the errors of the rest.
- When every shape has the type of the value, any one of them would do. It prints all their errors and Ajv's
  `must match a schema in anyOf`.
- When no shape has the type of the value, it prints one error that lists the accepted types, those of an inner `anyOf`
  included.

The error of a shape at the path of the `anyOf` itself tells its type. A `type` error there means another type. So does
a `const` error whose constant has another type than the value.

Ajv's list does not say which shape an error came from, so `violations` goes by paths. This has three limits:

- A `type` error from beside the `anyOf`, at the same path, counts as one of its shapes.
- Any other error left at that path or below it prints in place of the list of accepted types. The error of a `oneOf` in
  a shape is one, and so is that of an `enum` in a shape's `allOf`.
- An inner `anyOf` at the same path can take the `type` errors of the outer one's earlier shapes. When it then prints
  only the errors of its own shapes, the outer `anyOf` finds no shape of another type and keeps its summary.

## Emitted formats

### Plan

compose produces the plan, as JSON typed `Plan` in `src/plan.ts`. It is output only: perform takes the IR, not a plan,
so the plan carries no format version.

| Field         | Holds                                                                     |
| ------------- | ------------------------------------------------------------------------- |
| `ir`          | The IR. The CLI writes it in the [shared form](#shared-schemas).          |
| `expansion`   | Group id, then the group instance's expansion path, then its `Expansion`. |
| `bounds`      | `PlanBounds`, below.                                                      |
| `diagnostics` | Warnings only, each an ir `Diagnostic` (`src/types.ts`).                  |

Expansion paths are in the format of [Expansion paths](#expansion-paths), and `""` outside groups. A `parMap` or
`parFind` item's key is its `itemKey`, or at perform a key function's.

An `Expansion` is either:

- `{ keys }`: the instance's iteration keys in order.
- `{ exact }`: a `parMap`'s iteration count, when its key function names the iterations at perform.
- `{ upTo }`: a region with its bound.

`PlanBounds`:

| Field       | Holds                                                                                                                  |
| ----------- | ---------------------------------------------------------------------------------------------------------------------- |
| `instances` | The node-instance total, groups included, as a `Cardinality`: `{ exact }` or `{ upTo }`.                               |
| `nodes`     | Instances per node id.                                                                                                 |
| `counts`    | Each name a host's `bounds(node)` reports, times the node's instances, summed over nodes, and `approvals`.[^approvals] |

A count is exact only when every group above it is a `parMap` whose items compose knows.

A plan for a `parMap` over two topics, then a loop, with a host that counts one `calls` per node and `ir` cut short:

```json
{
  "ir": { "irVersion": "1.7", "nodes": [], "edges": [], "schemas": {} },
  "expansion": {
    "topics": { "": { "keys": ["alpha", "beta"] } },
    "loop": { "": { "upTo": 2 } }
  },
  "bounds": {
    "instances": { "upTo": 8 },
    "nodes": {
      "topics": { "exact": 1 },
      "topics/slug": { "exact": 2 },
      "topics/draft": { "exact": 2 },
      "loop": { "exact": 1 },
      "loop/step": { "upTo": 2 }
    },
    "counts": { "calls": { "upTo": 4 } }
  },
  "diagnostics": []
}
```

Refs: D-23.

## Package API

### Expansion paths

A node instance is a node id plus its expansion path: one `[key]` per enclosing group, outermost first, and empty
outside groups. A `parMap` or `parFind` contributes its item's key, any other group its iteration index, so a node in a
`loop` inside a `parMap` reads `[risk][2]`. The runtime meaning is in
[architecture: Execution model](../../docs/architecture.md#7-execution-model). `itemKey`, `formatExpansion`,
`parseExpansion` and `formatInstance` build and read the path (`src/expansion.ts`). `itemKey` turns each character
outside `[A-Za-z0-9_.-]` to `_`.

Refs: D-18.

### Code-function contract

`src/code-function.ts` holds the code-function contract in one module, so it can leave ir in one step: `Context`,
`CodeContext`, `TS_RUNTIME` and `Rejection`, a code function's negative verdict (built by `reject(reason, outputs?)`).
Its `outputs`, when given, are the node's full outputs, checked against its `out` like an `ok` node's.

Refs: ADR 0007, ADR 0008, CORE-14.

[^result]: The result rule is in [architecture: Execution model](../../docs/architecture.md#7-execution-model).

[^fanin]:
    A `fanin` node (a reducer) runs once every upstream has settled and receives each `data` input as `Settled`
    ([Outcomes and Settled](#outcomes-and-settled)).

[^timeout]:
    Whole milliseconds, from 1 to `MAX_TIMEOUT` (the longest timer delay), that an instance may take before it settles
    `failed`. None when absent.

[^scope-pack]: The pack that declares the scope's composition. Absent, any pack's.

[^scope-fixed]:
    The names of the params the use sets, sorted, without their values. Absent when it sets none. A config key for one
    of them does nothing at that scope.

[^approvals]: The approval-node instances, present only when the IR holds an approval (ADR 0021).

[^approval]:
    It holds until an operator rules (ADR 0021). `answerType` is optional: `{ "kind": "text" }`, or
    `{ "kind": "option" }` with a written list `options`. Without `options`, the input port `options` feeds the list.
    The node declares the output port `answer` exactly when it has an `answerType`, and no other. Each `{name}` in
    `prompt` must name an input port that neither is nor holds an artifact. Braces around anything but a port name are
    plain text.

## Changelog

- **1.7**: an `approval` gained an optional `answerType` and the output port `answer`. Its `prompt` shows an input as
  `{name}` (ADR 0021). A `{name}` that is no input port is an `IR.ref` diagnostic, and one that is or holds an artifact
  an `IR.graph` one. IR before 1.7 shows its prompt as written, braces included. An older maestro refuses 1.7 IR.
- **1.6**: a scope gained an optional `fixed`, the names of the params its `use` sets. Compose reads it to warn of a
  config key that such a use overrides (`CFG.fixed`). IR before 1.6 has no such list, so it gives no warning. An older
  maestro refuses 1.6 IR.
- **1.5**: a skipped `Settled` gained an optional `cause`, which `settledSchema` declares (ADR 0023). The executor sets
  it only under 1.5 and later, since IR before 1.5 embeds a `Settled` schema closed to it. An older maestro refuses 1.5
  IR, so a composition that reads the cause never runs where none is set.
- **1.4**: the IR gained the engine node kind `approval`, with a `prompt` and no outputs (ADR 0021). IR that declares
  1.0 to 1.3 and holds an approval fails with an `IR.schema` diagnostic at the node. Compose counts its instances as
  `approvals`.
- **1.3, unchanged**: a field that a minor added is refused under an older `irVersion`. IR that declares 1.0 to 1.2 and
  holds a `schemas` table, or 1.0 to 1.1 and holds a scope's `pack`, now fails. The failure is an `IR.schema` diagnostic
  at the field. Before, it loaded.
- **1.3**: the IR gained an optional `schemas` table, and a port may name an entry of it by key in place of an inline
  schema. IR without keys reads as before.
- **1.2**: a scope gained an optional `pack`, the pack that declares its composition, which config keys of that pack
  read. A scope without it stands for its composition in any pack, as IR before 1.2 does.
- **1.1, unchanged**: the `repo.agent` node config gained optional `reply` and `relay`, and the `repo.changeset` node an
  optional `since` input. All are additive, and the version stays `1.1`.
- **1.1, unchanged**: the `report` output of a `repo.agent` node gained an optional `sightings`, a list of
  `{ path, text, cites }`. The IR format and its schema are as they were, and the version stays `1.1`. Perform checks an
  output against the node's own `out.report`, so the host asks for and accepts `sightings` only when that schema
  declares it; IR built before the key keeps the report it had.
- **1.1**: the `repo.agent` node config is `{ profile, seat, lane, verdict?, encore?, checks?, attachments?, out? }`. It
  lost `role`, `limits` and `readOnly`, and the node lost its `identity` input port. A 1.0 agent node is refused at
  pre-flight (ADR 0004, ADR 0013). Its `report` output became an object, `{ summary, gaps?, obstacles?, lessons? }`. Its
  lane input lost `resume`: the node outputs `session`, of the host type `repo.session`, and takes an optional `session`
  input to continue one.
- **1.0**: first version.
