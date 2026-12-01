import { expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CodeContext, Rejection } from "@maestro/sdk";
import { scratch } from "../testing/stub";
import { checkNotes } from "./notes";

const REF = { path: "notes.md", contentHash: "sha256:0" };

/** What checkNotes makes of `notes`, written to the file its ref names. */
function checked(notes: string, tag = "v0.4.0") {
	const file = join(mkdtempSync(join(scratch, "notes-")), "notes.md");
	writeFileSync(file, notes);
	return checkNotes({ notes: REF, tag }, {
		path: () => file,
	} as unknown as CodeContext);
}

const ref = (n: number) =>
	`[#${n}](https://git.amorimcasa.org/tiago/maestro/issues/${n})`;

/** Notes in the release structure: a heading per section, and the given `fixed` bullet under `## Fixed`. */
const notesWith = (
	fixed = `- \`ls\` reads the compact row of a running concert. (${ref(713)}, ${ref(718)})`,
) => `v0.4.0 makes \`ls --json\` lean.

## Install or upgrade

\`\`\`sh
curl -fsSL https://raw.githubusercontent.com/dvalnn/maestro/next/install.sh | sh
\`\`\`

## Upgrade notes

- **The record store moves to schema version 10.** The first command of this release upgrades it.

## Added

- \`maestro config <concert>\` shows the config a concert was performed under, with where each value came from.
  (${ref(716)})

## Changed

- \`ls --json\` rows hold what places a concert. (${ref(713)})

## Fixed

${fixed}
`;

/** Expects `result` to be a rejection whose reason names each of `named`: a heading, a section or a bullet. */
function expectRejected(result: unknown, ...named: string[]) {
	expect(result).toMatchObject({ outcome: "rejected" });
	const { reason } = result as Rejection;
	expect(named.filter((name) => !reason.includes(name))).toEqual([]);
}

const BARE = "- `ls` reads the compact row of a running concert.";

// Seam: checkNotes passes notes in the release structure on, and rejects the rest naming each problem.
test("notes with the required heading and a ref on every Added, Changed and Fixed bullet pass unchanged, a wrapped ref too", () => {
	expect(checked(notesWith())).toEqual({ notes: REF });
});

test("notes missing the Install or upgrade heading are rejected", () => {
	const notes = notesWith().replace("## Install or upgrade", "## Install");
	expectRejected(checked(notes), "`## Install or upgrade`");
});

test.each(["Added", "Changed", "Fixed"])(
	"a bullet with no issue ref under ## %s is rejected",
	(section) => {
		const notes = notesWith().replace(
			`## ${section}\n`,
			`## ${section}\n\n${BARE}\n`,
		);
		expectRejected(checked(notes), `## ${section}`, BARE);
	},
);

test.each([
	["a bare #N", `${BARE} (#713)`],
	[
		"a link to another host",
		`${BARE} ([#713](https://github.com/dvalnn/maestro/issues/713))`,
	],
])("%s is not an issue ref", (_, fixed) => {
	expectRejected(checked(notesWith(fixed)), "## Fixed", fixed);
});

test("notes with two problems report both", () => {
	const notes = notesWith(BARE).replace("## Install or upgrade", "## Install");
	expectRejected(checked(notes), "`## Install or upgrade`", "## Fixed", BARE);
});

// Each lead puts a longer or glued form of the tag in place of the real one; namesTag must refuse each.
test.each([
	"v0.4.0-rc.1 makes",
	"v0.4.0.1 makes",
	"xv0.4.0 makes",
	"1.v0.4.0 makes",
])(
	"a lead of '%s' does not name the release's tag, so it is rejected naming the tag",
	(lead) => {
		const notes = notesWith().replace("v0.4.0 makes", lead);
		expectRejected(checked(notes), "`v0.4.0`");
	},
);

// A period ending a sentence after the tag is not a longer tag, so the lead passes.
test("a lead that ends its sentence with the tag and a period passes unchanged", () => {
	const notes = notesWith().replace("v0.4.0 makes", "This release is v0.4.0.");
	expect(checked(notes)).toEqual({ notes: REF });
});

test("a lead with no tag is rejected, naming the tag", () => {
	const notes = notesWith().replace("v0.4.0 makes", "This release makes");
	expectRejected(checked(notes), "`v0.4.0`");
});

test("the published v0.4.0 lead that counts patch releases is rejected, quoting the count", () => {
	const notes = notesWith().replace(
		"v0.4.0 makes `ls --json` lean.",
		"The fifth patch release of v0.5.",
	);
	expectRejected(checked(notes), "fifth patch release");
});

test.each(["4th release", "second candidate", "First stable"])(
	"a lead that counts '%s' is rejected, quoting it",
	(count) => {
		const notes = notesWith().replace("makes", `is the ${count}; it makes`);
		expectRejected(checked(notes), count);
	},
);

test("a candidate tag lead with first-run prose passes unchanged", () => {
	const notes = notesWith().replace(
		"v0.4.0 makes",
		"v0.4.0-rc.2 adds first-run setup and makes",
	);
	expect(checked(notes, "v0.4.0-rc.2")).toEqual({ notes: REF });
});
