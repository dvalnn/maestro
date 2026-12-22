import { resolve } from "node:path";
import { lintableFiles } from "./lintable-files";

const EXIT_FOUND = 1;
const EXIT_FAILED = 2;
const MAX_WORDS = 25;
const MAX_SENTENCES = 6;
const BASELINE = "scripts/plain-english-baseline.json";

export type Finding = {
	line: number;
	text: string;
} & (
	| { kind: "sentence"; words: number }
	| { kind: "paragraph"; sentences: number }
);

type Part = { line: number; text: string };

const LIST_ITEM = /^\s*(?:[-*+]|\d+[.)])\s+/;
const FOOTNOTE = /^\s*\[\^[^\]]+\]:\s*/;
const FENCE = /^\s*(```|~~~)/;
const QUOTE = /^\s{0,3}>\s?/;

function cleanInline(text: string) {
	return text
		.replace(/`+[^`]*`+/g, " ")
		.replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
		.replace(/!?\[([^\]]*)\]\[[^\]]*\]/g, "$1")
		.replace(/<(?:https?:|mailto:)[^>]*>/g, " ")
		.replace(/^\s*\[[^\]]+\]:\s+\S+.*$/, "");
}

type Kind = "blank" | "skip" | "row" | "quote" | "item" | "text" | "code";
type Tagged = Part & { kind: Kind };

// `skip` lines are headings and rules, `row` lines are table rows.
function classify(raw: string): Kind {
	if (raw.trim() === "") return "blank";
	if (/^\s{0,3}<(?!https?:|mailto:)/.test(raw)) return "skip";
	if (/^\s*\|/.test(raw)) return "row";
	if (/^\s{0,3}#{1,6}(\s|$)|^\s{0,3}(?:[-*_]\s*){3,}$/.test(raw)) return "skip";
	if (QUOTE.test(raw)) return raw.replace(QUOTE, "").trim() ? "quote" : "blank";
	return LIST_ITEM.test(raw) || FOOTNOTE.test(raw) ? "item" : "text";
}

type State = { fence?: string; html: boolean };

function tagLine(text: string, state: State): Kind {
	const mark = FENCE.exec(text)?.[1];
	if (state.fence) {
		if (mark === state.fence) state.fence = undefined;
		return "code";
	}
	if (mark) {
		state.fence = mark;
		return "blank";
	}
	const kind = classify(text);
	if (kind === "blank") state.html = false;
	else if (state.html) return "code";
	else if (kind === "skip") state.html = text.trimStart().startsWith("<");
	return kind;
}

function tagged(source: string): Tagged[] {
	const lines = source.split(/\r?\n/);
	const end =
		lines[0]?.trim() === "---"
			? lines.findIndex((l, n) => n > 0 && l.trim() === "---")
			: -1;
	const state: State = { html: false };
	return lines
		.map((text, i) => ({ line: i + 1, text, kind: tagLine(text, state) }))
		.filter((t, i) => i > end && t.kind !== "code");
}

const proseOf = (text: string) =>
	cleanInline(
		text.replace(QUOTE, "").replace(LIST_ITEM, "").replace(FOOTNOTE, ""),
	);

const startsParagraph = (kind: Kind, previous: Kind) =>
	["blank", "skip", "row", "item"].includes(kind) ||
	(kind === "quote" && previous !== "quote");

function paragraphs(source: string): Part[][] {
	const out: Part[][] = [];
	let current: Part[] = [];
	let previous: Kind = "blank";
	for (const { line, text, kind } of tagged(source)) {
		const breaks = startsParagraph(kind, previous);
		if (breaks && current.length) out.push(current);
		if (breaks) current = [];
		if (["item", "text", "quote"].includes(kind))
			current.push({ line, text: proseOf(text) });
		previous = kind;
	}
	if (current.length) out.push(current);
	return out;
}

function sentences(
	paragraph: Part[],
): { line: number; words: number; text: string }[] {
	let joined = "";
	const starts: { offset: number; line: number }[] = [];
	for (const part of paragraph) {
		starts.push({ offset: joined.length, line: part.line });
		joined += `${part.text} `;
	}
	const lineAt = (offset: number) => {
		let line = starts[0]?.line ?? 0;
		for (const s of starts) if (s.offset <= offset) line = s.line;
		return line;
	};
	const found: { line: number; words: number; text: string }[] = [];
	let start = 0;
	const flushSentence = (end: number) => {
		const piece = joined.slice(start, end);
		const words = wordsOf(piece);
		if (words.length) {
			const lead = piece.length - piece.trimStart().length;
			found.push({
				line: lineAt(start + lead),
				words: words.length,
				text: words.join(" "),
			});
		}
		start = end;
	};
	const boundary = /[.!?]+["')\]]*\s+/g;
	for (let m = boundary.exec(joined); m; m = boundary.exec(joined))
		flushSentence(m.index + m[0].length);
	flushSentence(joined.length);
	return found;
}

// A lone `,` or `—` is no word.
const wordsOf = (text: string) =>
	text.split(/\s+/).filter((token) => /[\p{L}\p{N}]/u.test(token));

// An escaped `\|` stays in its cell.
const cellsOf = (row: string) =>
	cleanInline(row)
		.split(/(?<!\\)\|/)
		.map((cell) => wordsOf(cell))
		.filter((cell) => cell.length && !/^:?-+:?$/.test(cell.join("")));

function cellFindings(source: string): Finding[] {
	return tagged(source)
		.filter((t) => t.kind === "row")
		.flatMap(({ line, text }) => cellsOf(text).map((cell) => ({ line, cell })))
		.filter(({ cell }) => cell.length > MAX_WORDS)
		.map(({ line, cell }) => ({
			line,
			kind: "sentence",
			text: cell.join(" "),
			words: cell.length,
		}));
}

export function findings(source: string): Finding[] {
	const found: Finding[] = cellFindings(source);
	for (const paragraph of paragraphs(source)) {
		const split = sentences(paragraph);
		for (const s of split)
			if (s.words > MAX_WORDS)
				found.push({
					line: s.line,
					kind: "sentence",
					text: s.text,
					words: s.words,
				});
		if (split.length > MAX_SENTENCES)
			found.push({
				line: split[0]?.line ?? 0,
				kind: "paragraph",
				text: split.map((s) => s.text).join(" "),
				sentences: split.length,
			});
	}
	return found.sort((a, b) => a.line - b.line);
}

export async function scan(root: string): Promise<Record<string, Finding[]>> {
	const out: Record<string, Finding[]> = {};
	for (const file of lintableFiles(root, "*.md").sort()) {
		const found = findings(await Bun.file(resolve(root, file)).text());
		if (found.length) out[file] = found;
	}
	return out;
}

export type Baseline = Record<string, number>;

export async function readBaseline(path: string): Promise<Baseline> {
	const file = Bun.file(path);
	if (!(await file.exists())) return {};
	return parseBaseline(await file.json(), path);
}

function parseBaseline(value: unknown, path: string): Baseline {
	if (typeof value !== "object" || value === null || Array.isArray(value))
		throw new Error(`${path}: the baseline must be a JSON object of counts`);
	const entries: [string, number][] = [];
	for (const [key, count] of Object.entries(value)) {
		if (!Number.isInteger(count) || count < 0)
			throw new Error(
				`${path}: the count for ${JSON.stringify(key)} must be a non-negative integer`,
			);
		entries.push([key, count]);
	}
	return Object.fromEntries(entries);
}

/** One line per file, sorted by path, as Biome formats it. */
export function formatBaseline(baseline: Baseline): string {
	const keys = Object.keys(baseline).sort();
	if (!keys.length) return "{}\n";
	return `{\n${keys.map((k) => `\t${JSON.stringify(k)}: ${baseline[k]}`).join(",\n")}\n}\n`;
}

export async function counts(root: string): Promise<Baseline> {
	const found = await scan(root);
	return Object.fromEntries(
		Object.entries(found).map(([f, list]) => [f, list.length]),
	);
}

export async function check(root: string, baseline: Baseline) {
	const found = await scan(root);
	const over: Record<string, Finding[]> = {};
	const under: { file: string; count: number; baseline: number }[] = [];
	for (const [file, list] of Object.entries(found))
		if (list.length > (baseline[file] ?? 0)) over[file] = list;
	for (const [file, limit] of Object.entries(baseline)) {
		const count = found[file]?.length ?? 0;
		if (count < limit) under.push({ file, count, baseline: limit });
	}
	return { over, under };
}

/** No count is raised. */
export async function lowered(root: string, baseline: Baseline) {
	const found = await scan(root);
	const next: Baseline = {};
	for (const [file, limit] of Object.entries(baseline)) {
		const count = Math.min(limit, found[file]?.length ?? 0);
		if (count > 0) next[file] = count;
	}
	return next;
}

function headFindings(root: string, file: string): Finding[] {
	const result = Bun.spawnSync(["git", "show", `HEAD:${file}`], { cwd: root });
	return result.exitCode === 0 ? findings(result.stdout.toString()) : [];
}

export function newSince(root: string, file: string, list: Finding[]) {
	const left = new Map<string, number>();
	const keyOf = (f: Finding) => `${f.kind}:${f.text}`;
	for (const f of headFindings(root, file))
		left.set(keyOf(f), (left.get(keyOf(f)) ?? 0) + 1);
	const fresh = list.filter((f) => {
		const n = left.get(keyOf(f)) ?? 0;
		if (n > 0) left.set(keyOf(f), n - 1);
		return n === 0;
	});
	if (!fresh.length) return { shown: list, known: 0 };
	return { shown: fresh, known: list.length - fresh.length };
}

const describe = (f: Finding) =>
	f.kind === "sentence"
		? `a sentence of ${f.words} words, over ${MAX_WORDS}`
		: `a paragraph of ${f.sentences} sentences, over ${MAX_SENTENCES}`;

function report(root: string, file: string, list: Finding[]) {
	const { shown, known } = newSince(root, file, list);
	const lines = shown.map((x) => `  ${file}:${x.line}: ${describe(x)}`);
	if (known) lines.push(`  ${file}: ${known} more already in HEAD`);
	return lines;
}

if (import.meta.main) {
	const root = resolve(import.meta.dir, "..");
	const path = resolve(root, BASELINE);
	let baseline: Baseline;
	try {
		baseline = await readBaseline(path);
	} catch (e) {
		if (e instanceof SyntaxError) throw e;
		console.error(
			`${(e as Error).message}\nFix the baseline, or restore it from git`,
		);
		process.exit(EXIT_FOUND);
	}
	try {
		if (process.argv.includes("--update")) {
			await Bun.write(path, formatBaseline(await lowered(root, baseline)));
		} else {
			const { over, under } = await check(root, baseline);
			for (const { file, count, baseline: limit } of under)
				console.log(
					`${file}: count ${count} is below its baseline ${limit}; run bun scripts/plain-english.ts --update`,
				);
			const files = Object.keys(over);
			if (files.length) {
				console.error(
					`docs prose over the Plain English limits (.maestro/prompts/_plain.md), above the baseline:\n${files
						.flatMap((f) => report(root, f, over[f] as Finding[]))
						.join("\n")}\nShorten the prose; --update only lowers the baseline`,
				);
				process.exit(EXIT_FOUND);
			}
		}
	} catch (e) {
		console.error(
			`${(e as Error).message}\nRun it in a git checkout, and make the path named reachable, readable and writable`,
		);
		process.exit(EXIT_FAILED);
	}
}
