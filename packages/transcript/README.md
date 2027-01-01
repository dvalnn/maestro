# @maestro/transcript

For anyone changing what maestro prints, and for whoever reviews that change. A transcript is a committed text file of
what a terminal shows, held to the code by a test. A pull request's diff of the file is the output before and after. The
package is used by tests alone and imports no other package.

| Entry point                   | Gives                                                                                                                                                                                        |
| ----------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@maestro/transcript`         | `transcript`, which holds what a test drew to the committed file; `fixedRun`, which fixes a run; `shapeOf`, which lists the fields of a `--json` document; `until`, which awaits a condition |
| `@maestro/transcript/picture` | `picture`, `sectionsOf` and `differing`, which draw colored sections as an SVG                                                                                                               |

## The file

A transcript sits beside its test, in `transcripts/<name>.txt`. Its file name is unique across the repo, since a picture
is kept under that name. It holds one section per moment worth showing. A section is a name saying which moment, a rule
that ends at the terminal's edge, then the lines the terminal shows.

```
## watch, 30 columns
─────────────────────────────┐
● fixtures.fanout-fanin-loop
now   ● topics[b] › draft   1
```

The file holds no color, so its diff reads. The test draws with color on, and the color is kept for the picture.

A section may hold what a script reads, not what a terminal shows: the shape of a `--json` document. `shapeOf` gives
that, a line per field with its type. Its values vary between runs, so the document itself cannot be held.

## Writing one

A test draws each section through the code's real entry point and passes them to `transcript(file, sections)`. Where no
section holds the changed output yet, as with the layout of a `--json` document, add one.

For the CLI, `section` of the `world` and `repoWorld` fixtures (`packages/cli/src/fixtures/`) draws one. It takes the
width once and shows both streams as a terminal of that width does, with color. Build a section by hand when it holds
something else: a `--json` shape, one chosen stream or part of the output, or a live screen.

- **Show what a user would.** A section is a command, or a view, at a width and a moment a user meets. Name it in those
  words.
- **Few sections.** One per state worth showing. A new column in a table changes every section that shows the table.
- **Nothing that varies.** A section holds no id, time or path that differs between two runs. Give the code a fixed
  clock and fixed ids; never replace them in the text after, since that changes the widths.
- **No real waiting.** A section that needs time to pass moves the clock.

`fixedRun(start)` gives both: the clock stands still until `at(ms)` moves it, and concert ids follow a fixed sequence.
It does not reach a process the code starts.

## Waiting in a test

Wait for a redraw by what it shows, through `until(seen, limit)`, never by a sleep: a lint refuses a `Bun.sleep` awaited
in a loop of a test file. A failed wait throws an error naming the limit and `seen`, not the test timeout.

## A transcript or a test

Pin a behaviour once.

- How one output looks goes in a transcript, and no assertion repeats it.
- A rule that holds for every input, such as every line fitting its terminal at any width, stays an assertion.
- What is not output stays an assertion: an exit code, the record, a signal, a pipe.

A change to an output that fragment assertions describe (`toContain` on a row) moves them into a transcript section.
Leave the tests of output the change does not alter as they are.

## Changing one

An intended change fails the test. `just transcripts` rewrites every transcript from what the code prints now, or only
those of the test files it is given. Read the file's diff before committing it: it is the claim the pull request makes.

## Pictures

`just pictures <out>` draws each transcript as a PNG in `<out>`, from the tests that hold one.
`just pictures <out> <base>` also draws revision `<base>` and keeps only the sections that differ, the base's beside
this tree's. `<out>/<name>.diff` holds the same sections as a text diff. A section only one side has counts as
differing, and so does one whose width changed. A PNG needs `rsvg-convert`; without it the SVG is left.

The search covers `.maestro` and every directory that is not hidden. It finds a test by its text: a `transcript` call
with the file URL written inside it, as `transcript(new URL("./transcripts/<name>.txt", import.meta.url), sections)`. A
file passed as a variable is still held by its test, but gets no picture. Each test file found runs whole.

The base is drawn twice, from a copy of its files: by its own tests, then by this tree's transcript tests over its
source. So a section new in this tree shows what the base drew for the same input. The copy comes from `git archive`, so
the command also runs where the git directory is read-only, as in a lane's sandbox.

The second drawing runs under this tree's `packages/transcript`, so that its tests load. A change to this package itself
therefore shows no before and after. A test of this tree may still not load on the base's source. The sections the
base's own tests drew then stand, and a new section has no before.

The palette is the picture's own. Bold, dim, italic, reverse video and which color a cell takes are the program's.
