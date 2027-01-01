# Issue tracker: Forgejo

For agents and the owner: where issues live, their shape, and how a slice reports. Issues live on the forge,
[`tiago/maestro`](https://git.amorimcasa.org/tiago/maestro/issues), driven by `fj` as `forge-bot` (`FJ_USE_BOT=1`, set
in `.claude/settings.json`). Never `gh` or `glab`; `fj --help` lists the commands. What `fj` cannot do goes through the
`forgejo` skill's `forge.py api`.

`.scratch/` is untracked working space for drafts and the session handoff, never an issue.

## The issue

- **Body.** The ask: a slice brief or a backlog item. Once work starts, the ask stops changing; an agreed scope change
  is a comment saying what changed and who agreed it.
- **Citations.** An issue or brief cites only ids the repo or tracker holds (requirement IDs, ADRs, issue numbers),
  never a call tag from a chat session (`D26`, `E118`).
- **Labels.** One `kind/` and one `state/` label (`triage-labels.md`). Both scopes are exclusive, so adding a `state/`
  label replaces the old one.
- **Tour manager.** The ask sits above a `<!-- maestro-tm -->` marker and stops changing; below it the tour manager
  keeps one line linking its spec comment. The owner answers its questions in a reply mentioning `@maestro-tm`, the
  login it acts as. It reads any other comment only when such a reply cites it. Surfaces and rules: `factory.md`.
- **Milestone.** The release that ships it, named by its version (`v0.1.0`). The open milestones are the roadmap, each
  description its goal; an issue with none is icebox, an indefinite deferral. Planned but not ready is a milestone
  beside `state/needs-triage`. Pre-releases (`-rc.<n>`) have no milestone: they are cuts toward the one that does.
- **Closing.** A PR whose body says `Closes #N` closes it when it merges, a tour manager PR included (auto-merge too). A
  change pushed straight to `main` says `Refs: #N`, and its issue is closed with `fj issue close N -w`. A duplicate is
  closed at once with `state/duplicate` and a back-reference. The tour manager closes an epic once all its children are
  closed, and its batch PR and blockers no longer open. Nothing else closes an issue.

## Commands

`fj` has a verb for issues, labels, comments and search. What its help cannot say:

- `fj issue edit <n> body` opens an editor; prefer a comment once work has started.
- `fj issue search --labels` filters by label, and `--state all` includes closed issues.

Milestones, dependencies and any other API call go through the `forgejo` skill's `forge.py`; the tour manager calls the
REST API itself, in `.maestro/forge.ts`.

## When a skill says "publish to the issue tracker"

Create the issue, then set its labels and, if a release ships it, its milestone.

## When a skill says "fetch the relevant ticket"

View the issue and its comments. The user normally passes the number.

## A decision marker

For an agent that made a decision the owner did not make. The owner's daily digest lists it (`factory.md`: The day
file). Write the marker only on a real decision, never to approve or to report:

```text
<!-- maestro-decision -->
**Decided:** <what was decided, in one line>
**Undo:** <what undoing it costs, in one line>
```

- The two lines stand right under the marker. One comment may hold several markers.
- Only a comment by `forge-bot` counts. A marker in a quote or a code block does not.

## A slice brief and its report

The brief is the issue body, in the spec template (`.forgejo/ISSUE_TEMPLATE/spec.md`). Where a picture says it faster,
add a **Summary**: the smallest view of the target shape, such as a `diff` of the call tree, file tree or API.

The report is the closing comment, in this order:

1. **Summary**, only where what landed differs from the brief's.
2. **Evidence**: the acceptance table, each item and how it is met: the test that pins it, or `met, no new test: …`, and
   the `just check` result.
3. **Door**: one-way (a contract: IR field, public CLI flag or exit code, config key, an id or path format users type,
   pack manifest) or two-way, then the **blast radius** in a few words.
4. **Derived, not ruled**: the list `CLAUDE.md` "Owner calls" asks for.

Leave out a file inventory and a walk through the diff; the diff is one click away.
