// A spec written in an issue body, in the shape of the spec comment (docs/agents/factory.md, Rules, Build: Spec ticket),
// and the renderer of a split child's body, which the same reader must accept.
import { earsFindings, ofChild } from "./ears";
import { scopeOf } from "./risk";
import type { Child } from "./schemas";

const HEADING = /^#{1,6}\s+(.+?)\s*$/;
const SUBJECT = /^Subject: `(.+)`\s*$/;
const PART_OF = /^Part of #\d+\s*$/;
const TAG = /^\*\*[A-Z]\d+\*\*\s*/;
const BOLD = /^\*\*(.*)\*\*$/;
const SHOWS = /\.? It shows: /;

type Item = { text: string; points: string[] };

/** Appends `text` to the last sub-bullet of `item`, else to its own text. */
function continueItem(item: Item, text: string) {
	if (item.points.length) item.points[item.points.length - 1] += ` ${text}`;
	else item.text += ` ${text}`;
}

/** The top-level bullets of `lines`, each with its indented sub-bullets; an indented line continues the last. */
function itemsOf(lines: readonly string[]): Item[] {
	const items: Item[] = [];
	for (const line of lines) {
		const top = /^[-*]\s+(.*)$/.exec(line)?.[1];
		const sub = /^\s+[-*]\s+(.*)$/.exec(line)?.[1];
		const last = items.at(-1);
		if (top !== undefined) items.push({ text: top, points: [] });
		else if (last && sub !== undefined) last.points.push(sub);
		else if (last && /^\s+\S/.test(line)) continueItem(last, line.trim());
	}
	return items;
}

/** The text of each bullet in `lines`, its `**R1**`-style tag dropped. */
const textsOf = (lines: readonly string[]) =>
	itemsOf(lines).map((i) => i.text.replace(TAG, "").trim());

const pointsOf = (lines: readonly string[]) =>
	itemsOf(lines).map(({ text, points }) => ({
		lead: text.replace(BOLD, "$1"),
		points,
	}));

/** The fence that stays open after `line`, given the `open` one: a closing marker is as long and of the same kind. */
function fenceAfter(line: string, open: string | undefined) {
	const marker = /^\s*(`{3,}|~{3,})/.exec(line)?.[1];
	if (!marker) return open;
	if (open === undefined) return marker;
	return marker[0] === open[0] && marker.length >= open.length
		? undefined
		: open;
}

/** Each line of `body` with the heading or subject it holds, none inside a code fence; a fence marker is fenced. */
function linesOf(body: string) {
	let open: string | undefined;
	return body.split(/\r?\n/).map((text) => {
		const fenced = open !== undefined;
		open = fenceAfter(text, open);
		const plain = !fenced && !open;
		return {
			text,
			heading: plain ? HEADING.exec(text)?.[1] : undefined,
			subject: plain ? SUBJECT.exec(text)?.[1] : undefined,
		};
	});
}

/** A new section named `heading` in `named`, noting it in `repeated` when it is a known heading opened before. */
function opened(
	named: Map<string, string[]>,
	repeated: string[],
	heading: string,
) {
	const key = heading.toLowerCase();
	if (named.has(key) && SECTIONS.includes(key)) repeated.push(heading);
	const lines: string[] = [];
	named.set(key, lines);
	return lines;
}

/**
 * The body split into the lines before the first heading, minus its `Part of` and subject lines, and those under each
 * heading by its lower-case name. Fenced lines are text of their section. `repeated` names each known heading that
 * opens more than once.
 */
function sectionsOf(body: string) {
	const intro: string[] = [];
	const named = new Map<string, string[]>();
	const repeated: string[] = [];
	let subject: string | undefined;
	let into = intro;
	for (const line of linesOf(body)) {
		if (line.heading !== undefined)
			into = opened(named, repeated, line.heading);
		else if (line.subject !== undefined && into === intro)
			subject ??= line.subject;
		else if (into !== intro || !PART_OF.test(line.text)) into.push(line.text);
	}
	return { intro, named, repeated, subject };
}

/** Each hand run of `texts` as `run. It shows: shows`, and the faults of those that are not. */
function handRuns(texts: readonly string[]) {
	const runs: { run: string; shows: string }[] = [];
	const faults: string[] = [];
	texts.forEach((text, i) => {
		const [run = "", ...rest] = text.split(SHOWS);
		if (rest.length) runs.push({ run, shows: rest.join(" It shows: ") });
		else faults.push(`H${i + 1} has no "It shows:" part`);
	});
	return { runs, faults };
}

const PATH = /^`([^`\s]+)`$|^([^`\s]+)$/;
const SECTIONS = [
	"requirements",
	"touches",
	"proof",
	"by hand",
	"decisions",
	"left out",
];

const SUBJECT_TYPES = [
	"feat",
	"fix",
	"refactor",
	"perf",
	"docs",
	"test",
	"chore",
	"build",
	"ci",
	"style",
	"revert",
];
const SUBJECT_SHAPE = new RegExp(
	`^(${SUBJECT_TYPES.join("|")})(\\([^()\\s]+\\))?!?: \\S`,
);
const PLACEHOLDER = /<[^<>\n]+>/;

/** The first `<...>` of `text` outside an inline code span. */
export const placeholderOf = (text: string) =>
	PLACEHOLDER.exec(text.replace(/`[^`]*`/g, ""))?.[0];

/** Each way commit `subject` breaks its shape, as a spec body's Subject line must keep it. */
export function subjectFaults(subject: string | undefined) {
	if (subject === undefined)
		return [
			"There is no Subject line, such as ``Subject: `fix(core): summary` ``.",
		];
	const faults = [];
	if (!SUBJECT_SHAPE.test(subject))
		faults.push(
			`The Subject \`${subject}\` is not \`type(scope): summary\`: a type of ${SUBJECT_TYPES.join(", ")}, an optional scope, \`!\` after it for a break.`,
		);
	const held = placeholderOf(subject);
	if (held)
		faults.push(`The Subject still holds the template's placeholder ${held}.`);
	return faults;
}

function requirementFaults(requirements: readonly string[]) {
	if (!requirements.length) return ["There is no Requirements list."];
	const held = requirements.flatMap((r, i) => {
		const placeholder = placeholderOf(r);
		return placeholder
			? [`R${i + 1} still holds the template's placeholder ${placeholder}.`]
			: [];
	});
	return [...held, ...earsFindings([...requirements])];
}

/** The repo paths of `touches`, and the faults of the items that are no path, name a placeholder or leave the repo. */
function touchesOf(touches: readonly string[]) {
	if (!touches.length)
		return { paths: [], faults: ["There is no Touches list."] };
	const faults: string[] = [];
	const bare: string[] = [];
	for (const t of touches) {
		const match = PATH.exec(t);
		const path = match?.[1] ?? match?.[2];
		const held = placeholderOf(path ?? "");
		if (path === undefined)
			faults.push(
				`Touches item \`${t}\` is not one path, bare or in backticks.`,
			);
		else if (held)
			faults.push(`Touches still holds the template's placeholder ${held}.`);
		else bare.push(path);
	}
	const { paths, outside } = scopeOf(bare);
	for (const p of outside)
		faults.push(`Touches names \`${p}\`, which is outside the repo.`);
	return { paths, faults };
}

/**
 * The spec in issue `body`, its `touches` repo paths, and each fault that keeps it from being a spec ticket's: a missing,
 * repeated or placeholder part, a requirement off the EARS shape, a path outside the repo.
 */
export function readSpec(body: string) {
	const { intro, named, repeated, subject } = sectionsOf(body);
	const lines = (name: string) => named.get(name) ?? [];
	const requirements = textsOf(lines("requirements"));
	const { paths, faults: touchFaults } = touchesOf(textsOf(lines("touches")));
	const { runs, faults: hand } = handRuns(textsOf(lines("by hand")));
	const proof = textsOf(lines("proof"));
	const spec = {
		touches: paths,
		what: intro.join("\n").trim(),
		decisions: pointsOf(lines("decisions")),
		excluded: pointsOf(lines("left out")),
		subject: subject ?? "",
		requirements,
		...(proof.length && { proof }),
		...(runs.length && { byHand: runs }),
	};
	const faults = [
		...subjectFaults(subject),
		...requirementFaults(requirements),
		...touchFaults,
		...hand,
		...repeated.map((h) => `The ${h} heading appears more than once.`),
	];
	return { spec, faults };
}

/** The spec body of `child`, as `readSpec` reads it: its context, Subject line, Requirements and Touches. */
export const childBody = ({ what, subject, requirements, touches }: Child) =>
	[
		what,
		`Subject: \`${subject}\``,
		"#### Requirements",
		requirements.map((r) => `- ${r}`).join("\n"),
		"#### Touches",
		touches.map((p) => `- \`${p}\``).join("\n"),
	].join("\n\n");

/** The fields of `child` that `readSpec` of its body reads back other than as written, named. */
function drifted(child: Child, read: ReturnType<typeof readSpec>["spec"]) {
	const fields: [string, unknown, unknown][] = [
		["what", child.what.trim(), read.what],
		["subject", child.subject, read.subject],
		["requirements", child.requirements, read.requirements],
		["touches", scopeOf(child.touches).paths, read.touches],
	];
	return fields
		.filter(
			([, written, got]) => JSON.stringify(written) !== JSON.stringify(got),
		)
		.map(
			([name]) =>
				`Its ${name} is cut when its ticket is read: a heading or line break in it splits it. Write it as plain lines.`,
		);
}

/** A finding for each way child `n` of a split, 1-based, breaks the spec its ticket is built from. */
export function childFindings(child: Child, n: number): string[] {
	const { spec, faults } = readSpec(childBody(child));
	const found = faults.length ? faults : drifted(child, spec);
	return found.map((f) => ofChild(child.title, n, f));
}
