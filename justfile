# the tests run in parallel, on TEST_WORKERS workers when set, else on nproc minus the larger of the runnable task count and the one-minute load average (at least 2), at most MAESTRO_CORES when set, else bun's default
parallel := if env("TEST_WORKERS", "") != "" { "--parallel=" + env("TEST_WORKERS") } else { `scripts/parallel.sh /proc/loadavg` }

# list the recipes
default:
    @just --list

# check for conflict markers, then format, fix lints, typecheck, test, in that order
check: markers fmt lint types test

# run check, then fail if it changed a tracked file or added an untracked one
ci: check
    scripts/ci.sh

# apply Biome's safe lint fixes and import sorting without formatting, lower the Plain English baseline, then check the domain words, stacked or misplaced doc comments, over-long comments, prompt imports, the repository paths docs name and Plain English limits,
# that no echo of a variable is left in a #!/bin/sh script (print it with printf '%s\n'),
# that docs/rulings.md links every ADR in docs/adr,
# and that no conflict marker is left in (`markers`)
lint:
    scripts/lint.sh

# `check` runs this before `fmt`, which would rewrite a marker in Markdown; a merge onto main leaves them (factory.md, Rules, Build: Encore)
# fail on a conflict marker of git or jj
markers:
    scripts/markers.sh

# typecheck
types:
    bunx tsc --noEmit

# run every test, or only the given test files (paths from the repository root)
[positional-arguments]
test *paths:
    scripts/test.sh {{parallel}} "$@"

# rewrite the transcripts from what the code prints now, after an intended change: all, or those of the given test files
[positional-arguments]
transcripts *paths:
    TRANSCRIPTS=write just test "$@"

# draw the transcripts as PNGs in <out>; with a base revision, only the sections that differ from it, before beside after
[positional-arguments]
pictures out base="":
    bun scripts/pictures.ts "$@"

# sort the tests this tree adds or edits by what they guard, as <out>/guards.json: red, unloaded or green on <base>'s source
[positional-arguments]
guards out base:
    bun scripts/guards.ts "$@"

# auto-format
fmt:
    bunx biome format --write .
    bunx prettier --write "**/*.md"

# re-record <harness>'s fixtures (claude or pi) from the pinned release; run by hand, since a real harness spends
[positional-arguments]
record-fixtures harness:
    bun scripts/record-fixtures.ts "$@"

# test, record and sign the open Renovate PR of <harness> (claude or pi), then push it for a person to merge; the tour manager starts it too, and a real harness spends
[positional-arguments]
bump-harness harness:
    bun scripts/bump-harness.ts "$@"

# build the release artifacts into dist/ and smoke-test them
release: check pack
    scripts/release.sh

# add a jj workspace on main at ../maestro-<name>, its dependencies installed
ws name:
    jj workspace add ../maestro-{{name}} -r main
    cd ../maestro-{{name}} && bun install --frozen-lockfile

# forget the workspace `ws` added and delete its directory
ws-rm name:
    jj workspace forget maestro-{{name}}
    rm -rf ../maestro-{{name}}

# run this checkout's maestro CLI in the current folder
[no-cd, positional-arguments]
maestro *args:
    bun "{{justfile_directory()}}/packages/cli/src/maestro.ts" "$@"

# run a maestro command after a stub concert of hello.ts, with the classics pack listed, in empty temp XDG folders; a leading --in <dir> keeps the folders and performs that concert only on first use
[no-cd, positional-arguments]
maestro-stub *args:
    "{{justfile_directory()}}/scripts/maestro-stub.sh" "$@"

# build a pack into its dist/
pack dir="packs/classics":
    bun scripts/pack.ts {{dir}}

# print <path>:<line> of each site a lint plugin flags, then a total, on the tree and, with a base revision, on the base with the plugin copied in
[positional-arguments]
lint-sites grit base="":
    bun scripts/lint-sites.ts "$@"
