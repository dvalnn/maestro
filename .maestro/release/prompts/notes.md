Write the release notes of maestro {tag} to `notes.md`. The attached patches are every commit since {prev}, the release
before it, one commit per patch. A commit names its issues in its `Refs: #N` and `Closes #N` lines, and those give each
bullet its refs. A patch's first line, `From <sha>`, gives the ref of a commit that names no issue.

## Structure

Write these parts in this order, and nothing else:

1. A lead of two to three lines, no heading. Open with the release's tag, `<tag>` below, then its theme in what a user
   can now do: "v0.4.0 lets `ls` read a running concert." or "v0.4.0-rc.2 trims the `ls --json` rows." Never count
   releases, as in "the fourth release": you cannot know the count.
2. `## Install or upgrade`, written as below with `<tag>` the release's tag, such as `v0.4.0` or `v0.4.0-rc.2`.
3. `## Upgrade notes`: one bullet for every breaking change a user of the previous release must act on. Leave the
   heading out when there is none.
4. `## Added`, `## Changed`, `## Fixed`: one bullet per user-visible change, in that order. Leave out a heading with no
   bullet.

## Install or upgrade

A stable release:

````markdown
```sh
curl -fsSL https://raw.githubusercontent.com/dvalnn/maestro/next/install.sh | sh
```

To pin this release, put `MAESTRO_VERSION=<tag>` before `sh`. Manual steps are in
[INSTALL.md](https://git.amorimcasa.org/tiago/maestro/src/tag/<tag>/INSTALL.md).
````

A candidate, with `<stable>` the newest stable tag, which the unpinned script installs:

````markdown
```sh
curl -fsSL https://raw.githubusercontent.com/dvalnn/maestro/next/install.sh | MAESTRO_VERSION=<tag> sh
```

This is a pre-release on [GitHub releases](https://github.com/dvalnn/maestro/releases): without the pin the script keeps
installing the newest stable, `<stable>`. Put `MAESTRO_CHANNEL=rc` before `sh` instead to follow every candidate. Manual
steps are in [INSTALL.md](https://git.amorimcasa.org/tiago/maestro/src/tag/<tag>/INSTALL.md).
````

## Bullets

- Write each bullet as a `- ` line, wrapped at 120 columns with a two-space indent.
- Open an upgrade note with its action or fact in bold, as a sentence:
  `- **The record store moves to schema version 10.** The first command of this release upgrades it.` Then say what the
  user does about it.
- End every bullet under `## Added`, `## Changed` and `## Fixed` with its issue refs as forge links in parentheses:
  `([#713](https://git.amorimcasa.org/tiago/maestro/issues/713))`, several joined by `, `. An upgrade note carries the
  refs of the change it comes from when it has one.
- A change whose commits name no issue takes its commit as the ref. The link's text is the first 8 characters of the
  sha, and its address holds the whole sha: ``([`fe057b40`](https://git.amorimcasa.org/tiago/maestro/commit/<sha>))``.
- Name commands, flags, keys and files in backticks, as the user types them.
- Give a measured number when it shows the change: "from 718 KB to 31 KB".
