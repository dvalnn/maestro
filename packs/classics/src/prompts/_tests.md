The tests the change adds or touches, and the behaviour it adds or alters.

1. Each new branch, computation or fixed bug that the issue or spec names, or a real input reaches, needs a test. Judge
   it as a mutation would: name the behaviour and its test, or the line whose removal no test catches. A plain
   one-liner, config, wiring, or code only a hand-built input reaches needs none.
2. Each test asserts through the public interface: a returned value or an observable effect, never a private function, a
   call count or order, or a side channel such as a database row the interface could return.
3. Each expected value comes from an independent source, a known-good literal, a worked example or the spec, never
   recomputed the way the code computes it.
4. A mock stands only at a system boundary (an external API, time, randomness, at times the file system or a database),
   never for the change's own modules or collaborators, and a fake holds no logic a module the project owns holds.
5. Each test's name says what behaviour it pins, not how the code does it.
6. No test duplicates another's coverage or restates the implementation. None re-tests a third-party tool, nor varies
   inputs the code does not branch on.
7. Logic with edges, such as a limit, an empty input or one past the end, is tested at each edge a real input reaches.
   An edge only a hand-built input reaches needs no test.
8. No test pins wording that is no contract, such as an error message or a prompt, unless the text is piped stdout,
   `--json` output or a line something parses.
