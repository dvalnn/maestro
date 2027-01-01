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

A consumer takes the layer it needs: perform an entry, `use` a pattern in its own composition, or call a move or seat
among its own nodes. `@maestro/classics`, in `src/index.ts`, exports what a composition is built from.
`@maestro/classics/code` exports every function the pack's code nodes run. The loader finds such a function by name in
the entry it loads. So a pack or composition file that uses these blocks adds `export * from "@maestro/classics/code"`,
and the pack itself is built from `src/pack.ts`, which exports both.

`linesOf` and `mailDiff` (in `src/patch.ts`) count a changeset's lines per path and give one patch mail's diff.

## Entries

| Entry               | What it does                                                                                                       | Profiles                                                                             |
| ------------------- | ------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------ |
| `build_then_repair` | Builds the request in a fresh lane, repairs until the checks pass, leaves a patch series                           | `builder`², `tester`¹                                                                |
| `build_then_review` | Builds the request, then repairs and reviews by tiered review, fixing what it upholds                              | `builder`², `tester`¹, `lens`, `deep-lens`, `top-lens`, `cross-lens`, `consolidator` |
| `fix_findings`      | Fixes the findings in a file on a fork of a recorded lane, repairs until the checks pass, with no review           | `builder`²                                                                           |
| `panel_review`      | Rules on a change through each lens, a skeptic over each lens's findings, then tallies                             | `lens`, `skeptic`, `consolidator`                                                    |
| `review_change`     | Rules on a change through the lenses its size picks, on a checklist from the paths it touches, then tallies        | `lens`, `deep-lens`, `top-lens`, `cross-lens`, `consolidator`                        |
| `task`              | Runs one agent on the prompt, with no gate, repair or review                                                       | `agent`                                                                              |
| `check`             | Runs every check of `target.checks`, with no agent                                                                 | none                                                                                 |
| `masterclass`       | Merges concerts' lessons, obstacles and sightings into proposals, one Markdown file each                           | `planner`                                                                            |
| `digest`            | Draws one HTML page of a day's changes, decisions and open questions from a JSON file, worded by one agent or none | `agent`                                                                              |

¹ Under `classics.build.testFirst`, unless the entry's `tests` is false. ² `builder-untested` when the entry's `tests`
is false.

Example: `maestro perform classics.build_then_review --request "<what to build>" -c classics.build.testFirst=true`.

Both build through `build`: set `classics.build.testFirst` for tests first. `build_then_review` is `build_then_repair`
with a review: `fix_until_clean` over the build, ending in a patch series. The lenses judge the request, with the
tester's map and the builder's overrules when `classics.build.testFirst`. Tune the review in config under
`classics.tiered_review.*`; every composition's params, with types, defaults and descriptions, are in
`maestro rep classics.<composition>`. The concert settles `rejected`, with the series left, while the last review
upholds a finding or delivered no review. While it upholds a finding, its reason leads with the upheld count and each
class's count, as `maestro ls <concert>` shows for each round.

For a target with no test suite, set `tests: false` on the entry, as `classics.build_then_review.tests`. Its builders
then seat `classics/builder-untested`, with no test loop, and no tester sits even under `testFirst`. The entry forwards
`tests` to every pattern it uses, so a key under a pattern, such as `classics.build.tests`, does not reach it. Config
for `classics/builder` does not reach `classics/builder-untested`, which needs its own runtime, instructions and
attachments.

The reviews take `tests` too: `tiered_review` leaves the tests section out of every checklist, and `panel_review` seats
no tests lens, even where `lenses` names it. `review_change` reaches it as `classics.tiered_review.tests`.

### Fixing findings in a recorded lane

`fix_findings` finishes a change that a review rejected, with one fix agent and the target's checks. It forks the lane
version `--change` names, so that lane stays as it was and can take several fixes. The agent runs in a fresh session. It
reads the whole `--findings` file, as each repair does. A finding it leaves unfixed is in its report, with the reason:
`maestro ls <concert> fix --json | jq .report.gaps`.

The changeset holds the earlier change, the fix and any repairs. When the checks are still red after `maxRepairs`
repairs, the concert settles `rejected` with no changeset. Set `maxRepairs` and `tests` under `classics.fix_findings`.
The `fix` and `checks` params of its repairs still come from `classics.repair_until_green`.

To finish a rejected `build_then_review`, read two of its steps:

```sh
LANE=$(maestro ls <concert> result --json | jq -r .inputs.lane)
maestro ls <concert> outcome --json | jq .outputs.upheld > findings.md
maestro perform classics.fix_findings --change "$LANE" --findings findings.md
```

`LANE` is `null` when that concert's checks stayed red, as it then has no `result`. An empty list in `findings.md` means
that no finding is upheld. The fix agent runs on an empty file too, so add what to fix first.

`outcome` gives each upheld finding as JSON, with its location and issue, and the file takes that JSON as it is. You can
add findings of your own to it. For a finding held for the owner, `.inputs.owner` gives only its id and what it needs.
Write that finding, its location and your ruling into the file in your own words.

A `resume` with a higher `maxFixes` fits better when a finding is still upheld and you want more rounds with a review.
It takes no text of yours. When only findings held for the owner remain, it starts no round.

No review runs on the fix. To review the result, run `review_change` with the new lane as `--change` and what the change
must do as `--request`. The `LANE` command above gives the new lane from the `fix_findings` concert.

### Tasks, checks and other entries

`task` runs its agent in a read lane on the target's base, or on the commits `--revs` names, and leaves no changeset.
With `--write`, it runs in a fresh lane and leaves the agent's change as the concert's changeset. `--base` cuts either
lane at a commit. `--revs` takes neither `--base` nor `--write`. `--checks` names the checks the agent may run, in
either mode. Here and below, the target's base includes the seed when config sets `target.seed`; `--base` leaves it out.

The agent writes its answer to `reply.md` in its outbox, which `maestro artifact` reads. In read mode the agent is the
result; with `--write`, the `outcome` node carries the changeset and the reply. Each `--attach` file mounts read-only as
`attached_<n>`, numbered from 1 in the order given, with the file's last extension. A profile that
`seats.classics/task/agent` rebinds to hides a file whose name one of its own attachments takes.

`panel_review` and `review_change` take exactly one of `change` (a lane ref, `<concert id>.<instance id>`) and `revs`;
`check` takes at most one. `revs` is resolved against the target once, as the concert starts: `B` alone runs from
`target.base`, and the commits must be one linear series, with no merge.

`check` runs the checks on the lane version `--change` names or the commits `--revs` names, read-only, else on the
target's base. It settles as its worst check: failed when one cannot run, else rejected when one rejects. It keeps the
checks' log and output directory in every outcome.

`masterclass` runs its `planner` in a read lane on the target's base and leaves no changeset. It reads `--lessons`, and
`--reports` and `--backlog` when given, each under `## <concert id> · <tour>` headings, with ` · read` ending the
heading of a concert an earlier masterclass read. The planner merges them into `Promotion`s and drops one that the
backlog's open work already covers. The `kept` step then drops a proposal that cites no unread concert, as the
`Masterclass` contract says. A target that starts with `/` or holds `..` fails the planner's reply.

The `proposals` node writes one Markdown file per kept proposal, in the planner's order, to the `files` output. Each
file holds the proposal's title, kind, target, body, lessons, reports, concerts and `after`. The node also outputs the
kept proposals as a `Masterclass`. It files no issue, so `after` is empty in both, with or without `--backlog`.

A file's name is the proposal's position from 1, then `-`, then its target, then `.md`, as `01-docs-adr.md` for
`docs/adr/`. The position is two digits, wider past 99 proposals. The name writes each `/` and each NUL of the target as
`-`, and drops a trailing `/`. A name longer than 255 bytes cuts its target part, before any character the cut would
split, and keeps the position and `.md`.

```sh
maestro perform classics.task --prompt "Explain this diff" --revs HEAD^! --attach notes.md
maestro perform classics.check --revs main..feature
maestro perform classics.masterclass --lessons lessons.md --reports reports.md --backlog backlog.md
```

### The daily digest

`digest` draws a page on which an owner can check each line of a day at its source. A project gathers the facts into one
JSON file, the day file, and the entry draws the page from it:

```sh
maestro perform classics.digest --day day.json
maestro artifact show <concert> page --path
```

The `page` output is a list of one HTML file. It is empty on a quiet day, one with no item but notes. A file that breaks
the form below settles `rejected`, and its reason names the item and the fault. A file that is not JSON is refused
before the concert starts.

On a day with a shipped, moved or decided item, one `agent` seat reads the day file in a read lane on the target's base.
So the entry needs a `target` and a runtime for `classics/agent`, as `task` does. Any other day, or a refused file,
starts no agent.

With `--no-words` the graph holds no agent, so the entry needs no runtime and no profile. The page holds the facts
alone, each decision in full, and the same day file draws the same page.

The agent groups the changes into topics and words them and the decisions, and the page lays its reply over the facts:

- A topic has the agent's title and text. One line may cover several items, and then shows the sources of each, and the
  tag of each decision. A line that cites a `note` shows its sources too.
- A section that holds the agent's words says "Claimed: an agent's words" once: "What changed", each topic's page and
  the decisions. A row in its source's words stands under the same line. Links, tags, counts, times and states come from
  the day file alone, and the agent's text is plain text, but for backticks. What waits keeps its source's words.
- A line over decisions can mark them as `small`. They then stand under one line that gives their number and opens in
  place, with no script. Each keeps its tag, its words and its links. A decision not marked is shown in full.
- A change stays in the first topic that names it, or one that shares a ticket or a drawn line with it. A change no
  topic names falls into the topic of its `group`, in its source's words.
- A line is left out, and counted in the front part, when it names an unknown item or one of another kind, or notes
  alone. What it names keeps its source's words.
- A line that names an item an earlier line took is left out too. Its other items keep their source's words, and the
  front part counts it when it has any.
- When the agent fails, the concert still settles `ok`. The page holds the facts alone, and its front part says that no
  agent worded the day.

| Day field | Holds                                                              |
| --------- | ------------------------------------------------------------------ |
| `project` | The project's name                                                 |
| `date`    | The day in the project's own time zone, such as `2026-12-25`       |
| `asOf`    | When the facts were read                                           |
| `items`   | The facts, in the order the page numbers and lists them            |
| `mention` | Optional: opens a copied text whose answers are all for one ticket |
| `foot`    | Optional: one line for the foot of the front part                  |

| Item field | Holds                                                              |
| ---------- | ------------------------------------------------------------------ |
| `id`       | A name unique in the file, which the page never shows              |
| `kind`     | One of the kinds below                                             |
| `at`       | When it happened, or `null` when the source gives no time          |
| `about`    | The tickets it belongs to, or `[]` when no source states one       |
| `sources`  | Each a `label` and an `http` or `https` `url`. One needs the `url` |
| `title`    | Its headline                                                       |
| `body`     | Optional: more text                                                |
| `group`    | Optional: its topic                                                |

| Kind      | Means                    | Own fields                                                        |
| --------- | ------------------------ | ----------------------------------------------------------------- |
| `shipped` | A change that landed     | `was` and `now`, both optional                                    |
| `moved`   | Worked on, not landed    | `state`                                                           |
| `decided` | A decision, as claimed   | `undo`, optional                                                  |
| `waits`   | A question for the owner | `options`, and the optional `name`, `text` and `recommend`        |
| `pending` | Waits, nothing to answer | None. The `body` says what it waits for                           |
| `note`    | A fact for reference     | None. The page shows its sources only beside a line that cites it |

- **Times** are ISO 8601 with the project's own offset. The page and the copied text show their hours and minutes in
  that offset, such as `21:05`. A time on another date than the day's own has that date before it: `1 January, 07:00`.
- **Backticks** in a pair show the text between them as code on the page. No other Markdown is drawn.
- **`about`** sets an item's topic and the ticket of a copied answer. The page names a ticket only through `sources`.
- **`waits`** items are open, and each takes an answer on the page. A question with no `options` still takes one in the
  reader's own words. A `pending` item is one linked line after the questions, with no answer field.
- **`options`** each have a `label`, a `text` and an optional `effect`. `recommend` has the `label` of one of them and a
  `why`.
- **`name`** is what the ticket calls the question, such as `Q2`. It opens the copied answer.
- **Topics** hold the shipped and moved items. Changes that share a ticket, directly or through others, stay in one
  topic, that of the first `group` among them. A change with no `group` to take falls into `Other`. This is the topic of
  a change the agent leaves out.
- **Tags** number the questions `A1`, `A2` and the decisions `D1`, `D2`. The copied text uses them.

The page loads nothing from outside its file, and shows every fact with scripts off. Its look is in `src/digest/`.

#### A day file from `git log`

This example prints the day file of one date, with each commit of that day as a `shipped` item. It needs no forge and no
AI. Copy and change it: it is no part of the pack, and nothing promises its form. Each item needs a linked source, so
set `commits` to where your commits can be read. Save it as `git-day.ts` and run it in a repository:

```ts
import { basename } from "node:path";
import type { Day } from "@maestro/classics";

const date = process.argv[2];
if (!date) throw new Error("usage: bun git-day.ts YYYY-MM-DD");
// The address of your pages of a commit. This one leads nowhere.
const commits = "https://example.org/commit/";

// Commit times are read in the machine's time zone, which `TZ` sets.
const log = Bun.spawnSync([
  ...["git", "log", "--reverse", "-z", "--no-show-signature"],
  ...["--date=iso-strict-local", "--format=%h%x01%cd%x01%s%x01%b"],
]);
if (!log.success) throw new Error(log.stderr.toString());

const items = log.stdout
  .toString()
  .split("\0")
  .filter(Boolean)
  .map((commit) => commit.split("\x01"))
  .filter(([, at]) => at?.startsWith(date))
  .map(([hash = "", at = "", title = "", body = ""]) => ({
    kind: "shipped" as const,
    id: hash,
    at,
    about: [],
    sources: [{ label: hash, url: commits + hash }] satisfies Day["items"][number]["sources"],
    title,
    body: body.trim(),
  }));

const now = new Date();
const ahead = -now.getTimezoneOffset();
const two = (n: number) => String(Math.trunc(n)).padStart(2, "0");
const offset = `${ahead < 0 ? "-" : "+"}${two(Math.abs(ahead) / 60)}:${two(Math.abs(ahead) % 60)}`;
const local = new Date(now.getTime() + ahead * 60_000).toISOString();

const day: Day = {
  project: basename(process.cwd()),
  date,
  asOf: `${local.slice(0, 19)}${offset}`,
  items,
};
console.log(JSON.stringify(day));
```

```sh
bun git-day.ts 2026-12-25 > day.json
maestro perform classics.digest --day day.json --no-words
```

## Patterns

| Pattern              | What it does                                                                                                                 | Ports                                                                                                                                   | Profiles                                                                  |
| -------------------- | ---------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| `repair_until_green` | Checks a lane, then repairs in the builder's session while red                                                               | `lane`, `session`, `spec`, `sightings`¹                                                                                                 | `builder`³                                                                |
| `panel`              | Rules through a lens per name, a skeptic over each, a consolidator; ends in a `Tally`                                        | `change`, `spec`, `session`¹, `earlier`¹, `earlierRound`¹, `owed`¹, `excused`¹, `names`¹, `brief`¹, `sightings`¹                        | `lens`, `skeptic`², `consolidator`²                                       |
| `tiered_review`      | Rules through the lenses the change's size picks, on a checklist, a consolidator; ends in a `Tally`                          | `change`, `spec`, `session`¹, `earlier`¹, `earlierRound`¹, `answers`¹, `owed`¹, `excused`¹, `brief`¹, `sightings`¹, `since`¹, `output`¹ | `lens`, `deep-lens`, `top-lens`, `cross-lens`, `consolidator`             |
| `fix_until_clean`    | Loops `repair_until_green` and `tiered_review`; while the `Tally` is `fixable`, a builder fixes and answers                  | `lane`, `session`, `spec`, `brief`, `sightings`¹                                                                                        | `builder`³, `lens`, `deep-lens`, `top-lens`, `cross-lens`, `consolidator` |
| `test_first`         | A tester pins the spec in tests and maps them; a builder extends its lane to pass them                                       | `spec`                                                                                                                                  | `tester`, `builder`                                                       |
| `build`              | Builds the request in a fresh lane, after a tester as `test_first` does when `testFirst`; gives what `fix_until_clean` takes | `spec`                                                                                                                                  | `builder`³, `tester`²                                                     |

¹ Optional. ² Not used when its param, `skeptics`, `consolidate`, `testFirst` or `tests`, is false. ³ `builder-untested`
when `tests` is false.

`panel` takes `lenses`, a map of lens name to role text, `checklists`, `skeptics`, `consolidate`, `grounds`, `checks`
and `gated`, described in `maestro rep classics.panel`. Without `skeptics`, no skeptic runs and the consolidator rules
on every finding unverified. Without `consolidate`, no consolidator runs and it needs a `session`. A lens task is a role
and the checklist sections it rules on: `correctness` rules on `correctness`, `design` and `smells`, `spec` on `spec`
and `tests` on `tests`.

`earlier` is the previous round's `Upheld`, which each lens and the consolidator read, and `earlierRound` that round's
number; `names` sets the lenses at run time, of the `lenses` given. `owed` and `excused` are as in `tiered_review`. Its
`Tally` rejects while a finding is upheld or owed, or when no lens delivered a review, so `ok` means clean. A panel with
no consolidator shows the owed findings only in its `Tally`. A lens cut off at its limit delivered no review. Its
findings count only without `skeptics`, since no skeptic ruled on them; a cut-off skeptic drops its lens's findings too.

`checklists` maps a lens name to the checklist it rules on. A lens with an entry gets its role, that checklist, then the
closing instructions. One without gets its `lenses` text as its whole task. A `checklists` name that is no lens is
ignored. A `lenses` value under a default lens name that holds a full task gets that lens's default checklist appended,
unless its `checklists` entry is set too.

While any lens has a checklist, each skeptic reads under `## checklist` the one of the lens it challenges, or that the
lens rules on none. The consolidator reads each lens's checklist under its name. The consolidator of `tiered_review`
reads the sections picked.

`tiered_review` runs one `changeset` of the change through a selector, the `tier` step, which counts the lines changed
outside the `ignore` globs, a rename's old path counting none, and picks the tier: `tiny` up to `tiny` lines, `small` up
to `small`, `medium` up to `medium`, `large` up to `large`, `xlarge` above; `floor` raises it. The tier seats its
lenses, each a `parMap` of at most one: `lens` at tiny and small, `deep-lens` at medium, `top-lens` at large, `top-lens`
and `cross-lens` at xlarge. Beside each of `lens`, `deep-lens` and `top-lens` sits its standards lens on the same
profile: `lens-standards`, `deep-lens-standards` and `top-lens-standards`. The selector splits the checklist in two
halves. The behaviour lenses, `cross-lens` among them, rule on `correctness` and `spec` always, then `tests` when the
change touches a test path and `tests` is not false. The standards lenses rule on `design`, `smells`, `docs` and
`agent-doc`, and on any coding standards the shared profile carries.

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
behaviour lens delivered a review: a standards lens alone never counts. A lens cut off at its limit delivered none, and
the findings it handed in still count. The tally fails, upholding nothing, when two findings share a concert id, whether
from `earlier`, `owed`, `excused`, the held findings, the sightings or the criteria. It also fails on a criterion id
that begins with `R<n>-`. `fix_until_clean` reviews only what its gate passed, so it sets `gated`.

`output` is the output directory of the checks that ran on `change`. It attaches when `evidence` names a check. Each
lens and the consolidator then read every check's files at `/in/evidence`. Their tasks tell them to read the named
checks' output there, not run them. Without `output`, as in `review_change`, `evidence` changes nothing.
`fix_until_clean` gives each round its gate's `output`, unless it has a [second gate](#a-second-gate).

`ran` is a text that names what else passed on `change`, besides the target's checks. Each lens's task states it after
the claim of `gated`. `fix_until_clean` sets it only for a second gate.

`since` is a lane version `change` extends. Given it, the patches the lenses read hold only what changed after it; they
still read the whole lane. The consolidator gets the same patches, with no scope rule. The seats, the checklist and the
`tier` follow the whole change. `fix_until_clean` gives `since` from the second round on, so a later round's lenses rule
on what the fix changed, besides the earlier findings.

`build` takes the request as `spec`, so only a composition `use`s it. It returns the `lane`, the builder's `session`, a
`spec` of the request, then the tester's map and the builder's overrules when `testFirst`, the `brief`, and the tester's
and the builder's `sightings`: the ports of `fix_until_clean`. The tester joins `build`'s own scope, so its builder is
`build/build` either way, and an encore that turns `testFirst` off continues that builder's session.

`fix_until_clean` forwards `tests` and `checks` to `repair_until_green`, `tests` and `grounds` to `tiered_review`. It
runs at most `maxFixes` fix rounds; a param it leaves unset stays the callee's own. So `classics.tiered_review.*`
reaches it, but for `tests`, `checks` and `gated`. Of `classics.repair_until_green.*` the `maxRepairs` and `fix` params
do. `test_first` gives the built lane and the tester's `TestMap`; its builder replies with the `Overrules` of any test
it rejects.

The fix seat of `fix_until_clean` replies with `FixAnswers`: one answer per finding under `## upheld`. An answer is
`fixed`, `declined` with the reason, or `out-of-reach` with what it needs. The next round's `tiered_review` takes them
as `answers`, with the `owed` and `excused` findings. Each lens and the consolidator read them all.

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

`fix_until_clean` hands the `Tally`'s `round` to the next review as `earlierRound`, which numbers one past it. `panel`
and `tiered_review` take `earlier` and `earlierRound` together or not at all. They take `answers`, `owed` and `excused`
only with them, and refuse a carried port fed alone by name.

The skeptic, the consolidator, the review and the next fix seat see only the concert id. So, given an earlier round, no
lens finding's id equals an earlier or owed one. The tally never drops or doubles a finding for its id: it fails, naming
the id, on a collision. It ignores an answer whose `finding` is no id of `earlier`.

A skeptic's ruling on an id that is none of its lens's concert ids fails the review at its `findings` step. The error
names the id and the lens. It says the `lens` or `earlierRound` given to `challenge` differs from the review's.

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

### A second gate

A test that cannot be a target check, such as one on a board or a device farm, can still run before every review. Write
it as a composition and hand it to `fixUntilCleanWith`, which returns a `fix_until_clean` that runs it in every round:

```ts
const reviewed = use(fixUntilCleanWith(boardTests), built, { params: { maxFixes: 3 } });
```

The second gate takes the ports of `repair_until_green`: the builder's `session`, the `spec`, and the `lane` and
`sightings` of the target-check gate. It returns a node whose outputs hold a `lane` and `sightings`, and compose refuses
one that does not. It reads its own params from config. When it rejects, the round ends as when the target's checks stay
red, with no review.

The lane it gives must be one on which the target's checks and its own test both last ran green. So a second gate that
repairs runs both again after each change, inside its own loop. `fix_until_clean` does not check this.

The review takes the second gate's `lane` and `sightings`. It reads no check output, even under `evidence`, since that
output may describe an older tree. Its `ran` is the second gate's `doc`, or its name when it has none, so write a `doc`
that says what the gate tests. `fixUntilClean` is `fixUntilCleanWith()`, with no second gate.

## Moves

The moves are in `src/moves.ts`: `challenged` (a lens and its `challenge` as one review member), `challenge`,
`inConcert`, `challengeConcerted`, `fix`, `fileOf`, `sealedBase`, `reviewReads` and `tally`. `reviewReads` and `tally`
take the fix seat's `answers`, the `owed` findings and the `excused` declines only inside the `earlier` round, and
refuse them outside it.

`tally` adds the `findings` step first, which gathers what its groups of lenses found, and the tally itself last, named
`tally` unless `label` renames it. With a `consolidator`, two steps come between them: `sightings`, which picks the
sightings to pass on, and the `consolidator` seat. Given `consolidators`, that seat runs inside a `parMap` named
`consolidate`.

## Contracts

| Contract                   | Holds                                                                                                                                                                                                                                                                                                                                                                                                        |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `Finding`, `Findings`      | A lens's defect: `id`, `where`, `issue`, and `cites`, the guideline it breaks; none when clean                                                                                                                                                                                                                                                                                                               |
| `Rulings`                  | A skeptic's `holds` and `why` per concert id                                                                                                                                                                                                                                                                                                                                                                 |
| `Verdict`                  | A consolidator's `criteria` (each `met`, `not met` or `not checked`, with `shownBy`), `upholds` by id with class, `duplicates` merged into an upheld one, and `declines`, its ruling on each declined finding; the review lists duplicates, declines and not-checked criteria under their own headings. A criterion ruled not met with no upheld or owed finding showing it is upheld as `consolidator/<id>` |
| `Upheld`                   | A finding a review held, under its concert id, with its `lens`, the skeptic's `why`, and its `class` when a verdict gave one                                                                                                                                                                                                                                                                                 |
| `Tally`                    | What a review settles to: the `lane`, the builder's `session`, the `upheld` list, `delivered`, the lenses that delivered a review, `round`, 1 for the first, `owner`, the findings held for the owner, which the review lists under `## Needs the owner`, `excused`, the declines a consolidator accepted, and `fixable`, whether a fix round can still act                                                  |
| `TestMap`                  | The tester's `pinned` requirements with test and `misses`, `deferred` and `untestable` ones                                                                                                                                                                                                                                                                                                                  |
| `Brief`                    | A builder's `summary` and `gaps`, for the review seats                                                                                                                                                                                                                                                                                                                                                       |
| `Sighting`, `Sightings`    | A seat's report's `path`, `text` and `cites`, for the next review's consolidator                                                                                                                                                                                                                                                                                                                             |
| `Passed`                   | A sighting a review passes to its consolidator, under its concert `id`                                                                                                                                                                                                                                                                                                                                       |
| `Owed`                     | A finding the fix seat answered out-of-reach, or declined with no consolidator to rule on it, and what it `needs`                                                                                                                                                                                                                                                                                            |
| `Excused`                  | A finding whose decline a consolidator accepted, and its `why`                                                                                                                                                                                                                                                                                                                                               |
| `Overrule`, `Overrules`    | A tester's test a builder rejects, and why                                                                                                                                                                                                                                                                                                                                                                   |
| `Answers`                  | A scout's answer per question: `grounded`, or `unsure` with what is `missing`                                                                                                                                                                                                                                                                                                                                |
| `Promotion`, `Masterclass` | A proposal: `target, title, body, kind, lessons, reports, concerts, after`. A `Masterclass` holds `proposals`, which `settle` trims to concerts the reports and lessons name, dropping one with none or only those marked `· read`.                                                                                                                                                                          |
| `Call`                     | A decision asked of a person: `ask`, one to four `options`, each with `label`, `text`, `effect` and `reversible`, an optional `recommend` with `label` and `why`, and `context`, a list of `topic` and `text`                                                                                                                                                                                                |
| `Day`                      | The facts of one day, which `digest` draws; a type alone. See [The daily digest](#the-daily-digest)                                                                                                                                                                                                                                                                                                          |

Read an agent's reply fields with `maestro ls <id> <instance> --json | jq .outputs`.

`toMarkdown`, `briefOf`, `settle`, `callText` and `callMarkdown` are code-node functions for a composition's own nodes,
in both exports. In `@maestro/classics/code` alone are those the pack's own steps run: `answerOf`, `checkDay`,
`concertOf`, `copyMarkdown`, `digestOf`, `gateOf`, `heldOf`, `passedOf`, `proposalsOf`, `resultOf`, `ruledOf`, `specOf`,
`tallyOf` and `tieredOf`, and `groupPorts`, which names the two ports a group of `heldOf` takes. `classOf` tells a test
path from a source path, `lensLead` opens a lens's task, and `gated` is the param of that name. `TARGET` is the pattern
a proposal's `target` matches, and `KINDS` its `kind`s. `fill` fills prompt placeholders, `LENSES` holds each lens's
task, `ROLES` and `LENS_CHECKLISTS` its role and its checklist, and `atLeastOne` is an integer param of at least 1.
`maxRepairs` and `maxFixes` are the params of those names, for a composition built on the pack to reuse.

### A call

A seat replies with a `Call`, or a code node builds one. Its question, option texts, effects and reason take at most 100
characters each. A label is one word of at most 20, and each option needs its own. The host asks a seat to correct a
reply past a limit.

- `callText({ call })` gives `text` and `labels`. Pass `text` as an input that the approval's prompt shows, as in
  `approval("{call}", { in: { call: text }, answer: labels })`. At the limits, all but the context fits the first 80x24
  screen of `maestro approval`. Wide characters, a word over 20 characters or a header over one line can take more.
- `callMarkdown({ call })` gives `markdown`, with the context in a closed fold. HTML in a field shows as text. The
  composition posts it, as the pack writes to no forge.

Both say when an option is not reversible, and when the recommendation names no option.

## Seats and profiles

| Seat                | Profile                     | Reply or output  | Instructions                                   |
| ------------------- | --------------------------- | ---------------- | ---------------------------------------------- |
| `builder`           | `classics/builder`          | the lane         | `instructions.md`, `building.md`, `testing.md` |
| `builder` untested  | `classics/builder-untested` | the lane         | `instructions.md`, `building.md`               |
| `tester`            | `classics/tester`           | `map`: `TestMap` | `instructions.md`, `testing.md`                |
| `lens`              | `classics/lens`             | `findings`       | `instructions.md`[^lens]                       |
| `deepLens`          | `classics/deep-lens`        | `findings`       | the `lens` instructions                        |
| `topLens`           | `classics/top-lens`         | `findings`       | the `lens` instructions                        |
| `lensStandards`     | `classics/lens`             | `findings`       | the `lens` instructions                        |
| `deepLensStandards` | `classics/deep-lens`        | `findings`       | the `lens` instructions                        |
| `topLensStandards`  | `classics/top-lens`         | `findings`       | the `lens` instructions                        |
| `crossLens`         | `classics/cross-lens`       | `findings`       | the `lens` instructions                        |
| `skeptic`           | `classics/skeptic`          | `rulings`        | `instructions.md`                              |
| `consolidator`      | `classics/consolidator`     | `verdict`        | `instructions.md`                              |
| `scout`             | `classics/scout`            | `answers`        | `instructions.md`                              |
| `planner`           | `classics/planner`          | the call's       | `instructions.md`                              |
| `agent`             | `classics/agent`            | the call's       | `instructions.md`                              |

[^lens]: Each lens's task holds a checklist, which it rules on item by item; `LENSES` holds the tasks.

`scout` serves no composition of the pack, and `planner` only `masterclass`; both are seats for compositions built on
it. No profile attaches guidance: each seat's instructions carry what its one job needs, and `builder` and `tester`
share `profiles/testing.md` ([ADR 0018](../../docs/adr/0018-the-graph-gives-guidance-and-the-agent-never-picks-it.md)).
The instructions and checklists are adapted from Matt Pocock's skills, under the MIT license in `profiles/UPSTREAM.md`.
A profile may name files anywhere inside its namespace directory, here `profiles/`; copy the whole `profiles/` to shadow
the pack.

Config can add to a profile's `instructions` from anywhere (see the host-repo README, Profiles).

Each `profile.yaml` sets limits: `builder` and `builder-untested` 45 minutes and 30M tokens, the lens profiles,
`skeptic`, `consolidator` and `tester` 20 minutes and 10M tokens, the others none. None sets a `context` policy, so the
harness compacts on its own terms; set one in config as `profiles.classics/<name>.context`. Lenses run on the `lens`
profile's model and skeptics on the `skeptic`'s. Pick models of different families, since a skeptic of the lens's family
tends to share its blind spots. In a tiered review, set each tier's seat to a stronger model than the last, and
`cross-lens` to another family than `top-lens`. A standards seat runs its tier's profile until
`seats.<pack>/tiered_review/<seat>` rebinds it to its own.

## Recipes

`src/recipes.ts` holds six compositions of these blocks as test fixtures to copy from, not exports:

- fix ladder: fix rounds on a cheap builder seat, then a gated, reviewed fix on a stronger one while their last tally is
  `fixable`. The strong panel takes the owner's items as `owed` and the accepted declines as `excused`. The ladder ends
  in the last tally that ran, and fails when the strong builder fails or its panel ends with no tally.
- lens fusion: the same lens on two harness families, a skeptic over each, one tally over both; `gated` as `panel`'s.
- ruling vote: three skeptics over one lens, a finding standing when most hold it.
- audit sweep: a lens per area over the base, with no change under review.
- plan review: a planner writes the plan, and the panel rules on it over `sealedBase`.
- ask owner: a seat replies with a call, and an approval drawn from it takes the option labels as answers. The same call
  gives the Markdown for a forge comment.

## Testing

To reproduce a bug here, add a throwaway case to `src/*.test.ts` and run it with `bun test`. Remove it when you are
done. Two routes reach the code:

- Code node directly. Import `tallyOf` and `concertOf` from `@maestro/classics/code`. `tallyOf(args, ctx)` takes a
  context of `{ scratch: mkdtempSync(...) }` and returns the tally, or a rejection that holds it.
  `concertOf({ findings, lens, earlierRound? })` takes no context and names each finding by its concert id.
- Recipe or pattern. Call the `performed(name, exported, scripted)` helper in `src/recipes.test.ts`. It is local to a
  describe block there, not a pack export. It runs `name` on the stub harness. `scripted` maps each instance id to its
  output, and the result holds the concert `id` and its `ls` listing.
