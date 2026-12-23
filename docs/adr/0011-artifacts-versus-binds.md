---
status: accepted
---

# What an agent reads is an artifact, what it runs on is a bind

An agent's sandbox can see paths outside its lane, and two mechanisms put them there: a node's `attachments` and the
binds (`readOnly` on a node, config or check, and `writable` on a check). Without a rule, a pack author would reach for
whichever is nearer, and an input could then reach a node with no trace in the graph.

The rule is:

- **An attachment is an artifact.** It is an input port of the node, fed by an artifact output or a literal, so the
  graph shows it and a resume that runs its producer again runs the node too (CORE-09). The host mounts it read-only
  under `/in/`, and the staged prompt lists it with its required `hint`. It is what the agent's answer depends on: a
  spec, a knowledge set, an earlier agent's notes.
- **A bind is the environment.** It is a host path named in config or a check, mounted at its own path. It is not an
  input, so a resume does not follow it. It is what the agent or check runs on: a toolchain, a cache, an SDK rebuilt in
  place, a lock file shared across lanes. `writable` is named by config or a check node, never by an agent node, and an
  agent that may run the check gets its binds (HOST-04, HOST-15).
- **A check's output directory is writable while the check runs and kept as an artifact after**, and is not a bind
  ([host-repo README: Check node](../../packages/host-repo/README.md#check-node)).
- **Compose refuses a bind that is relative, missing or inside the lanes, and a writable one that also contains or lies
  inside the lanes or the target repository** ([host-repo README: Sandbox](../../packages/host-repo/README.md#sandbox)).
  An attachment needs no such rule: the concert owns the artifact.

## Considered options

- **Attachments as read-only binds of a path.** The content would stay out of the graph, so a step that wrote it again
  on a resume would not run its readers again. Rejected.
- **Toolchains and caches as artifacts.** Each would be copied into the artifact area and hashed on every run, and a
  cache could not be written back. Rejected.
- **Writable binds on agent nodes.** A pack could then widen an agent's write access per node (HOST-04). They stay on
  config and check nodes, whose lines are trusted pack or target code, and an agent gets them only by being allowed to
  run those checks.

## Consequences

- A pack that wants a new result to run its readers again on a resume passes it as an attachment. A bind never does.
- An edit to an attached or bound file leaves a finished step as it is. If the file is an item of a list the step runs
  over, the step runs again, with each step that reads from it. To run any other step, the operator names it with
  `--from` ([architecture: Resume and encore](../architecture.md#resume-and-encore)).
- A writable bind is state shared by every lane that mounts it, which is its purpose and the operator's to keep
  consistent. Per-target caches that maestro itself manages are left for later.
