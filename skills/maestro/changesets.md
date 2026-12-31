# Changesets

A changeset is a directory: `base`, the commit the lane was cut from, then `0001.patch`, `0002.patch` and on, one commit
each, subject the lane version that wrote it, and a `message` file when made with one. An empty changeset holds `base`
alone.

## Show

`maestro cs show <id>` prints the concert's changeset as a diff on its base, the message first, without touching the
checkout; `--stat` or `--summary` for less. Hand that to the user. It still works once the checkout is gone, while
maestro's store holds the base.

- It shows the `result` node's changeset, else the last `ok` instance's; `--node <instance>` picks another. On a concert
  that is not `ok`, stderr warns it is that instance's, not a delivered result.
- `--node <instance> --partial` takes the work a failed, blocked or cancelled agent kept instead.

## Verify

After you show a changeset, verify it in a throwaway clone. This apply needs no yes from the user.

```sh
git clone <checkout> ~/verify/<id>   # the clone stands on the checkout's HEAD
maestro cs apply <id> -C ~/verify/<id>
```

- Keep the clone outside `/tmp`, which can be cleared while the work is open, and outside the user's checkout.
- After `target.seed`, commit the seeded work in the clone before the apply: the patch file, or the checkout's
  uncommitted and untracked files. That commit stays in the clone.
- Exit 3 means conflicts, which the checkout would get too. Report them to the user before any apply to the checkout.
- A clone holds no ignored files, so install the dependencies first. Then run the project's full check there.
- Where the request names guards, remove each one in the clone and see its test fail. The apply left the change staged,
  so `git restore <path>` brings the guard back.
- Delete the clone once the user has applied the changeset or turned it down.

## Apply

Applying is the user's step, taken on their yes.

- `maestro cs apply <id>` stages it on the checkout's `HEAD`: the `target.repo` the concert recorded, or `-C <repo>`.
  `-C` also serves an older concert, and `apply` needs it when the checkout is gone. It refuses an empty changeset,
  uncommitted tracked changes, and a base that neither the checkout nor maestro's store for the concert's target holds
  (fetch it). Exit 3: a patch left conflict markers in the files.
- After `target.seed`, the seeded work is committed first, never stashed: the changeset builds on it. That commit is the
  user's too.
- `--commit` then commits it with the changeset's `message` and the user's git identity; with no `message` it stages
  nothing and exits 1.
- `maestro cs drop --yes [-C <repo>]` resets the checkout's tracked files, undoing an apply.
