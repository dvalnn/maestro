import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

/** The lines a path's diffs add and remove inside hunks. */
export type Changed = { added: number; removed: number };

const PATCH_EXT = ".patch";
const MAIL_START = /^From [0-9a-f]{40} .*$/gm;
const MESSAGE_END = "\n---\n";
const SIGNATURE = /\n-- \n[^\n]*\n*$/;
const DIFF_START = /^diff --git /m;
const HUNK_START = /^@@.*$/m;
const PLAIN_PATH = /^(?:\+\+\+ b\/|--- a\/|rename to )(.+?)\t?$/;
const QUOTED_PATH = /^(?:\+\+\+ "b\/|--- "a\/|rename to ")(.+)"\t?$/;
const ESCAPES: Record<string, number> = {
	a: 7,
	b: 8,
	t: 9,
	n: 10,
	v: 11,
	f: 12,
	r: 13,
};
const OCTAL_LENGTH = 4;

/** Git's C-style quoting of a path undone: the escapes `\ooo`, `\\`, `\"`, `\t` and the like. */
function unquote(quoted: string): string {
	const bytes = quoted.split(/(\\\d{3}|\\.)/).flatMap((part) => {
		if (!part.startsWith("\\")) return [...Buffer.from(part)];
		if (part.length === OCTAL_LENGTH)
			return [Number.parseInt(part.slice(1), 8)];
		return [ESCAPES[part[1] as string] ?? part.charCodeAt(1)];
	});
	return Buffer.from(bytes).toString("utf8");
}

/** The path a `+++ b/`, `--- a/` or `rename to` header line names, unquoted; undefined for any other line. */
function pathOf(line: string): string | undefined {
	const quoted = QUOTED_PATH.exec(line)?.[1];
	return quoted === undefined ? PLAIN_PATH.exec(line)?.[1] : unquote(quoted);
}

/** The path one file's diff names and the lines its hunks add and remove; undefined for a diff naming no path. */
function countFile(file: string): [string, Changed] | undefined {
	const [header = "", ...hunks] = file.split(HUNK_START);
	const path = header
		.split("\n")
		.reduce<string | undefined>(
			(found, line) => pathOf(line) ?? found,
			undefined,
		);
	if (path === undefined) return undefined;
	const lines = hunks.join("\n").split("\n");
	return [
		path,
		{
			added: lines.filter((line) => line.startsWith("+")).length,
			removed: lines.filter((line) => line.startsWith("-")).length,
		},
	];
}

/**
 * Adds to `lines`, by path, the lines the diffs of `patch` add and remove inside a hunk.
 * A path touched without a hunk counts 0; a commit message and git's signature count none.
 */
function countPatch(patch: string, lines: Map<string, Changed>) {
	for (const mail of patch.split(MAIL_START)) {
		const end = mail.indexOf(MESSAGE_END);
		if (end < 0) continue;
		const diffs = mail.slice(end).replace(SIGNATURE, "");
		for (const file of diffs.split(DIFF_START).slice(1)) {
			const counted = countFile(file);
			if (!counted) continue;
			const [path, { added, removed }] = counted;
			const before = lines.get(path) ?? { added: 0, removed: 0 };
			lines.set(path, {
				added: before.added + added,
				removed: before.removed + removed,
			});
		}
	}
}

/**
 * The lines added and removed per path by the `*.patch` files in changeset directory `dir`, summed over every commit:
 * a line a later commit rewrites counts again.
 */
export function linesOf(dir: string): Map<string, Changed> {
	const lines = new Map<string, Changed>();
	for (const name of readdirSync(dir).sort())
		if (name.endsWith(PATCH_EXT))
			countPatch(readFileSync(join(dir, name), "utf8"), lines);
	return lines;
}
