# compose

For engine contributors: what `compose(input)` checks and in which order. It also names the step that emits each
diagnostic.

`compose(input)` implements pre-flight
([architecture: Lifecycle of a concert](../../../../docs/architecture.md#4-lifecycle-of-a-concert), CORE-07). It checks
an IR against its config and hosts, expands the groups whose items are plain values and bounds the result. It spends
nothing, calls no author code, writes nothing and starts no host node (NFR-02, ADR 0009). It returns
`{ ok: true, plan }`, or `{ ok: false, diagnostics }` when any check gives an error; an error from step 3, 4 or 5 comes
with the `plan` as far as it got, so a caller can show a composition's gaps beside its graph. The plan is `Plan` of
`@maestro/ir`, described in its [README](../../../ir/README.md#plan). Two hosts that register one node kind make
`compose` throw before step 1, as `perform` does.

## Input

`ComposeInput` is documented in `compose/index.ts`. `loadCode` resolves a worker reference to its function (ADR 0008),
once per reference per compose. No value gets its schema defaults. `format` is an annotation only: neither compose nor
perform validates it.

## Steps

Errors from expansion and a host's `validate` do not stop compose; the bounds' `BOUND.cap` errors are added only when no
error came before.

1. Checks, in this order. An error stops compose here, before anything is loaded. The checks:
   - edge types, artifact markers and type owners;
   - config, each diagnostic at the file and line that set the key (D-24);
   - host nodes against their kinds, the `config` and the ports
     ([architecture: Host interface](../../../../docs/architecture.md#6-host-interface)).
2. Loading, through `loadCode`, of every function the IR names. One that does not load is a `SCOPE.export` error (ADR
   0008), and compose stops here.
3. [Expansion](#expansion).
4. Each host's `validate(graph, setup)`. Its codes get the `HOST.` prefix. One that throws or rejects gives a
   `HOST.validate` error naming the host.
5. The plan's bounds, from the expansion, against `caps`. Beside each host's counts, `approvals` counts the instances of
   approval nodes (ADR 0021).

### Expansion

Enclosing groups first, one group instance at a time. A group instance expands only when every guard on it is known true
and its items are plain values: a literal, or an enclosing group's item.

Dotted edges are errors; the group instance then stays a region.

```mermaid
flowchart TD
    start(["group instance"]) --> guard{"guards known true?"}
    guard -->|no| region(["region up to its bound"])
    guard -->|yes| plain{"items plain?"}
    plain -->|no| region
    plain -->|yes| over{"over its bound?"}
    over -.->|"yes: BOUND.items"| region
    over -->|no| kind{"which kind?"}
    kind -->|"map, fold"| index(["one instance per index"])
    kind -->|parMap| keyfn{"key function?"}
    keyfn -->|yes| count(["a count of its items"])
    keyfn -->|no| dup{"items share a key?"}
    dup -.->|"yes: SCOPE.key"| region
    dup -->|no| item(["one instance per item"])
    kind -->|"loop, find, parFind"| region
```

- A group sized by a node result, or whose guard a node result feeds, is such a region (CORE-05).
- A `parFind` over plain items is checked for duplicate keys by `itemKey` too, and stays a region.
- A `parMap` with a key function expands to a count of its items, as the key function is called only at perform.
- When the IR's own bounds, with every group at its declared bound, pass a cap, expansion checks the bounds so far after
  each group instance. A group instance not yet reached counts nothing, so the bounds so far only grow. Expansion stops
  at the first cap they pass, with a `BOUND.cap` error that says "may reach at least".

## Diagnostics

The prefixes are catalogued in [sdk-spec: Diagnostics catalogue](../../../../docs/sdk-spec.md#diagnostics-catalogue).

| Code            | Step           | When                                                                                       |
| --------------- | -------------- | ------------------------------------------------------------------------------------------ |
| `TYPE.edge`     | checks         | An edge's source and target schemas disagree.[^types]                                      |
| `TYPE.marker`   | checks         | An `x-maestro-type` the artifact walker cannot reach.                                      |
| `TYPE.owner`    | checks         | An `x-maestro-type` name neither core (`CORE_TYPES`) nor an installed host owns.           |
| `CFG.unclaimed` | checks         | A config key nothing installed claims, at any level.[^claims] Hints a near name.           |
| `CFG.unreached` | checks         | A `-c` key under an installed pack's composition the concert never uses.[^claims]          |
| `CFG.fixed`     | checks         | A warning: a `-c` key for a param that a `use` in the concert sets.[^fixed]                |
| `CFG.schema`    | checks         | A config namespace is off the schema of core or a host whose kinds the IR uses.[^pack]     |
| `CFG.claim`     | checks         | A pack's id is a namespace core or an installed host already claims.                       |
| `HOST.kind`     | checks         | A node kind no installed host registers.                                                   |
| `HOST.config`   | checks         | A host node's `config` is off its kind's `config` schema.                                  |
| `HOST.ports`    | checks         | A host node's `in` or `out` differs from its kind's `ports(node)`.[^ports]                 |
| `SCOPE.export`  | load           | `loadCode` could not load a function the IR names: a code node's or a key function.[^load] |
| `SCOPE.key`     | expand         | Two items of a `parMap` or `parFind` instance share a key.[^keys]                          |
| `BOUND.items`   | expand         | A group instance has more known items than its bound.                                      |
| `HOST.validate` | validate       | A host's `validate()` threw or rejected.                                                   |
| `HOST.*`        | validate       | A host's `validate` finding.                                                               |
| `BOUND.cap`     | expand, bounds | A total of the plan's bounds, or of its bounds so far while expanding, is over its cap.    |

[^claims]:
    A top-level key belongs to core, an installed host or an installed pack (D-17, D-24). A `-c` key under a composition
    the concert does not use is `CFG.unreached`: neither the root nor any scope names it. A file or preset key there is
    ignored.

[^fixed]:
    The use wins, so the key does nothing there. A scope's `fixed` names its params (IR 1.6). The composition that uses
    it is the nearest enclosing scope's, or the root's.

[^pack]: Or a pack's value, or a composition's under it, is not a mapping.

[^load]: The hint is the load error's message after its first line, when it has one.

[^types]:
    The `x-maestro-type` names, then the JSON `type` (an `integer` fits a `number`), then `items` and shared
    `properties`. Enums, `required`, extra properties and annotations are ignored, and only a `core.json-file` compares
    what a marked subschema says of its content. A `data` edge into a fan-in input is checked as the IR README's
    [fan-in edge rule](../../../ir/README.md#outcomes-and-settled) says. The check is loose because equality would
    reject an enum into `Text` and an `Int` into `Float`; perform checks each node's inputs against its `in` before it
    starts.

[^ports]:
    By port name, then by the edge rule on each shared port: values flow from the IR's `in` into the kind's, and from
    the kind's `out` into the IR's. A `ports(node)` that throws is a `HOST.ports` error too. A node with a `HOST.config`
    error gets no ports check.

[^keys]:
    Keys come from `itemKey` ([Expansion paths](../../../ir/README.md#expansion-paths)), so an item keyed by its index
    and a primitive item with that value collide too. The hint is to give the group a key function.
