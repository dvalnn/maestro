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

   **Check the lane** before the perform: a lane has no forge, no tracker client and no concerts, and holds only the
   base's commits. Every input the task names exists in the tree at the base. Every decision the task cites from a
   comment or an issue is written into the request or a committed file. When a check fails, fix the request or the base
   before you perform. Done when both hold.

   The lane is cut at `target.base`, so work not in that base is absent from it. In a jj-colocated repository a bookmark
   such as `main` does not move on a new change, so it can lag the working copy. `jj log -r '@- & ::<base>'` prints the
   working copy's parent only when the base holds it; when it prints nothing, pass `-c target.base=<commit>` to
   `compose` and `perform`.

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
   - Read the prompt and the inputs of its request, and read each artifact file an input names. The text shows an input
     on one line, so use `maestro approval --json` when an input has more than one line.
   - Rule only when the user told you to. Else give the user the prompt and the inputs, and ask for the ruling.
   - Rule with `maestro approval <id> ok` or `maestro approval <id> reject "<reason>"`, then wait again.

   Done on any exit other than 4 and 124.

6. **Read the result**: the exit code ([SKILL.md](SKILL.md), section Exit codes and outcomes), the closing block on
   stderr and the outputs on stdout (section Perform). On a `rejected` concert, read the root cause's `logs` file next.
   Done when the user has the outcome, the root cause instance and its reason when not `ok`, and the changeset
   ([changesets.md](changesets.md)).

## Compose

`maestro compose <c> [param flags]` builds the composition and pre-flights it, spending and writing nothing unless given
`--out`.

- `<c>` is `<pack>.<composition>`, a `.ts` or `.js` composition file, or a `.json` IR file.
- `maestro compose --concert <id> [--plan|--graph|--json]` shows the plan a concert was performed from, under its
  recorded config, from any folder.
- Params are kebab-case flags: `maxRepairs` is `--max-repairs <value>`; a boolean is `--strict` or `--no-strict`. A
  param with no flag takes its value from config (a pack's only), then its default.
- Compose alone falls back on the composition's first example set for params no flag or config gives (an optional one
  only when no optional param is given), so it composes with no flags. Perform never does, and refuses a missing
  required param with `CFG.required`.
- Output: `<name>: <count> node instances, <count> repo.agent`, with `up to` where a group or loop bounds it.
  Diagnostics go to stderr as `<code>: <message>`, then the hint, which is the fix.
- `--plan` adds every node with its kind and count, and each agent's node, seat, profile, harness, model and thinking;
  `--json` carries the same as `agents`. `--graph` prints a Mermaid flowchart.
- `--out plan.json` saves the IR, a bare file's code beside it as `plan.bundle.js`. `maestro perform plan.json` performs
  exactly that IR, taking no param flags.

## Perform

`maestro perform <c> [param flags] [--tour <slug>] [--title <text>]` pre-flights, then performs the plan as a concert. A
perform that refuses prints why and exits non-zero.

- SIGINT or SIGTERM cancels the concert, which settles `failed`.
- Stderr: `concert <id>` once it starts; when it settles, a `concert <short id>  <outcome>  <elapsed>` row, then
  `at <instance>` and `reason <reason>` when not `ok`.
- Stdout, piped: one `<port>  <value>` line per result output. A scalar prints as is, any other value as compact JSON,
  an artifact as its absolute path. A `rejected` concert shows its root cause's outputs, such as a check's `logs` and
  `lane`; a `failed` one shows none.
- `--json`: `{ id, status, resultNode, resultExpansion, reason, outputs, metrics, tokens, artifacts }`. `artifacts` is
  the concert's artifact directory; an artifact output is `{ path, contentHash, producer }`, `path` relative to it.
- `--tour <slug>` (else `MAESTRO_TOUR`) puts the concert on a tour: dot-separated segments of lower-case words joined by
  hyphens, such as `epic.story`, at most 64 characters. `--title <text>` labels it in `ls`.

## Follow

An `<id>` is a concert's full id, its short id (8 letters from `k` to `z`, as `ls` shows it) or a prefix of either no
other concert's starts with.

- `maestro wait <id> --timeout <duration>` prints what `perform` prints once the concert settles and exits with its
  code. On the timeout it exits 124. At an approval hold it exits 4 at once, with `approvals` in `--json`. A duration is
  a whole number and one unit: `500ms`, `90s`, `15m`, `12h`, `7d`.
- `maestro approval` lists the open approval requests of every concert. `maestro approval <id> ok` or
  `maestro approval <id> reject "<reason>"` rules on the one the concert holds at; `--instance <name>` picks one of
  several. A refused ruling exits 1 and says why.
- `maestro ls` lists concerts, newest first; `ls --help` lists its filters, such as `--status running` and `--tour`, and
  `--all` lists every match instead of the newest 20.
- `maestro watch <id>` piped prints JSON Lines, one per instance state change, ending with a `{"type":"concert",...}`
  line holding `wait --json`'s document. `--events` gives one line per event; `--events --instance <id>` keeps one
  instance's, or everything under a group or scope. It takes no timeout: bound it as `timeout 90s maestro watch <id>`.
