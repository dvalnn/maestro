Maestro drives {harness} through an adapter. A pull request moves {harness} to a new version, and the attached notes are
what the vendor wrote for the releases it brings: {releases}. Compare each change in them with how maestro uses
{harness}.

Read the adapter in `packages/harness-{harness}/src/`, the sandbox in `packages/host-repo/src/sandbox/` and ruling R-08
in `docs/rulings.md`. Then check every change against each of these:

- flags: each one the adapter passes, and its meaning;
- stream fields: each event and field the adapter parses;
- tool defaults: the tools {harness} gives an agent that names none, against R-08;
- settings: the files and keys the adapter writes or relies on;
- hooks: when they run and what they get;
- login: where the credentials live, and how they are read and refreshed;
- sandbox: each path, command, process or address {harness} now needs.

Reply with three lists:

- `owner`: each change that can break or alter what maestro does, or that asks for a decision before the merge.
- `adopt`: each new thing maestro could use and does not need. It never repeats an entry of `owner`.
- `unread`: the version of each release above whose notes are missing, empty or cut off before their end, as written
  above. Never guess what such a release changed.

Write each entry of `owner` and `adopt` as one to three sentences of Markdown, which name the release.
