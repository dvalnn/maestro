## Diagnose group

Reproduce the bug before you read for its cause:

- Reproduce: run the smallest command that fails the way the issue reports, in your lane.
  - Run maestro as `just maestro-stub <command>`. It lists the classics pack and performs a stub concert in empty temp
    folders, then runs your command. Name that concert `0`, a prefix of its id, as in `just maestro-stub ls 0`. When the
    fault needs a changed record or a second concert, pass `--in <dir>` first, with a new directory under `/tmp`. Change
    `<dir>/data/maestro/record.db` with `sqlite3`, or perform the other composition there. Then run the failing command
    with the same `--in <dir>`.

    Plain `just maestro` refuses this repository's config in your lane. Set up no data folders, config or concerts by
    hand.

  - When the issue quotes a composition, or the fault shows as one composes, save it as `.maestro/<name>.ts`. A file
    outside the repository cannot import a pack. Run
    `just maestro-stub compose .maestro/<name>.ts --preset stub --json`. When it calls a pack's moves, add
    `export * from "@maestro/classics/code";`, unless the issue is about that export.
  - Some code runs under no maestro command, as in `scripts/factory/`, `.maestro/` or a pack's code that no composition
    reaches. For that, add a throwaway case to the nearest `*.test.ts`. Run it with `just test <file>`. For a single
    expression, run `bun -e`. `maestro-stub` takes only maestro's own commands. Where the package README has a Testing
    section, it names the helpers to call.
  - A `read` lane discards what you write. The answer then holds the command you ran, its failing output and the full
    text of each file you wrote for it.
- Find the cause: read from the failure to the line that holds it, and answer with its `file:line`.
- Mark the answer `grounded` only when you reproduced the bug and found the cause. When you could not reproduce it or
  find the cause, mark it `unsure` and name in `missing` what blocked you: the reproduction, or the cause once it
  reproduced.
