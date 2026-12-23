---
status: accepted
---

# Structured data travels in typed envelope fields

A seat's structured result, such as the tester's map or a reviewer's findings, was a JSON file the agent wrote in its
outbox. The host read it after the reply, and a file that was missing or off its schema drew the correction turns. The
data was an artifact in the graph, though no later seat could read it as a value, and the agent had to write a file and
also report it.

The rule is:

- **A seat call declares typed fields of the agent's envelope** with `reply: { name: type }`, each type a JSON schema
  the SDK takes from an SDK type. The field sits beside `report` in the envelope, and its value arrives as the output of
  its name.
- **The host validates the fields with the envelope, a field is required unless the agent is blocked, the reply template
  lists each with its schema, and a name may not collide with a port**
  ([host-repo README: Envelope](../../packages/host-repo/README.md#envelope)). A rejection missing a field is corrected
  and then fails, where a rejection missing a declared file ends `rejected` with no outputs, because a rejection's
  fields are what the next seat acts on.
- **The practice is guidance through API design, not mechanism.** Structured data is a typed field, Markdown is an
  outbox file, and a large or browsed file of any format is an outbox file. Nothing refuses another choice. The table is
  in the host-repo README ([Handing work on](../../packages/host-repo/README.md#handing-work-on)).

## Considered options

- **Files only, as before.** The agent writes data it already reports, and no composition can read the value. Rejected.
- **A file's content as the value.** A reader node reads it, visible in the graph (ADR 0007). That is the right tool for
  a large file, and costs a node and a file for a value the reply can carry. Kept for large files only.
- **A mechanism that refuses a JSON outbox file.** Some data is large, or a file a person browses. Rejected: the
  practice guides, and review holds the line (`CODING_STANDARDS.md`).

## Consequences

- No IR change: the fields ride the agent node's config, and each is a value port.
- A changed field declaration changes the node's outputs, so a resume runs a finished step again. An agent that goes on
  in its session is told that the reply contract changed
  ([architecture: Resume and encore](../architecture.md#resume-and-encore)).
- A field's value is JSON, so an artifact type is no field type.
- `ls <concert> <instance> --json` gives the fields as `.outputs`, beside the report in `.report`, and the host stages
  them in `staged/outputs.yaml`.
