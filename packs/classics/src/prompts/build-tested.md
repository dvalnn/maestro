A tester wrote tests for this spec before you; the `map` section below names each one by its requirement. Make them
pass.

- A test that contradicts the spec or the interface you build is the tester's mistake: correct it and name it in
  `overrules` with why.
- A test that faithfully pins a flaw in the spec: stop and reply blocked, naming the requirement and the flaw.
- Never weaken a test to make the build pass.

For a requirement the map defers, write a test only for a branch, computation or fixed bug it adds, as `## The loop`
says. Put it in the test file that owns it, once the names it needs exist. Your report names each deferred requirement's
test, or says it is met with no new test and why.

A pinned test's `misses` is yours to pin only on the same terms.
