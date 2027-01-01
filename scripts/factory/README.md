# Factory tick

One tick of the tour manager; its behaviour, states and rules are in `docs/agents/factory.md`. It drives maestro through
`--json` and calls the forge's REST API directly as its own account, `maestro-tm`, which also pushes the PR's branch and
authors (and, with a key, signs) the commits it lands. On a low-risk PR it arms the forge's auto-merge, so `main`'s
branch protection must require the `check` status for the merge to wait on CI.

The tick imports from `.maestro/`, never the reverse: code a composition shares with it, such as the forge client
`.maestro/forge.ts`, lives there. A step that an operator also runs by hand, and no composition uses, is a script in
`scripts/`, such as `scripts/digest-day.ts` and `scripts/push-page.ts`.

It needs maestro `0.4.0-rc.2` or later on `PATH`, checked before it reads the forge: only from that version does
`config <concert> --json` print the `moduleDir` the tree reader needs. It also calls `encore`, `artifact ls`, `ls --all`
and `--detach`. It needs `jj`, `git` and `bun` to land a slice, `mise` to install and locate each concert's pinned tools
(`docs/agents/factory.md`, Rules, Landing and PRs: Tools), and no python or `fj`.

It marks the concerts of open tickets to keep where maestro has `keep`, and goes on without marks where it has none
(`docs/agents/factory.md`, Rules, Policy: Keep). A newer maestro upgrades the shared record, and an older one cannot
open it. The tick then fails until the installed maestro is upgraded.

It reads `$XDG_CONFIG_HOME/maestro/.env` (`~/.config` by default) if it exists, as maestro does; a variable already set
wins over the file:

| Key                       | Does                                                                                                                                            |
| ------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `MAESTRO_TM_TOKEN`        | The `maestro-tm` account's API token; required, else it exits 1 naming it[^t]                                                                   |
| `MAESTRO_TM_SIGNING_KEY`  | Path of an SSH key that signs its commits; unset leaves them unsigned, a missing file exits 1[^k]                                               |
| `MAESTRO_TM_MILESTONE`    | The milestone whose issues it triages and builds; required unless `--milestone` is passed, else it exits 1 naming it[^m]                        |
| `MAESTRO_TM_NOTIFY_URL`   | URL that gets a plain-text POST when three ticks fail in a row and the forge cannot take the halt issue, such as an ntfy topic; unset only logs |
| `MAESTRO_TM_PAGES_REPO`   | Git address of the repository that each day's digest is pushed to (Pages repository)[^g]                                                        |
| `MAESTRO_TM_PAGES_BRANCH` | The branch the digest is pushed to; none is assumed[^g]                                                                                         |
| `MAESTRO_TM_PAGES_KEY`    | Path of the SSH key that may push there, without a passphrase[^g]                                                                               |

[^m]: Moving to the next release is editing this value.

[^t]:
    `.maestro/release.ts` uses the same token: it reads the release's milestone, and after its approval it pushes
    `main`, creates the forge release and closes the milestone. `just bump-harness`, which the tick also starts, finds a
    harness's Renovate PR and pushes to it with this token.

[^g]: All three or none. With none set, no digest is pushed.

[^k]: `just bump-harness` signs its commit with the same key, and refuses to run without it.

The host, owner and repo come from the `origin` remote (ssh or https). The account needs write access to the repo, which
lets it push branches, open PRs, comment, request reviews, label, file issues and arm auto-merge; give it no admin
right. `.maestro/release.ts` pushes `main` as it, so it needs a place on `main`'s push allowlist, and its signing key on
its forge account. Its login, name and email come from `GET /user` and author every commit the tick describes. The
systemd unit needs no new `Environment=`, since the keys live in the `.env`.

```sh
bun scripts/factory/index.ts [--milestone v0.1.0] [--preset xscout]... [--route-only] [--code-slots 2]
```

| Flag           | Does                                                                                                              |
| -------------- | ----------------------------------------------------------------------------------------------------------------- |
| `--milestone`  | The milestone whose issues it triages and builds; overrides `MAESTRO_TM_MILESTONE` for that tick                  |
| `--preset`     | A preset for each triage, build, masterclass and digest, such as `stub`; repeatable, in order[^p]                 |
| `--route-only` | Routes settled concerts, syncs, copies and pushes a digest's page; starts no build, triage, masterclass or digest |
| `--code-slots` | How many code-slot concerts, such as builds, may run at once; a whole number of at least 1, default 1             |

[^p]:
    A build layers them last, after its risk's preset and its area's; a triage and a masterclass layer them after the
    `triage` preset, which they name themselves. A digest layers them after the `digest` preset. An area preset is an
    optional file, `.maestro/presets/area-<area>.yaml`, whose content grows from the masterclass.

For a claude or pi update the tick starts `scripts/bump-harness.ts` in a process of its own (`docs/agents/factory.md`,
Rules, Landing and PRs: Harness bumps). That needs `bwrap` on `PATH` and, for claude, `CLAUDE_CODE_OAUTH_TOKEN` in the
`.env`; for pi, a GitHub Copilot login in pi's own login file. The log of the run is
`$XDG_CACHE_HOME/maestro-factory/bumps/<harness>-<commit>/log`.

It exits 0 when it acted or had nothing to do, 1 when the forge or maestro failed, its config is missing a key, the
milestone does not exist, a concert's tree cannot be made or a keep mark cannot be changed (the next tick retries) and 2
on a bad flag. It keeps its lock, backlog snapshots and perform logs in `$XDG_RUNTIME_DIR/maestro-factory/`, lands each
slice in a jj workspace under `$XDG_CACHE_HOME/maestro-factory/`, and performs each fresh concert in a workspace of
`main`, and an encore in the workspace of its first concert's commit, each with its own installed dependencies, in
`$XDG_CACHE_HOME/maestro-factory/trees/<commit>/maestro-tm/`, so `maestro ls` names their workspace `maestro-tm`
(`docs/agents/factory.md`, Rules, Landing and PRs: Compositions).

It keeps each day's digest as `<date>.html` in `$XDG_DATA_HOME/maestro-factory/digests/` (`~/.local/share` by default),
and the state of the days beside them in `days.json` (`docs/agents/factory.md`, Rules, Daily digest). A day runs from
midnight to midnight in the machine's time zone.

## Pages repository

For an operator who wants each day's digest in a git repository, such as one whose own workflow serves it as a site. A
project that hosts its pages elsewhere leaves the settings out and takes the file.

1. Give an SSH key without a passphrase write access to the repository. The push offers the forge this key alone, and
   reads no SSH config or agent.
2. Add the forge's host key to `~/.ssh/known_hosts` of the user that runs the tick, and compare its fingerprint with the
   one the forge publishes. The push never accepts an unknown host.
3. Set the three `MAESTRO_TM_PAGES_` keys in the `.env`.
4. Push one page by hand, which prints the page's path in the repository:

```sh
bun scripts/push-page.ts ~/.local/share/maestro-factory/digests/2026-12-30.html
```

It refuses a file that is not named for its day. It exits 1 when the page is not pushed and 2 on a bad call. The tick
then pushes every copied day, the older ones too (`docs/agents/factory.md`, Rules, Daily digest). Its commits are by the
tour manager's account, signed where `MAESTRO_TM_SIGNING_KEY` is set.

## Seat report

For choosing a preset's models: how each seat did in the recorded builds, by model, thinking level, risk and area.

```sh
bun scripts/factory/report.ts [--json]
```

It reads the settled first builds of tickets in every milestone of the data root. It leaves out encores, revisions of a
PR, fixes of an epic's stack, bench replays and running builds. A build with no tiered review is left out and counted.
It needs `maestro` on `PATH` and `MAESTRO_TM_TOKEN`, to read each ticket's labels. A narrow terminal cuts the area and
column names, which `--json` prints whole. It exits 1 when maestro or the forge fails and 2 on a bad flag.

One exception: when a split becomes one change after a stack fix ran, the report counts that fix as a first build.

Each seat is named by its profile. Each of its models and thinking levels heads a table with one row per risk and area,
and one over `all` areas. Every row has the number of builds the seat ran in and its mean tokens per build, weighed as
`maestro ls` weighs them.

| Column       | Seat | Says                                                                  |
| ------------ | ---- | --------------------------------------------------------------------- |
| `passed`     | work | The share of reviewed builds whose first review upheld nothing        |
| `fix rounds` | work | The mean fix rounds per reviewed build                                |
| `unreviewed` | work | Builds whose first review never ran or got no behaviour lens          |
| `upheld`     | lens | The share of its ruled findings that were upheld, duplicates included |

A share with fewer than 20 builds behind it shows as `too few runs` and that number. A review no consolidator ruled on
gives a lens no findings. The tokens of attempts a resume replaced are totalled apart. A preset ties the model to the
risk, so a row suggests a choice and does not prove one.

## Install

The tick runs from its own jj clone, `~/.local/share/maestro-factory/repo`, never from a dev checkout. Each tick moves
the clone to origin's `main` and installs its dependencies, so it runs only pushed code and a PR that changes
dependencies cannot strand it. The clone is the factory's own: nobody works in it. Once, by hand:

```sh
jj git clone --colocate <origin url> ~/.local/share/maestro-factory/repo
(cd ~/.local/share/maestro-factory/repo && mise trust)
```

The units run a tick every 5 minutes. Edit `PATH` and the flags in the service to suit the machine; the milestone is set
in the `.env`, not the unit. After a change, copy the service again, then `systemctl --user daemon-reload`.

The service passes `--code-slots 2`. To go back to one build at a time, remove the flag from the installed unit and run
`systemctl --user daemon-reload`. Builds already running finish, and none starts until no code slot's concert runs. Take
the flag out first too when going back to a commit without it: that tick refuses the flag and exits 2.

```sh
cp scripts/factory/maestro-factory.{service,timer} ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now maestro-factory.timer
journalctl --user -u maestro-factory    # what each tick did
```

To stop it, `systemctl --user disable --now maestro-factory.timer`. A failure the tick cannot route halts it with an
open `maestro-tm:halt` issue; close it to resume. So does the third failed tick in a row, counted by the unit's
`failing.ts` (`docs/agents/factory.md`, Rules, Policy: Halt).

The first tick with a maestro that has `keep` marks the concerts of the open tickets. Set a retention rule that prunes
concerts only after that tick: a concert already pruned stays gone. The concerts of a closed ticket age by that rule,
and beyond it the git history is what remains.

A new environment starts with shakedown runs, each watched by hand: first with the stub harness (`--preset stub`), then
with a cheap model. The tick does not enforce them.
