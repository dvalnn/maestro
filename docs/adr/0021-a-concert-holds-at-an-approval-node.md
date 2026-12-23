---
status: accepted
---

# A concert holds at an approval node until an operator rules

A release publishes: it pushes `main`, creates the forge release and closes the milestone. None of that can be taken
back, so the owner must say go between the candidate and the publish. That go lives in a skill's step list, outside any
concert. The graph cannot show it, compose cannot bound it, and the record does not hold it.

[ADR 0028](0028-a-hold-outlives-its-process.md) amends two rules, each marked below: which holds take a ruling, and what
`limits.timeout` counts.

The rule is:

- **`approval` is an engine node kind.** It has a build-time `prompt`, data inputs and at most one output. The prompt is
  a non-empty literal in the IR, so it is part of the node's definition. Each `{name}` in it shows the value of that
  input. The inputs are what the operator rules on. A dependent reads the node's ports or follows a `control` edge.
- **An approval may declare the type of its answer.** The answer is one of a list of options, or a text. It leaves the
  node by the output port `answer`. The record stores the type with the request and refuses an `ok` whose answer does
  not fit, so every front-end gets the same refusal.
- **An approval settles by a ruling.** A ruling is `ok`, or `rejected` with a reason. A `rejected` ruling is a negative
  verdict by ADR 0012, and its reason is the concert's root cause by the result rule.
- **The node holds as `running`, with no fifth state.** It writes a request, emits one `awaiting` event and polls the
  record for the ruling ([architecture: Approval hold](../architecture.md#approval-hold)).
- **`kill` ends a hold.** A killed concert settles the held instance `failed`, as it settles any running instance.
- **One `Records` method writes a ruling.** The first ruling wins and a second one is refused. A settled or killed
  instance refuses a ruling. A ruling counts only for the resume key the request was made under. That key covers the
  prompt as the operator read it. **Amended by ADR 0028:** a hold that a kill or a lost process settled still takes a
  ruling, and a resume uses it.
- **Compose bounds approvals.** The plan reports `up to N approvals`, so an operator knows before any spend how often
  the concert can hold. The count is named `approvals`, and a cap of that name bounds it.
- **One CLI verb lists and rules.** `maestro approval` lists the open requests, and given a concert id it rules. Any
  other front-end is out of scope.

## Why a node kind

NFR-09 asks for a reason. A hold needs four things no code node has:

- a row that another process can list and answer;
- an event that a renderer can draw;
- a bound that compose reports;
- a ruling tied to the resume key.

The engine gives a code node none of them, so each author would write all four by hand.

## Considered options

- **Two concerts with the operator between them.** The first builds the candidate and the second publishes. Rejected:
  the go stays a convention outside the graph, and the second concert needs the first one's results, which ADR 0015
  defers.
- **A code node that polls a file or the forge.** Rejected: it holds a worker and nothing lists it. Compose cannot bound
  it, and each author writes the resume rule again.
- **A host node kind in the repo host.** Rejected: waiting for a person is no coding-agent concern. The core's own suite
  runs with a fake host only (CORE-12), so it could not test the hold.
- **An `awaiting` state or outcome.** Rejected as ADR 0012 rejected `blocked`: every consumer of states and outcomes
  would change for one node kind. `running` with one event says the same.
- **The concert exits while it waits, and the ruling resumes it.** Rejected: the ruling verb becomes a second way to
  perform. It would need its own config, harness and exit code. A held process costs nothing.
- **The options read from the schema of the `answer` port.** Rejected: the IR treats a port's schema as opaque. An
  option list that a node makes has no place there. The answer type is a field of its own.
- **Lists of records as options.** Deferred: a list of texts covers the cases so far. Records can be added in a later IR
  minor without breaking this shape.
- **Answers of other types.** Rejected: an operator types the answer. A composition that needs a number parses the text.

## Consequences

- The process that performs the concert must stay alive while it holds, so a concert with an approval is performed with
  `--detach`. ADR 0028 lifts this need.
- A held concert waits until it is ruled, killed or past its `limits.timeout`. `wait` returns the hold exit code, 4, as
  soon as the concert holds. **Amended by ADR 0028:** time at a hold does not count against `limits.timeout`.
- An operator is a person or a conductor ([architecture 2](../architecture.md#2-system-context)). The engine cannot tell
  them apart, so an approval proves that an operator ruled, not that a person did.
- `ok` reuse means a resume after a publish step failed does not ask the owner again for the same candidate.
- The IR gains a kind in a new minor version, and a reader of an older minor refuses it (ADR 0004).
