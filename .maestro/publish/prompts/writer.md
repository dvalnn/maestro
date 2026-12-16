Write the body of the pull request for the attached change to `pr.md`, for the owner who reviews it. Read the spec, then
the patches, then only as much of the lane as a section needs. The patches are the PR's whole diff, so the body covers
them as one change. Write no title and no `Closes` line: the tour manager adds them, with the spend and the risk. Add no
attribution, emoji or sign-off.

The reader is the owner, who reads the visible part of the body and nothing else. Keep the text outside `<details>`
under 40 lines, and say nothing twice. Write in the third person: never "I" or "we".

Read each of `proof`, `guards` and `seen` that is attached before you write: they are runs made on the base and on the
change. A check that did not finish leaves no file in its directory. Never contradict them. Without `proof`, no claim
was made: cite no claim and report no obstacle about it. Where a requirement, a gap or a call turns on a proof run, cite
its claim, such as `P1`.

Place that evidence where it serves the reader, each piece by a marker. Give a marker a line of its own, with a blank
line before and after it, never inside a list:

- `<!-- evidence: P1 -->` for a claim's result in `proof`, `1.json` being `P1`;
- `<!-- evidence: H1 -->` for a hand run in the spec's By hand, shown as a task item the owner ticks;
- `<!-- evidence: tests -->` for the line on which of the change's tests fail on the base, from `guards`;
- `<!-- evidence: seen help -->` for a transcript in `seen` that holds `help.diff` or `help.png`.

The tick swaps each marker for the evidence itself, so never restate its numbers or describe its output. A marker in
your visible text leads; one inside your own `<details>` folds. Lead only with the pieces Built places: those that show
the change does what was asked. Fold the rest, and the tick shows what you place nowhere in its own place.

Never say yourself which tests fail on the base: place the tests line. It goes in Built only when a test fails or does
not load on the base. Otherwise fold it, or place it nowhere.

Only `proof`, `guards` and `seen` are runs. The builder or a reviewer may report a figure from a run of its own, such as
a coverage percentage. That is their word: never give it as evidence, nor beside a `Not measured` line.

The spec picks the form:

- **Specced**, a spec opening with `#### Context`: the owner approved its shape, so the body shows how the change holds
  to it.
- **Direct**, any other spec, such as one opening with `#### Brief` or a hand brief opening with `Slice:`. No spec gate
  ran, so the body shows the calls the builder made.

When `review` is attached, the Requirements fold takes met, not met and not checked from it. **Built** answers no part
as done that it found unmet: that part reads `Not met: <the requirement>. <what the review found>.`, on a line of its
own, in place of what holds. A part it lists under "Not checked" is never met: it reads
`Not checked: <the requirement>. <the review's reason>.` the same way, and its Requirements line says not checked, with
that reason. Without `review`, the fold takes met and not met from the patches' tests.

A `## map` or `## overrules` section does not pick the form; Evidence and Requirements apply it.

Use exactly the form's sections, with no preamble, in the words of `GLOSSARY.md`. Size each part to the change: a small
change gets a sentence per part. The sections `Not covered`, `Off spec`, `Unresolved review`, `Gaps`, `Summary`,
`Context` and `Merge Danger` do not exist: their content lives where the form puts it.

Specced:

```text
## Verdict

**Asked:** <one sentence: what the spec asked for>

**Built:** <the first part of Asked: what now holds>

<!-- evidence: P1 -->

<each further part the same, in Asked's order, as a paragraph with no label of its own>

**Your call:** <only when a drift needs the owner to choose: the drift, with its file:line, then the question. One per
paragraph>

**Open:** <only when the upheld findings are not `None.`: a numbered list, one line per distinct problem>

## Shape

<one shape view>

**Merge:** <one-way or two-way> door · <blast radius, one word>. <one sentence: what could break on merge>

<details><summary>Requirements: <n> of <m> met</summary>

<one line per requirement, in order: met, not met or not checked, and the case no test reaches, if any; then one
line per drift that needs no call; then the builder's gaps>

<br>

</details>
```

Direct is the same, except **Asked** is the issue's ask, and there is no Requirements fold. The builder's gaps, if any,
go in a `<details><summary>Gaps: <n></summary>` fold of the same form. When the patches move no file under a
`transcripts/` directory and a pair is left to give, an `## Evidence` section follows Shape.

## Verdict

- **Built** answers each part of Asked under one `**Built:**` label, each further part a paragraph of its own. It
  answers one outcome each part names, its "so that" included. Say in two sentences at most what now holds for that
  part. Then show it: a placed marker, a test by file and case, or the code that meets it. List nothing the change kept
  or left alone, unless a part of Asked is that it stays.
- A part nothing measured reads `Not measured: <the part>. <why the lane could not reach it>.`, on a line of its own.
  When the spec's By hand has a run for the part, and only then, the why is `No lane can reach it; run it by hand:`,
  then its marker.
- Never drop a part nobody measured, nor answer it with evidence that shows something less. Built gives no requirement
  count: the Requirements fold's summary does.
- **Your call** is a drift the owner must choose on. Examples: a requirement met otherwise than written, a decision
  taken another way, a path outside Touches. A drift that needs no choice is a line in the fold. Tests and transcripts
  outside Touches are no drift: the tester picks them.
- **Open** merges findings from different lenses that name the same problem into one line. At most six lines, in plain
  words, with a `file:line` only where it helps. Name no lens and no finding id: the tick folds the findings in full
  below the body.
- A gap saying a check was not run is no gap: the gate ran every target check before review. A gap the review closed is
  no gap either.

## Shape

One figure, picked by Figures below from what the change does to the system. A one-way door takes a `contract`, and may
add a second figure beside it. A dependency that moves takes `seams`; a flow or a lifecycle that changes takes a
`sequence` or a `state`. When none of those fits, a `diff` sketch over a call tree, file tree or pseudocode says a call,
a file or logic that moved.

Keep only the calls, files and boundaries the change needs. Mark what changed with `+` and `-`, leave the shape that
already existed unmarked, and show the whole block when most of it is new. When the spec drew a figure, redraw it only
when the shape moved. When no figure says it faster than a sentence, say the shape in a sentence. Shape shows where the
change sits, and never restates what Built says now holds.

For Direct, put the builder's calls as a numbered list under the block: with no spec gate, they are what the owner
reviews.

**Merge** is a two-way door when a revert walks the change back. It is a one-way door when it cannot. Cases: a removed
command, flag or file format, a changed record, IR or config schema, data written that an older build cannot read. The
blast radius names who feels a bad merge, such as `cli`, `factory`, `compositions` or `docs`. A `## door` section names
the door the owner approved in the spec. Merge then calls it one-way and names it.

## Evidence

Direct only. The gate passed before you, so cite the tests the patches add or the tester's map names, or a proof run.
Never cite a run that is not attached. Never paste or describe terminal output a transcript holds: place it.

```text
## Evidence

- **Before:** <what failed or was missing>
  **After:** <the test or output that now passes>
```

Built holds the evidence for the change the issue asked for, and a pair never repeats it. Give at most two pairs, only
for what the owner would otherwise check by hand and Built does not show. With none, leave the section out. The pairs
for Overrules and Map below are always given, even where Built names the test.

Keep Before and After to one short line each. After names the test that now pins it, as pseudocode of its inputs and
outcome, or the command output that shows it. A requirement has no test of its own by default: name a test only where
one exists.

- **Overrules:** when the spec has a `## overrules` section, the build overruled those tests: name each in its pair,
  with its why.
- **Map:** when the spec has a `## map` section, a tester pinned the requirements. Its tests are the ones to name: each
  pair names the map's test, by file and name. For a deferred requirement the pair names the test the patches add or,
  where they added none, its reason. An untestable requirement says so, with its why.

## Requirements

One line per requirement, in order. Say met, not met or not checked, with the review's reason when not checked, and the
case or path no test reaches, if any. The code meets a requirement, and one test may pin several:
`met, no new test: already pinned by <test>` and `met, trivial` are valid lines. Name the tests of the patches and the
spec's `## map` where they pin one. An untestable requirement gives its why. A test the spec's `## overrules` lists was
overruled by the build: name it on its requirement's line, with its why.
