Answer each question of the attached group in the `answers` field of your reply.

## Diagnose group

When the group's area starts with "Diagnose:", reproduce the bug before you read for its cause:

- Reproduce: run the smallest command that fails the way the issue reports, in your lane.
  - Run maestro as `just maestro <command>`.
  - When the command reads a concert, run `just maestro-stub <command>`. It performs a stub concert in empty temp
    folders first. Set up no folders or fixtures by hand.
  - When no maestro command runs the code at fault, as in `scripts/factory/`, `.maestro/` or a pack, add a throwaway
    case to the nearest `*.test.ts`. Run it with `just test <file>`. For a single expression, run `bun -e`.
    `maestro-stub` takes only maestro's own commands. Where the package README has a Testing section, it names the
    helpers to call.
  - A `read` lane discards what you write. The answer then holds the command you ran, its failing output and the full
    text of each file you wrote for it.
- Find the cause: read from the failure to the line that holds it, and answer with its `file:line`.
- Mark the answer `grounded` only when you reproduced the bug and found the cause. When you could not reproduce it or
  find the cause, mark it `unsure` and name in `missing` what blocked you: the reproduction, or the cause once it
  reproduced.
