import { resolve } from "node:path";
import {
	getLeadingCommentRanges,
	getTrailingCommentRanges,
	type Node,
	SyntaxKind,
} from "typescript/ast";
import { API } from "typescript/async";
import { trackedFiles } from "./tracked-files";

const EXIT_FOUND = 1;
const EXIT_FAILED = 2;
const MAX_WORDS = 40;
const EXCEPTIONS = "scripts/doc-comments-exceptions.json";
const AFTER_CLOSE = /^\s*(?:\/\/.*)?$/;
const LINE_TERMINATOR = /\r\n|[\r\n\u2028\u2029]/;
const DOC_OPEN = /^\/\*\*(?!\/)/;
const DIRECTIVE =
	/^(?:\/\/\/\s*<(?:reference|amd)|\/[/*]\s*(?:biome-ignore|@ts-expect-error|@ts-ignore|@ts-nocheck))/;
// Comment markers: a line's `//`, `/*` or `*` lead, and a closing `*/`.
const MARKERS = /^\s*(?:\/\/+|\/\*+|\*+(?!\/))|\*+\/\s*$/gm;
const MEMBER_HOSTS = new Set([
	SyntaxKind.InterfaceDeclaration,
	SyntaxKind.TypeLiteral,
	SyntaxKind.ClassDeclaration,
	SyntaxKind.ClassExpression,
	SyntaxKind.EnumDeclaration,
]);

type Comment = {
	start: number;
	end: number;
	docAllowed: boolean;
	symbol: string | undefined;
};
type Exception = { file: string; symbol?: string; reason: string };
type Shape = {
	kind: SyntaxKind;
	text?: string;
	name?: Shape;
	modifiers?: readonly Shape[];
	declarationList?: { declarations: readonly Shape[] };
	initializer?: Shape;
	properties?: readonly Shape[];
	elements?: readonly Shape[];
	members?: readonly Node[];
	propertyName?: Shape;
	exportClause?: Shape;
	moduleSpecifier?: unknown;
	expression?: Shape;
};

function* tokens(node: Node): Generator<Node> {
	for (const child of node.getChildren()) {
		yield child;
		yield* tokens(child);
	}
}

function bindingNames(name: Shape | undefined): string[] {
	if (!name) return [];
	if (name.text !== undefined) return [name.text];
	return (name.elements ?? []).flatMap((e) => bindingNames(e.name));
}

function namesOf(node: Node): string[] {
	const shape = node as Shape;
	const declared = shape.declarationList?.declarations;
	return declared
		? declared.flatMap((d) => bindingNames(d.name))
		: bindingNames(shape.name);
}

function symbolOf(node: Node): string | undefined {
	for (let n: Node | undefined = node; n; n = n.parent) {
		const [name] = namesOf(n);
		if (name) return name;
	}
	return undefined;
}

// The identifiers an expression hands out: itself, or those an object literal holds, nested ones included.
function valueNames(shape: Shape | undefined): string[] {
	// `as T`, `satisfies T` and parentheses wrap the value without changing what it hands out.
	let expr = shape;
	while (
		expr?.kind === SyntaxKind.AsExpression ||
		expr?.kind === SyntaxKind.SatisfiesExpression ||
		expr?.kind === SyntaxKind.ParenthesizedExpression
	)
		expr = expr.expression;
	if (expr?.kind === SyntaxKind.Identifier) return expr.text ? [expr.text] : [];
	if (expr?.kind !== SyntaxKind.ObjectLiteralExpression) return [];
	return (expr.properties ?? []).flatMap((p) =>
		valueNames(
			p.kind === SyntaxKind.ShorthandPropertyAssignment
				? p.name
				: p.initializer,
		),
	);
}

function exportedBy(node: Node): string[] {
	const shape = node as Shape;
	if (node.kind === SyntaxKind.ExportAssignment)
		return valueNames(shape.expression);
	if (node.kind !== SyntaxKind.ExportDeclaration || shape.moduleSpecifier)
		return [];
	return (shape.exportClause?.elements ?? []).map(
		(e) => (e.propertyName ?? e.name)?.text ?? "",
	);
}

const hasExport = (node: Node) =>
	(node as Shape).modifiers?.some((m) => m.kind === SyntaxKind.ExportKeyword);

// The top-level names an author reaches from outside, an exported object literal's members included.
function exportedNames(statements: readonly Node[]): Set<string> {
	const names = new Set(statements.flatMap(exportedBy));
	const reached = (s: Node) =>
		hasExport(s) || namesOf(s).some((n) => names.has(n));
	for (const statement of statements.filter(reached))
		for (const d of (statement as Shape).declarationList?.declarations ?? [])
			for (const name of valueNames(d.initializer)) names.add(name);
	return names;
}

function isMember({ parent, pos, end }: Node): boolean {
	return (
		MEMBER_HOSTS.has(parent.kind) &&
		((parent as Shape).members ?? []).some(
			(m) => m.pos === pos && m.end === end,
		)
	);
}

function allowsDoc(node: Node, exported: Set<string>): boolean {
	return (
		isMember(node) ||
		hasExport(node) === true ||
		(node.parent.kind === SyntaxKind.SourceFile &&
			namesOf(node).some((n) => exported.has(n)))
	);
}

// A comment is owned by the token that follows it, or, when it trails a token on that token's line, by that token.
function ownersByPos(nodes: Node[]) {
	// A JSX text's own start, shared by the list holding it, is not trivia.
	const jsx = new Set(
		nodes.filter((n) => n.kind === SyntaxKind.JsxText).map((n) => n.pos),
	);
	const leading = new Map<number, Node>();
	const trailing = new Map<number, Node>();
	for (const node of nodes) {
		if (node.kind === SyntaxKind.SyntaxList) continue;
		if (!jsx.has(node.pos) && !leading.has(node.pos))
			leading.set(node.pos, node);
		if (!jsx.has(node.end) && !trailing.has(node.end))
			trailing.set(node.end, node);
	}
	return { leading, trailing };
}

// Reading comments as trivia of parsed tokens keeps delimiters inside a string, template or regular expression out.
async function comments(
	api: API,
	path: string,
	source: string,
): Promise<Comment[]> {
	// The extension picks the script kind, so a `.tsx` file's JSX text is not read as trivia.
	const file = await api.createSourceFile(path, source);
	try {
		const exported = exportedNames(file.sourceFile.statements);
		const owners = ownersByPos([...tokens(file.sourceFile)]);
		const found = new Map<number, Comment>();
		const add = (owner: Node, ranges: { pos: number; end: number }[] = []) => {
			for (const { pos: start, end } of ranges)
				if (!found.has(start))
					found.set(start, {
						start,
						end,
						docAllowed: allowsDoc(owner, exported),
						symbol: symbolOf(owner),
					});
		};
		for (const [pos, owner] of owners.leading)
			add(owner, getLeadingCommentRanges(source, pos));
		for (const [pos, owner] of owners.trailing)
			add(owner, getTrailingCommentRanges(source, pos));
		return [...found.values()].sort((a, b) => a.start - b.start);
	} finally {
		await file.dispose();
	}
}

type Lines = { text: string[]; starts: number[] };

function splitLines(source: string): Lines {
	const starts = [0];
	for (const line of source.matchAll(new RegExp(LINE_TERMINATOR, "g")))
		starts.push(line.index + line[0].length);
	return { text: source.split(LINE_TERMINATOR), starts };
}

// 0-based.
function lineOf(lines: Lines, offset: number): number {
	return lines.starts.findLastIndex((start) => start <= offset);
}

// A doc block opens when it starts its line, and a block closes when only a `//` comment or nothing follows its `*/`.
function roles(source: string, lines: Lines, { start, end }: Comment) {
	const first = lineOf(lines, start);
	const last = lineOf(lines, end - 1);
	const before = source.slice(lines.starts[first], start);
	const after = (lines.text[last] ?? "").slice(end - (lines.starts[last] ?? 0));
	return {
		opens: source.startsWith("/**", start) && before.trim() === "" ? first : -1,
		closes: AFTER_CLOSE.test(after) ? last : -1,
	};
}

// 1-based first lines of the pairs where a block's closing line is directly followed by a line opening a doc block.
function stackedLines(source: string, lines: Lines, all: Comment[]): number[] {
	const found = all
		.filter(({ start }) => source.startsWith("/*", start))
		.map((block) => roles(source, lines, block));
	const opening = new Set(found.map((role) => role.opens));
	const closing = new Set(found.map((role) => role.closes));
	closing.delete(-1);
	return [...closing]
		.filter((i) => opening.has(i + 1))
		.sort((a, b) => a - b)
		.map((i) => i + 1);
}

function undocumentedLines(source: string, lines: Lines, all: Comment[]) {
	return all
		.filter(
			(c) => !c.docAllowed && DOC_OPEN.test(source.slice(c.start, c.start + 4)),
		)
		.map((c) => lineOf(lines, c.start) + 1);
}

type Unit = {
	line: number;
	last: number;
	run: boolean;
	own: boolean;
	words: number;
	symbol: string | undefined;
};

function wordsIn(text: string): number {
	return text.replace(MARKERS, " ").split(/\s+/).filter(Boolean).length;
}

// A comment, or a run of adjacent `//` lines as one; directives are left out.
function units(source: string, lines: Lines, all: Comment[]): Unit[] {
	const out: Unit[] = [];
	for (const { start, end, symbol } of all) {
		const text = source.slice(start, end);
		if (DIRECTIVE.test(text)) continue;
		const line = lineOf(lines, start);
		const prev = out.at(-1);
		const own = source.slice(lines.starts[line], start).trim() === "";
		const run = text.startsWith("//");
		if (prev?.run && prev.own && run && own && prev.last === line - 1) {
			prev.words += wordsIn(text);
			prev.last = line;
		} else {
			out.push({
				line,
				last: lineOf(lines, end - 1),
				run,
				own,
				words: wordsIn(text),
				symbol,
			});
		}
	}
	return out;
}

const keyOf = (file: string, symbol: string | undefined) =>
	`${file}\0${symbol ?? ""}`;

type Findings = { stacked: string[]; undocumented: string[]; long: string[] };

// The over-long units of a file that no exception excuses, as 1-based lines; each unit's key is marked used.
function overLong(
	file: string,
	all: Unit[],
	listed: Set<string>,
	used: Set<string>,
) {
	const over = all.filter((unit) => unit.words > MAX_WORDS);
	for (const unit of over) used.add(keyOf(file, unit.symbol));
	return over
		.filter((unit) => !listed.has(keyOf(file, unit.symbol)))
		.map((unit) => unit.line + 1);
}

/** The breaches of each rule in the tracked TypeScript files under `root`, as `path:line`; a stale exception of the over-long rule is listed by its file and symbol. */
export async function scan(root: string): Promise<Findings> {
	const files = trackedFiles(root, "*.ts", "*.tsx", "*.mts");
	const listed: Exception[] = await Bun.file(resolve(root, EXCEPTIONS)).json();
	const keys = new Set(listed.map((e) => keyOf(e.file, e.symbol)));
	const used = new Set<string>();
	const api = new API();
	const found: Findings = { stacked: [], undocumented: [], long: [] };
	try {
		for (const file of files) {
			const source = await Bun.file(resolve(root, file)).text();
			const all = await comments(api, file, source);
			const lines = splitLines(source);
			const at = (line: number) => `${file}:${line}`;
			found.stacked.push(...stackedLines(source, lines, all).map(at));
			found.undocumented.push(...undocumentedLines(source, lines, all).map(at));
			found.long.push(
				...overLong(file, units(source, lines, all), keys, used).map(at),
			);
		}
	} finally {
		await api.close();
	}
	for (const { file, symbol } of listed)
		if (!used.has(keyOf(file, symbol)))
			found.long.push(`${EXCEPTIONS}: ${file} ${symbol ?? "(file)"}`);
	return found;
}

const RULES: { key: keyof Findings; header: string; fix: string }[] = [
	{
		key: "stacked",
		header: "doc comment stacked on another doc comment:",
		fix: "Delete the stale block, or merge the two into one",
	},
	{
		key: "undocumented",
		header: "doc comment on something that is not an export or a member:",
		fix: "Use `//` if it holds a fact the code cannot show, else delete it",
	},
	{
		key: "long",
		header: `comment over ${MAX_WORDS} words, or an exception that matches none:`,
		fix: `Cut the comment to ${MAX_WORDS} words or fewer, or delete it; remove a stale entry from ${EXCEPTIONS}`,
	},
];

if (import.meta.main) {
	try {
		const found = await scan(resolve(import.meta.dir, ".."));
		const report = RULES.filter((rule) => found[rule.key].length).map(
			(rule) =>
				`${rule.header}\n${found[rule.key].map((f) => `  ${f}`).join("\n")}\n${rule.fix}`,
		);
		if (report.length) {
			console.error(report.join("\n"));
			process.exit(EXIT_FOUND);
		}
	} catch (error) {
		console.error(
			`doc-comments: ${error instanceof Error ? error.message : error}\n` +
				"Run it in a git checkout with `bun install` done, and make the path named reachable and readable",
		);
		process.exit(EXIT_FAILED);
	}
}
