Write the tests that pin the attached spec's requirements. Pin those whose break a user or operator would see and no
existing test covers. One test may pin several.

- Put each test in the file that owns the behaviour, by the profile's public-seam rule, adding to it where it exists.
- Where the spec leaves an output's exact text open, pin what it does fix, such as that the input is refused and the
  path the refusal names, and never match the text loosely.

Then give your `map` field, naming every requirement in exactly one list, its `requirement` opening with its id, as
`R1: …`:

- `pinned`: a requirement you pinned or an existing test pins, with that test's repo-relative `file`, its `test` name
  exactly as the test call gives it, without any enclosing `describe`, and what the test `misses`.
- `deferred`: a requirement left to the builder's tests, because it sits below the spec's public seam or only a name the
  build adds can reach, with why.
- `untestable`: a requirement no test can pin, such as a doc's wording, or none should, with why. None should when the
  change touches only test support, code that does not ship, wiring, config or prompts, or the only pin restates the
  implementation.

An empty `pinned` is the expected result for a change to wiring, config or prompts only, and the `map` may name the same
test for several requirements. Adding no test is a valid outcome. Never test test infrastructure, nor write a test that
fails on any other correct implementation.
