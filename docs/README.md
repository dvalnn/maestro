# Docs map

Where each topic lives. A topic has one home that states it in full; every other doc that needs it links there and adds
at most one line of context. Before adding to a doc, find the topic here; a new topic gets a row first.

## Ownership rules

Which kind of doc owns a topic:

- **`--help`**: commands, flags, aliases and exit codes. Docs add only what help cannot say.
- **Package README**: the package's format, rules and contents. Signatures stay in TSDoc.
- **`docs/architecture.md`**: runtime behaviour across packages, summarised, linking down to package READMEs.
- **`docs/sdk-spec.md`**: what an author writes and can rely on. Engine internals link out.
- **`docs/requirements.md`**: requirements by id, citing decisions by id.
- **`docs/rulings.md`**: the decision register (D-nn, R-nn), one line of decision plus its why, and a rejected option
  where one line holds it.
- **`docs/adr/`**: a decision whose alternatives need more than a line.
- **`.maestro/`** prompts and presets: the factory's formats and risk presets. Docs describe the flow and link in.
- **`GLOSSARY.md`**: one-line definitions and the naming rule. A rule inside an entry moves to its home.

The shipped skills (`skills/`) sit outside this map. They may restate what a repo doc owns, and they are never a topic's
home; no repo doc links into them for its facts.

## Topics

### Engine and IR

| Topic                                    | Home                                  | Links in from                      |
| ---------------------------------------- | ------------------------------------- | ---------------------------------- |
| Packages and dependency rule             | architecture: Layers and packages     | requirements                       |
| Concert lifecycle (compose → perform)    | architecture: Lifecycle of a concert  | requirements, sdk-spec, CLI README |
| Pre-flight steps                         | `packages/core/src/compose/README.md` | architecture                       |
| IR contents and wire format              | `packages/ir/README.md`               | architecture, sdk-spec             |
| Group behaviour (keying, onError, loops) | architecture: Execution model         | sdk-spec, IR README[^groups]       |
| Group field shapes, `itemKey` alphabet   | `packages/ir/README.md`               | sdk-spec, compose README           |
| Outcomes, result rule, tolerance         | architecture: Execution model         | sdk-spec, IR README, glossary      |
| Resume: what is kept and what runs again | architecture: Execution model         | CLI README                         |
| Trace: its path and the class of a step  | architecture: The trace               | CLI README, glossary, ADR 0029     |
| Approval hold and its ruling             | architecture: Approval hold           | CLI README, glossary, ADR 0021     |
| Worker protocol                          | architecture: Workers and code nodes  | sdk-spec                           |
| Record store, events, data root          | architecture: Record and events       | IR README, CLI README              |
| Config snapshot of a concert             | architecture: Config snapshot         | CLI README, glossary, ADR 0019     |
| Static and live rendering                | `packages/render-text/README.md`      | architecture, CLI README           |
| Host interface (members)                 | architecture: Host interface          | ADR 0010 holds the why             |
| Packs: manifest, discovery, trust        | architecture: Packs                   | INSTALL, ADR 0002                  |

### Configuration

| Topic                                      | Home                           | Links in from                   |
| ------------------------------------------ | ------------------------------ | ------------------------------- |
| Precedence ladder, layers                  | architecture: Configuration    | requirements, rulings, sdk-spec |
| Merge tags, presets and `-c` syntax        | CLI README: Config             | architecture, INSTALL           |
| Core config keys                           | architecture: Configuration    | CLI README                      |
| Machine setting: `retention`               | CLI README: Retention rule     | architecture, rulings, ADR 0030 |
| Host config keys (`target`, `profiles`, …) | `packages/host-repo/README.md` | CLI README, INSTALL             |

### Authoring

| Topic                                        | Home                       | Links in from    |
| -------------------------------------------- | -------------------------- | ---------------- |
| Node constructors and refs                   | sdk-spec                   | IR README        |
| Writing a composition: file rules            | sdk-spec                   | CODING_STANDARDS |
| Composition and prompt authoring[^authoring] | sdk-spec, host-repo README | CODING_STANDARDS |
| Diagnostic catalogue (prefixes)              | sdk-spec                   | compose README   |
| Lane builders as an author writes them       | sdk-spec: Repo host SDK    | host-repo README |
| Classics compositions and profiles           | `packs/classics/README.md` | INSTALL          |

### Repo host

| Topic                                     | Home                                 | Links in from                      |
| ----------------------------------------- | ------------------------------------ | ---------------------------------- |
| Agent node, staging, outbox, envelope     | `packages/host-repo/README.md` (new) | architecture, glossary, ADR 0012   |
| Typed reply fields and their practice     | `packages/host-repo/README.md`       | sdk-spec, ADR 0017                 |
| Context policy, handoff, compaction       | `packages/host-repo/README.md`       | ADR 0014                           |
| Lane mechanism and versions               | `packages/host-repo/README.md`       | requirements, sdk-spec             |
| Unused repository folder and its removal  | `packages/host-repo/README.md`       | ADR 0005, architecture, CLI README |
| Changesets and apply                      | `packages/host-repo/README.md`       | CLI README                         |
| Profiles: fields, lookup, limits, prompts | `packages/host-repo/README.md`       | sdk-spec, CLI README, ADR 0013     |
| Sandbox and harness adapters              | `packages/host-repo/README.md`       | ADR 0001                           |
| Checks, prepare, sparse                   | `packages/host-repo/README.md`       | CLI README                         |
| Stub harness, `MAESTRO_STUB_*`            | `packages/host-repo/README.md`       | CLI README, INSTALL                |

### Operating maestro

| Topic                                       | Home                     | Links in from                |
| ------------------------------------------- | ------------------------ | ---------------------------- |
| What maestro is, at a glance                | `README.md`              |                              |
| Install, first run, upgrade, uninstall      | `INSTALL.md`             | CLI README                   |
| Perform, detach, closing block              | `packages/cli/README.md` |                              |
| Watch, ls, artifact, changeset, agent show  | `packages/cli/README.md` | render-text README           |
| Kill, prune, tours, resume and encore flags | `packages/cli/README.md` | architecture                 |
| Deleting old concerts by a retention rule   | `packages/cli/README.md` | architecture, glossary       |
| Marks to keep a concert                     | `packages/cli/README.md` | architecture, glossary       |
| Listing and ruling on approvals             | `packages/cli/README.md` | ADR 0021                     |
| Short ids and naming instances              | `packages/cli/README.md` | glossary, render-text README |
| Output conventions (`--json`, color, pager) | `packages/cli/README.md` |                              |

### Decisions and requirements

| Topic                           | Home                   | Links in from      |
| ------------------------------- | ---------------------- | ------------------ |
| Requirements (CORE-, HOST-…)    | `docs/requirements.md` | code, architecture |
| Decisions D-nn and rulings R-nn | `docs/rulings.md`      | requirements, code |
| Decisions with alternatives     | `docs/adr/`            | rulings            |

### Factory and repo process

| Topic                                                           | Home                                            | Links in from                                   |
| --------------------------------------------------------------- | ----------------------------------------------- | ----------------------------------------------- |
| Tour manager states and rules                                   | `docs/agents/factory.md`                        | issue-tracker, triage-labels, glossary          |
| Label meanings                                                  | `docs/agents/triage-labels.md`                  | factory                                         |
| Spec format, routes, spec check, PR bodies                      | `.maestro/triage/`, `.maestro/publish/` prompts | factory                                         |
| Plain English for specs, PR bodies and docs                     | `.maestro/prompts/_plain.md`                    | Doc conventions                                 |
| Forge comments the tick writes[^surfaces]                       | `docs/agents/factory.md`: Forge surfaces        | `scripts/factory/`                              |
| Day file of the daily digest: what it gathers, exit codes       | `docs/agents/factory.md`: The day file          | issue-tracker                                   |
| Daily digest: when the tick starts it, where its page goes      | `docs/agents/factory.md`: Daily digest          | `scripts/factory/README.md`                     |
| Decision marker                                                 | `docs/agents/issue-tracker.md`                  | factory                                         |
| Review depth tiers                                              | `packs/classics/`, `.maestro/presets/`          | factory                                         |
| Tick install, `.env`, flags, exit codes                         | `scripts/factory/README.md`                     | factory                                         |
| Seat report: columns, what it reads, exit codes                 | `scripts/factory/README.md`                     |                                                 |
| Issue shape, brief and report                                   | `docs/agents/issue-tracker.md`                  |                                                 |
| Transcripts: output held in committed files, and their pictures | `packages/transcript/README.md`                 | architecture, CODING_STANDARDS                  |
| Replay bench: tickets, arms, metrics, the owner's call          | `docs/agents/bench.md`                          |                                                 |
| Commit messages                                                 | `CLAUDE.md`                                     | jj skill                                        |
| Owner calls: what an agent derives and what it raises           | `CLAUDE.md`                                     | issue-tracker, `.claude/hooks/after-compact.sh` |
| Toolchain and harness pins, their updates                       | `mise.toml`, `renovate.json`, `justfile`        | INSTALL                                         |
| Release and semver policy                                       | `.claude/skills/release/SKILL.md`               | CLAUDE.md                                       |
| GitHub sync, PR intake, contributor credit                      | `.claude/skills/github/SKILL.md`                | release skill, CONTRIBUTING                     |
| Contributing from GitHub                                        | `CONTRIBUTING.md`                               | github skill                                    |
| Review standards for this repo's code, compositions and prompts | `CODING_STANDARDS.md`                           | CLAUDE.md                                       |
| Where a discipline lives: graph or prose                        | `CODING_STANDARDS.md`                           | ADR 0016 holds the why                          |

[^groups]:
    architecture says what a group does when it runs; the IR README says what its fields look like. sdk-spec keeps one
    line per constructor and links to both.

[^authoring]:
    General advice for anyone writing a composition or a prompt. Rules binding this repo's own `.maestro/` and `packs/`
    stay in `CODING_STANDARDS.md`.

[^surfaces]:
    The closing line, the spec comment with its `maestro-tm-data` line, and question comments: one fenced skeleton each.
    The tick's code cites this section, as it already cites the factory rules.

## Doc conventions

Every doc follows these when rewritten:

- A reader line under the title: who reads it, and when.
- Real `##`/`###` headings; no bold pseudo-headings or footnotes standing in for sections.
- Lean tables: one-line cells, detail in footnotes.
- A Mermaid diagram wherever prose walks a flow, a state machine or a graph, checked with `forge-diagrams`.
- No history, dates, draft status, ticket ids or migration notes; those live in version control and release notes.
- Links to headings by name, never "section 12". Headings that code comments cite keep their names.
- Prose in plain English, by `.maestro/prompts/_plain.md`. `just lint` holds each doc to its sentence and paragraph
  limits (`scripts/plain-english.ts`); a doc's count can only fall below `scripts/plain-english-baseline.json`. Lint
  lowers that baseline itself with `--update`.
  - For a file over its baseline, lint prints only the findings that HEAD lacks.
  - It then adds `<n> more already in HEAD` for the rest.
  - When HEAD lacks none, or git cannot show the file, lint prints every finding and no count.
- Lines reflowed to 120 characters.
