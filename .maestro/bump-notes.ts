import { readFileSync } from "node:fs";
import { fileOf, fill, sealedBase } from "@maestro/classics";
import { read, seat } from "@maestro/host-repo-sdk";
import {
	type ArtifactRef,
	type CodeContext,
	code,
	composition,
	Enum,
	List,
	Markdown,
	Struct,
	Text,
	type ValueOf,
} from "@maestro/sdk";
import READER from "./bump-notes/prompts/reader.md" with { type: "text" };
import PLAIN from "./prompts/_plain.md" with { type: "text" };
import { task } from "./shared";

// ADR 0008: a code node's function must be exported by its composition file.
export * from "@maestro/classics/code";

export const NotesRead = Struct({
	owner: List(Text()),
	adopt: List(Text()),
	unread: List(Text()),
});
type NotesRead = ValueOf<typeof NotesRead>;

const RELEASE_HEADING = /^### \[?`?v?(\d+\.\d+\.\d+)\b.*$/gm;
// Renovate's own link under a release's heading, the only line of a release without notes.
const COMPARE_LINK = /^\[Compare Source\]\(.*\)$/gm;

function documented(notes: string) {
	const headings = [...notes.matchAll(RELEASE_HEADING)];
	const sections = headings.map((heading, i) => ({
		version: heading[1],
		text: notes
			.slice(heading.index + heading[0].length, headings[i + 1]?.index)
			.replace(COMPARE_LINK, "")
			.replace(/<\/?details>|^---$/gm, ""),
	}));
	return new Set(sections.filter((s) => s.text.trim()).map((s) => s.version));
}

/** Adds to the reader's `unread` each release that `notes` holds nothing for, and drops what is no release of the PR. */
export function withUnread(
	{
		answer,
		releases,
		notes,
	}: { answer: NotesRead; releases: string; notes: ArtifactRef },
	ctx: CodeContext,
) {
	const found = documented(readFileSync(ctx.path(notes), "utf8"));
	const unread = releases
		.split(",")
		.filter((r) => !found.has(r) || answer.unread.includes(r));
	return { read: { ...answer, unread } };
}

const reader = seat("notes-reader");

export const bumpNotes = composition(
	"bump-notes",
	{
		doc: [
			"Read the release notes of a harness bump against its adapter. Read-only: it leaves no changeset. A reader lists",
			"what needs the owner apart from what is worth adopting, and names each release whose notes are missing or cut off.",
		].join("\n"),
		params: {
			harness: Enum(["claude", "pi"], {
				description: "The harness the PR bumps",
			}),
			releases: Text({
				description:
					"Each release the PR brings, as x.y.z, oldest first, joined by commas",
			}),
			notes: Markdown({
				description: "The release notes, as Renovate writes them in its PR",
			}),
		},
		examples: [{ harness: "pi", releases: "1.12.0" }],
	},
	({ harness, releases, notes }) => {
		const answered = reader({
			label: "reader",
			task: task(
				fill(READER, {
					harness,
					releases: releases.replaceAll(",", ", "),
				}),
				PLAIN,
			),
			lane: read(sealedBase()),
			attachments: {
				notes: {
					artifact: fileOf(notes, "notes"),
					hint: "first, for the vendor's notes, one `###` heading per release",
				},
			},
			reply: { read: NotesRead },
		});
		return code(withUnread, {
			in: { answer: answered.out.read, releases, notes },
			out: { read: NotesRead },
			label: "unread",
		});
	},
);
