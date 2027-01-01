# Coding standards

The judgement calls code is reviewed against. `just check` enforces everything a linter can; a rule that becomes
mechanical moves into Biome and leaves this file. Source rules, the import graph and domain words among them, are lints
in `just check`, never tests.

## Shape

- Cognitive complexity per function: Biome fails above 10, aim for 6 or less. Bring a function down by extracting a
  named step. A table of callbacks or a flag threaded through calls still counts as its branches.
- An object literal holds names and values. A value it takes more than one call to compute is a named `const` above it.
  A type declaration, such as `List(Text())` or a `Struct`, is a value written in place, not a computation.
- Pass an optional value as `key: value` where the receiver reads `undefined` as absent, as a node's inputs do. Spread
  `...(cond && { key: value })` only when the condition is something other than the value.

## Types

- Parse at the boundary. Outside data (JSON, files, subprocess output, env, CLI arguments) is parsed into a known type
  at its entry point, and only that type travels inward. An `as` cast never stands in for the parse.
- Optional and nullable only where absence means something. A field every caller sets is required, and a narrower type
  beats a runtime null check.
- Make only the valid combinations representable. Fields, unions or flags that only hold together in some combinations
  become a discriminated union of the real cases, so the compiler rules out the rest and no branch, check or test guards
  them.

## Comments

The default is no comment. Write one only for a fact the name, the types and the body cannot show:

- an outside system's behaviour, such as what git or a harness does;
- a security, ordering or concurrency constraint;
- an invariant or a precondition that callers rely on and no type carries;
- a unit or an encoded format, where the name cannot hold it;
- the reason the obvious alternative is wrong, or a pointer to the decision (D-n, ADR).

A comment that says what the code says is deleted, even when it saves reading the body. One that explains a weak name, a
loose type or a function doing too much is a fix to make in the code.

- `/** */` is for an export or a member of an interface, type literal, class or enum. `//` is for everything else.
- One or two sentences, 40 words at most. A comment that needs a paragraph signals a design to fix or an ADR to point
  at. A true exception is listed with its reason in `scripts/doc-comments-exceptions.json`.
- Tags: `@deprecated <replacement>`, and `@throws` when callers handle the throw.
- History, slices and tickets live in jj and the ADRs, so comments describe the code as it is.
- A behaviour change updates or deletes its comment in the same change.

## Docs

A behaviour change updates, in the same change, each doc that states the old behaviour. The topic's home in
`docs/README.md` comes first, such as a package README. A shipped skill under `skills/` that restates the changed fact,
such as a pack's list of exports, is such a doc.

## User-facing output

CLI output, errors, prompts and confirmations follow [clig.dev](https://clig.dev):

- An error says what went wrong and what to do next in one or two lines, with the likely fix last.
- Name the offending path, flag or value exactly as the user would type it.
- Errors go to stderr with a non-zero exit. Primary output goes to stdout, machine-readable where it is meant to be
  piped, with `--json` where structure matters.
- Stack traces and internal jargon appear only in debug output the user asked for.
- Prompt only when stdin is a TTY, and give every prompt a flag that answers it.

### Terminal look

Human output on a terminal shares one look. Color and fitting apply only on a terminal, through the helpers in
`packages/cli/src/output.ts`; piped output and `--json` stay plain and whole.

| Element           | Look                                                                       |
| ----------------- | -------------------------------------------------------------------------- |
| Table             | a header row of bold, lowercase column names; columns two spaces apart     |
| Label/value block | dim labels in one column, plain values                                     |
| Section heading   | bold, Title case, no colon; `--help` headings end in a colon               |
| Status word       | through `stateWord`: ok green, failed red, rejected yellow                 |
| Concert id        | the short id, its unique prefix bold and the rest dim                      |
| Hint              | one dim line, `<What>: <command>`, never repeating a line printed above it |
| Flag, command     | cyan in help and params blocks                                             |
| Nothing           | a dim `-` where a value is absent; blank where the column does not apply   |
| Path              | under the home directory as `~/…`                                          |

- A line fits the terminal width. A table names the columns that give way, cut with `…`. An id, a status or a name the
  user types next never gives way. A cut points to where the whole value is, as a hint. The live view is the exception:
  its cut label and title and its folded rows take no hint. It is an interactive viewer, and its footer holds the
  counts.
- Prose such as a description wraps under its own column, never back to the first.
- A format meant for scripts, such as `prune -n`, keeps its layout; it may color on a terminal.

## Compositions and prompts

An agent reads its layers top to bottom, each with one home; no layer restates another's text. Layers and their order
are defined under [Prompts](packages/host-repo/README.md#prompts). Review each home against what it never holds:

| Layer         | Home in this repo                                      | Never holds                                         |
| ------------- | ------------------------------------------------------ | --------------------------------------------------- |
| 1 Profile     | `profiles/<seat>/instructions.md`, listed first        | an attachment name, an output shape                 |
| 2 Shared      | a profile's further `instructions` file                | a seat's name, a rule of one seat                   |
| 3 Repo file   | config's `!append`, e.g. this file                     | a rule against a shared file its profiles load      |
| 4 Frame       | host `frame.ts`                                        | a task, a rule of one composition, who the agent is |
| 5 Task        | `prompts/<call>.md` and its `_` fragments[^fragments]  | who the agent is, what the frame states             |
| 6 Relays      | host `task.ts`, one section per relayed value          | instructions                                        |
| 7 Area        | a preset's `attachments`, e.g. `.maestro/areas/<a>.md` | the call's task                                     |
| 8 Attachments | data a code node writes for the call                   | instructions                                        |

A layer points at an earlier layer's text only by its heading, and never at a later layer's text or headings.

[^fragments]:
    Where each fragment lives and who may import it: [Prompts](packages/host-repo/README.md#prompts). `just lint`
    refuses any other prompt import.

Layout:

- The entry stays where the loader looks: `.maestro/<id>.ts`, a pack's `src/pack.ts`, or its `src/index.ts` where it has
  no `src/pack.ts`. A composition's parts live in a directory beside it named for it (`.maestro/triage/`,
  `.maestro/publish/`). A pack stays flat by kind, with one `src/prompts/`.
- All prompt text is Markdown in `prompts/`, named and imported as [Prompts](packages/host-repo/README.md#prompts) says;
  `md.d.ts` types the import. Only one-line attachment hints, labels, `doc` strings, param descriptions, one-line reply
  field descriptions and the owner questions code generates stay in TypeScript, at the call.
- Prettier reflows prompt files to 120 columns, so a JSON example is a fenced `json` block.

Graph or prose, under [ADR 0016](docs/adr/0016-a-check-enters-as-a-tool-and-a-seat-earns-its-place.md):

- A check enters the graph when it is deterministic and cheap, a consumer acts on its output, and the agent can resolve
  its rejection more cheaply than the review it precedes. Its default shape is a tool in the seat's `checks`, the node a
  backstop.
- A graph-placed seat enters or stays only while its cost, time and quality bear it out on
  [the bench](docs/agents/bench.md), and may override the check clauses. Judge a change to a seat there.
- Prose goes to the layer that owns its scope, as inline text until a carrier is proven to load it. A hint names
  reference material and never carries a rule.

A seat hands structured data on in a typed `reply` field, and Markdown or a large file in an outbox file; a composition
never has an agent write a JSON file for data a `reply` field can carry
([Handing work on](packages/host-repo/README.md#handing-work-on)).

Review of prompts, under [File rules](docs/sdk-spec.md#file-rules):

- Prompt wording is reviewed as Markdown in the diff, never pinned by substring, unless a parser reads the text.
- Every composition composes, which runs each import and each `fill`; a missing or extra placeholder fails there.

## Tests

The rule of what a test must earn, for all code:

- Add a test only when it covers behaviour no existing test covers: a new branch, a fixed bug, or a contract the code
  must keep. Check what the suite already pins first. A requirement is met by the code, not by a test of its own. One
  test may pin several, and a requirement the suite pins or the code shows plainly needs none.
- A test must fail when the behaviour it guards is removed. Drop or merge a test that duplicates another's coverage.
  Each clause of a compound condition is its own branch, which line coverage does not show. A test that reaches one
  clause holds none of the others. Drop one that restates the implementation rather than pinning an outcome. Prefer
  extending an existing test's cases over adding a near-copy.
- A test covers this project's code. It never re-tests a third-party tool or its config. It never varies inputs the code
  under test does not branch on. A fake returns fixed replies at a system boundary; it never re-implements a module this
  project owns.
- A test never restates config. The value a config file or preset sets, such as a seat's model or a flag, is no
  behaviour. A test pins what the code does with a value, never which value the file holds.
- A change to what any command prints, factory scripts included, moves a transcript (`packages/transcript/README.md`).
  How output looks goes there, never in an assertion.
