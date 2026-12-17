Judge only the change's tests; a test the change leaves alone is out of review.

A missing test blocks only for a branch, a computation or a fixed bug the change adds. The issue or spec must name it,
or an input a real caller produces must reach it. The finding names that input or the spec's line, and the line whose
removal no test catches; judge it as a mutation would. Logic with edges, such as a limit, an empty input or one past the
end, is tested at each edge a real input reaches. An edge only a hand-built input reaches needs no test. Run mutations
in the lane as one script, not an edit and a run per mutant. For each, back up the file with `cp`, break the line and
run only the owning test files. Record killed or survived, and restore the backup even when the run fails.

A test the change adds blocks when it restates the implementation or repeats another test's coverage. The finding says
which test to delete, or which existing test takes its case. It blocks too when it breaks CODING_STANDARDS.md "Tests"
otherwise, or pins wording that is no contract, such as an error message or a prompt. Piped stdout, --json output and a
line something parses are contracts.

A transcript pins how terminal output looks, once (`packages/transcript/README.md`). A test the change adds blocks when
it asserts a look that a transcript holds or could hold. An assertion left on the look of output the change alters
blocks too, though the change leaves that test alone: it moves into the transcript. Color, a rule over every input and
what is not output stay assertions.

A change that alters what a command prints, to a terminal or to a pipe, and moves no transcript blocks. The owner
reviews the change by the transcript that moved. Name the command and the output that changed.

Never raise a missing test for a one-liner, an unconditional line, config, wiring, or a spec decision's implementation
detail.
