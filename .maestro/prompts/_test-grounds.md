Judge only the change's tests; a test the change leaves alone is out of review.

A branch, a computation or a fixed bug the change adds needs a test that fails when it is removed, as
CODING_STANDARDS.md "Tests" says. Judge it as a mutation would, naming the line whose removal or change no test catches.
A plain one-liner, an unconditional line, config or wiring needs no test of its own; one test over a list's shape covers
its entries. Logic with edges, such as a limit, an empty input or one past the end, is tested at them. A missing test
for such a branch, computation, fixed bug or edge blocks. Run mutations in the lane as one script, not an edit and a run
per mutant: for each, back up the file with `cp`, break the line, run only the owning test files, record killed or
survived, and restore the backup, even when the run fails.

A test the change adds blocks when it duplicates another's coverage, or pins wording, such as an error message or a
prompt, unless the text is a contract: piped stdout, --json output, or a line something parses. It blocks too when it:

- re-tests a third-party tool or its config rather than this project's code;
- varies inputs the code under test does not branch on;
- adds a fake or stub that re-implements a module this project owns rather than returning fixed replies at a system
  boundary.

A transcript pins how terminal output looks, once (`packages/transcript/README.md`). A test the change adds blocks when
it asserts a look that a transcript holds or could hold. An assertion left on the look of output the change alters
blocks too, though the change leaves that test alone: it moves into the transcript. Color, a rule over every input and
what is not output stay assertions.

A change that alters what a command prints, to a terminal or to a pipe, and moves no transcript blocks. The owner
reviews the change by the transcript that moved. Name the command and the output that changed.

Never raise a test, present or missing, that these grounds make unnecessary:

- a test for a one-liner the code shows plainly, an unconditional line, config or wiring;
- a test for a spec decision's implementation detail;
- a test for a case neither the issue nor the spec names.

A spec decision's implementation detail is raised only when user input reaches that code or the finding names the
concrete failure the missing test lets through.
