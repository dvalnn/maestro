import { readFileSync } from "node:fs";
import { type ArtifactRef, type CodeContext, reject } from "@maestro/sdk";

const REQUIRED = ["Install or upgrade"];
const REFERENCED = new Set(["Added", "Changed", "Fixed"]);
// An issue, or the commit of a change that names none.
const REF =
	/\[(?:#\d+|`[\da-f]{8}`)\]\(https:\/\/git\.amorimcasa\.org\/tiago\/maestro\/(?:issues\/\d+|commit\/[\da-f]{40})\)/;

const ORDINAL =
	"(?:first|second|third|fourth|fifth|sixth|seventh|eighth|ninth|tenth|eleventh|twelfth|\\d+(?:st|nd|rd|th))";
// An ordinal, at most one word, then a release word: "the fifth patch release", "the second candidate".
const RELEASE_COUNT = new RegExp(
	`\\b${ORDINAL}\\s+(?:\\w+\\s+)?(?:release|candidate|patch|stable|rc)s?\\b`,
	"i",
);

type Bullet = { section: string; text: string };

function outlineOf(notes: string): {
	headings: Set<string>;
	bullets: Bullet[];
} {
	const headings = new Set<string>();
	const bullets: Bullet[] = [];
	let section = "";
	for (const line of notes.split("\n")) {
		const last = bullets.at(-1);
		if (line.startsWith("## ")) {
			section = line.slice(3).trim();
			headings.add(section);
		} else if (line.startsWith("- ")) bullets.push({ section, text: line });
		else if (last && line.startsWith("  ")) last.text += `\n${line}`;
	}
	return { headings, bullets };
}

function leadOf(notes: string): string {
	return notes.split(/^## /m)[0] ?? "";
}

// Not a longer tag it is a prefix of, such as `v0.4.0-rc.1` for `v0.4.0`.
function namesTag(lead: string, tag: string): boolean {
	const escaped = tag.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	return new RegExp(`(?<![\\w.-])${escaped}(?![\\w-]|\\.\\d)`).test(lead);
}

function leadProblems(notes: string, tag: string): string[] {
	const lead = leadOf(notes);
	const count = RELEASE_COUNT.exec(lead)?.[0];
	return [
		...(namesTag(lead, tag)
			? []
			: [`the lead does not name the release's tag \`${tag}\``]),
		...(count ? [`the lead counts releases: "${count}"`] : []),
	];
}

function notesProblems(notes: string, tag: string): string[] {
	const { headings, bullets } = outlineOf(notes);
	return [
		...leadProblems(notes, tag),
		...REQUIRED.filter((h) => !headings.has(h)).map(
			(h) => `missing the heading \`## ${h}\``,
		),
		...bullets
			.filter((b) => REFERENCED.has(b.section) && !REF.test(b.text))
			.map(
				(b) =>
					`a bullet under ## ${b.section} has no issue or commit ref: ${b.text.split("\n")[0]}`,
			),
	];
}

export function checkNotes(
	{ notes, tag }: { notes: ArtifactRef; tag: string },
	ctx: CodeContext,
) {
	const problems = notesProblems(readFileSync(ctx.path(notes), "utf8"), tag);
	if (problems.length)
		return reject(
			`the release notes break their structure:\n- ${problems.join("\n- ")}`,
		);
	return { notes };
}
