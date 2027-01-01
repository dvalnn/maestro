# Pack authoring

A pack is a set of compositions shipped and installed as one unit, configured under its own config namespace. Write the
compositions first by [composition.md](composition.md); this page covers what changes when they become a pack.

## What a pack is

A directory, or a tarball of one, holding:

- `maestro-pack.json`, the manifest:

  ```json
  { "id": "shop", "version": "0.1.0", "entry": "index.js", "sdk": "^0.1.0-beta.1" }
  ```

  - `id`: lower case, starting with a letter, then letters, digits, `_` or `-`. Compositions are `<id>.<name>`, and the
    config namespace is `<id>`. A config key of maestro itself, such as `packs` or `retention`, is refused as an id.
  - `entry`: the bundle file, inside the pack directory.
  - `sdk`: a semver range; a maestro whose SDK is outside it refuses the pack with a message to rebuild. A prerelease
    SDK is admitted when the range admits its release, so `^0.4.0` admits `0.4.0-rc.2`. A range that names a prerelease
    of that same release, such as `>=0.4.0-rc.2`, compares the exact version.

- The entry: one pre-bundled JavaScript file holding every composition, code node and prompt, and its own copy of the
  SDK. maestro resolves nothing through `node_modules` for a pack, and refuses an entry importing anything but builtins
  and `@maestro/sdk`.
- `README.md`: each composition's purpose, params and the profiles it needs.
- `profiles/`, when the pack ships agents: one directory per profile, copied into `dist/profiles/` by the build. A seat
  names one as `<id>/<name>`. A file several profiles list in `instructions` sits beside them in `profiles/`.
- `skills/`, when the pack ships reference text: copied into `dist/skills/` as it is, each link as written. No profile
  reads it.

## Building the entry

Set the project up as the release's INSTALL.md, section "Authoring packs", says: Bun, and the `@maestro` package
tarballs as `file:` dependencies, `@maestro/classics` only to build on the classics pack's parts. `src/index.ts` exports
the compositions and every function their code nodes use. A build script bundles it behind the SDK's `glue`, which adds
the `describe` and `build` exports maestro loads a pack through:

```ts
// build.ts: `bun build.ts` writes the pack into dist/
import { cp } from "node:fs/promises";
import { glue, requireOneFile, SDK_VERSION } from "@maestro/sdk/loader";

const entry = `${import.meta.dir}/.entry.js`;
const built = await Bun.build({
  entrypoints: [entry],
  files: { [entry]: glue("./src/index.ts") },
  target: "bun",
  format: "esm",
  metafile: true,
});
if (!built.success) throw new AggregateError(built.logs, "the pack did not bundle");
requireOneFile(built);
await Bun.write("dist/index.js", built.outputs[0]);
await Bun.write("dist/README.md", Bun.file("README.md"));
await cp("profiles", "dist/profiles", { recursive: true });
const manifest = { id: "shop", version: "0.1.0", entry: "index.js", sdk: `^${SDK_VERSION}` };
await Bun.write("dist/maestro-pack.json", JSON.stringify(manifest, null, 2));
```

`requireOneFile` fails the build when an import, such as a plain font or stylesheet import, stays outside `index.js`.
Import that file with `type: "text"`, or with `type: "base64"` for a binary file.

`dist/` is the pack directory: list it under `packs`, or ship a tarball whose top directory is the pack id:
`tar -czf shop-0.1.0.tar.gz --transform 's,^dist,shop,' dist`. Installing is in [config.md](config.md), section Packs.

Rebuild whenever the SDK changes version. A code node's hash covers the whole bundle, so after a rebuild a resume warns
that the code changed. It keeps finished nodes: `--from <step>` runs one on the new code.

## Building on the classics

`@maestro/classics` exports the classics pack's blocks in layers; the pack's `README.md` holds each one's ports, params
and contracts. `@maestro/classics/code` exports the functions its code nodes run. maestro finds each by name in the file
it loads, so your entry adds `export * from "@maestro/classics/code"`, or compose refuses the block.

- Entries, performed as `classics.<id>`: `buildThenRepair` (`build_then_repair`), `buildThenReview`
  (`build_then_review`), `fixFindings` (`fix_findings`), `panelReview` (`panel_review`), `reviewChange`
  (`review_change`), `agentTask` (`task`), `targetChecks` (`check`), `masterclass`, `digest`.
- Patterns, which a composition `use`s: `repairUntilGreen` (`repair_until_green`), `panel`, `tieredReview`
  (`tiered_review`), `fixUntilClean` (`fix_until_clean`), `testFirst` (`test_first`), `buildChange` (`build`).
  `fixUntilCleanWith(gate)` returns a `fix_until_clean` that runs `gate`, a composition with the ports of
  `repair_until_green` that gives a `lane` and `sightings`, in every round before the review.
- Moves: `challenge`, `challenged`, `inConcert`, `challengeConcerted`, `fix`, `fileOf`, `sealedBase`, `reviewReads`,
  `tally`. `sealedBase` gives a read lane the target's base, with the seed `target.seed` sets. `reviewReads` builds what
  the lenses read from the `change` and the `spec`; `tally` takes those reads, each lens group's results and how the
  review settles. `reviewReads` makes the changeset, and `tally` the `findings` step, which numbers the round's
  findings, the consolidator and the `tally` step. `challenge` takes the lens's `lens` and `earlierRound`, then its
  `checklist`, and relays it to its skeptic; `tally` takes the lenses' and relays them to the consolidator. `challenged`
  makes a lens and its skeptic one member, counting the lens's sightings when the skeptic stands down.
- Contracts: `Finding`, `Findings`, `Rulings`, `Verdict`, `Upheld`, `Tally`, `TestMap`, `Brief`, `Sighting`,
  `Sightings`, `Passed`, `Owed`, `Excused`, `Overrule`, `Overrules`, `Answers`, `Call`, `Promotion`, `Masterclass`, with
  `KINDS` and `TARGET`. `Day` is the type of the file `digest` draws.
- Code-node functions for your own nodes: `toMarkdown`, `briefOf`, `settle`, `callText` and `callMarkdown`. From
  `@maestro/classics/code` alone, those its own steps run: `answerOf`, `checkDay`, `concertOf`, `copyMarkdown`,
  `digestOf`, `gateOf`, `heldOf`, `passedOf`, `proposalsOf`, `resultOf`, `ruledOf`, `specOf`, `tallyOf` and `tieredOf`.
- Also: `fill` for prompt placeholders ([prompts.md](prompts.md)); `LENSES` and `lensLead`, a lens's task; `ROLES` and
  `LENS_CHECKLISTS`, a lens's role and checklist; params `maxRepairs`, `maxFixes`, `gated` and `atLeastOne`.
- To ask the owner for a decision, have a seat reply with a `Call`. `callText` draws its `text` and `labels` for
  `approval("{call}", { in: { call: text }, answer: labels })`, and `callMarkdown` its `markdown` for a forge comment.
- Seats: `builder`, `tester`, `lens`, `deepLens`, `topLens`, `crossLens`, `skeptic`, `consolidator`, `scout`, `planner`,
  `agent`.

Take the layer you need: perform an entry, `use` a pattern in a composition, or call a move or seat among your own
nodes. `src/recipes.ts` in the pack holds six compositions of these blocks as test fixtures to copy from.

## Profiles, never models

A pack's profiles name no model or harness: the user sets each `runtime` in config, as `profiles.<id>/<name>.runtime`,
since a model is spend. `limits` may ship. Model guidance, such as a skeptic from another family than its lens, belongs
in the README.

## Config

Users set a pack's composition params under its id:

```yaml
shop:
  release_notes:
    maxItems: 20
```

Precedence, highest first: the CLI flag, the preset, the workspace file, the user file, the param's default; compose
alone also reads the example set, below config. A key the pack does not claim fails compose with a did-you-mean.

A composition declares its pack with `pack: "<id>"` in its options; that routes its params to `<id>.<name>.<param>`
without claiming anything. A used composition's params sit under its declaring pack, whichever root the file is in. A
bare file's own compositions get no key. A `-c` key under a composition the concert does not use is refused as
`CFG.unreached`, exit 2; the same key from a file or preset is ignored. A key for a param that the using composition
sets itself does nothing there: `compose` and `perform` warn of a `-c` (`CFG.fixed`) and ignore a file's or preset's.

## Trust

Code nodes run in maestro's process with the user's permissions, outside the sandbox that confines agents and checks.

## Testing

- Compose every composition: `maestro compose <id>.<composition>`.
- Perform each as a stub concert ([stub.md](stub.md)) in a toy repository whose checks pass, then in one whose checks
  fail, and read both records with `maestro ls <id>`.
