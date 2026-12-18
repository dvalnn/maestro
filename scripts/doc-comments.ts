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
// What may follow the `*/` of a closing line: nothing, or a line comment.
const AFTER_CLOSE = /^\s*(?:\/\/.*)?$/;
const LINE_TERMINATOR = /\r\n|[\r\n\u2028\u2029]/;

/** A block comment's span in the source, as UTF-16 offsets with `end` just past its `*\/`. */
type Block = { start: number; end: number };

/** The block comments attached to the token that starts at `pos`: those before it, and those after the previous token on its line. */
function blocksAt(source: string, pos: number): Block[] {
	const ranges = [
		...(getLeadingCommentRanges(source, pos) ?? []),
		...(getTrailingCommentRanges(source, pos) ?? []),
	];
	return ranges
		.filter((range) => range.kind === SyntaxKind.MultiLineCommentTrivia)
		.map(({ pos: start, end }) => ({ start, end }));
}

function* tokens(node: Node): Generator<Node> {
	for (const child of node.getChildren()) {
		yield child;
		yield* tokens(child);
	}
}

/** Every block comment the TypeScript parser finds in `source`, none read from inside a string, a template or a regular expression literal. */
async function blockComments(
	api: API,
	path: string,
	source: string,
): Promise<Block[]> {
	// The extension picks the script kind, so a `.tsx` file's JSX text is not read as trivia.
	const file = await api.createSourceFile(path, source);
	try {
		const all = [...tokens(file.sourceFile)];
		// A JSX text's own start, shared by the list holding it, is not trivia.
		const text = new Set(
			all.filter((t) => t.kind === SyntaxKind.JsxText).map((t) => t.pos),
		);
		const byStart = new Map<number, Block>();
		for (const { pos } of all)
			if (!text.has(pos))
				for (const block of blocksAt(source, pos))
					byStart.set(block.start, block);
		return [...byStart.values()];
	} finally {
		await file.dispose();
	}
}

/** The lines of a source and the offset where each starts. */
type Lines = { text: string[]; starts: number[] };

function splitLines(source: string): Lines {
	const starts = [0];
	for (const line of source.matchAll(new RegExp(LINE_TERMINATOR, "g")))
		starts.push(line.index + line[0].length);
	return { text: source.split(LINE_TERMINATOR), starts };
}

/** The 0-based index of the line holding `offset`. */
function lineOf(lines: Lines, offset: number): number {
	return lines.starts.findLastIndex((start) => start <= offset);
}

/** What `block` is on its lines: the line it opens a doc block on, when it does, and the line it closes on, when only a `//` comment or nothing follows. */
function roles(source: string, lines: Lines, { start, end }: Block) {
	const first = lineOf(lines, start);
	const last = lineOf(lines, end - 1);
	const before = source.slice(lines.starts[first], start);
	const after = (lines.text[last] ?? "").slice(end - (lines.starts[last] ?? 0));
	return {
		opens: source.startsWith("/**", start) && before.trim() === "" ? first : -1,
		closes: AFTER_CLOSE.test(after) ? last : -1,
	};
}

/** The pairs in `source` where a line closing a block comment is directly followed by a line opening a `/** *\/` block, as 1-based line numbers of the first line. */
export async function stackedLines(
	api: API,
	path: string,
	source: string,
): Promise<number[]> {
	const lines = splitLines(source);
	const found = (await blockComments(api, path, source)).map((block) =>
		roles(source, lines, block),
	);
	const opening = new Set(found.map((role) => role.opens));
	const closing = new Set(found.map((role) => role.closes));
	closing.delete(-1);
	return [...closing]
		.filter((i) => opening.has(i + 1))
		.sort((a, b) => a - b)
		.map((i) => i + 1);
}

/** Each stacked doc comment in the tracked TypeScript files under `root`, as `path:line`. */
export async function scan(root: string): Promise<string[]> {
	const files = trackedFiles(root, "*.ts", "*.tsx", "*.mts");
	const api = new API();
	try {
		const found: string[] = [];
		for (const file of files) {
			const source = await Bun.file(resolve(root, file)).text();
			for (const line of await stackedLines(api, file, source))
				found.push(`${file}:${line}`);
		}
		return found;
	} finally {
		await api.close();
	}
}

if (import.meta.main) {
	try {
		const found = await scan(resolve(import.meta.dir, ".."));
		if (found.length) {
			console.error(
				`doc comment stacked on another doc comment:\n${found.map((f) => `  ${f}`).join("\n")}\n` +
					"Delete the stale block, or merge the two into one",
			);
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
