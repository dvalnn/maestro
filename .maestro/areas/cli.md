# Building in the CLI area

- A `--json` document, a serialized `Diagnostic` included, is read by scripts: a new, renamed or dropped field changes
  what they see. Update `packages/cli/README.md` with it.
- An exit code depends on where a diagnostic came from, not on its code alone (`isArgument` in
  `packages/cli/src/output.ts`): a `-c` value and a config-file value can exit differently. Probe both.
- A transcript holds the layout of a `--json` document as its shape: draw it with `shapeOf`
  (`packages/cli/src/cli.test.ts`).
- To test or reproduce the output of a running concert, start it with `performKept`
  (`packages/cli/src/fixtures/repo-world.ts`): `just maestro-stub` gives only a settled one. Draw its views in
  `keptSections` (`packages/cli/src/cli.test.ts`). The host records a `usage` event only when the next event arrives, so
  script one after it.
