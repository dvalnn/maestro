---
status: accepted
---

# A lane's git directory is the sandbox's to write

ADR 0005 bound a lane's git directory read-only, so every git write in a lane failed. Agents and checks then spent turns
working around `git checkout -- <path>`, `git update-index` and `git apply --index`. The owner ruled the lane disposable
(#1394, Q1 A). What a sandbox does to the lane's git is its own business, and the host must stay safe from it. This ADR
supersedes the read-only part of ADR 0005. The store, the versions and the changeset stand as it says.

The rule is:

- **The sandbox binds the lane's git directory writable** (`Lane.writable`), and the store's objects read-only
  (`Lane.readOnly`). git in a lane writes its index, `HEAD`, refs and objects there. A new object lands in the lane's
  own `objects`, never in the store. The store's refs stay unmounted.
- **The host never reads or follows what a sandbox left there.** Each lane keeps a third part, `host`, which no sandbox
  sees. It holds the index the host seals through, and the sparse set. Sealing runs `add -A` with that index against
  `--git-dir=<store>`, and records its gitlinks with `update-index`, so that no git runs inside a nested repository
  under that repository's config. The lane's index, config, hooks and alternates play no part. A file the lane's index
  hides from git is sealed all the same. A version records the working copy against the lane's commit, whatever the
  agent committed.
- **The host remakes the lane's git directory at each open and seal.** It does so before each check or prepare line too.
  No line's git writes then mislead the next. It removes the old one, following no link in it, and takes back a
  directory a sandbox locked. Then it writes `HEAD`, the alternates and the files `host` keeps. `git status` in a fresh
  lane shows only the changes since the lane's commit. A sparse lane shows none for the files it leaves out.
- **A read of a running lane reopens nothing.** `ls <concert>` counts a lane's changes while its agent works, so it must
  not remake the git directory. It names new files in a copy of the host's index, which it deletes, and writes no file
  content. It compares the working copy with the commit the lane opened at, which `host` also holds, in `opened.json`.
- **`target.sparse` is still set by git on the lane's git directory**, once, at checkout, before any sandbox has run
  there. The host keeps what that wrote in `host`: `index`, `config`, `config.worktree` and `info/sparse-checkout`. A
  file the sparse set leaves out is sealed once it is present in the working copy; an absent one is no deletion.

A lane opened before `host` existed had a git directory no sandbox could write. The host takes its files as its own the
first time it reopens that lane.

## Considered options

- **A tmpfs overlay on the lane's git directory.** Writes vanish with the sandbox, so the host never sees them. It needs
  bwrap 0.10, which the baseline does not require (ADR 0003). Rejected.
- **Keep the git directory read-only and teach agents workarounds.** That is the status quo whose cost #1394 reports.
  Rejected.
- **Trust the lane's index at seal, as before.** An agent's `update-index --assume-unchanged` or `--skip-worktree` would
  then hide a change from the version. Rejected.

## Consequences

- An agent's commits, refs and objects in a lane are discarded at the next open or seal. Only the working copy counts.
- The host still trusts the stat data of its own index, which no sandbox can write. A change to a file changes its
  ctime, so git hashes it again.
- Each open and seal rewrites a few small files and copies the index.
