import { resolve } from "node:path";
import { trackedFiles } from "./tracked-files";

const EXIT_FOUND = 1;
const EXIT_FAILED = 2;
const OPENS_DOC = /^\s*\/\*\*/;
// What may follow the `*/` of a closing line: nothing, or a line comment.
const AFTER_CLOSE = /^\s*(?:\/\/.*)?$/;
const LINE_TERMINATOR = /\r\n|[\r\n\u2028\u2029]/;

/** What scanning one line leaves: whether a block is still open, and whether a block ended on it with only a `//` comment after. */
type LineState = { inBlock: boolean; closes: boolean };

function scanLine(line: string, inBlock: boolean): LineState {
	let open = inBlock;
	let closes = false;
	let at = 0;
	while (at < line.length) {
		const mark = open ? line.indexOf("*/", at) : nextOpen(line, at);
		if (mark < 0) break;
		at = mark + 2;
		open = !open;
		if (!open && AFTER_CLOSE.test(line.slice(at))) closes = true;
	}
	return { inBlock: open, closes };
}

/** The index of the next `/*` in `line` from `at`, or -1 when none comes before a `//` comment. */
function nextOpen(line: string, at: number): number {
	const open = line.indexOf("/*", at);
	const lineComment = line.indexOf("//", at);
	return lineComment >= 0 && (open < 0 || lineComment < open) ? -1 : open;
}

/** The indexes of the lines where a block comment ends, with a `//` comment or nothing after its `*\/`. */
function closingLines(lines: string[]): Set<number> {
	const closing = new Set<number>();
	let inBlock = false;
	lines.forEach((line, i) => {
		const state = scanLine(line, inBlock);
		inBlock = state.inBlock;
		if (state.closes) closing.add(i);
	});
	return closing;
}

/** The pairs in `source` where a line closing a block comment is directly followed by a line opening a `/** *\/` block, as 1-based line numbers of the first line. */
export function stackedLines(source: string): number[] {
	const lines = source.split(LINE_TERMINATOR);
	const closing = closingLines(lines);
	return lines.flatMap((_, i) =>
		closing.has(i) && OPENS_DOC.test(lines[i + 1] ?? "") ? [i + 1] : [],
	);
}

/** Each stacked doc comment in the tracked TypeScript files under `root`, as `path:line`. */
export async function scan(root: string): Promise<string[]> {
	const found: string[] = [];
	for (const file of trackedFiles(root, "*.ts", "*.tsx", "*.mts")) {
		const source = await Bun.file(resolve(root, file)).text();
		for (const line of stackedLines(source)) found.push(`${file}:${line}`);
	}
	return found;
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
				"Run it in a git checkout, and make the path named reachable and readable",
		);
		process.exit(EXIT_FAILED);
	}
}
