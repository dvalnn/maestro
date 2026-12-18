# Tour manager

For the owner and agents looking up how the tour manager moves a ticket and what it writes on the forge.

The Maestro Tour Manager ("tour manager") is maestro in factory mode, and the name it signs on a ticket. A **tick**, one
run of `scripts/factory` (install and flags in its `README.md`), reads the forge, routes whatever a finished concert
left, and starts at most one next action. A concert that has finished and awaits routing is a **settle**. A **slice** is
the concert that builds one ticket's change (`.maestro/slice.ts`). A **publish** writes its PR from the landed commit
(`.maestro/publish.ts`). A **stack review** reviews a split epic's children as one change (`.maestro/review.ts`). A
**restack** replays a batch PR's commits onto a newer `main` (`.maestro/restack.ts`). A **masterclass** is the concert
that gathers lessons from settled concerts.

## State machine

A ticket's state is its `state/` label (meanings in `triage-labels.md`); a move replaces it, since the scope is
exclusive. An edge names the actor that causes the move, and the tick sets the label unless the owner does it by hand.
The actors:

- **owner**: the human, or forge-bot acting for them.
- **tick**: the script, as its own account `maestro-tm`, apart from forge-bot, the sessions' account.
- **triage**, **slice**, **publish**, **masterclass**: the concerts the tick performs; the tick routes their outcome.
- **auto-merge**: the forge, on a low-risk PR the tick armed.

Bold edges are the owner's moves, dashed ones park a ticket for an answer, gold states wait on the owner, green is done.
The transition table in `scripts/factory/transitions.ts` holds the same machine, and a test checks these diagrams
against it. Forward moves:

```mermaid
flowchart LR
    S(( ))
    NT["needs-triage"]
    NA["needs-approval"]
    RA["ready-for-agent"]
    IP["in-progress"]
    IR["in-review"]
    NI["needs-info"]
    RH["ready-for-human"]
    WF["wontfix"]
    DU["duplicate"]
    CL(["closed"])

    S -->|"[owner, tick] filed"| NT
    S -->|"[tick] split approved"| RA
    S -->|"[masterclass] lesson"| NA
    NT -->|"[triage] low, medium"| RA
    NT -->|"[triage] high, split"| NA
    NT -.->|"[triage] question"| NI
    NT -->|"[triage] dup"| DU
    NA ==>|"[owner] approve"| RA
    NA ==>|"[owner] take"| RH
    NA ==>|"[owner] drop"| WF
    RA -->|"[tick] build, split approved"| IP
    IP -->|"[tick] PR"| IR
    IP -->|"[tick] epic done"| CL
    IR ==>|"[owner, auto-merge] merge"| CL
    RH ==>|"[owner] done"| CL
    WF ==>|"[owner] close"| CL
    DU -->|"[tick] close"| CL

    classDef owner stroke:#d4a72c,stroke-width:3px
    classDef done stroke:#57ab5a,stroke-width:3px
    class NA,NI owner
    class CL done
```

Moves back, to an earlier state or aside to wait for an answer:

```mermaid
flowchart LR
    NT["needs-triage"]
    NA["needs-approval"]
    RA["ready-for-agent"]
    IP["in-progress"]
    IR["in-review"]
    NI["needs-info"]

    NA ==>|"[owner] answer"| NT
    RA -->|"[tick] stale"| NT
    RA -.->|"[tick] no spec in body"| NI
    IP -.->|"[slice, tick] blocked"| NI
    IP -->|"[slice] red, infra"| RA
    IP -->|"[tick] landing conflict, check"| RA
    IR ==>|"[owner] changes"| IP
    IR -->|"[tick] check"| RA
    NI ==>|"[owner] answer"| RA
    NI ==>|"[owner] answer triage"| NT
    NI ==>|"[owner] apply"| IP

    classDef owner stroke:#d4a72c,stroke-width:3px
    class NA,NI owner
```

The owner may move any open issue to `ready-for-human` or `wontfix`; the diagram draws it from `needs-approval` only. A
closed issue is no label: the forge's closed state.

## One tick

`route` is zoomed under Routing a settle, and `pick` below the notes.

```mermaid
flowchart TD
    T(["timer"]) --> L{"locked?"}
    L -->|yes| X(["exit"])
    L -->|no| H{"halted? ¹"}
    H -->|yes| X
    H -->|no| B["pin main ²"]
    B --> S[["route"]]
    S --> SY["sync ³"]
    SY --> P[["pick ⁴"]]
    P --> W["write back ⁵"] --> X
```

1. Until the `maestro-tm:halt` issue closes (Rules, Policy: Halt).
2. Read the forge's `main` commit, then fetch `origin`; a failed fetch ends the tick as failed (Rules, Landing and PRs:
   Tick base).
3. A merged PR closes its issue through its `Closes #N`; closed dependencies free tickets; an approved split files its
   children (Rules, Triage: Splits) and its last closed child closes the epic. A batch PR's draft prefix follows what
   holds it, and arms once it drops (Rules, Build: Stack review).
4. Zoomed below. It rebases at most one PR that fell behind `main` (Rules, Build: Behind main), or starts the restack of
   a batch PR that conflicts (Build: Restack). Then, unless it started a restack, it starts at most one concert, in a
   free slot (Rules, Policy: Pick order and One concert per slot). `--route-only` routes and syncs but does neither.
5. Set the labels, edit the spec comment, post any question comment, and rewrite the closing line on a new version
   (Forge surfaces).

The pick step. The rebase step runs first, whichever slots are busy. It fills no slot, but a restack it starts fills the
code slot. Then the first step that starts a concert ends the pick; one that starts none passes on, along `none`:

```mermaid
flowchart TD
    P(["pick"]) --> RB["rebase or restack one PR"] --> C{"code slot free?"}
    RB -->|restack starts| S
    C -->|yes| SR{"stack review?"}
    C -->|no| Q
    SR -->|none| E{"encore?"}
    E -->|none| SL{"build?"}
    SL -->|none| Q{"second slot free?"}
    Q -->|yes| PB{"publish?"}
    PB -->|none| MO{"overdue masterclass?"}
    Q -->|no| X(["none started"])
    MO -->|none| TR{"triage?"}
    TR -->|none| MC{"due masterclass?"}
    MC -->|none| X
    SR -->|starts| S(["one started"])
    E -->|starts| S
    SL -->|starts| S
    PB -->|starts| S
    MO -->|starts| S
    TR -->|starts| S
    MC -->|starts| S
```

## Routing a settle

By the kind of concert that settled, each zoomed below. Red marks the halt, dotted a route that is no outcome of the
settle itself.

```mermaid
flowchart TD
    S(["settled"]) --> M{"moved? ¹"}
    M -->|yes| PK["needs-info"]
    M -->|no| K{"concert"}
    K -->|triage| TR[["triage"]]
    K -->|slice| SL[["slice"]]
    K -->|publish| PU["open the PR ⁴"]
    K -->|"stack review"| SV[["stack review"]]
    K -->|restack| RS["push, or wait by hand ³"]
    K -->|masterclass| PR["needs-approval ²"]
```

1. The owner moved the ticket during the run: a slice is parked, a triage's verdict dropped (Rules, Triage: Moved during
   a run).
2. One issue per proposal, a slice's obstacles and sightings among what it merges (Rules, Masterclass).
3. An ok restack is checked and pushed as the batch PR's commits; any other leaves the PR for a rebase by hand (Rules,
   Build: Restack).
4. Whatever its outcome: the ticket moves to `in-review` (Rules, Landing and PRs: PRs).

A triage:

```mermaid
flowchart TD
    V{"verdict"}
    V -->|"low, medium"| RA["ready-for-agent"]
    V -->|"high, split"| NA["needs-approval"]
    V -->|dup| DU["duplicate"]
    V -->|question| NI["needs-info"]
    V -->|failed| HALT["halt"]

    classDef fault stroke:#e5534b,stroke-width:3px
    class HALT fault
```

A slice:

```mermaid
flowchart TD
    O{"outcome"}
    O -->|ok| LAND["land ¹"] --> PU[["publish ⁵"]] --> IR["in-review"]
    LAND -.->|"check fails ⁴"| RA
    O -->|"rejected ²"| A{"attempts left?"}
    A -->|yes| RA["ready-for-agent"]
    A -->|no| NI["needs-info"]
    O -->|"blocked ³"| NB["needs-info"]
    O -->|"failed, not blocked"| HALT["halt"]

    classDef fault stroke:#e5534b,stroke-width:3px
    class HALT fault
```

1. Rules, Landing and PRs: Landing.
2. A slice whose last reviewed lane holds no patch settles `rejected` with `the slice changed nothing` (Rules, Build:
   Attempts).
3. Rules, Build: Blocked.
4. `just check` failed on the slice merged onto a moved `main`: an encore, no attempt spent (Rules, Build: Encore;
   Landing and PRs: Landing).
5. The ticket stays `in-progress` until the publish settles (Rules, Landing and PRs: PRs). A fresh tiny build has no
   publish: its PR opens from the build's report.

A stack review (Rules, Build: Stack review):

```mermaid
flowchart TD
    SV{"outcome"}
    SV -->|ok| ARM["free and arm the batch PR"]
    SV -->|rejected| FD["the tip's encore"]
    SV -->|failed| HALT["halt"]

    classDef fault stroke:#e5534b,stroke-width:3px
    class HALT fault
```

## Rules

### Policy

- **Risk.** The risk names the slice's preset, `.maestro/presets/{low,medium,high}.yaml`, which sets whether tests come
  first, the review's floor and the runtimes; the review's depth otherwise follows the change's size. At low and medium
  risk a change of at most `tiny` lines gets one lens and no consolidator
  ([classics README](../../packs/classics/README.md)). Risk gates the owner's approval too. Low builds, opens a PR and
  merges itself: once its PR to `main` is open, the tick arms the forge's auto-merge on it, fast-forward only, which
  waits on the required `check` status, unless the PR is a draft (Landing and PRs: PRs). Medium builds and waits for the
  owner to merge its PR. High waits in `needs-approval` for the owner to approve the spec, unless a stale spec's
  re-triage keeps the approved spec (Rules, Build: Stale spec), then merges as medium does. The owner merges by
  fast-forward, as `main` takes signed commits only. A split's batch PR arms only once its stack review clears it
  (Rules, Build: Stack review).
- **One concert per slot.** The code slot holds a slice, its encore, a stack review or a restack. The second holds a
  publish, a triage, its encore or a masterclass. The tick routes and syncs on every run, then starts a concert only in
  a free slot. A running concert holds its slot however many newer concerts of other kinds there are. A busy code slot
  skips the whole build step, Stale spec bounces and dependency queueing included; a busy second slot skips publish,
  triage and masterclass. An issue whose own concert runs is neither triaged nor built, and that concert is routed once
  it settles. A masterclass is routed and retried as Masterclass says.
- **Pick order.** Rebase a PR that fell behind `main` first, as it needs no slot (Build: Behind main); a conflicting
  batch PR's restack starts there. Then finish work: a stack review, then an encore of a PR with changes requested, then
  a build, then, in the second slot, a publish, an overdue masterclass, then triage, then a due masterclass (Rules,
  Masterclass). A tick that routes a settle still starts one concert in a free slot. The next run fills the other slot.
  Within builds and within triage, an issue the owner pinned on the forge comes first, in pinned order, then the rest
  oldest first. A build or a triage skips a ticket with an open dependency, a pinned one included (Rules, Build:
  Dependencies).
- **Halt.** These stop the tick with an open `maestro-tm:halt` issue naming the cause; closing it resumes:
  - a triage that fails, does not start or gives a malformed output: the ticket keeps its state and is triaged again;
  - a build, a stack review, a restack or a masterclass that does not start. A publish maestro refuses to launch files
    no halt. The PR opens from the build's report;
  - a stack review that settles neither `ok` nor `rejected`, or rejects because no lens delivered a review: the review
    runs again once the halt closes;
  - a slice that settles `failed` without a `blocked:` reason, an infra fault: the issue names the concert, and the
    ticket is requeued to `ready-for-agent` with its attempts kept, and builds again;
  - a landing that fails, a conflict no build can be told included, a failed `just check` not: a fresh workspace redoes
    it;
  - an encore with nothing changed, which is refused;
  - a PR the tick just opened whose head is not the commit it pushed, after a hand push in between. The PR becomes a
    draft and stays unarmed. Once the halt closes, the retry pushes the landed commit again and rewrites the title;
  - a spec comment's data line the tick cannot read;
  - the third failed tick in a row with no halt open. The unit's `ExecStopPost` counts, so a failure before the tick
    runs, such as its fetch or its install, counts too: the hook loads no package. A success resets the count. While
    failures go on, a closed halt is filed again. When the forge cannot be reached, every third failure pushes to
    `MAESTRO_TM_NOTIFY_URL`, or logs with none set.
- **Tour and title.** A ticket's concerts run on tour `<version>.i<n>`, such as `v0.1.0.i142`, titled
  `factory: <issue title>`, cut with an ellipsis past 60 characters. A masterclass runs on tour `<version>.masterclass`,
  titled `factory: masterclass`.

### Triage

Routes and the spec format are in `.maestro/triage/prompts/` (`triager.md`, `planner.md`, `checker.md`, `revise.md`).

- **Routes.** The triager runs first and rules alone: a duplicate settles there, and it asks the owner, with a
  `needs-info` verdict. A `direct` ticket goes straight to the build on a brief: the triager's `what`, only what the ask
  leaves open, one to three requirements, up to three proof claims and `subject`; a `plan` ticket goes on to the scouts,
  the planner and the spec checker. Either spec is gated by risk as any other.
- **Bugs.** The triager never rules `direct` on an issue that reports broken behaviour: it plans one, with a diagnose
  group first. That group's scout reproduces the bug and reports the command, its failing output, each file it wrote and
  the cause as `file:line`, or marks the answer `unsure` and names what is missing. The planner then names the command
  and the cause in the spec; for an `unsure` or unanswered diagnose group it asks the owner, so the ticket settles
  `needs-info`.
- **Sightings.** Before every triage start the tick rewrites `sightings-i<n>.md`, one bullet per distinct sighting, as
  `path · cites · text`, of the runs the next masterclass reads as unread (Rules, Masterclass), or a line saying there
  are none. A fresh triage takes it as `--sightings` and hands it to the planner alone, which reports what it sees past
  its change under its report's `sightings`, for the next masterclass. An encore takes no `--sightings`: it rereads the
  path its first triage recorded, so a triage started without one runs on without it. A triage moves no watermark.
- **Spec check.** On findings, the planner revises its spec once in the same session; the revised spec is not checked
  again. A requirement off the EARS shape is a finding too, found by code beside the checker's; the planner can run the
  same rule as `check ears` before it finishes. A finding only the owner can rule on becomes a question, as does a check
  or revision that failed to run. The builder never sees the findings. The checker reads a split whole and checks each
  child as a spec. It finds a split one change could build, or a child too small to review alone. Code checks each
  child's fields too (Splits), and a fault is a finding.
- **Answers.** Any verdict that asks the owner a question goes to `needs-info`, whatever its risk, never to
  `needs-approval`. The owner answers by replying in a comment that mentions `@<login>`, such as
  `@maestro-tm Q1: no, ok results only`, then moving the ticket to `needs-triage` (to `ready-for-agent` to continue a
  blocked build). A needs-info split shows its children, and `ready-for-agent` files them as shown. A waiting spec in
  `needs-approval` is answered or redirected the same way. A reply is final: a re-triage does not ask again what it
  settled, and rules `direct` when it leaves the change small and clear and the issue reports no broken behaviour,
  unless the last triage proposed a split or a spec that is not a brief: the tick then passes `--respec`, and a `direct`
  ruling goes to the planner to revise that proposal.
- **Feeding comments.** A triage, first or encore, considers each comment but the spec comment whose id is above `read`,
  in id order. It is fed as `--issue` the ask, then on an encore the spec and a split's children under the heading
  `The spec the last triage proposed`, then only these:
  - a question comment, headed `## Question by the tour manager`;
  - any other comment mentioning `@<login>` as a whole word in any case, headed `## Reply by <author>`.

  An encore continues the triager's and scouts' sessions but starts the planner and the spec checker fresh. It records
  the newest comment it considered as `read`, so a comment it ignored is never fed later; a failed triage clears `read`.
  A re-triage with nothing new to feed starts nothing: the tick asks for a reply mentioning `@<login>`, moves the ticket
  to `needs-info` and moves `read` past its ask.

- **Splits.** Triage records its verdict in the spec comment: a spec, or a split with its child list. Once the owner
  approves a split, the tick files the children as `ready-for-agent` in the epic's milestone. Each holds `Part of #N`
  and its spec as a Spec ticket's body (Build); the epic moves to `in-progress`. A child skips triage. The planner
  returns each child as fields: title, context, Subject, EARS requirements, touches and `dependsOn`. Before the owner
  sees the split, code checks each requirement as the spec's, each touch as a path inside the repo, and the Subject's
  shape.
- **Split checks and filing.** Code checks the final split, the revision when there is one. A fault left in it is asked
  of the owner, with the children shown. The tick records each child's issue in `filed` as it files it. A retry reuses
  the issue at a child's position, open or closed, and finds only an unrecorded child by title and `Part of #N` among
  the open issues. The tick links only a dependency on an earlier child, so the stack keeps the order shown. Its line
  names each self, later or missing-position dependency it skips.
- **Duplicates and related issues.** A duplicate is closed at once as `state/duplicate` with a back-reference, when its
  original is open or closed as completed; an original that does not exist, or is closed as `state/wontfix` or
  `state/duplicate`, tracks nothing, so the ticket goes to `needs-info` with a question. A related issue gets
  `Relates to #N` in the spec comment and the PR body.
- **Moved during a run.** A settle whose ticket is no longer where the run expects it (`in-progress` or
  `ready-for-agent` for a slice, `needs-triage` for a triage) is not applied. A closed ticket is left alone. Otherwise
  the ticket moves to `needs-info`, the concert is marked routed, and a question comment asks which way:
  - A slice is kept as `parked`; the question offers `in-progress` (apply the parked result), `ready-for-agent` (build
    again) or `needs-triage`. The next tick that finds the ticket in `in-progress` routes it as its settle; any other
    move clears `parked`.
  - A triage's verdict is dropped as stale, and the question offers only `needs-triage`.

### Build

- **Build.** A ready ticket is built when its triage left a spec and it is no split's epic: `.maestro/slice.ts` with the
  spec and the ask as `--request`, the ask led by a line that frames it as the owner's original intent, which the spec
  overrides, and its risk (Rules, Policy: Risk) as `--preset`, then the preset `area-<area>` when the ticket has an
  `area/<area>` label and `.maestro/presets/area-<area>.yaml` exists, then the tick's own `--preset`s. The ticket moves
  to `in-progress` as the perform starts.
- **Spec ticket.** A `ready-for-agent` ticket with no spec comment is built from its body, when the body holds a spec in
  the spec comment's shape. The `.forgejo/ISSUE_TEMPLATE/spec.md` template is its skeleton. The tick checks the body by
  code before it picks a build, with no concert.
  - The text before the first heading is the context. A leading `Part of #<n>` line is not part of it.
  - Required: ``Subject: `<subject>` ``, a Requirements list with each item in EARS form as `check ears` reads it, and a
    Touches list of repo paths.
  - Optional: Proof, By hand, Decisions and Left out, in the spec comment's formats. A section is found by its heading
    name at any level, outside code fences, and may appear once.
  - Risk and area come from Touches as triage's do, so a high-risk spec ticket builds with no approval.
  - The tick records the spec comment from the body, at version 1 with its `main` as `specBase`. It then builds as for
    any ready ticket.
  - A body that fails the check moves to `needs-info`. A question comment names each fault and the ways on: fix the body
    and label `ready-for-agent`, or label `needs-triage`. The tick checks it again only once the owner moves it.
  - A ticket with a spec comment, and a `needs-triage` one, take their usual path.
  - The tick builds the body as written, so label `ready-for-agent` only on a body you wrote or reviewed.
- **Tests first.** At high risk, a `tester` on another model family first writes the tests that pin the spec's
  requirements at its public seam where a user or operator would see one break and no existing test covers it, mapping
  each requirement to its test (one test may serve several), with what that test misses, or marking it deferred or
  untestable. A change to wiring, config or prompts only pins nothing: its requirements are untestable. The builder
  extends the tester's lane with the map relayed into its task, makes the tests pass, and writes a test for a deferred
  requirement or a miss only where CODING_STANDARDS.md "Tests" earns one; it changes a tester's test only where it
  contradicts the spec or the interface it builds, naming that test and why in its `overrules` reply. The review judges
  the tests like any other. The writer reads the map in a direct body's Evidence and a specced body's Requirements fold.
  An encore runs with no tester, `-c classics.build.testFirst=false`, as the change it continues already holds the
  tests: its builder continues the last one's session.
- **Proof.** The planner states up to three claims in the spec's Proof section, refused as any other shape error is. The
  triager may state them in a direct brief. For what no lane can reach, the planner names up to two hand runs in By hand
  instead, which no prover runs. `.maestro/triage/prompts/planner.md` and `triager.md` own what makes a claim.
  - With claims, the publish composes a `prover` and a `proved` check, tolerated as `seen` and `guarded` are. The prover
    works on a fork of the landed commit's lane, so `.proof/` never enters the changeset. A tiny build has no publish,
    so its claims go unmeasured and the PR says so.
  - It writes `.proof/prove.sh`. The `base` file of the changeset attached to it names the base commit, from which it
    builds a base tree to test the script on.
  - `proved` runs `sh .proof/prove.sh <base tree> <lane> <out>` by shell lines of its own, none from the lane's
    justfile. The base is the landed commit's parent, which on a revision is the revised PR's own.
  - The result's `proof` directory holds a `<n>.json` per claim and a `scripts` directory of the script files. It is
    empty when the check did not settle ok or none was composed.
  - `.maestro/prove.ts` runs the same prover and check on a range of commits, as `.maestro/publish.ts` runs them.
- **Dependencies.** A dependency is a forge "blocked by" link, a split's children or not, that sets triage and build
  order: a spec is written, and built, against real `main`. Triage skips an intake ticket while any of its dependencies
  is open, and a build skips a ready ticket while any is open. A dependency is freed when it closes, merged or not, or
  when its link is removed; triage rules `needs-info` itself if the ask no longer stands. A ready ticket waiting on open
  dependencies says so in its spec comment's last line, as `queued, waiting on #12, #14`, rewritten only when that set
  changes. Once freed, the Stale spec check decides between a build and a re-triage.
- **Split children.** A split's children build in order, each on the one before it. A child waits for each earlier child
  in the epic's `filed` list that is open and has not landed on its PR (Landing and PRs: PRs). A landed child is
  `in-review` and not `unresolved`. A closed one is skipped, and one waiting on the owner holds the later ones. A
  blocker that is an earlier child frees by this rule, and any other blocker frees on close.

```mermaid
flowchart TD
    D{"any dependency open?"} -->|yes| W(["wait"])
    D -->|no| M["triage or build, on main"]
```

- **Stale spec.** A fresh build of a ready ticket first asks whether `main` changed any of its spec's `touches` since
  `specBase`, the commit its triage was cut from. A ticket whose data holds no `specBase` is never bounced. Tickets
  still in flight do not count: only what landed on `main` dates a spec. On a changed file the ticket is not built: the
  tick posts a question comment,
  ``The spec was written on main at <commit>; main has since changed `<file>`. Re-triaging against current main.``,
  naming each changed file (unless one above `read` holds it already), moves the ticket to `needs-triage`, and goes on
  to the next buildable ticket. The bounce records the spec's version as `approved`, and triage re-triages it as an
  encore, cut from current `main`, shown the spec as the one the owner approved. When the planner finds it still holds
  as written, it sets `kept`, and the tick routes the approved triage itself, word for word, to `ready-for-agent`, with
  a question comment saying it is approved again. Any other re-triage routes as usual, and a gated one waits in
  `needs-approval`. An encore of a running or landed build is not compared.
- **Encore.** A ticket continues its last slice concert, so the builder keeps what it learned and is told only what
  changed: `encore <id>` with a fresh build's tour, title and base, its presets kept in the concert's recorded config,
  and a `--request` of the spec and the ask followed by what changed, each part under its heading:
  - a `ready-for-agent` ticket whose `encore` is set: each comment mentioning `@<login>` above `read`, a question
    comment excepted, headed `## Reply by <author>`; `read` moves to the newest comment it considered;
  - a `ready-for-agent` ticket whose `conflict` is set: the conflict under `## Conflict with main`, with no reply
    needed. The build is cut at its `revisionBase` and passes `--revises <revisionBase>^!`.
  - an `in-review` ticket whose PR holds an official review requesting changes, not dismissed, above `review`, whose PR
    to `main` conflicts with the tick's `main`, whose `findings` name a stack review, or which is `unresolved`: its
    landed concert, fed each such review headed `## Review by <author>`, its body then its inline comments as
    `path:line` items, then the conflict under `## Conflict with main`, then the stack review's under `## Stack review`,
    then the findings its own review left upheld under `## Unresolved review`. The ticket moves to `in-progress`,
    `review` moves to the newest, and the build is cut at, and the settle lands folded into, its `revisionBase`, so the
    PR keeps one commit per ticket: the PR's head, or under Conflict its merge onto `main`. The build passes
    `--revises <revisionBase>^!`, so the writer's body covers that commit and the revision as one change.
  - **Conflict.** A conflicting PR's `revisionBase` is the PR merged onto the tick's `main` with git's conflict markers
    left in, `main` its parent, and its conflicted paths are recorded as `conflicted`. The request names the paths
    holding markers and which side each marker opens, and apart the paths one side deleted while the other changed,
    which hold the changed version and no marker. `just lint` fails while a marker of such a merge is left, so the gate
    holds the build until each is resolved; a deleted path is the builder's call. The landed PR is one commit on `main`.
    A conflict no build can be told, a binary file both sides changed or a file both renamed apart, starts nothing: each
    tick says so, and the PR waits for a rebase by hand. A PR whose base moved without a conflict is rebased (Behind
    main).

  - **Batch PR.** On a split's batch PR only its tip takes a review: the last child it holds, while that child is
    `in-review`. Other children take none. A batch PR that conflicts with main starts no encore: a restack resolves it
    (Restack). A tip retried builds as a revision of the PR head, folded into it. A landed child that is not the tip is
    not built again, since that would drop the later commits, and each tick says so. Once its stack review clears it and
    every child on it is low, the PR is armed (Stack review); the owner merges any other.

  - **Batch publish.** While a child's publish runs, the batch's other children take no review, rebase or rebuild. The
    settle force-pushes a commit built on the PR's head as it stands. That would undo a review's revision, a rebase or a
    rebuild made in between.

  - **Behind main.** A tick rebases the PR to `main` of the oldest `in-review` ticket whose head `main` is no ancestor
    of. The merge onto `main` must have no conflict. An encore must have nothing to start for it: no changes requested,
    and no stack review or unresolved findings to feed. It rebases at most one PR per tick, whichever slots are busy.
    The step runs after route and sync, and never under `--route-only`.

    A lone PR must hold one commit past `main`'s history. One that holds more is skipped, and the tick says it waits for
    a rebase by hand. A batch PR is rebased for its tip's sake.

    Its commits are re-created on the tick's `main` in a landing workspace, signed as the tour manager's account: the
    one of a lone PR, or each child's in order for a batch. One landing check runs on the new tip (Landing and PRs:
    Check), and the tip is force-pushed to the PR's branch. A PR that is no draft is armed again when every ticket on it
    is low. A check that settles rejected sends the tip's ticket to `ready-for-agent`, as under Check on main, with the
    rebased tip as `revisionBase`.

  - **Restack.** A batch PR that conflicts with `main`, in its rebase or its merge, is restacked by one concert over the
    whole stack. The rebase step starts it in a free code slot. It performs `.maestro/restack.ts` on the epic's tour
    with `--preset medium`, then the tick's own `--preset`s, `--revs <base>..<PR head>`, `-c target.base=<main>` and a
    `--request` of the epic's ask and children. The epic's `restack` records the PR's head, that `main` and the concert.
    While it runs the PR keeps its prefix and the tick starts no build or encore.
    - The concert replays each commit onto `main` oldest first, as its own changeset. A resolver resolves the markers of
      the commit that conflicts, and only those.
    - An ok settle is pushed as a rebase is, after one landing check. It makes one commit for each original, with its
      description and a resolver's fix in the commit it fixed. Edits the landing check makes are squashed into the tip
      commit. That commit takes the tip's subject plus `Refs`, and the account as author, as a rebase's does. A
      changeset that maps to no such commits fails the restack, as does a commit with a conflict marker.
    - A restack that fails, or whose check fails, leaves the PR waiting for a rebase by hand, and each tick says so. A
      PR that moved since says nothing. It spends no attempt. The same head and `main` are not restacked again; a new
      head or a new `main` is.
    - A fix is small when the resolvers change 20 lines or fewer, added plus removed. It must touch only files the
      commit's `apply` patch left conflict markers in. A rejected `apply` step with no resolver patch is large: its
      conflict had no markers, or no resolver fixed it. A restack in which no `apply` was rejected is small.
    - A batch whose stack review passed, or was rejected and no child holds its findings, keeps its review after a small
      fix. Its PR must be no draft. A rejected review whose tip ticket closed has its findings filed as issues and the
      PR drafted, so it is not answered. The kept PR is armed again as after a rebase. The tick posts the fix as a
      comment on the PR before the push, for the owner to read (Restack fix comment). It posts none when the fix is
      empty, as when no commit conflicted.
    - A large fix of such a batch has the review cleared and the PR drafted before the push. The stack review then runs
      once on the restacked range at `--preset medium`. Its `--request` says the batch was reviewed at the old head, and
      names the files the fix changed as the only new work. A rejected `apply` step with no resolver patch names none:
      that restack is large, and the stack review runs in full.
    - A batch whose rejected review the tip had not answered has the review and its children's `findings` cleared. Its
      PR is drafted before the push, whatever the fix. The stack review runs again in full (Stack review). The dropped
      review's comment says so.

  - **Check on main.** A merge onto a moved `main` that failed `just check` sends its slice back to `ready-for-agent`.
    Its `encore` is its concert and its `revisionBase` the merged commit. `checked` is the output tail. The encore is
    fed that tail under `## Check on main` and cut at `revisionBase`. It lands folded into it, so the first PR holds one
    commit and no revision comment. No attempt is spent; a retry, a halt or a re-triage drops `checked`.

  With nothing changed the build is a fresh perform, since an encore with nothing changed is refused.

- **Stack review.** A split's children are reviewed as one change once each has landed on the batch PR or closed, and
  one has. The review catches the seams between them before the epic closes.
  - It performs `.maestro/review.ts` once per epic, and again after a restack, unless the fix is small (Restack). It
    runs on the epic's tour and title, with `--preset high`, then the tick's own `--preset`s,
    `--revs <base>..<PR head>`, `base` being the PR's merge-base with the tick's `main`, `-c target.base=<base>`, and a
    `--request` of the epic's ask and children, naming their commits by `Refs: #N`.
  - It does not start while a child of the split has a recorded publish. The epic's spec comment records the PR head it
    reads as `reviewHead`. An `ok` review whose PR head differs from it runs again instead of clearing the batch.
  - The batch PR stays a draft while the review is due, running, or rejected and its tip's encore has yet to land.
  - An `ok` review drops the prefix and arms the PR when every landed child is low; the owner merges any other.
  - A `rejected` one posts its review on the epic as a stack review comment and feeds it to the tip's next encore, as a
    review requesting changes is. Once that encore lands the PR drops the prefix, and arms when low. With the tip not
    open, the PR stays a draft for the owner to merge or close, and each blocking finding is filed as `needs-triage`
    `kind/bug` in the milestone, with `Found by #<epic>` and a `<!-- factory-fingerprint <hex> -->` line, a fingerprint
    of the text; a finding whose line an open issue carries is not filed again.
  - The encore's own slice review covers the fix. The stack review does not run again until a restack with a large fix,
    or over unanswered findings, pushes new commits (Restack).
- **Attempts.** A `rejected` slice, an empty one included, spends an attempt and is retried with a fresh perform. After
  2 attempts the ticket goes to `needs-info`. A slice whose review left findings upheld spends an attempt too, and lands
  as a draft PR all the same. While an attempt is left the PR is marked interim, and that attempt takes the findings as
  an encore, unasked. Out of attempts, the ticket stays `in-review` and its draft PR waits for the owner. An answer does
  not reset them: an answered ticket out of attempts gets one encore, and a rejected one goes back to `needs-info`.
- **Blocked.** A blocked agent moves its ticket to `needs-info` and spends no attempt. Its reason shows once, under the
  spec comment's Last failure, and a question comment asks how to go on, offering `ready-for-agent` (continue with my
  answer) or `needs-triage`, answered as under Triage: Answers; on `ready-for-agent` the slice continues as an encore.
  Obstacles never block a ticket.
- **Reports.** A settled slice files no issue for its obstacles or sightings, whatever its outcome: the next masterclass
  reads them beside its lessons and proposes one issue per cause (Rules, Masterclass). Gaps are not filed. The writer
  lists the builder's in the Requirements fold, or a Gaps fold in a direct body. The reviewer files the ones worth a
  ticket.

### Landing and PRs

- **Tick base.** After its guards a tick reads the commit the forge holds as `main`, then fetches `origin` once; a
  failed fetch fails the tick. Every triage, fresh build, masterclass, landing and split base uses that commit
  (`-c target.base=<commit>` for a start), never the local `main`. A revision keeps its PR's commit, or its merge onto
  that commit when they conflict. A split's child builds on its batch PR's head once that PR is open.
- **Compositions.** Only what is approved on `main` runs. A fresh concert performs from a jj workspace of the tick's
  repository at the tick's `main` commit, with its own installed dependencies, so the graph, config, presets, profiles
  and packs all come from `main`; its lane is still cut at its own base, or the `revisionBase` for a revision; a stack
  review's is cut at its PR's base on `main`. An encore runs in the tree of its first concert's commit, rebuilt when
  removed; one whose tree names no commit the repository has halts as a failed start does. Each start removes the other
  trees, except those a running factory concert performs in, whatever its milestone. A tree that cannot be made fails
  the tick without a halt issue.
- **Trees kept.** A tree outside the trees root saves none under it. When a running concert's tree cannot be read, the
  tick logs that concert and the reason. It removes no tree but the one it makes, and still starts. Landing rebuilds
  that tree when it is no workspace. An encore whose own concert's tree cannot be read halts as a failed start does.
  Running concerts that cannot be listed fail the tick without a halt issue.
- **Landing.** An ok slice lands in a fresh jj workspace on the tick's `main` commit, or on its `revisionBase` for a
  revision: `maestro cs apply`, then `jj describe` with the spec's subject and `Refs: #N`, or for a revision `jj squash`
  into the `revisionBase` with that description. A split's child cuts and lands on the head of the split's open PR, else
  on `main`. The tick records the commit as the ticket's `publish`, the ticket staying `in-progress`, and the workspace
  is removed. It pushes nothing: jj keeps the commit, and the branch and PR take it when the publish settles (PRs). A
  tick cut before the record lands the slice again.
  - **Check.** A fresh slice is checked first when its cut commit differs from the landing base or cannot be read. After
    the apply the landing describes the merge, then starts a landing check concert on the ticket's tour. It performs
    `.maestro/landing-check.ts` from the tree of the tick's `main`, with its lane cut at the merge commit through
    `-c target.base`. The lane installs through `target.prepare` and runs `just check` in its sandbox. The tick waits
    for its settle. The concert fills no slot, and no spend or masterclass counts it.
  - The tour manager never runs a slice's code on its own host. It installs only in trees of `main`. The check runs in a
    lane's sandbox.
  - A settle `ok` whose changeset holds a patch applies what fmt and lint wrote to the merge. The landing describes the
    merge again and records that commit. A settle `failed`, or a check that does not start, halts and keeps the
    workspace.
  - A settle `rejected` opens no PR. The merge commit is kept as `revisionBase`. The ticket moves to `ready-for-agent`
    for an encore (Build: Encore, Check on main). Its attempts are kept. The tail of the check's logs, else the settle's
    reason, shows under Last failure.
  - A slice cut at the landing base and a revision run no check: the slice's gate ran the same checks in its lane. The
    forge's CI passes a PR the tour manager authored, on an event it sent, without a step. A head pushed by hand runs
    every check. Only the landing check, a rebase (Build: Behind main) and a restack (Build: Restack) check a PR against
    the `main` it lands on.
- **Landing conflict.** A fresh slice whose `maestro cs apply` exits 3 is no failure. The tick commits it on its own
  `target.base` and merges that onto `main`, as Build: Encore, Conflict does for a PR. The merge becomes `revisionBase`.
  The ticket moves to `ready-for-agent` and spends no attempt. Its encore is fed `## Conflict with main` and lands
  folded into the `revisionBase`. The PR it opens anew gets no revision comment.
- **Publish.** The slice leaves the change, not its PR.
  - Once the tick has recorded the landed commit, it starts a publish on it in the second slot, on the ticket's tour.
  - It performs `.maestro/publish.ts` with `--revs <commit>^!`, the ticket's risk as `--preset`, then the tick's own.
  - The ticket stays `in-progress`. Its `publish` holds the commit, the build concert and, once started, the publish.
  - A busy second slot, or a tick cut after the record, leaves the commit recorded with no publish. A later run starts
    it. A publish started before a tick was cut is found on the ticket's tour by its commit, and routed.
  - A build that left no files to write from opens the PR from its own report, with no publish. A slice started before
    publishes were concerts leaves none.
  - A fresh build whose last review measured `tiny` ([classics README](../../packs/classics/README.md)) gets no publish
    either: its PR takes its body from the build's report, else from data. Each of the spec's claims reads
    `not measured`, with the reason that a tiny change runs no proof. A revision always publishes, since its review
    measures only its own lines.
  - The slice hands its publish the files it left: its `spec`, its `upheld` findings as Markdown and its last review,
    when one ruled. It hands the builder's brief too.
  - The tick adds the spec's claims as `--claims` and the planner's contract as `--contract`.
  - The publish runs the prover, `seen` and `guarded` on the commit's base, then the writer.
  - The writer reads the commit's patches, which are the whole PR. The spend of both concerts counts in the build's row.
  - It settles ok whatever its checks did. One that fails, is interrupted or is gone from the record spends no attempt,
    files no halt and is not encored. The PR then takes its body, pictures, guards and proof from the build's report,
    else the tick's data.
- **PRs.** When its publish settles, ok or not, the tick pushes the landed commit from a fresh workspace. Next it opens
  or rewrites the PR from the build's report and the publish's. Then it moves the ticket to `in-review`. One commit per
  ticket, pushed by `maestro-tm` over HTTPS as `maestro-tm/i<n>`, replacing what the branch held, titled with the spec's
  subject, to `main`. A split's children share one PR, the batch, on `maestro-tm/i<epic>`, titled with the epic's title,
  one commit per child in `filed` order. Its body holds a section per landed child, in that order, under a
  `<!-- batch #N -->` marker. A section is what a lone PR would show, `Closes #N` included. Each landing rewrites its
  own and keeps the others. The batch is a draft while a child has yet to land or close, any landing was a draft, or its
  stack review holds it. Once it is not, it is armed when every landed child is low: the owner merges any other. The
  publish's writer writes the body for the owner, in the form `.maestro/publish/prompts/writer.md` gives. It holds a
  Verdict, a Shape view with the merge line, and the requirements or the builder's gaps folded. The tick shows at most
  40 visible lines of it and folds the sections past that under "More from the writer". The first section stays even
  when it alone passes 40. The publish takes the planner's contract as `--contract`, and the writer's merge line names
  it as the one-way door. Below the body the tick adds a risk line. It adds the contract as the one-way door when the
  writer's merge line does not call it one-way. Above that line the tick adds a tests line, with no model. The publish's
  `guarded` step runs `just guards`, which runs the tests the change adds or edits on this tree and on the base's
  source. The line counts those that fail on the base and pass here, and counts the new ones that do not load on the
  base. It names the new ones that pass on both, which guard nothing, up to three. A fold lists every test by group.
  Then come folds it computes from the concert's record. They are the findings left upheld after the last fix round, the
  plan held against the change, the review's agents with their runtime and how each settled, and the spend. The spend is
  a row per slice concert of the ticket's tour, a build or an encore as its record says, then a total. `Closes #N` with
  the `Relates to` links comes last. The plan fold names the paths the spec's `touches` planned that the change left
  alone, and those it touches unplanned. Tests, the transcripts they write, `test-support.ts` files and files under
  `fixtures/` are left out of the unplanned: the tester chooses them. A transcript the change moved and the writer did
  not place shows under "What the user sees", after the proof when the spec has claims. The publish's `seen` step, not
  the writer, runs `just pictures` in its sandbox, against the commit's parent, which on a revision is the PR's base.
  The tick attaches each picture, one at a time, and shows the diffs. A picture the forge refuses is left out with its
  reason and never costs the landing. A writer that fails costs the build nothing: the tick builds the body from its
  data alone, with the upheld findings folded under `Findings` and no gaps. A PR is a draft, opened with the `WIP: `
  title prefix, which Forgejo treats as a draft and refuses to merge, when the review left findings upheld, no lens
  delivered a review, or the change, or an earlier round of the same PR, edits `docs/rulings.md` or `docs/adr/`. The
  slice's result node decides it and writes the notice that opens the body, a line per reason, which the writer does not
  write. A draft is never armed. Every publish settle rewrites the title and body of the PR already open on the branch.
  An encore that clears the draft so drops the prefix. A revision's settle onto a PR already open comments on the PR
  that it was revised. The comment names the concert and the conflicts it resolved. It asks each official reviewer who
  requested changes to review again. This comes before the ticket moves to `in-review`, so a tick cut in between shows
  and answers again. The push comes just before the text, and a tick cut between them rewrites the text on its next run.
  A push or PR edit that fails halts, naming the landed slice, and keeps the workspace; the next tick pushes again once
  the halt closes. A tick cut after the push finds the PR by its branch. A split's siblings wait while one child's
  publish is recorded, queued or running.
- **Opened head.** A PR the tick opens must show the commit it pushed. A hand push in between reaches it in an `opened`
  event the tour manager sent, which CI passes unchecked. When the head differs, the tick makes the PR a draft, arms
  nothing and halts. A rewrite of an open PR needs no such check.
- **Placed evidence.** The writer places evidence where it serves the reader, by a marker line per piece.
  `<!-- evidence: P<n> -->` places a claim's result, `<!-- evidence: H<n> -->` a hand run as a task item,
  `<!-- evidence: tests -->` the tests line and `<!-- evidence: seen <name> -->` a moved transcript. The tick swaps each
  marker for the block it would show in its own place, once, after the 40-line cap. What the writer places nowhere keeps
  its own place. A marker that names nothing, or a piece already placed, stays a comment the forge hides.
- **By hand in the PR.** A spec's hand runs are commands the owner runs for what no lane can reach; the prover skips
  them. Those the writer did not place show under `## By hand`, after Proof, as `- [ ] **H<n>**` task items. Nothing
  waits on the ticks.
- **Proof in the PR.** When the spec has claims the writer did not place, the body opens with `## Proof`, after any
  draft and interim notice. "What the user sees", when the writer leaves a moved transcript unplaced, and the writer's
  body follow.
  - Per claim, in order, it shows the result sentence in bold. A `Before` and `After` table of up to six rows follows,
    then one line of what the script ignored as the change intends. A cell is cut at 60 characters. A row's note, what
    does not fit in a cell, shows as a numbered footnote under the table.
  - A `<n>.json` of the wrong shape, or a claim with none, reads `not measured`.
  - The section is the tick's: the writer's 40 lines neither count nor fold it, and the writer never restates its
    numbers.
  - The writer starts once `seen`, `guarded` and `proved` have settled, and reads their outputs, an empty directory for
    a check that did not settle ok. It reads `proof` only when the publish was given claims. How it uses them is
    `.maestro/publish/prompts/writer.md`'s.
  - The tick reads regular files directly in the `proof` directory only.
  - A fold "How it was measured" holds each script file under its name, in a block of its own, with the other folds.

### Masterclass

A masterclass performs `.maestro/masterclass.ts` on the lessons and reports of the factory runs, the slice and triage
concerts settled on `<milestone>.i<n>` tours, and proposes issues from them.

- **Listing.** The step lists the milestone and the `release` and `trial` tours back to the start of maestro's record,
  widening its limit on the `concerts` port until a listing comes back shorter than asked, so a run is unread however
  early it started.
- **Watermark.** The newest ok masterclass concert in maestro's record, by start time, not state the tick keeps. A run
  is unread when it settled at or after the watermark began, or when there is no ok masterclass. A run that settles in
  the seconds between the listing and the masterclass start is not in the inputs and counts as read: a known gap.
- **Due.** At least 10 unread factory runs, and no masterclass running; a running slice does not hold it. If the newest
  masterclass did not settle ok, a factory run must also have settled after it, so a masterclass that settles non-ok is
  reported, does not halt, and is retried only after another factory run settles. An ok masterclass newest does not
  block the next one, even when its output was malformed.
- **Overdue.** At 20 unread runs it starts ahead of triage, so a busy intake cannot starve it (Policy: Pick order).
- **Inputs.**
  - `--lessons`: the lessons of every unread factory run and of the newest read runs, up to 30 in all, and of the
    settled slices on the `release` and `trial` tours that settled at or after the watermark's start. The factory runs
    are never among those slices. All of them are ordered oldest start first. The slices are read but neither counted
    nor marked. The heading of a run that settled before the watermark started ends in ` · read`.
  - `--reports`: the obstacles and sightings of the same runs under the same headings, a sighting as
    `path · cites · text`.
  - `--backlog`: the backlog snapshot.
- **Proposals.** Each merges at least one lesson or one report, and targets a repo-relative path, or `docs/adr/` for a
  new ADR. Its kind is `bug` for a defect the reports show, or `enhancement` for a promotion of lessons; an older output
  with no kind reads as an enhancement merging no reports. The planner writes each by `_plain.md`. `settle` keeps a
  proposal only when a concert it cites, after dropping ids no heading names, is unread: one citing none, or only read
  ones, is dropped, not refused, so one stale proposal never fails the masterclass.
- **Routing.** A settled masterclass files one `needs-approval` + `kind/<kind>` + `maestro-tm:masterclass` issue per
  proposal (Forge surfaces: Proposal issue) on every tick until a triage or another masterclass starts after it; a
  slice, encore or stack review starting after it does not stop that. A fingerprint over target, title and body, matched
  against open issues and the 20 newest closed ones, files a repeat once.
- **After.** Each proposal lists in `after` the open issues whose work it needs; an older output with none reads as an
  empty list. The tick marks each issue blocked by every other open `after` issue, so the Dependencies rule holds it. It
  does so on each tick for an issue an open match already holds, which repairs a tick that stopped part way. It says
  which links it skipped as not open, for a newly filed issue only. A proposal only a closed issue matches gains no
  links.

## Forge surfaces

What the tick writes on an issue. `<login>` is the account it acts as (`maestro-tm`), read once per tick from
`GET /user`. Agent text in any of them is made inert: every `<!--` is broken, so it opens no HTML comment, and a Mermaid
`-->` stays whole.

### Closing line

The tour manager never edits the ask. Below it the issue body holds the marker and one line, written when the spec
comment is created or its version changes.

```markdown
<ask>

<!-- maestro-tm -->

Tracked by Maestro Tour Manager · [spec v<N>](#issuecomment-<id>)
```

### Proposal issue

A settled masterclass files one per proposal. The ask holds the target, the body, the concerts that reported the lessons
and reports, the lessons when it merges any, the obstacles and sightings when it merges any, and the fingerprint, which
sits last so a later masterclass finds it; a triage replaces everything below the marker with the closing line.

```markdown
Target: `<target>`

<body>

Concerts: <count> (<concert id>, <concert id>)

## Lessons

- <lesson>

## Obstacles and sightings

- <obstacle, or path · cites · text>

<!-- factory-fingerprint <hash> -->

<!-- maestro-tm -->

---

**Maintainer's turn · the proposal awaits approval**

- **`needs-triage`**: specify and build it.
- **`wontfix`**: drop it.

---

<sub>Label the issue with the choice.</sub>
```

### Spec comment

One comment per issue, found by the `<!-- maestro-tm -->` marker on its first line, created on the tick's first write
and edited in place after. `N` starts at 1 and rises with each routed triage. The area is left out when triage gave
none, and so is any section with no items. With no result the heading is `### Spec v<N>`, with no risk either. A direct
ruling's spec is marked `brief` and named so: `### Brief v<N>` here, `#### Brief` in place of `#### Context`, and
`[brief v<N>]` in the closing line. A spec with neither the mark nor requirements is a brief too. The tick trusts the
first comment opening with the marker, whoever wrote it, so only maintainers write that marker.

````markdown
<!-- maestro-tm -->

### Spec v<N> · risk <risk> · area <area>

#### Context

<what>

Subject: `<subject>`

#### Requirements

- **R<n>** <requirement, in EARS>

#### Proof

- **P<n>** <claim>

#### By hand

- **H<n>** <run>. It shows: <shows>

#### Shape

<caption>

```<mermaid or diff>
<source>
```

1. <note>

#### Decisions

- **<lead>**
  - <point>

#### Consequences

<consequences>

#### Left out

- **<lead>**
  - <point>

<details><summary><b>Touches</b> · <n> files</summary>

- `<path>`

</details>

- Attempts: <n> of <max>

#### Last failure

```text
<failure>
```

Slice concert: `<concert id>`

Reasons: <reason>; <reason> · Relates to #<n> · Last concert: `<concert id>`

<turn>

<!-- maestro-tm-data <data> -->
````

- A split shows `#### Children`, a numbered list, each child's spec folded under its line in a `Spec` fold. A `mermaid`
  flowchart of their order follows when one depends on another. They stand in place of the sections from Context to
  Touches; a duplicate shows `Duplicate of #<n>` there.
- `<turn>` is whose turn it is. While the tick owns the next transition, one bold line, with `<what>` the build, triage
  or stack review running or queued:

  ```markdown
  **Tour manager's turn · <what>**
  ```

  Else the owner's moves out of the state, each one the data leaves open:

  ```markdown
  ---
  
  **Maintainer's turn · <what waits>**
  
  - **`<label>`**: <what it does>
  
  ---

  <sub><how to take one></sub>
  ```

### Data

The `<data>` line is one JSON object, the tick's only state. The `read`, `review` and `revisionBase` fields are
positions a later tick resumes from. A line the tick cannot read halts the tour manager.

| Field          | Holds                                                 | Set by                                                                         | Cleared by                                                                                                                                                       |
| -------------- | ----------------------------------------------------- | ------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `concert`      | The last concert the tick routed                      | a routed settle                                                                | not cleared                                                                                                                                                      |
| `triage`       | The last ok triage, which a re-triage continues       | a routed or dropped ok triage                                                  | not cleared                                                                                                                                                      |
| `read`         | Id of the newest comment a triage was fed             | a triage or encore, a reply ask                                                | a failed triage                                                                                                                                                  |
| `version`      | The spec's version                                    | a routed triage                                                                | not cleared                                                                                                                                                      |
| `specBase`     | The `main` commit the routed triage was cut from      | a routed triage                                                                | not cleared                                                                                                                                                      |
| `approved`     | The spec version a stale bounce took off ready        | a stale bounce                                                                 | a routed triage                                                                                                                                                  |
| `result`       | That triage's output; a string is a question's ask    | a routed triage                                                                | the owner moving the ticket in its triage                                                                                                                        |
| `pending`      | A result whose labels are not yet applied             | a routed triage                                                                | the labels applied                                                                                                                                               |
| `filed`        | An approved split's children                          | each child's filing, in order                                                  | a routed triage                                                                                                                                                  |
| `slice`        | The slice concert the last build started              | a build                                                                        | not cleared                                                                                                                                                      |
| `publish`      | A landed slice's commit, build and publish concert    | a landing, a publish start                                                     | the publish settle, a build, a failure                                                                                                                           |
| `attempts`     | The slices spent, rejected or left with findings      | a rejected slice, upheld findings                                              | not cleared                                                                                                                                                      |
| `failure`      | The reason the last slice failed                      | a slice that does not land, a failed landing check                             | a landing, a landing conflict                                                                                                                                    |
| `parked`       | A slice concert routed but not applied                | a settle moved during its run                                                  | routing it, or any other move                                                                                                                                    |
| `revisionBase` | The commit a revision is cut at and lands on          | an encore of a reviewed PR, a landing conflict, a failed landing check         | a landing, a fresh build, a re-triage, an infra halt                                                                                                             |
| `conflicted`   | The paths a revision conflicted in with main          | an encore of a conflicting PR, a landing conflict                              | as `revisionBase` is                                                                                                                                             |
| `conflict`     | What the encore of a landing conflict is told         | a landing conflict                                                             | as `revisionBase` is                                                                                                                                             |
| `checked`      | The tail of a landing check that failed on main       | such a landing                                                                 | a landing, a fresh build, a retry, a halt, a re-triage                                                                                                           |
| `encore`       | The slice concert to continue                         | a slice blocked or out of attempts, a landing conflict, a failed landing check | a retry, a landing, a parked one, a re-triage, an infra halt                                                                                                     |
| `review`       | Id of the newest review an encore was fed             | an encore of a reviewed PR                                                     | not cleared                                                                                                                                                      |
| `stackReview`  | The stack review an epic started                      | a stack review                                                                 | a stack review that failed or passed a PR head that moved, a restack with a large fix, or over unanswered findings                                               |
| `reviewHead`   | The batch PR head a stack review reads                | a stack review's start                                                         | a stack review that passed a PR head that moved, or a restack that keeps no review: a large fix, unanswered findings, or a failed review's cleared `stackReview` |
| `restack`      | An epic's last restack: head, main, concert, `fixed`  | a restack, its settle                                                          | not cleared; `fixed` when its review starts, and by the next restack                                                                                             |
| `findings`     | The rejected stack review a child, or its epic, holds | a rejected stack review                                                        | the encore fed them, a restack with a large fix, or over them                                                                                                    |
| `unresolved`   | A landed slice left findings upheld, an attempt left  | such a landing                                                                 | the encore fed them, a landing                                                                                                                                   |

### Stack review comment

A new comment per rejected stack review on its epic. Only a restack edits it, rewriting its last line when it drops
findings no encore answered. Agent text in it is made inert.

```markdown
### Stack review · `<concert id>`

<review>

<what became of its findings>
```

### Restack fix comment

A new comment per small restack fix on the batch PR, none when its diff is empty. It is posted before the push, so a
push that fails leaves it standing. It names the head restacked and `main`, and is never edited. Agent text in it is
made inert.

````markdown
### Restack fix · `<concert id>`

Restacking <head> onto <main> resolved conflicts with this small fix, so the stack review does not run again. It is
posted before the push, so a push that fails leaves it standing:

```diff
<the resolvers' diff>
```
````

### Question comments

A new comment per routed triage with questions, and per question the tick itself asks. It is never edited, and the
thread keeps it. Only a comment by `<login>` counts as one; the marker from anyone else is ordinary text. Each part
after the ask is left out when the question has none. `<ahead>`, what waits for the next round, shows only in a routed
triage's comment that carries one.

```markdown
<!-- maestro-tm-question -->

### Maestro asks · <N> questions

---

**Q<n> · <ask>**

<lead>

- **<option>**: <what it does>

> [!TIP] **Recommended: <option>**, <why>

<details>
<summary>Context</summary>

- **<topic>.** <text>

</details>

<ahead>

---

<sub><how to answer></sub>
```

`<how to answer>` is, by question comment:

- triage's questions: ``Reply `@<login> Q1: …`, then label `needs-triage`.``;
- a blocked slice's: the same, then label your choice;
- a re-triage with nothing to feed: ``Reply `@<login> …`, then label `needs-triage`.``;
- a moved ticket's, and a spec ticket's whose body is no spec: `Label the ticket with your choice.`;
- a stale spec's: `No reply needed: the next tick triages it again.`
