# Tour manager

For the owner and agents looking up how the tour manager moves a ticket and what it writes on the forge.

The Maestro Tour Manager ("tour manager") is maestro in factory mode, and the name it signs on a ticket. A **tick** is
one run of `scripts/factory` (install and flags in its `README.md`). The terms **settle**, **slice**, **publish**,
**stack review**, **restack** and **masterclass** are in the [glossary](../../GLOSSARY.md); the concerts are
`.maestro/{slice,publish,review,restack,masterclass}.ts`. A **bump** is one test of a new claude or pi release.

## State machine

A ticket's state is its `state/` label (meanings in `triage-labels.md`); a move replaces it, since the scope is
exclusive. Each edge names the actor that causes the move; the tick sets the label unless the owner does it by hand.
Actors:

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
    IP -->|"[tick] requeue ¹"| RA
    IR ==>|"[owner] changes"| IP
    IR -->|"[tick] check"| RA
    NI ==>|"[owner] answer"| RA
    NI ==>|"[owner] answer triage"| NT
    NI ==>|"[owner] apply"| IP

    classDef owner stroke:#d4a72c,stroke-width:3px
    class NA,NI owner
```

1. A landing conflict, a failed landing check, or a moved batch PR head (Rules, Build: Moved head).

The owner may move any open issue to `ready-for-human` or `wontfix`; the diagram draws it from `needs-approval` only. A
closed issue is no label: the forge's closed state.

## One tick

```mermaid
flowchart TD
    T(["timer"]) --> L{"locked?"}
    L -->|yes| X(["exit"])
    L -->|no| K["keep marks ¹"]
    K --> H{"halted? ²"}
    H -->|yes| X
    H -->|no| B["pin main ³"]
    B --> S[["route"]]
    S --> SY["sync ⁴"]
    SY --> DG["digest ⁸"]
    DG -->|starts| X
    DG -->|none| HB["harness PRs ⁷"]
    HB --> P[["pick ⁵"]]
    P --> W["write back ⁶"] --> X
```

1. Set and clear the marks that keep concerts, even while a halt is open (Rules, Policy: Keep).
2. Until the `maestro-tm:halt` issue closes (Rules, Policy: Halt).
3. Read the forge's `main` commit, then fetch `origin`; a failed fetch fails the tick (Rules, Landing and PRs: Tick
   base).
4. A merged PR closes its issue; closed dependencies free tickets; an approved split files its children; a batch PR's
   draft prefix follows what holds it.
5. At most one PR rebased or restacked, then at most one concert started, in a free slot (Rules, Policy), even with
   several code slots free. `--route-only` does neither.
6. Labels, the spec comment, any question comment and the closing line (Forge surfaces).
7. Rules, Landing and PRs: Harness bumps. A bump takes no slot, and `--route-only` skips this step.
8. Copy the page of a settled digest and push the copied pages, then start a due one in a free second slot (Rules, Daily
   digest). `--route-only` copies and pushes, and starts none.

The first step that starts a concert ends the pick; one that starts none passes on.

```mermaid
flowchart TD
    P(["pick"]) --> RB["rebase or restack one PR"] --> C{"a code slot free?"}
    RB -->|restack starts| S
    C -->|yes| SF{"stack fix?"}
    C -->|no| Q
    SF -->|none| SR{"stack review?"}
    SR -->|none| E{"encore?"}
    E -->|none| SL{"build?"}
    SL -->|none| Q{"second slot free?"}
    Q -->|yes| PB{"publish?"}
    PB -->|none| BN{"notes read?"}
    BN -->|none| MO{"overdue masterclass?"}
    Q -->|no| X(["none started"])
    MO -->|none| TR{"triage?"}
    TR -->|none| MC{"due masterclass?"}
    MC -->|none| X
    SF -->|starts| S(["one started"])
    SR -->|starts| S
    E -->|starts| S
    SL -->|starts| S
    PB -->|starts| S
    BN -->|starts| S
    MO -->|starts| S
    TR -->|starts| S
    MC -->|starts| S
```

## Routing a settle

By the kind of concert that settled. Red marks the halt.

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
    K -->|"stack fix"| SX["commit on top, or retry, or file issues ⁵"]
    K -->|masterclass| PR["needs-approval ²"]
```

1. The owner moved the ticket during the run: a slice is parked, a triage's verdict dropped (Rules, Triage: Moved during
   a run).
2. One issue per proposal (Rules, Masterclass).
3. An ok restack is checked and pushed; any other leaves the PR for a rebase by hand.
4. Whatever its outcome: the ticket moves to `in-review`, unless the batch PR's head moved (Rules, Build: Moved head).
5. An ok fix lands as one commit, and the stack review runs again. A rejected one starts again while an attempt is left,
   then files the findings (Rules, Build: Stack fix).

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
2. A slice whose last reviewed lane holds no patch settles `rejected` (`the slice changed nothing`).
3. Rules, Build: Blocked.
4. `just check` failed on the slice merged onto a moved `main`: an encore, no attempt spent (Rules, Build: Encore).
5. The ticket stays `in-progress` until the publish settles. A fresh tiny build has no publish: its PR opens from the
   build's report.

A stack review (Rules, Build: Stack review):

```mermaid
flowchart TD
    SV{"outcome"}
    SV -->|ok| ARM["free and arm the batch PR"]
    SV -->|rejected| FD["a stack fix, then a second review"]
    SV -->|failed| HALT["halt"]

    classDef fault stroke:#e5534b,stroke-width:3px
    class HALT fault
```

## Rules

Constants and edge cases (attempts, line caps, slot logic) live in `scripts/factory/` and its tests; this section holds
what code cannot say.

### Policy

- **Risk.** The risk names the slice's preset, `.maestro/presets/{low,medium,high}.yaml`, and gates the owner's part:
  - low builds, opens a PR and merges itself: the tick arms the forge's auto-merge on the PR (fast-forward only, waits
    on the required `check` status), unless it is a draft;
  - medium builds and waits for the owner to merge its PR;
  - high waits in `needs-approval` for the owner to approve the spec, unless a stale spec's re-triage keeps the approved
    spec (Build: Stale spec), then merges as medium does.

  The owner merges by fast-forward: `main` takes signed commits only. A split's batch PR arms only once its stack review
  passes.

- **Reads and cut ticks.** A ticket or PR can change between two reads, and a tick can be cut after any write. So take
  the facts of a build from one read, and record every start before making it. The tick falls short of this in places,
  which are no licence for new work:
  - a triage, a publish, a stack review, a restack, a landing check and a masterclass start with no record made first;
  - an encore of a PR in review takes its facts from two reads of the PRs.
- **Slots.** A code slot holds a slice, its encore, a stack fix, a stack review or a restack. `--code-slots` sets how
  many there are: one by default, two in the factory's unit. The one second slot holds a publish, a notes read, a
  digest, a triage, its encore or a masterclass. A concert holds its slot while it runs. With every code slot busy the
  tick skips the whole build step, and an issue whose own concert runs is neither triaged nor built. Unrelated tickets
  may build at once on the same files, so link a known clash "blocked by" (Build: Dependencies).
- **Build choice.** A `ready-for-agent` ticket whose spec has no children is one change, whatever its `kind/` label.
  Starting its build turns `kind/epic` into `kind/enhancement`. The build step logs why it passes over a ready ticket:
  - its own concert runs;
  - its spec comment holds no spec, which the label `needs-triage` mends;
  - it has open dependencies, or its batch has work in flight;
  - it is a child that is not its batch PR's tip;
  - its own branch's open PR holds children of an earlier split, until the owner lands or closes that PR.

  With every code slot busy, the tick logs the ready tickets instead.

- **Pick order.** Within builds and within triage, an issue the owner pinned on the forge comes first, then the rest
  oldest first; a ticket with an open dependency is skipped, a pinned one included.
- **Keep.** The tick marks the concerts of open tickets with `maestro keep`, so that a broad prune leaves them.
  - A concert is marked in the tick that starts it, the landing check too.
  - Each tick also works out every mark afresh. A ticket's concerts are the factory concerts on a tour that ends in
    `.i<n>` ([ADR 0029](../adr/0029-what-a-result-rests-on-is-computed-from-the-graph.md)).
  - They are marked while the ticket is open, in any milestone. Once it closes, landed or not, the next tick clears the
    mark, one set by hand too. It leaves every other concert's mark alone.
  - An unmarked concert ages by the user's retention rule, like any other. That rule decides how far back a trace can
    go, and beyond it the git history is what remains.
  - With a maestro that has no keep mark, the tick says so and goes on. A mark that cannot change is named, and the tick
    does its other work and then fails. The next tick tries again.
  - Two gaps stay. A tick can die between a start and its mark, with no tick for more than 24 hours after the concert
    settles. A mark can fail for that long while a halt is open, with no new alert.
- **Halt.** These stop the tick with an open `maestro-tm:halt` issue naming the cause; closing it resumes:
  - a triage, build, stack review, restack or masterclass that fails to start; a triage that gives malformed output (the
    ticket keeps its state and is triaged again). A publish that maestro or a pinned tool refuses files no halt: the PR
    opens from the build's report. A notes read or a bump files none either: the harness PR says that it failed. No
    fault of a digest files one: the log says it;
  - a stack review that settles neither `ok` nor `rejected`, or rejects because no lens delivered a review;
  - a slice that settles `failed` without a `blocked:` reason, an infra fault: the ticket is requeued to
    `ready-for-agent` with its attempts kept;
  - a landing that fails, a conflict no build can be told included, a failed `just check` not;
  - a PR the tick just opened whose head is not the commit it pushed, after a hand push in between: the PR becomes a
    draft and stays unarmed. The retry pushes a lone PR's landed commit again. A split's child is built again on that
    head;
  - a spec comment's data line the tick cannot read;
  - the third failed tick in a row with no halt open. The unit's `ExecStopPost` counts, so a failure before the tick
    runs counts too: the hook, and all it imports, loads no package. A success resets the count. When the forge cannot
    be reached, every third failure pushes to `MAESTRO_TM_NOTIFY_URL`, or logs with none set.

### Triage

Routes, the spec format and the bug diagnosis are in `.maestro/triage/prompts/`.

- **Answers.** Any verdict that asks the owner a question goes to `needs-info`, whatever its risk, never to
  `needs-approval`. The owner answers by replying in a comment that mentions `@<login>`, such as
  `@maestro-tm Q1: no, ok results only`, then moving the ticket to `needs-triage` (to `ready-for-agent` to continue a
  blocked build). A waiting spec in `needs-approval` is answered or redirected the same way. A reply is final: a
  re-triage does not ask again what it settled.
- **Feeding comments.** A triage, first or encore, is fed the ask, the last proposed spec, and each comment above `read`
  that is a question comment or mentions `@<login>` as a whole word in any case. A fed reply can cite a comment of the
  issue, as a `#issuecomment-<id>` link or as `comment <id>`. Each cited comment follows the replies once, in id order,
  unless it is already fed or is the spec comment. Citations inside it are not followed. A re-triage with nothing new to
  feed starts nothing: the tick asks for a reply mentioning `@<login>` and moves the ticket to `needs-info`.
- **Splits.** Once the owner approves a split, the tick files the children as `ready-for-agent` in the epic's milestone,
  each with `Part of #N` and its spec as a Spec ticket's body; the epic moves to `in-progress` and a child skips triage.
  A child whose subject has the type `fix` is labelled `kind/bug`, any other `kind/enhancement`, whatever the epic's
  labels. A retry reuses the issue recorded in `filed` for a child's position, which keeps any `kind/` label it has. The
  tick links only a dependency on an earlier child, so the stack keeps the order shown.
- **Epic close.** The tick closes an epic once every filed child is closed and neither its batch PR nor a blocker of it
  is open. So a closed epic's batch has landed or was dropped, unless the owner closed the epic by hand. Closing the
  children does not drop a batch: the owner closes its PR without a merge.
- **Duplicates.** A duplicate is closed at once as `state/duplicate` when its original is open or closed as completed;
  otherwise the ticket goes to `needs-info` with a question.
- **Moved during a run.** A settle whose ticket is no longer where the run expects it is not applied; a closed ticket is
  left alone. Otherwise the ticket moves to `needs-info` and a question comment asks which way. A slice's result is kept
  as `parked`, and the question offers `in-progress` (apply it), `ready-for-agent` (build again) or `needs-triage`. A
  triage's verdict is dropped as stale; the question offers only `needs-triage`.

### Build

- **Spec ticket.** A `ready-for-agent` ticket with no spec comment is built from its body, when the body holds a spec in
  the spec comment's shape; `.forgejo/ISSUE_TEMPLATE/spec.md` is its skeleton and `spec-body.ts` its check, run before
  any build and with no concert.
  - Required: ``Subject: `<subject>` ``, a Requirements list in EARS form and a Touches list of repo paths. Context is
    the text before the first heading; Proof, By hand, Decisions and Left out are optional.
  - Risk and area come from Touches as triage's do, so a high-risk spec ticket builds with no approval.
  - A body that fails the check moves to `needs-info`, and a question comment names each fault and the ways on.
  - The build request leaves By hand out, both the spec's section and the ask's, since no lane can run it. The spec
    comment and a re-triage keep the spec's.
  - The tick builds the body as written, and tells the build each unread comment that mentions `@<login>`. So label
    `ready-for-agent` only on a body and comments you wrote or reviewed.
- **Dependencies.** A dependency is a forge "blocked by" link, a split's children or not, that sets triage and build
  order: a spec is written, and built, against real `main`. Triage skips an intake ticket while any of its dependencies
  is open, and a build skips a ready ticket likewise. A dependency is freed when it closes, merged or not, or when its
  link is removed. A split's earlier child is also freed, at triage as at build, once it has landed on the batch PR. A
  ready ticket waiting says so in its spec comment's last line, as `queued, waiting on #12, #14`. A split's children
  build in order, each on the one before it: a child waits for each earlier open child that has not landed on the batch
  PR.
- **Stale spec.** A fresh build first asks whether `main` changed any of its spec's `touches` since `specBase`. If so
  the tick posts a question comment naming each changed file, moves the ticket to `needs-triage` and records the spec's
  version as `approved`; the re-triage is shown the approved spec, and when the planner finds it still holds, the tick
  routes it straight to `ready-for-agent`. A brief is exempt and builds with no comparison: it holds no design that
  `main` can make wrong, and its build reads the current code.

  The approval holds only while the ask, the body above the closing line, is the one the spec was recorded with. The
  tick compares the two when the re-triage starts, to show the spec as approved or as the last proposal. It compares
  them again at the settle. There a `kept` answer restores the spec only if they match. Otherwise the tick routes the
  re-triage's own spec by its risk. So an edit made or undone during the re-triage changes only the second comparison.

  A spec recorded from a body is the exception at the start: its first triage is shown the ask alone, with no old spec.
  The settle still compares. A spec with no `askHash` is judged by its version alone.

- **Encore.** A ticket continues its last slice concert, so the builder keeps what it learned and is told only what
  changed: an owner's reply, a conflict with `main`, a requested review, or a failed landing check, each under its own
  heading in `--request` (`route.ts` builds them). A lone PR's revision lands folded into its `revisionBase`, so it
  keeps one commit.
  - A rejected encore with an attempt left is retried as a fresh slice. So the tick keeps in `told` each review and
    reply that a build was told, and clears it only when a PR takes the build.
  - A fresh slice is also told each unread reply that mentions `@<login>`, which the tick records as read and told once
    the slice starts. With no such reply, `read` stays, so the next triage is still fed an unanswered question.
  - A fresh slice's `--request` holds all of `told` under the same headings. While a lone PR is open and `told` holds a
    review, that slice is cut at the PR's head, so it lands as a revision.
- **Fold on a batch.** A child's revision folds into its `revisionBase` only when that commit is the child's own. The
  tick's account authored it, and its `Refs` line names the child. It also folds into the tick's merge for the child's
  conflict. Over any other commit, such as a stack fix or a hand push, it lands as a new commit on top.
- **Moved head.** `head` records the batch PR head that a build stands on. Every push onto an open batch PR holds only
  while the PR is still at the expected head. So does the push of a lone PR's rebase.
  - A child whose publish finds the head moved pushes nothing. It returns to `ready-for-agent`, with no attempt spent
    and no question.
  - Its encore is cut at the current head and told that the head moved. It is told a failed check it has not yet been
    fed, so not again after a refused publish. It is told no old conflict.
  - A child with a last build and no recorded `head` counts as moved while its batch PR is open.
  - A rebase or restack that finds the head moved leaves the PR to a later tick.
- **Cut start.** A build's record is `starting`, the data that the build will have. A tick cut before it records the
  start routes the slice with that data once it settles, with no question. This holds in `in-review`, `in-progress` and
  `ready-for-agent`. Applying its parked result uses `starting` too. With no slice, the next tick computes the build
  afresh.
- **Batch publish.** A settle pushes or lands a commit built on the batch PR's head as it stands. A revision, rebase or
  rebuild made in between would cost that build. So the batch waits while a settle is pending. That is a code-slot
  concert on the epic's or a child's tour, or a recorded child publish or stack fix. Until then it takes no build,
  encore, rebase, restack, stack review or stack fix. Only a batch PR's tip takes a review.
- **Restack.** A batch PR that conflicts with `main` is restacked by one concert over the whole stack
  (`.maestro/restack.ts`); a failed restack leaves the PR for a rebase by hand, and spends no attempt. A small fix (20
  changed lines or fewer, in files the conflict markers were in) keeps a passed stack review and is posted as a comment;
  a large one clears the review and runs it again. The comment, and the note on dropped findings, follow the push. Only
  a PR whose tip is in review is restacked. Once the tip closes, the owner rebases, merges or closes the PR by hand.
- **Stack review.** A split's children are reviewed as one change once each has landed on the batch PR or closed
  (`.maestro/review.ts`), to catch the seams between them. The batch PR stays a draft while the review is due, running,
  or rejected with its stack fix yet to land; an `ok` review arms it when every landed child is low. A `rejected` one
  posts its review on the epic. `reviewHead` records the head the review covers, so a push over it runs the review
  again. A freed PR whose head moved is a draft again, and its review and findings are dropped.
- **Stack fix.** A `rejected` review with the batch's tip open starts a stack fix, unless the PR's head is not the one
  the review covers. It is a slice on the epic's tour, in a code slot. It is cut at the PR's head and fed the epic's ask
  and the findings. It may touch any child's files. An ok fix lands as one new commit on the head after one landing
  check, and a comment on the PR names the commit and the fix's draft notice. The stack review then runs again over the
  whole range. A fix that lands as a draft keeps the PR a draft for the owner.
- **Stack fix push.** The push holds only while the PR is still at the head the fix was cut at. A push that finds the
  head moved lands nothing, and the fix counts as one that pushed nothing.
- **Stack fix limits.** While a fix runs, the batch waits (Batch publish). Each start spends one of the epic's two
  attempts. It is recorded with its head before the slice starts, so a cut tick finds the slice on the tour. A rejected
  fix, a fix that pushed nothing and a start with no slice each start again while an attempt is left. Findings that
  stand after both, or a tip not open, are filed as `needs-triage` `kind/bug` issues, and the PR stays a draft.

  Each filed finding is blocked by the epic and by its open batch PR. So Dependencies holds it until the batch lands or
  is dropped. An open issue that already carries the finding is linked instead of filed again. It gets no link while in
  progress or in review, or when it is the epic or its child. An open blocker of the epic is linked to the PR alone. A
  later tick that files the same findings adds any missing link, even one the owner removed.

- **Stack fix commit.** A fix commit names the epic, so no child's revision folds into it (Fold on a batch). A rebase or
  restack keeps each fix commit with its own subject.
- **Blocked.** A blocked agent moves its ticket to `needs-info` and spends no attempt; a question comment offers
  `ready-for-agent` (continue with my answer) or `needs-triage`. Obstacles never block a ticket.
- **Reports.** A settled slice files no issue for its obstacles or sightings: the next masterclass reads them and
  proposes one issue per cause. Gaps are not filed: the writer lists them in the PR's Requirements fold, and the owner
  files the ones worth a ticket.

### Landing and PRs

- **Tick base.** After its guards a tick reads the commit the forge holds as `main`, then fetches `origin` once. Every
  triage, fresh build, masterclass, landing and split base uses that commit, never the local `main`.
- **Compositions.** Only what is approved on `main` runs. A fresh concert performs from a jj workspace at the tick's
  `main` commit, with its own installed dependencies, so the graph, config, presets, profiles and packs all come from
  `main`; its lane is still cut at its own base. The digest performs from `.maestro/digest.ts`, since the name
  `classics.digest` finds only the pack installed on the machine. An encore runs in the tree of its first concert's
  commit.
- **Tools.** Each concert's sandboxes get the `bun` and `just` its cut pins in `mise.toml`, installed if missing. An
  encore gets those of its own cut. The tick passes their directories as `sandbox.path`, in place of the user config's.
  So no later bump reaches a running concert, and any other tool comes from the system. A pin with no exact version, or
  a failed install, refuses the start (Policy: Halt). Removing a version a running concert uses breaks it.
- **Never runs a slice's code.** Not on its own host: it installs only in trees of `main`, and the landing check runs in
  a lane's sandbox.
- **Landing.** An ok slice lands in a fresh jj workspace on the tick's `main` commit (`maestro cs apply`, then a
  description from the spec's subject and `Refs: #N`). The tick records the commit as the ticket's `publish`, and the
  ticket stays `in-progress`. A fresh slice cut at a different base than it lands on gets a landing check
  (`.maestro/landing-check.ts`, `just check` in a sandbox); a rejected check sends the ticket to `ready-for-agent` for
  an encore, with no attempt spent. A `maestro cs apply` that exits 3 is a conflict, not a failure: the merge becomes
  the encore's `revisionBase`.
- **Publish.** Once the landed commit is recorded, the tick starts `.maestro/publish.ts` on it in the second slot. It
  runs the prover, `seen` and `guarded`, then the writer, which also reads the stored spec's hand runs; it settles ok
  whatever its checks did, and one that fails spends no attempt and files no halt: the PR then takes its body from the
  build's report. A tiny fresh build has no publish. The tick then builds its body in the writer's layout: the issue's
  title as Asked, and the diff in full.
- **PRs.** When its publish settles, ok or not, the tick pushes the landed commit as `maestro-tm/i<n>` and opens or
  rewrites the PR, then moves the ticket to `in-review`, unless the batch PR's head moved (Build: Moved head). A split's
  children share one batch PR on `maestro-tm/i<epic>`, a section per child under a `<!-- batch #N -->` marker. A child
  can hold more than one commit there (Build: Fold on a batch). With two sections or more, a head lists each one's
  subject, door and risk above them. A PR is a draft, titled with the `WIP: ` prefix, when the review left findings
  upheld, no lens delivered a review, or the change edits `docs/rulings.md` or `docs/adr/`; a draft is never armed. The
  body is `pullBody` in `route.ts` and the writer prompt `.maestro/publish/prompts/writer.md`.
- **Target.** A spec's Target is checked against the landed commit and its parent. The files must stay under Touches,
  and each touched package's `src/index.ts` must export what it lists (`scripts/shape.ts`). The body says the views
  held, or tables those that differ for the owner. A build that recorded no touched files is not checked.
- **Health.** Every PR's body says what the change did to the checks' reach, from its diff and the two files it reads
  (`scripts/shape.ts`). It lists each suppression added outside tests, counts those removed there, and gives each
  shrink-only baseline that moved. An added suppression or a grown baseline is the owner's call.
- **Opened head.** A PR the tick opens must show the commit it pushed, since CI passes an `opened` event the tour
  manager sent unchecked. When a hand push made the head differ, the tick drafts the PR, arms nothing and halts. Once
  the halt closes, a split's child is built again on that head (Build: Moved head).
- **Harness bumps.** Renovate opens one PR per claude or pi update, and `scripts/factory/bumps.ts` owns its life. A PR
  from a fork is left alone.
  - The tick starts one read of the release notes (`.maestro/bump-notes.ts`) per PR and release, in the second slot. A
    file in `$XDG_CACHE_HOME/maestro-factory/bump-notes/` keeps the PR, the release, the read's own tour and its concert
    id until the read is posted. So a read is posted on its PR even after the PR moves to another release. With no valid
    read, the PR says so.
  - A tick cut during the start leaves the file with no concert id. The next tick then looks for the concert on the
    read's tour. It starts the read anew only when it finds none and no live process performs on that tour.
  - The tick starts `just bump-harness` once on each commit that Renovate pushes, in a process that outlives the tick.
    The release must be at least 3 days old by the date `mise` gives. With no date, no bump starts.
  - Each run has a folder, `$XDG_CACHE_HOME/maestro-factory/bumps/<harness>-<commit>/`, with its start time, last step
    and result, and the log of a run the tick started. A run stops after 30 minutes. A run with no result counts as
    running for one minute, or while it holds the lock of its harness. After that it counts as failed.
  - A failure is told on the PR while the PR is still at the tested commit. The tick does not try that commit again.
  - A PR counts as tested when its head is one commit past `main`'s history, signed with the tour manager's key. The
    tick never arms it: the owner's merge approves it.
  - When `main` moves past a tested PR, the tick rebases and signs its commit with no new bump, and the PR stays held.
    On a conflict it pushes nothing, and Renovate rebases the PR.

### Masterclass

A masterclass performs `.maestro/masterclass.ts` on the factory runs' lessons and reports and proposes issues from them.
It shares `Promotion`, `Masterclass` and `settle` with the classics pack's `masterclass` entry, which a project with no
forge performs to write each proposal as a Markdown file instead. The factory's masterclass does not perform that entry.
The entry's prompt repeats this one's clustering and diagnosis rules
([classics README](../../packs/classics/README.md#entries)). Due, overdue and the inputs are constants in
`scripts/factory/masterclass.ts`.

- **Stale proposals.** A proposal citing no unread concert is dropped, not refused, so one stale proposal never fails
  the masterclass.
- **Watermark.** The newest ok masterclass concert in maestro's record, by start time; a run is unread when it settled
  at or after the watermark began. A run that settles in the seconds between the listing and the masterclass start
  counts as read: a known gap.
- **Routing.** A settled masterclass files one `needs-approval` + `kind/<kind>` + `maestro-tm:masterclass` issue per
  proposal, matched by fingerprint against open issues and the 20 newest closed ones.
- **After.** The tick marks each proposal's issue blocked by the open issues its `after` lists, so the Dependencies rule
  holds it.

### Daily digest

Each morning the tick draws the digest of the day before, as the page `<date>.html` in
`$XDG_DATA_HOME/maestro-factory/digests/`. `scripts/factory/digest.ts` owns it. The file `days.json` beside the pages
holds the state of each day and its concert.

Green: the page waits for the owner, on the machine or in the pages repository. Dotted: a fault, or no page.

```mermaid
flowchart TD
    s(["new day"]) -->|"tick, no halt ¹"| a["active"]
    a -->|"07:00 next day ²"| g["starting"]
    g -->|"concert id ³"| r["started"]
    g -.->|"start refused ⁴"| a
    g -.->|"cut, none found ⁵"| n(["closed"])
    r -->|"page ⁶"| c(["copied"])
    r -.->|"no page ⁷"| n
    c -->|"push ⁸"| p(["pushed"])
    c -.->|"push failed ⁹"| c

    classDef done stroke:#57ab5a,stroke-width:3px
    class c,p done
```

1. Each tick that finds no halt marks its local day, even when it fails later or runs with `--route-only`. A day with no
   mark gets no digest. A marked day with no concert still gets one.
2. The digest comes ahead of every other start that fills a slot, and waits while the second slot is busy. The tick
   writes `starting` once the day is gathered and before it launches the concert. From then until its concert settles,
   the digest holds the second slot, and a free code slot still takes work.
3. A start ends the tick. After a cut tick, a later one finds the id on the day's tour, `digest.<date>`. It waits while
   a process still launches there.
4. Also when the day cannot be gathered. The tick logs the reason and goes on. Later ticks try again until the local day
   ends.
5. The launch never recorded a concert, or a prune deleted it. The record cannot tell which, so the day closes and the
   log says so.
6. The copy needs no free slot. A failed copy is logged, and the next tick tries again. The page outlives a prune of the
   concert.
7. A quiet day, a pruned concert, or a `rejected` or `failed` settle. The log gives the reason once.
8. Only where the pages settings are set (Pages repository). The push needs no free slot.
9. Also when the time limit stops it. The tick logs the reason and goes on, and each later tick tries again.

- **One per day.** A day never gets a second digest from the tick, whatever the milestone. A cut start can lose a day.
  The tick makes up no day older than the day before. The owner can make one by hand (The day file).
- **File of days.** A file that the tick cannot use stays as it is. The tick logs its path and starts no digest until
  the owner mends or removes it. With no file, the tick starts with no days.
- **Runtime.** The preset `.maestro/presets/digest.yaml` gives the digest's agent its model. The tick's own `--preset`
  flags apply after it.
- **Pages repository.** With the pages settings set, each tick pushes the copied days to it, newest first, whatever
  their age. `scripts/factory/README.md` (Pages repository) says how to set it up. With none set, the tick pushes
  nothing and says nothing. With only some set, the push fails and the log names the missing ones.
  - **Commit.** `scripts/push-page.ts` adds one commit to the branch as the forge has it then, and changes only
    `site/maestro-<date>.html`. It never forces, so a commit that someone else pushes meanwhile makes the push fail. A
    page that the branch already holds needs no commit and counts as pushed.
  - **Limit.** All pushes of a tick share one minute. The days it does not reach wait for a later tick.
  - **Served.** "Pushed" in the log does not say that the site shows the page, since the tick cannot read the site.

## Forge surfaces

What the tick writes on an issue. `<login>` is the account it acts as (`maestro-tm`), read once per tick from
`GET /user`. Agent text in any surface is made inert: every `<!--` is broken, so it opens no HTML comment, and a Mermaid
`-->` stays whole.

- **Closing line.** The ask is never edited. Below it the issue body holds the `<!-- maestro-tm -->` marker and one line
  linking the spec comment (`tracked` in `route.ts`).
- **Proposal issue.** One per masterclass proposal, built by `proposalIssue` in `route.ts`.
- **Spec comment.** One comment per issue, found by the `<!-- maestro-tm -->` marker on its first line, created on the
  tick's first write and edited in place after (`specCommentOf`, `lastSpecLines`). The tick trusts the first comment
  opening with the marker, whoever wrote it, so only maintainers write that marker. Its last line is the data line
  (below), and above it `<turn>` says whose turn it is: the tick's, or the owner's with each move out of the state.
- **Stack review, Restack fix and Stack fix comment.** A new comment on the epic or the batch PR. Only the last line of
  a stack review comment is ever edited. `restackComment` and `stackFixComment` build the fixes'.
- **Harness PR comments.** On a claude or pi PR, built by `bumps.ts`. One comment per release opens with
  `<!-- maestro-tm-bump-notes <harness> <version> -->` and holds the notes read, or why there is none. Each new outcome
  of a bump is a new comment that opens with `<!-- maestro-tm-bump -->`: held, or failed at a step. A failure shows the
  end of its output, unless that holds a credential.
- **Question comments.** A new comment per routed triage with questions, and per question the tick itself asks, built by
  `questionOf`. An option's effect, when it has one, shows under it as `Effect: …`. A note on the next round follows the
  last question, under a hidden `<!-- maestro-tm-ahead -->` line. A hidden `<!-- maestro-tm-no-options -->` line ends
  the lead of a question that offers no options. Only a comment by `<login>` counts as one. Its last line says how to
  answer, by comment:
  - triage's questions: ``Reply `@<login> Q1: …`, then label `needs-triage`.``;
  - a blocked slice's: the same, then label your choice;
  - a re-triage with nothing to feed: ``Reply `@<login> …`, then label `needs-triage`.``;
  - a moved ticket's, and a spec ticket's whose body is no spec: `Label the ticket with your choice.`;
  - a stale spec's: `No reply needed: the next tick triages it again.`
  - a re-approved stale spec's: `No reply needed: the next tick builds it.`

The day file reads back the question comments, the moves of `<turn>` and the Before and After pairs of PR bodies
(`questionCommentOf`, `movesOf`, `changesOf`). A change to one of these layouts changes its reader too.

### Data

The `<data>` line is one JSON object, the tick's only state; the type is `Data` in `route.ts`. The `read`, `review` and
`revisionBase` fields are positions a later tick resumes from. A line the tick cannot read halts the tour manager.

| Field           | Holds                                   | Set by                                                                                                 | Cleared by                                                                                                             |
| --------------- | --------------------------------------- | ------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------- |
| `concert`       | last routed concert                     | a routed settle                                                                                        | not cleared                                                                                                            |
| `triage`        | last ok triage                          | a routed or dropped ok triage                                                                          | not cleared                                                                                                            |
| `read`          | newest comment fed                      | a triage or encore, a fresh slice told a reply, a reply ask                                            | a failed triage                                                                                                        |
| `version`       | spec version                            | a routed triage                                                                                        | not cleared                                                                                                            |
| `specBase`      | `main` the triage read                  | a routed triage                                                                                        | not cleared                                                                                                            |
| `approved`      | version a stale bounce took off ready   | a stale bounce                                                                                         | a routed triage                                                                                                        |
| `askHash`       | hash of the ask of `result`             | a routed triage, a spec recorded from a body; a restored spec keeps its own                            | not cleared                                                                                                            |
| `triageAskHash` | hash of the ask the running triage got  | a triage or encore start                                                                               | its settle                                                                                                             |
| `result`        | triage output                           | a routed triage                                                                                        | the owner moving the ticket in its triage                                                                              |
| `pending`       | labels not yet applied                  | a routed triage                                                                                        | the labels applied                                                                                                     |
| `filed`         | split children                          | each child's filing, in order                                                                          | a routed triage                                                                                                        |
| `slice`         | last build's concert                    | a build                                                                                                | not cleared                                                                                                            |
| `starting`      | data of a build whose slice is starting | a build, before its slice starts                                                                       | the build's start being recorded                                                                                       |
| `publish`       | landed commit, build, publish           | a landing, a publish start                                                                             | the publish settle, a build, a failure; a moved head keeps it                                                          |
| `attempts`      | slices spent                            | a rejected slice, upheld findings                                                                      | not cleared                                                                                                            |
| `failure`       | last failure reason                     | a slice that does not land, a failed landing or rebase check                                           | a landing, a landing conflict                                                                                          |
| `parked`        | unapplied settle                        | a settle moved during its run                                                                          | routing it, or any other move                                                                                          |
| `head`          | batch PR head of the last build         | a build, a fresh slice's landing, a failed rebase check                                                | a build with no open batch PR                                                                                          |
| `revisionBase`  | revision cut and landing commit         | an encore or retry of a reviewed PR, a landing conflict, a failed landing or rebase check              | a landing, a fresh build, a re-triage, an infra halt                                                                   |
| `conflicted`    | conflicted paths                        | an encore of a conflicting PR, a landing conflict                                                      | as `revisionBase` is                                                                                                   |
| `conflict`      | encore's conflict text                  | a landing conflict                                                                                     | as `revisionBase` is                                                                                                   |
| `checked`       | failed check tail                       | such a landing, a failed rebase check                                                                  | a landing, a fresh build, a retry, a halt, a re-triage                                                                 |
| `encore`        | concert to continue                     | a slice blocked or out of attempts, a landing conflict, a failed landing or rebase check, a moved head | a retry, a landing, a parked one, a re-triage, an infra halt                                                           |
| `review`        | newest review fed                       | an encore of a reviewed PR                                                                             | not cleared                                                                                                            |
| `told`          | reviews and replies builds were told    | an encore told a review or a reply, a fresh slice told a reply                                         | a PR taking the build                                                                                                  |
| `stackReview`   | epic's stack review                     | a stack review                                                                                         | a failed review, a pass of a moved head, a batch PR off its review's head, a large restack fix, a landed stack fix     |
| `reviewHead`    | head the review covers                  | a stack review's start, a push that keeps its review                                                   | a stack review that passed a head that moved, a batch PR off its settled review's head, a restack that keeps no review |
| `restack`       | last restack                            | a restack, its settle                                                                                  | not cleared; `fixed` when its review starts, and by the next restack                                                   |
| `findings`      | stack review no fix has answered        | a rejected stack review                                                                                | a landed stack fix, a batch PR off its settled review's head, or a restack with a large fix                            |
| `stackFix`      | epic's stack fixes                      | a stack fix's start, its landing; `filed` when its findings are filed                                  | not cleared; `running` by its settle, `filed` by a new stack review                                                    |
| `unresolved`    | upheld findings left                    | such a landing                                                                                         | the encore fed them, a landing                                                                                         |

## The day file

For an operator who wants one day of this repository as a page. The tick gathers the day before by itself (Rules, Daily
digest). By hand, the gatherer prints the day that `classics.digest` draws:

```sh
bun scripts/digest-day.ts --date 2026-12-30 --milestone v1 > day.json
```

Without `--date` it takes the day before today. Without `--milestone` it takes `MAESTRO_TM_MILESTONE`, as the tick does.
With neither, or with a milestone that the forge does not have, it prints no file, names the fault and exits 1. Only
what waits is held to the milestone: the rest covers the whole repository.

It reads the forge as `maestro-tm`, with the tick's token, and maestro's record. A day and its times are in the
machine's time zone. A failed read prints no file and exits 1, and a value that is no calendar date exits 2. A ticket's
record that cannot be read, such as one of an older format, is named on stderr. It costs only its own decisions, and a
ticket that waits is then listed by its title, with no question.

- **Shipped.** One item per commit that landed on `main` on the date. A commit in a merged PR landed when the PR merged,
  any other at its committer time.
- **Moved.** One item per open ticket whose factory concert started or settled on the date. Its time is the start of the
  newest such concert, so work past midnight shows on both days.
- **Decided.** The decision markers of the date (`issue-tracker.md`: A decision marker). Also the decisions of each new
  spec that a triage settled on the date ruled ready to build without the owner's approval. A later triage takes none
  away. A decision that two specs of one ticket hold counts once. Each links to the spec comment while that still shows
  it, and else to its ticket, beside the name of its concert.
- **Waits.** What waits when the gatherer runs, whatever the date, on the open tickets of the milestone:
  - each question of a `needs-info` ticket that the tour manager has not read past. No comment closes one before that;
  - each approval of a `needs-approval` ticket, with its moves.
- **Pending.** A ticket of the milestone that waits with nothing to answer on the page:
  - a `needs-info` ticket with no open question, or with a record that cannot be read;
  - an `in-review` ticket, unless every change in its PR is low risk, since that PR merges itself (Rules, Policy: Risk).
- **Foot.** The factory concerts started on the date, landing checks among them, and their hours of work, less the time
  held or stopped.

A factory concert is one of a kind that the tour manager performs, on a tour that it uses. A run by hand on a ticket's
tour counts too, since the record does not say who started a concert.
