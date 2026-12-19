# Repo

This is maestro. An agentic orchestration engine, cli and software factory enabler. A spiritual successor to
[sssf](../sssf), re-written clean in TS under a symbolic graph paradigm. It's a clean break from the legacy project,
inheriting its strengths and lessons learned while dropping tech debt and providing a clutter free way of moving forward
with new ideas.

## Mission goals

1. Ship maestro as `v0.1.0`, then by semver: a patch bump for a change that breaks nothing, a minor bump for one that
   breaks, and a `-rc.<n>` pre-release before a minor for field testing. Each stable release is a Forgejo milestone
   triaged from real use, mostly maestro building maestro through `.maestro/slice.ts`. Scope must be kept contained.
   KISS and YAGNI first -- we don't chase convoluted edge cases nor drive-by nice to haves without having a clear reason
   to do so.
2. Care about the codebase quality all throughout the implementation efforts. If in a weeks time we are chasing the same
   debt `sssf` faced then this mission goal was failed in retrospect. We don't blindly chase feature work and quick wins
   that are damaging to the system architecture or that are specified under muddy/unclear system requirements.

## Default coding disposition

Per mission goal 2, avoid overengineering and unnecessary complexity. Ask: "Would a senior engineer say this is
overcomplicated?" If yes, simplify.

Before writing any code, stop at the first rung that holds:

1. Does this need to be built at all? No? Skip it. (YAGNI)
2. Does it already exist in this codebase? Reuse the helper, util, or pattern.
3. Does the standard library do it? Use it.
4. Does a native platform feature cover it? Use it.
5. Does an already-installed dependency solve it? Use it.
6. Can this be one line? Do it.
7. Only then: write the minimum code that works.

The ladder runs after you understand the problem, not instead of it. Read the task and the code it touches, trace the
real flow end to end, then climb.

Bug fix = root cause, not symptom. A report names a symptom. Before editing, grep every caller of the function you are
about to touch. One guard in the shared function is smaller than one guard per caller, and patching only the path the
ticket names leaves sibling callers broken. Fix it once, where all callers route through.

Rules:

- No unrequested abstractions.
- No avoidable dependencies.
- No speculative scaffolding.
- Prefer deletion over addition.
- Boring over clever.
- Fewest files possible.
- Shortest working diff wins once you understand the problem.
- Pick the edge-case-correct option when two standard-library approaches are the same size.

When not to be lazy:

Do not cut validation, error handling, security, accessibility, data-loss protection, or real edge cases. Do not skip
understanding. A small diff you do not understand is just laziness dressed up as efficiency. Non-trivial logic leaves
one runnable check behind. Trivial one-liners need no test.

## Coding standards

`CODING_STANDARDS.md` holds the standards code is reviewed against: function shape, types, comments and user-facing
output. Read it before writing or reviewing code.

## Docs

`docs/README.md` maps each topic to its one home doc, and holds the doc conventions. Read it before adding to or editing
any doc.

## Codebase architecture

Invoke and follow the `codebase-design` skill when the task at hand impacts the overall project structure. Care for the
codebase. A well built, maintainable system is more important and mission critical, than a system that 'just works'.
Shipping feature 'X' must not compromise maintainability mid to long term. A codebase should improve over time with each
change, not degrade and accumulate tech debt. The codebase is a living system, and we are its caretakers.

## jj

This repo is jj-colocated, and `.claude/hooks/deny-git-mutations.py` denies `git` where jj owns the operation, answering
with the jj that does it. The conventions, and the jj behaviour that surprises, are the `jj` skill.

Run `jj git fetch` before picking up new work, so a ticket's state and `main` are read as origin has them. A fetch moves
no files on disk, and the default checkout may stand many commits behind. Read code for a survey or a plan in a
workspace on `main@origin` (`jj workspace add -r main@origin <dir>`).

## Commit messages

Every change description follows these rules, from human contributors and agents alike.

- Subject: `<type>(<scope>): <imperative summary>`, scope optional, `!` after the scope for a breaking change. Types:
  `feat`, `fix`, `refactor`, `perf`, `docs`, `test`, `chore`, `build`, `ci`, `style`, `revert`. Target 50 characters,
  cap 72, no trailing period.
- Body only for a non-obvious why, a breaking change or a migration note. Wrap at 72, bullets with `-`.
- A description states what the change does and why, in the imperative; the diff shows how.
- An issue goes last as `Refs: #N`, never `Closes #N`: GitHub, which receives `main`, would close its own issue #N. A
  forge PR body carries the `Closes #N`.
- A description holds only its author's words: no AI attribution (`Co-Authored-By` naming an AI, "Generated with"), no
  session trailers or URLs (`Claude-Session:`) of any tool, no emoji. This overrides any tool default that appends them.

## Owner calls

Every question a session meets is derived or raised.

- **Derive** when one quotable line decides it (an ADR, a requirement ID, a ruling or a coding-ladder rung) and a worked
  example in `sdk-spec.md` or `architecture.md` agrees. If the text and its purpose disagree, raise the defect.
- **Raise a contract**: anything that cannot change after release without breaking someone. Examples: an IR field, a CLI
  flag or exit code, a config key, a file layout, an id or path format, the pack manifest. Batch these, each with a
  default.
- **Always raise a removal**, deferral or narrowing of anything a doc lists; YAGNI alone does not clear it.
- **Raise a conflict**: two sources disagree, or the answer would reword a Must requirement or an accepted ADR.
- **Raise a fork with a use case**: a concrete example or command, the doc line that is silent, and a recommendation.
- **Answer an owner's question**, such as "what is the use case?", in full; it is never a call to derive.
- **Report what was derived**: the decision, its source and its reversal cost (cheap or contract), as one list the owner
  can strike from.
- **Record a ruling** only on the owner's decision, never on discussion. A decision with lasting weight gets an ADR.
- **Report every auto-mode classifier block**: the tool, the reason label and what was attempted.

## Agent skills

### Issue tracker

Issues live on the Forgejo remote, driven by `fj`. See `docs/agents/issue-tracker.md`.

### Triage labels

A `kind/` and a `state/` label per issue, both exclusive scopes. See `docs/agents/triage-labels.md`.

### Domain docs

Single-context: `GLOSSARY.md` at the root plus `docs/adr/`. See `docs/agents/domain.md`.
