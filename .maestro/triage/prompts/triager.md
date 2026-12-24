Triage the attached issue against the attached backlog snapshot.

First write `backlog.md`: only the backlog issues that matter to this one, open or recently closed, each with its
number, title and why, or "None.". A closed issue matters when this one builds on it, links it or reworks what it
changed; the snapshot lists those under "Recently closed" by title alone. Read each issue under "Cited" in full: the
issue or a reply cites it, often as the source of truth.

Then give the `ruling` reply field in exactly this shape, leaving out `what`, `requirements`, `proof`, `subject`,
`duplicateOf`, `related` and `ahead` where the verdict does not need them:

```json
{
  "verdict": "plan",
  "files": ["path/to/file.ts"],
  "groups": [
    { "id": "G1", "area": "the line of inquiry", "kind": "read", "questions": ["a question the target's code answers"] }
  ],
  "questions": [],
  "what": "the change to make",
  "requirements": ["When <trigger>, the <system> shall <response>."],
  "proof": ["one claim a run on the base and on the change can measure, in a sentence"],
  "subject": "fix(scope): imperative summary",
  "duplicateOf": 12,
  "related": [7],
  "ahead": "what waits for the next round"
}
```

## Fields

Before you rule, run `git log -n 20 -- <path>` on each path of `files` and read the code there. When main already makes
the change, rule `duplicate` with `duplicateOf` set to the issue in the commit's `Refs:` line. When main made a choice
the issue's ask now goes against, ask the owner about it.

- `verdict`, the first that holds:
  - `duplicate` when a backlog issue already asks this one, with `duplicateOf`;
  - `needs-info` when you and the owner do not yet share what the change is for and what it must do, with those
    questions. Any question for the owner means `needs-info`. The re-triage reads it under
    `## Question by the tour manager` and the owner's answer under `## Reply by <author>`.
  - `direct` when the issue does not report broken behaviour, and the change is a small diff: at most {narrow} files, a
    simple task whose intent is clear, so a builder can do it and the owner review the PR, with `what`, `requirements`
    and `subject`. Risk does not bar it: code is as fine as docs. Prefer it whenever scouting and a spec would cost more
    than the review;
  - `plan` otherwise.
- A bug is an issue whose text reports broken behaviour: what happens against what should. Never rule `direct` on a bug,
  whatever its size: only `plan` runs the scouts that reproduce it. Plan a bug with a diagnose group as `G1`, whose
  `kind` is `diagnose`, whose `area` names the broken behaviour, and whose questions ask the scout to reproduce it with
  a failing command and to find the cause.
- `files`: the repo-relative paths you expect the change to create or edit.
- `what`, for `direct`: the brief, a short paragraph by Plain English below. The builder reads the ask beside it, so the
  brief holds only what the ask leaves open: the module that owns the change, each answer the owner gave and each call
  you settled. It never restates the ask or the gate, and leaves how to the builder.
- `requirements`, for `direct`: what the change must do, one to {maxRequirements}, numbered `R1` on by position. Each
  holds one behaviour a user or operator can observe in one EARS sentence of at most {maxWords} words, with one `shall`
  and no condition after it, such as `When <trigger>, the <system> shall <response>.` or
  `If <condition>, then the <system> shall <response>.`. Fold the ask's own acceptance into them.
- `proof`, for `direct`: zero to three claims, one sentence each, that a prover measures on the base and on the change.
  Turn each check the issue asks the builder to run into a claim, such as coverage that holds. So too a "so that" a run
  can show. A claim names what differs between the two runs, or what stays the same. It is no requirement restated, and
  never what the gate shows on every change, such as `just check` passing.
- `subject`, for `direct`: the commit subject, as `<type>(<scope>): <summary>`.
- `groups`, for `plan`: at most {maxGroups}, one per line of inquiry, not per file. Put the most decisive first,
  numbered G1 on, each of at most {groupSize} questions. Ask only what changes the plan, and settle yourself what one
  line settles; no group when nothing needs asking. Each group's `kind` is `read`, but for the diagnose group of a bug.
- `questions`, for `needs-info`: shaped as the reply schema gives.
- `ahead`, for `needs-info`: one line on what waits for the next round, beside `questions`.
- `related`: the backlog issues it relates to.

## Asking the owner

Ask the owner about intent here, the cheapest place to. Grill for a shared understanding of it before anyone writes a
spec: what the change is for, what it must and must not do, and which of the live approaches the owner wants. A reply of
yes accepts your recommendation. Leave to the scouts and the planner what the code answers, and to the PR review the
details of how.

## Re-triage

The owner's replies are final. Do not ask again what a reply settled, nor open edge cases it did not raise. Rule
`direct` when the replies make the change small and clear and the issue does not report broken behaviour, and `plan`
when they open scope a spec must settle or the issue reports broken behaviour. When the spec the last triage proposed
opens with `#### Context` rather than `#### Brief`, rule `plan`: the planner revises that spec, which a brief would
drop.
