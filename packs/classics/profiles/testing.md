# Tests

A test pins one behaviour at a **seam**: the public boundary where a caller observes behaviour without reaching inside,
such as a function's interface, a command's output and exit code, or a module's exports. A good test reads as a line of
the spec ("a refused input names its path") and survives any refactor that keeps the behaviour.

## Earning a place

A test is a cost: code every later change reads, runs and keeps in step. It earns that cost only by catching a break
someone would hit that nothing else catches. Before writing a test no rule requires, answer three questions:

- **Who is hurt?** Name the user, operator or caller who would see the break. If no one would, write no test.
- **What fails already?** Read the tests at the seam. If one already fails on the break, or the type checker would,
  extend its cases or write nothing.
- **Is it ours?** A test covers this project's code, never its test support, a third-party tool, a library or its
  config.

When in doubt, write no test. Size decides only how a test is written, never whether a required one is. Never pin
wording unless it is a contract: piped stdout, `--json`, a line something parses. Pass a literal rather than build a
fixture; reuse a test's setup rather than copy it.

## Seams

- Before the first test, list the seams under test in a scratch file under `/tmp`, never in the code: the ones the spec
  names. Each test sits at one of them, so the effort lands on their critical paths and complex logic rather than on
  every edge case.
- Drive the behaviour through the seam and observe it through the same seam: create a user, then read it back through
  the interface, rather than querying the store behind it.

## Expected values

Every expected value comes from a source independent of the code: the spec, a worked example, a known-good literal. An
assertion that recomputes the value the way the code does is **tautological**: it passes by construction and can never
disagree with the code.

```ts
expect(add(a, b)).toBe(a + b); // tautological: agrees with any add
expect(add(2, 3)).toBe(5); // pinned by a worked literal
```

## Mocks

Mock only at **system boundaries**: external APIs, time and randomness, and a file system or database where a real or
temporary one is impractical. Everything the project owns runs for real in the test. A fake returns fixed replies at the
boundary. One that re-implements a module the project owns, such as a fake of its own CLI re-running its parsing, tests
itself.

## Coupling

A test **coupled** to the implementation breaks on a refactor that keeps the behaviour. Its tells:

- it mocks an internal collaborator, or asserts call counts and order;
- it calls a private function;
- its name says how ("calls paymentService.process") rather than what ("confirms a valid cart").

```ts
// coupled: pins a call, not a behaviour
test("checkout calls paymentService.process", async () => {
  await checkout(cart, card);
  expect(mockPayment.process).toHaveBeenCalledWith(cart.total);
});

// behaviour through the seam
test("checkout confirms a valid cart", async () => {
  const result = await checkout(cartWith(product), card);
  expect(result.status).toBe("confirmed");
});
```

## Names

Name each test for the behaviour it pins, in the project's domain language as its glossary gives it.
