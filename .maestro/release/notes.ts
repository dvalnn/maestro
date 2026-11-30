import { readFileSync } from "node:fs";
import { type ArtifactRef, type CodeContext, reject } from "@maestro/sdk";

/** The headings every release's notes carry. */
const REQUIRED = ["Install or upgrade"];
/** The sections each of whose bullets must hold an issue ref somewhere in its text. */
const REFERENCED = new Set(["Added", "Changed", "Fixed"]);
const ISSUE_REF =
	/\[#\d+\]\(https:\/\/git\.amorimcasa\.org\/tiago\/maestro\/issues\/\d+\)/;

const ORDINAL =
	"(?:first|second|third|fourth|fifth|sixth|seventh|eighth|ninth|tenth|eleventh|twelfth|\\d+(?:st|nd|rd|th))";
/** An ordinal, at most one word, then a release word: "the fifth patch release", "the second candidate". */
const RELEASE_COUNT = new RegExp(
	`\\b${ORDINAL}\\s+(?:\\w+\\s+)?(?:release|candidate|patch|stable|rc)s?\\b`,
	"i",
);

type Bullet = { section: string; text: string };

/** The `## ` headings of `notes`, and each top-level bullet with its indented lines and the section it sits in. */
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

/** The text before the first `## ` heading of `notes`. */
function leadOf(notes: string): string {
	return notes.split(/^## /m)[0] ?? "";
}

/** Whether `lead` names `tag` itself, not a longer tag it is a prefix of, such as `v0.4.0-rc.1` for `v0.4.0`. */
function namesTag(lead: string, tag: string): boolean {
	const escaped = tag.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	return new RegExp(`(?<![\\w.-])${escaped}(?![\\w-]|\\.\\d)`).test(lead);
}

/** Each problem of the lead of `notes`: the release's `tag` missing, or a count of releases. */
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

/** Each problem of `notes`: a lead off the rule, a required heading it lacks, or a bullet under Added, Changed or Fixed with no issue ref. */
function notesProblems(notes: string, tag: string): string[] {
	const { headings, bullets } = outlineOf(notes);
	return [
		...leadProblems(notes, tag),
		...REQUIRED.filter((h) => !headings.has(h)).map(
			(h) => `missing the heading \`## ${h}\``,
		),
		...bullets
			.filter((b) => REFERENCED.has(b.section) && !ISSUE_REF.test(b.text))
			.map(
				(b) =>
					`a bullet under ## ${b.section} has no issue ref: ${b.text.split("\n")[0]}`,
			),
	];
}

/** The code node that passes the release `notes` file on unchanged when its lead names `tag` and counts no release and it keeps the release structure, else rejects it naming each problem. */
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
