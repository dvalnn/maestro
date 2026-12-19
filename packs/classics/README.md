# classics

For whoever runs or builds on the classics pack: its blocks, profiles and params.

Blocks for building and reviewing a change in a target repository, on the coding-agent host, in five layers. A release
installs the pack ([INSTALL](../../INSTALL.md)); a checkout lists this directory under `packs` in
`.maestro/config.yaml`. Params are flags in kebab-case, or config under `classics.<composition>.<param>`. Its seats run
the profiles under `profiles/`, `classics/<name>`; the pack names no models, so set each profile's `runtime` in config,
as `profiles.classics/<name>.runtime`.

| Layer     | Holds                                                                     |
| --------- | ------------------------------------------------------------------------- |
| Entries   | Compositions a user performs as `classics.<id>`                           |
| Patterns  | Compositions other compositions `use`, each a stage of building or review |
| Moves     | Functions returning one node: a skeptic, a fix, a tally                   |
| Contracts | The typed reply fields and code-node values the layers above pass on      |
| Seats     | One agent role each, bound to a profile                                   |

A consumer takes the layer it needs. It can perform an entry, `use` a pattern in its own composition, or call a move or
seat among its own nodes. The exports are in `src/index.ts`. `@maestro/classics/code` exports the code-node functions
alone. `linesOf` counts the lines a changeset adds and removes per path, a path touched without a hunk or as a rename's
old path counting 0.

`mailDiff` gives the diff of one patch mail, without its message or git's default signature. That signature is the last
`-- ` line, followed only by a version line that starts with a digit. Both are exported from `src/index.ts`.

## Entries

| Entry               | What it does                                                                                                | Profiles                                                                            |
| ------------------- | ----------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| `build_then_repair` | Builds the request in a fresh lane, repairs until the checks pass, leaves a patch series                    | `builder`, `tester`¹                                                                |
| `build_then_review` | Builds the request, then repairs and reviews by tiered review, fixing what it upholds                       | `builder`, `tester`¹, `lens`, `deep-lens`, `top-lens`, `cross-lens`, `consolidator` |
| `panel_review`      | Rules on a change through each lens, a skeptic over each lens's findings, then tallies                      | `lens`, `skeptic`, `consolidator`                                                   |
| `review_change`     | Rules on a change through the lenses its size picks, on a checklist from the paths it touches, then tallies | `lens`, `deep-lens`, `top-lens`, `cross-lens`, `consolidator`                       |
| `task`              | Runs one agent on the prompt, with no gate, repair or review                                                | `agent`                                                                             |
| `check`             | Runs every check of `target.checks`, with no agent                                                          | none                                                                                |

¹ Under `classics.build.testFirst`.

Example: `maestro perform classics.build_then_review --request "<what to build>" -c classics.build.testFirst=true`.

Both build through `build`: set `classics.build.testFirst` for tests first. `build_then_review` is `build_then_repair`
with a review: `fix_until_clean` over the build, ending in a patch series. The lenses judge the request, with the
tester's map and the builder's overrules when `classics.build.testFirst`. Tune the review in config under
`classics.tiered_review.*`, its params in the [Params](#params) table. The concert settles `rejected`, with the series
left, while the last review upholds a finding or delivered no review. While it upholds a finding, its reason leads with
the upheld count and each class's count, as `maestro ls <concert>` shows for each round.

`task` runs its agent in a read lane on the target's base, or on the commits `--revs` names, and leaves no changeset.
With `--write`, it runs in a fresh lane and leaves the agent's change as the concert's changeset. `--base` cuts either
lane at a commit. `--revs` takes neither `--base` nor `--write`. `--checks` names the checks the agent may run, in
either mode.

The agent writes its answer to `reply.md` in its outbox, which `maestro artifact` reads. In read mode the agent is the
result; with `--write`, the `outcome` node carries the changeset and the reply. Each `--attach` file mounts read-only as
`attached_<n>`, numbered from 1 in the order given, with the file's last extension. A profile that
`seats.classics/task/agent` rebinds to hides a file whose name one of its own attachments takes.

`check` runs the checks on the lane version `--change` names or the commits `--revs` names, read-only, else on the
target's base. It settles as its worst check: failed when one cannot run, else rejected when one rejects. It keeps the
checks' log and output directory in every outcome.

```sh
maestro perform classics.task --prompt "Explain this diff" --revs HEAD^! --attach notes.md
maestro perform classics.check --revs main..feature
```

## Patterns

| Pattern              | What it does                                                                                                                 | Ports                                                                                                                        | Profiles                                                                 |
| -------------------- | ---------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| `repair_until_green` | Checks a lane, then repairs in the builder's session while red                                                               | `lane`, `session`, `spec`, `sightings`¹                                                                                      | `builder`                                                                |
| `panel`              | Rules through a lens per name, a skeptic over each, a consolidator; ends in a `Tally`                                        | `change`, `spec`, `session`¹, `earlier`¹, `earlierRound`¹, `owed`¹, `excused`¹, `names`¹, `brief`¹, `sightings`¹             | `lens`, `skeptic`², `consolidator`²                                      |
| `tiered_review`      | Rules through the lenses the change's size picks, on a checklist, a consolidator; ends in a `Tally`                          | `change`, `spec`, `session`¹, `earlier`¹, `earlierRound`¹, `answers`¹, `owed`¹, `excused`¹, `brief`¹, `sightings`¹, `since`¹ | `lens`, `deep-lens`, `top-lens`, `cross-lens`, `consolidator`            |
| `fix_until_clean`    | Loops `repair_until_green` and `tiered_review`; while the `Tally` is `fixable`, a builder fixes and answers                  | `lane`, `session`, `spec`, `brief`, `sightings`¹                                                                             | `builder`, `lens`, `deep-lens`, `top-lens`, `cross-lens`, `consolidator` |
| `test_first`         | A tester pins the spec in tests and maps them; a builder extends its lane to pass them                                       | `spec`                                                                                                                       | `tester`, `builder`                                                      |
| `build`              | Builds the request in a fresh lane, after a tester as `test_first` does when `testFirst`; gives what `fix_until_clean` takes | `spec`                                                                                                                       | `builder`, `tester`²                                                     |

¹ Optional. ² Not used when its param, `skeptics`, `consolidate` or `testFirst`, is false.

`panel` takes `lenses`, a map of lens name to role text, `checklists`, `skeptics`, `consolidate`, `grounds`, `checks`
and `gated`; the [Params](#params) table has their defaults. Without `skeptics`, no skeptic runs and the consolidator
rules on every finding unverified. Without `consolidate`, no consolidator runs and it needs a `session`. A lens task is
a role and the checklist sections it rules on: `correctness` rules on `correctness`, `design` and `smells`, `spec` on
`spec` and `tests` on `tests`.

`earlier` is the previous round's `Upheld`, which each lens reads, and `earlierRound` that round's number; `names` sets
the lenses at run time, of the `lenses` given. `owed` is the findings an earlier round held for the owner, which its
lenses and consolidator read, as `tiered_review`'s. `excused` is the declines an earlier round accepted, which they read
and its `Tally` carries, as `tiered_review`'s. Its `Tally` rejects while a finding is upheld or owed, or when no lens
delivered a review, so `ok` means clean. A panel with no consolidator shows the owed findings only in its `Tally`.

`checklists` maps a lens name to the checklist it rules on. A lens with an entry gets its role, that checklist, then the
closing instructions. One without gets its `lenses` text as its whole task. A `checklists` name that is no lens is
ignored. A `lenses` value under a default lens name that holds a full task now gets that lens's default checklist
appended, unless its `checklists` entry is set too.

While any lens has a checklist, each skeptic reads under `## checklist` the one of the lens it challenges, or that the
lens rules on none. The consolidator reads each lens's checklist under its name. The consolidator of `tiered_review`
reads the sections picked.

`tiered_review` runs one `changeset` of the change through a selector, `tieredOf`, which counts the lines changed
outside the `ignore` globs, a rename's old path counting none, and picks the tier: `tiny` up to `tiny` lines, `small` up
to `small`, `medium` up to `medium`, `large` up to `large`, `xlarge` above; `floor` raises it. The tier seats its
lenses, each a `parMap` of at most one: `lens` at tiny and small, `deep-lens` at medium, `top-lens` at large, `top-lens`
and `cross-lens` at xlarge. Beside each of `lens`, `deep-lens` and `top-lens` sits its standards lens on the same
profile: `lens-standards`, `deep-lens-standards` and `top-lens-standards`. The selector splits the checklist in two
halves. The behaviour lenses, `cross-lens` among them, rule on `correctness` and `spec` always, then `tests`. The
standards lenses rule on `design`, `smells`, `docs` and `agent-doc`, and on any coding standards the shared profile
carries.

A `tiny` review seats `lens` alone on the whole checklist, both halves in one, and no standards lens and no
consolidator: the findings held stand. The selector lists the consolidator only above `tiny`, so a review without one
has `review` holding the findings that stand and a `verdict` of no criteria. Its `unchecked` is empty. The `Tally`
carries the `session` given, else the consolidator's, else the lens's. A `tier` output names the tier the change
measured; `fix_until_clean` gives the last review's.

A section with no globs always joins the checklist. Any other joins when its globs match a path its diffs touch outside
`ignore`. That includes a mode-only change, an empty new file, a binary diff and a rename's old path; a copy is not
detected. Each item is numbered so a finding cites `<section> <n>`. A change that picks no standards section seats no
standards lens. Both lenses read the shared profile's instructions, so their findings may overlap.

Above `tiny`, one consolidator rules on what they held, and the `Tally` rejects while a finding is upheld, or when no
behaviour lens delivered a review: a standards lens alone never counts. The tally fails, upholding nothing, when two
findings share a concert id, whether from `earlier`, `owed`, `excused`, the held findings, the sightings or the
criteria. It also fails on a criterion id that begins with `R<n>-`. `earlier` is the previous round's `Upheld`, which
each lens and the consolidator read, and `earlierRound` that round's number. `fix_until_clean` reviews only what its
gate passed, so it sets `gated`.

`since` is a lane version `change` extends. Given it, the patches the lenses read hold only what changed after it; they
still read the whole lane. The consolidator gets the same patches, with no scope rule. The seats, the checklist and the
`tier` follow the whole change. `fix_until_clean` gives `since` from the second round on, so a later round's lenses rule
on what the fix changed, besides the earlier findings.

`build` takes the request as `spec`, so only a composition `use`s it. It returns the `lane`, the builder's `session`, a
`spec` of the request, then the tester's map and the builder's overrules when `testFirst`, the `brief`, and the tester's
and the builder's `sightings`: the ports of `fix_until_clean`. The tester joins `build`'s own scope, so its builder is
`build/build` either way, and an encore that turns `testFirst` off continues that builder's session.

`fix_until_clean` forwards `checks` to `repair_until_green` and `grounds` to `tiered_review`, and runs at most
`maxFixes` fix rounds; a param it leaves unset stays the callee's own, so `classics.tiered_review.*` reaches it, and of
`classics.repair_until_green.*` the `maxRepairs` and `fix` params do. `test_first` gives the built lane and the tester's
`TestMap`; its builder replies with the `Overrules` of any test it rejects.

The fix seat of `fix_until_clean` replies with `FixAnswers`: one answer per finding under `## upheld`. An answer is
`fixed`, `declined` with the reason, or `out-of-reach` with what it needs. The next round's `tiered_review` takes them
as `answers`, with the `owed` and `excused` findings. Each lens and the consolidator read `earlier`, `answers`, `owed`
and `excused`.

A lens does not raise again a finding the fix declined or answered out-of-reach, nor an owed or excused one. The
consolidator alone rules on declines, in `Verdict.declines`. It accepts one only when the reason cites a spec line or a
fact it can check in the code. It does not uphold a re-raise of an accepted decline or an owed finding.

An accepted decline is carried forward as `excused`, with the consolidator's why. A rejected decline upholds the earlier
finding again under its earlier id, class `declined`, its `why` the reason it was rejected. A re-raise of it goes under
`duplicates`, so it counts once. A review with no consolidator, at the tiny tier, rules on no decline: the owner settles
it.

The consolidator classes each finding it upholds: `persists`, naming by `raises` the earlier finding it raises again,
`new on fix` or `new on original`. On a first round every class is `new on original`. A tiny review's findings and the
consolidator's own criterion findings have none. A rejected decline's finding is `declined`. The review shows the class
beside each upheld finding.

Each finding a review holds has one id in the concert, `<lens>/F<n>`, `n` its position in the lens's reply, whatever id
the lens gave it. From round two the id goes behind `R<n>-`: `deep-lens/F1`, then `deep-lens/R2-F1`. A criterion the
consolidator raises is `consolidator/C1` the same way. The lens's own reply keeps its ids.

A merge target is a revived finding, or a held finding the verdict upholds and names a duplicate of nothing. A held
finding the verdict names a duplicate of a target is merged into it. One it upholds and names a duplicate of any other
id stands. So does one it does not uphold and names a duplicate of an upheld id no held or revived finding holds. It
takes that upholding's class. The review lists under `## Duplicates` only the findings merged.

The `Tally` carries its `round`, 1 for the first. `fix_until_clean` hands it to the next review as `earlierRound`, and
that review numbers one past it, whatever findings the round carried forward. `panel` and `tiered_review` take `earlier`
and `earlierRound` together or not at all, and take `owed` only with them.

The skeptic, the consolidator, the review and the next fix seat see only the concert id. So, given an earlier round, no
lens finding's id equals an earlier or owed one. The tally never drops or doubles a finding for its id: it fails, naming
the id, on a collision. It ignores an answer whose `finding` is no id of `earlier`.

Each `Owed` finding is one answered out-of-reach, in this round or an earlier one. So is a decline with no consolidator
in the next review; its `needs` gives the finding's location, issue and the fix seat's reason. It is carried forward as
`owed` and held for the owner, and the `Tally` rejects naming it. Once nothing else is upheld, `fixable` is false and
the loop runs no more fix rounds. The first review has no answers. A slice that ends with an owner item opens its PR as
a draft, with a notice naming the items.

A sighting on a file the whole change touched reaches a consolidator under `## sightings`. It rules on each as on a
lens's finding, under the same scope and grounds. The tally picks them by `path` alone, even in a later round whose
lenses read only the fix's patches:

- The tester's and the builder's, which `build` gives as `sightings`, and each repair's, which `repair_until_green`
  gives after those fed in, reach the next review. So does the fix seat's, with its gate's.
- A lens's and a skeptic's reach the consolidator of the same round, a lens's even when its skeptic stands down.
- The consolidator's own come after its ruling, so none is passed on. A defect it finds that breaks the spec is a
  criterion it rules not met.

Each passed sighting takes the concert id `sighting/S<n>`, behind `R<n>-` from round two. One the consolidator upholds
joins the upheld findings, lens `sighting`, with the class it gives. A review with no consolidator, at the tiny tier,
holds no sighting as a finding: it stays a sighting for the masterclass.

## Moves

- `challenged`: a lens and its `challenge` as one review member. The skeptic's rulings and sightings pass through a code
  step that settles ok when the skeptic stands down, so the lens's report still counts.
- `challenge`: a skeptic over any lens's findings, skipped when the lens settled ok. It takes the `lens` name and the
  `earlierRound`, and shows the skeptic each finding under its concert id, which its rulings name. It takes `grounds`,
  the rules a finding must cite, and `checklist`, which the lens ruled on. It is `inConcert` then `challengeConcerted`.
- `inConcert`: the code step that gives a lens's findings their concert ids. It is never guarded, so the skeptic it
  feeds stands down by its own guard. `challengeConcerted` is a skeptic over its output, so several skeptics, as in a
  vote, rule on one step's ids.
- `fix`: a builder fixing the findings a round upheld, in a lane extending its lane and continuing its session; it
  replies with its `answers`.
- `sealedBase`: one version of the target at a commit, else at `target.base`, sealed by a no-op check for a read lane.
- `reviewReads`: what a review's lenses read. It takes the `change` and the `spec`. `earlier`, when given, pairs the
  previous round's findings with its round. It also takes the fix seat's `answers`, the `owed` and `excused` findings
  and the builder's `brief` and the `sightings` of the seats before the review, when given. It returns the change's
  patches and the spec as attachments, and the relays.
- `tally`: the `Tally` of a review. It takes the reads its lenses read, each group of lenses, and a consolidator's task
  or a `session` to carry. Given `consolidators`, a list of names, the consolidator rules once per name, so none when it
  is empty. It owns the held node, the consolidator and the `delivered` count. The held node waits on the lens groups
  and on `earlierRound`, which numbers the held findings in the round after it. It lists a lens skipped by an
  unavailable input as unreviewed (ADR 0023), so a review no counted lens delivered rejects. It also takes the
  `checklist` the consolidator reads. With a consolidator, it picks the sightings it reads.

## Contracts

| Contract                  | Holds                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| ------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Finding`, `Findings`     | A lens's defect: `id`, `where`, `issue`, and `cites`, the guideline it breaks; none when clean                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `Rulings`                 | A skeptic's `holds` and `why` per concert id                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `Verdict`                 | A consolidator's `criteria`, each in one `state` (`met`, `not met` or `not checked`) with `shownBy`, `upholds`, the findings it keeps by id with their class, `duplicates`, each finding it merges into an upheld one, which the review lists under `## Duplicates`, and `declines`, its ruling on each finding the fix seat declined, `[]` when none, which the review lists under `## Declined`, accepted or rejected, with both reasons, a rejected one upholding the earlier finding again; a decline the verdict rules nothing on counts as rejected; a criterion ruled not met that no upheld finding or finding held for the owner shows is upheld as `consolidator/<id>`; one not checked never rejects, and the review lists it under `## Not checked` |
| `Unchecked`               | The criteria a verdict rules not checked, each `id` with its `evidence`; a tally carries it beside every `verdict`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `Upheld`                  | A finding a review held, under its concert id, with its `lens`, the skeptic's `why`, and its `class` when a verdict gave one                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `Tally`                   | What a review settles to: the `lane`, the builder's `session`, the `upheld` list, `delivered`, the lenses that delivered a review, `round`, 1 for the first, `owner`, the findings held for the owner, which the review lists under `## Needs the owner`, `excused`, the declines a consolidator accepted, and `fixable`, whether a fix round can still act                                                                                                                                                                                                                                                                                                                                                                                                     |
| `TestMap`                 | The tester's `pinned` requirements with test and `misses`, `deferred` and `untestable` ones                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `Brief`                   | A builder's `summary` and `gaps`, for the review seats                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `Sighting`, `Sightings`   | A seat's report's `path`, `text` and `cites`, for the next review's consolidator                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `Passed`                  | A sighting a review passes to its consolidator, under its concert `id`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `FixAnswer`, `FixAnswers` | A fix seat's answer to an upheld finding: `finding` by its id, `answer` `fixed`, `declined` or `out-of-reach`, and `why`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `Owed`                    | A finding the fix seat answered out-of-reach, or declined with no consolidator to rule on it, and what it `needs`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `Excused`                 | A finding whose decline a consolidator accepted, and its `why`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `Overrule`, `Overrules`   | A tester's test a builder rejects, and why                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `Answers`                 | A scout's answer per question: `grounded`, or `unsure` with what is `missing`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |

Read an agent's reply fields with `maestro ls <id> <instance> --json | jq .outputs`.

Code-node values: `toMarkdown`, `copyMarkdown`, `specOf`, `briefOf`, `heldOf`, `concertOf`, `ruledOf`, `passedOf`,
`tallyOf`, `tieredOf`, `gateOf`, `resultOf` and `answerOf`. `fill` fills prompt placeholders, `LENSES` holds each lens's
task, `ROLES` and `LENS_CHECKLISTS` its role and its checklist, and `atLeastOne` is an integer param of at least 1.
`maxRepairs` and `maxFixes` are the params of those names, for a composition built on the pack to reuse.

## Seats and profiles

| Seat                | Profile                 | Reply or output  | Instructions                    |
| ------------------- | ----------------------- | ---------------- | ------------------------------- |
| `builder`           | `classics/builder`      | the lane         | `instructions.md`, `testing.md` |
| `tester`            | `classics/tester`       | `map`: `TestMap` | `instructions.md`, `testing.md` |
| `lens`              | `classics/lens`         | `findings`       | `instructions.md`[^lens]        |
| `deepLens`          | `classics/deep-lens`    | `findings`       | the `lens` instructions         |
| `topLens`           | `classics/top-lens`     | `findings`       | the `lens` instructions         |
| `crossLens`         | `classics/cross-lens`   | `findings`       | the `lens` instructions         |
| `lensStandards`     | `classics/lens`         | `findings`       | the `lens` instructions         |
| `deepLensStandards` | `classics/deep-lens`    | `findings`       | the `lens` instructions         |
| `topLensStandards`  | `classics/top-lens`     | `findings`       | the `lens` instructions         |
| `skeptic`           | `classics/skeptic`      | `rulings`        | `instructions.md`               |
| `consolidator`      | `classics/consolidator` | `verdict`        | `instructions.md`               |
| `scout`             | `classics/scout`        | `answers`        | `instructions.md`               |
| `planner`           | `classics/planner`      | `plan`           | `instructions.md`               |
| `agent`             | `classics/agent`        | the call's       | `instructions.md`               |

[^lens]:
    Each lens's task holds a checklist drawn from `skills/`, which it rules on item by item; `LENSES` holds the tasks.

`scout` and `planner` serve no composition of the pack; they are seats for compositions built on it. No profile attaches
guidance: each seat's instructions carry what its one job needs, and `builder` and `tester` share `profiles/testing.md`
([ADR 0018](../../docs/adr/0018-the-graph-gives-guidance-and-the-agent-never-picks-it.md)). The text under `skills/` is
the source those instructions and checklists are written from, adapted from Matt Pocock's skills under the MIT license
in `skills/LICENSE`, each copy recorded in `skills/UPSTREAM.md`; no profile reads it. A profile may name files anywhere
inside its namespace directory, here `profiles/`; copy the whole `profiles/` to shadow the pack.

Config can add to a profile from anywhere:
`profiles.classics/builder.instructions: !append [.maestro/instructions/builder.md]`. A relative path resolves against
the config layer's base directory. See the host-repo README, Profiles.

Each `profile.yaml` sets limits: `builder` 45 minutes and 30M tokens, the lens profiles, `skeptic`, `consolidator` and
`tester` 20 minutes and 10M tokens, the others none. None sets a `context` policy, so the harness compacts on its own
terms; set one in config as `profiles.classics/<name>.context`. Lenses run on the `lens` profile's model and skeptics on
the `skeptic`'s. Pick models of different families, since a skeptic of the lens's family tends to share its blind spots.
In a tiered review, set each tier's seat to a stronger model than the last, and `cross-lens` to another family than
`top-lens`. A standards seat runs its tier's profile until `seats.<pack>/tiered_review/<seat>` rebinds it to its own.

## Params

| Composition          | Param            | Type                                         | Default   | What it is                                                                                                          |
| -------------------- | ---------------- | -------------------------------------------- | --------- | ------------------------------------------------------------------------------------------------------------------- |
| `build_then_repair`  | `request`        | text                                         | required  | What to build                                                                                                       |
|                      | `maxRepairs`     | integer, at least 1                          | 2         | The most repairs before the checks count as red                                                                     |
| `build_then_review`  | `request`        | text                                         | required  | What to build                                                                                                       |
|                      | `maxFixes`       | integer, at least 1                          | 2         | The most fix rounds after a review upholds findings                                                                 |
| `repair_until_green` | `maxRepairs`     | integer, at least 1                          | 2         | As above; a composition that uses it sets its own                                                                   |
|                      | `checks`         | list of `target.checks` names                | none      | The checks the repair agent may run on its repair                                                                   |
|                      | `fix`            | name in `target.checks`                      | none      | Runs before each check and recheck, to fix what a script can; judged by the check that follows, which runs it again |
| `panel_review`       | `request`        | text                                         | required  | What the change must do                                                                                             |
|                      | `change`         | lane ref, `<concert id>.<instance id>`       | optional³ | The lane version under review                                                                                       |
|                      | `revs`           | git revisions: `A..B`, `C^!` or `B`          | optional³ | The target commits under review                                                                                     |
|                      | `lenses`         | list of `correctness`, `spec`, `tests`       | all three | The lenses to rule through, each once                                                                               |
| `panel`              | `lenses`         | map of lens name to task text                | the three | The lenses to rule through, as `panel_review`'s but named by task text, not by lens name                            |
|                      | `skeptics`       | boolean                                      | true      | A skeptic rules on each lens's findings; false leaves the consolidator to rule on all of them unverified            |
|                      | `consolidate`    | boolean                                      | true      | A consolidator rules on the held findings; false needs a `session`                                                  |
|                      | `grounds`        | text                                         | empty     | The rules a finding must cite, held by the skeptics and the consolidator                                            |
|                      | `checks`         | list of `target.checks` names                | none      | The checks the lenses may run                                                                                       |
|                      | `gated`          | boolean                                      | false     | The target's checks already passed on the change: the lenses run none and are told so                               |
| `tiered_review`      | `tiny`           | integer, at least 1                          | 20        | The most changed lines of a tiny change                                                                             |
|                      | `small`          | integer, at least 1                          | 200       | The most changed lines of a small change                                                                            |
|                      | `medium`         | integer                                      | 800       | The most changed lines of a medium change; `tiny`, `small`, `medium` and `large` must rise                          |
|                      | `large`          | integer                                      | 2000      | The most changed lines of a large change; a bigger one is xlarge                                                    |
|                      | `ignore`         | list of globs                                | listed⁴   | Paths whose changed lines do not count                                                                              |
|                      | `floor`          | `tiny`, `small`, `medium`, `large`, `xlarge` | none      | The tier a review is at least, however small the change                                                             |
|                      | `grounds`        | text                                         | empty     | The rules a finding must cite, held by the lenses and the consolidator; a lens reads them at tiny                   |
|                      | `checks`         | list of `target.checks` names                | none      | The checks the lenses may run                                                                                       |
|                      | `gated`          | boolean                                      | false     | The target's checks already passed on the change: the lenses run none and are told so                               |
| `review_change`      | `request`        | text                                         | required  | What the change must do                                                                                             |
|                      | `change`, `revs` | as `panel_review`                            | optional³ | The lane version or target commits under review                                                                     |
| `task`               | `prompt`         | text                                         | required  | What the agent is to do                                                                                             |
|                      | `write`          | boolean                                      | false     | Runs the agent in a fresh lane and leaves its change as a changeset                                                 |
|                      | `base`           | git revision                                 | none      | The commit the agent's lane is cut at; not with `revs`                                                              |
|                      | `revs`           | as `panel_review`                            | none      | The target commits the agent reads; not with `base` or `write`                                                      |
|                      | `attach`         | list of file paths                           | none      | Files the agent reads, each its own attachment, in order                                                            |
|                      | `checks`         | list of `target.checks` names                | none      | The checks the agent may run                                                                                        |
| `check`              | `change`, `revs` | as `panel_review`                            | none      | The lane version or target commits to check, at most one; the target's base when neither                            |
| `fix_until_clean`    | `maxFixes`       | integer, at least 1                          | 2         | The most fix rounds after a review upholds findings                                                                 |
|                      | `checks`         | as `repair_until_green`                      | none      | Forwarded to `repair_until_green`, and the checks of the `fix` move                                                 |
|                      | `grounds`        | as `tiered_review`                           | unset     | Forwarded to `tiered_review` when set                                                                               |
| `test_first`         | `request`        | text                                         | required  | What to build                                                                                                       |
|                      | `checks`         | list of `target.checks` names                | none      | The checks the tester and the builder may run                                                                       |
| `build`              | `request`        | text                                         | required  | What to build                                                                                                       |
|                      | `testFirst`      | boolean                                      | false     | A tester pins the spec in tests before the builder builds                                                           |
|                      | `checks`         | list of `target.checks` names                | none      | The checks the builder, and the tester when `testFirst`, may run                                                    |

³ Exactly one of `change` and `revs`. `revs` is resolved against the target once, as the concert starts: `B` alone runs
from `target.base`, and the commits must be one linear series, with no merge.

⁴ `**/*.lock`, `**/*.lockb`, `**/package-lock.json`, `**/pnpm-lock.yaml`, `**/dist/**`, `**/*.generated.*` and
`**/*.min.*`.

## Recipes

`src/recipes.ts` holds five compositions of these blocks as test fixtures to copy from, not exports:

- fix ladder: fix rounds on a cheap builder seat, then a gated, reviewed fix on a stronger one while their last tally is
  `fixable`. The strong panel takes the owner's items as `owed` and the accepted declines as `excused`. The ladder ends
  in the last tally that ran, and fails when the strong builder fails or its panel ends with no tally.
- lens fusion: the same lens on two harness families, a skeptic over each, one tally over both; `gated` as `panel`'s.
- ruling vote: three skeptics over one lens, a finding standing when most hold it.
- audit sweep: a lens per area over the base, with no change under review.
- plan review: a planner writes the plan, and the panel rules on it over `sealedBase`.

## Testing

To reproduce a bug here, add a throwaway case to `src/*.test.ts` and run it with `bun test`. Remove it when you are
done. Two routes reach the code:

- Code node directly. Import `tallyOf` and `concertOf` from `@maestro/classics/code`. `tallyOf(args, ctx)` takes a
  context of `{ scratch: mkdtempSync(...) }` and returns the tally, or a rejection that holds it.
  `concertOf({ findings, lens, earlierRound? })` takes no context and names each finding by its concert id.
- Recipe or pattern. Call the `performed(name, exported, scripted)` helper in `src/classics.test.ts`. It is local to a
  describe block there, not a pack export. It runs `name` on the stub harness. `scripted` maps each instance id to its
  output, and the result holds the concert `id` and its `ls` listing.
