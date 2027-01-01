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

function continueItem(item: Item, text: string) {
	if (item.points.length) item.points[item.points.length - 1] += ` ${text}`;
	else item.text += ` ${text}`;
}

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

const textsOf = (lines: readonly string[]) =>
	itemsOf(lines).map((i) => i.text.replace(TAG, "").trim());

const pointsOf = (lines: readonly string[]) =>
	itemsOf(lines).map(({ text, points }) => ({
		lead: text.replace(BOLD, "$1"),
		points,
	}));

const FENCE = /^ {0,3}(`{3,}(?=[^`]*$)|~{3,})(.*)$/;

// The list markers before text on an item's own line.
const BULLETS = /^(?: {0,3}(?:[-+*]|\d{1,9}[.)]) {1,4}(?=\S))+/;
const TAB_STOP = 4;

// Each match starts at a tab stop, so the length of its text gives the column of its tab.
const untabbed = (line: string) =>
	line.replace(/([^\t]*)\t/g, (_, text: string) =>
		text.padEnd(text.length + TAB_STOP - (text.length % TAB_STOP)),
	);

// `indent` is the column where the text of the list item holding the fence starts, 0 outside a list.
type Fence = { marker: string; indent: number };

function openedBy(line: string): Fence | undefined {
	const indent = BULLETS.exec(line)?.[0].length ?? 0;
	const marker = FENCE.exec(line.slice(indent))?.[1];
	return marker ? { marker, indent } : undefined;
}

const leaves = ({ indent }: Fence, line: string) =>
	line.trim() !== "" && line.search(/\S/) < indent;

function closes({ marker, indent }: Fence, line: string) {
	const [, fence = "", info = ""] = FENCE.exec(line.slice(indent)) ?? [];
	return fence.startsWith(marker) && !info.trim();
}

/** The lines of Markdown `body`, each with whether it is in a fenced code block or is one of its markers. */
export function fencedLines(body: string) {
	let open: Fence | undefined;
	return body.split(/\r?\n/).map((text) => {
		const line = untabbed(text);
		if (open && leaves(open, line)) open = undefined;
		const before = open;
		if (before) open = closes(before, line) ? undefined : before;
		else open = openedBy(line);
		return { text, fenced: Boolean(before ?? open) };
	});
}

const linesOf = (body: string) =>
	fencedLines(body).map(({ text, fenced }) => ({
		text,
		heading: fenced ? undefined : HEADING.exec(text)?.[1],
		subject: fenced ? undefined : SUBJECT.exec(text)?.[1],
	}));

// The level of the By hand heading whose section a heading line leaves open; 0 when none.
function cutAt(text: string, heading: string, open: number) {
	const level = text.length - text.replace(/^#+/, "").length;
	if (open && level > open) return open;
	return heading.toLowerCase() === "by hand" ? level : 0;
}

/** The body without its By hand sections and their subsections, every other line as written. */
export function withoutByHand(body: string) {
	const written = body.split("\n");
	let cut = 0;
	return linesOf(body)
		.flatMap(({ text, heading }, i) => {
			if (heading !== undefined) cut = cutAt(text, heading, cut);
			return cut ? [] : [written[i]];
		})
		.join("\n");
}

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

// Fenced lines are text of their section.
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
export const subjectType = (subject: string) =>
	SUBJECT_SHAPE.exec(subject)?.[1];
const PLACEHOLDER = /<[^<>\n]+>/;

export const placeholderOf = (text: string) =>
	PLACEHOLDER.exec(text.replace(/`[^`]*`/g, ""))?.[0];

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

export const childBody = ({ what, subject, requirements, touches }: Child) =>
	[
		what,
		`Subject: \`${subject}\``,
		"#### Requirements",
		requirements.map((r) => `- ${r}`).join("\n"),
		"#### Touches",
		touches.map((p) => `- \`${p}\``).join("\n"),
	].join("\n\n");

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

export function childFindings(child: Child, n: number): string[] {
	const { spec, faults } = readSpec(childBody(child));
	const found = faults.length ? faults : drifted(child, spec);
	return found.map((f) => ofChild(child.title, n, f));
}
