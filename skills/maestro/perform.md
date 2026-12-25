# Perform

Steps to perform a composition and read its result, then reference for `compose`, `perform` and the follow verbs. Every
verb but `cs` takes `--json` and `--debug`, and `--preset <name>` and `-c <key>=<value>` (repeatable) where its help
lists them; every other flag is in `maestro <verb> --help`.

## Steps

1. **Find the workspace**: `.maestro/config.yaml` from the cwd up. None, or a runtime, target or check missing: follow
   [bootstrap.md](bootstrap.md). Done when `maestro compose <c>` reports no `CFG.*` or `HOST.*` diagnostic (codes show
   under `--json`); a runtime set only in a preset needs `--preset <name>` on that compose too.
2. **Pick the composition**: `<pack>.<composition>` of an installed pack, or a file. `maestro rep --json` lists each
   installed one with its doc, params, config entries and a `perform` line; `maestro rep <pack>.<composition>` shows
   one. Done when every required param has a value from a flag or the config.
3. **Pre-flight**: `maestro compose <c> [flags]`, with the flags perform will get. Done on exit 0. Before a perform on a
   paid harness, give the user the plan's `repo.agent` bound as the spend ceiling.

   **Shape the request** in four parts: the ask, what is not to be built, what the tests must pin, and the definition of
   done. List what the tests must pin as outcomes, not markup. Ask the builder for the test of each outcome, or why it
   has none. Ask also for each choice the request did not decide, and each departure from the spec.

   ```md
   Add `--json` to `shop list`. Not to be built: paging, or other output formats. Tests must pin: `--json` prints one
   array of items; an empty shop prints `[]`; the plain output is unchanged. Done when: the tests pass and
   `shop list --help` names `--json`. Keep these short in your report: the test of each outcome, or why it has none;
   each choice this request did not decide; each departure from the spec.
   ```

   Where you write the composition, take those answers in a typed `reply` field ([sdk.md](sdk.md)), not in the report.
   An installed composition takes no new field, so there the request asks for them in the report.

   **Check the lane** before the perform: a lane has no forge, no tracker client and no concerts. It holds only the
   base's commits and the seed. Every input the task names exists there. Every decision the task cites from a comment or
   an issue is written into the request or a committed file. When a check fails, fix the request or the base before you
   perform. Done when both hold.

   The lane is cut at `target.base`, so work not in that base is absent from it. In a jj-colocated repository a bookmark
   such as `main` does not move on a new change, so it can lag the working copy. `jj log -r '@- & ::<base>'` prints the
   working copy's parent only when the base holds it; when it prints nothing, pass `-c target.base=<commit>` to
   `compose` and `perform`.

   To run on work no commit holds, pass `-c target.seed=working-copy` for the checkout's uncommitted work, or
   `-c target.seed.patch=<file>` for a patch on the base. A working copy brings every untracked file git does not
   ignore, so first check `git status` for one an agent must not read. It stands on `HEAD`, so drop a configured base
   with `-c target.base=!delete`. The changeset holds only the agents' work, and `maestro cs apply` refuses uncommitted
   changes, so the seeded work is committed first, never stashed.

4. **Perform detached.** `perform` holds its terminal until the concert settles, and a signal to its process group
   cancels it. `--detach` runs it in a session of its own:

   ```sh
   maestro perform <c> [flags] --tour <slug> --title "<what for>" --detach
   ```

   Done when it exits 0 with the concert's id on stdout.

5. **Follow**: `maestro wait <id> --timeout 90s` in a loop, the timeout shorter than your tool call's own limit. Exit
   124 means still running. Exit 4 means the concert holds at an approval, and stderr names it. A user who wants to see
   it live runs `maestro watch <id>` in their own terminal. On exit 4, run `maestro approval` to read the request:
   - Rule only on a request of the concert you started.
   - Read the prompt and the inputs of its request, and read each artifact file an input names. The text leaves out the
     row of an input that the prompt shows. It shows any other on one line, so use `maestro approval --json` when an
     input has more than one line.
   - Rule only when the user told you to. Else give the user the prompt and the inputs, and ask for the ruling.
   - Rule with `maestro approval <id> ok` or `maestro approval <id> reject "<reason>"`, then wait again. Where the
     request asks for an answer, copy a command that `wait` prints:
     `maestro approval <id> ok --instance <name> -- <answer>`.
   - A request marked `no process` outlived its concert's process, and `wait` shows that concert as `failed`. It still
     takes a ruling. Then run the `maestro resume` that the ruling prints, with `--detach`.

   Done on any exit other than 4 and 124.

6. **Read the result**: the exit code ([SKILL.md](SKILL.md), section Exit codes and outcomes), the closing block on
   stderr and the outputs on stdout (section Perform). On a `rejected` concert, read the root cause's `logs` file next.
   Done when the user has the outcome, the root cause instance and its reason when not `ok`, and the changeset
   ([changesets.md](changesets.md)).

## Compose

`maestro compose <c> [param flags]` builds the composition and pre-flights it, spending and writing nothing unless given
`--out`.

- `<c>` is `<pack>.<composition>`, a `.ts` or `.js` composition file, or a `.json` IR file.
- Params are kebab-case flags: `maxRepairs` is `--max-repairs <value>`; a boolean is `--strict` or `--no-strict`.
- Compose alone falls back on the composition's first example set for params no flag or config gives, so it composes
  with no flags. Perform never does, and refuses a missing required param with `CFG.required`.
- Output: `<name>: <count> node instances, <count> repo.agent`, with `up to` where a group or loop bounds it.
  Diagnostics go to stderr as `<code>: <message>`, then the hint, which is the fix.
- `--plan` adds every node with its kind and count, and each agent's node, seat, profile, harness, model and thinking;
  `--json` carries the same as `agents`.
- `--out plan.json` saves the IR; `maestro perform plan.json` performs exactly that IR, taking no param flags.
  `maestro compose --concert <id>` shows the plan a concert was performed from.

## Perform

`maestro perform <c> [param flags] [--tour <slug>] [--title <text>]` pre-flights, then performs the plan as a concert. A
perform that refuses prints why and exits non-zero.

- Stderr: `concert <id>` once it starts; when it settles, a `concert <short id>  <outcome>  <elapsed>` row, then
  `at <instance>` and `reason <reason>` when not `ok`. `<elapsed>` is the working time, then any wait, as in
  `1h02m (+11h20m held)`.
- Stdout, piped: one `<port>  <value>` line per result output. A scalar prints as is, any other value as compact JSON,
  an artifact as its absolute path. A `rejected` concert shows its root cause's outputs, such as a check's `logs` and
  `lane`; a `failed` one shows none.
- `--json`: `{ id, status, resultNode, resultExpansion, reason, outputs, metrics, tokens, artifacts }`. `artifacts` is
  the concert's artifact directory; an artifact output is `{ path, contentHash, producer }`, `path` relative to it.
- `--tour <slug>` (else `MAESTRO_TOUR`) puts the concert on a tour, `--title <text>` labels it in `ls`.

## Follow

An `<id>` is a concert's full id, its short id (8 letters from `k` to `z`, as `ls` shows it) or a prefix of either no
other concert's starts with.

- `maestro wait <id> --timeout <duration>` prints what `perform` prints once the concert settles and exits with its
  code: 124 on the timeout, 4 at an approval hold, with `approvals` in `--json`. A hold with no process gives the
  settled outcome instead.
- `maestro watch <id>` piped prints JSON Lines, one per instance state change, ending with a `{"type":"concert",...}`
  line holding `wait --json`'s document. It takes no timeout: bound it as `timeout 90s maestro watch <id>`.
