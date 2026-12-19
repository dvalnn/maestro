---
status: accepted
---

# The IR is a flat graph with explicit group ports, versioned major.minor

IR 1.0 (`packages/ir`, CORE-16, IR-01) fixes three things every emitter and consumer builds on.

1. **Versioning.** `irVersion` is `"<major>.<minor>"`, minors additive, and a reader rejects another major or a newer
   minor with a clear error before any schema check ([IR README: Versioning](../../packages/ir/README.md#versioning)). A
   1.1 engine cannot read a 1.2 IR. The usual cause is a pack that bundles a newer SDK than the `maestro` binary (D-30);
   the error tells the operator to upgrade maestro.
2. **Flat graph.** Nodes, scopes and edges are flat lists, and nodes and scopes share one id space. Nesting is the id
   itself: an id is a path, each proper prefix of it a declared scope or group node, and its last segment the node's
   name. Scopes are presentation and cache structure. Only groups change execution.
3. **Explicit group ports.** A group declares `in`, `inner`, `out` and `members`, and edges never leave a body except
   through the group's `out` ([IR README: Groups](../../packages/ir/README.md#groups)). Fan-in is a `collect` edge from
   a `parMap` or `map`'s `results`. Guards and tolerance are `control` edges, as the
   [IR README](../../packages/ir/README.md#edges) says.

## Considered options

- **Nested bodies** (a group node containing its own `nodes` and `edges`). Closer to the source shape, but every reader
  then needs a recursive walk and a second edge scope, and edges into a body from outside need cross-level references
  anyway. Rejected for the flat list, where one id space and one edge list serve renderers, caches and the validator.
- **Readers accept newer minors and ignore unknown fields.** Forward compatible, but a closed schema could no longer
  catch typos in hand-written IR, and an older engine would silently drop a field whose meaning matters. Rejected: an
  older maestro tells the operator to upgrade.
- **`tolerate` on data edges.** Fewer edges, but it contradicts the [IR README](../../packages/ir/README.md#edges),
  which puts tolerance on control edges. Kept as the README says.
- **Selecting a mirrored member's result field by a field-read code node.** Uniform, but a Result handle's ports are
  structure, not data (sdk-spec: Refs and mapping between nodes). A host value such as a handle that may be consumed
  only once would then pass through a code node. Rejected for mirrored ports.

## Consequences

- The IR has no default for `parMap.onError` or `map.onError`, and neither has the SDK (ADR 0006).
- A `find`, `parFind` or `loop` takes exactly one member in 1.0, because its ports mirror that member. Allowing several
  later is a minor change ([Groups](../../packages/ir/README.md#groups)).
- A fan-in over non-ok inputs (`firstOk([a, b])`, where `a` may be skipped) needs no edge marker: a `fanin` node
  receives its inputs as `Settled` (ADR 0006).
- `tolerate` is the scalar `"rejected"`. Only `rejected` is ever tolerable (CORE-04), so an array would only add a shape
  to validate.
- Compose-time additions (expansion, bounds) are not in 1.0. The plan slice adds them as a minor version.
