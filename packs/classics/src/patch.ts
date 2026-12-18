import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

/** The lines a path's diffs add and remove inside hunks. */
export type Changed = { added: number; removed: number };

const PATCH_EXT = ".patch";
const MAIL_START = /^From [0-9a-f]{40} .*$/gm;
const MESSAGE_END = "\n---\n";
// Inside a diff no line starts with a digit, so a `-- ` line followed by one is no removed `- ` line.
const SIGNATURE = /\n-- \n\d[^\n]*\n*$/;
const DIFF_START = /^diff --git /m;
const HUNK_START = /^@@.*$/m;
const PLAIN_PATH = /^(?:\+\+\+ b\/|--- a\/|rename (?:from|to) )(.+?)\t?$/;
const QUOTED_PATH = /^(?:\+\+\+ "b\/|--- "a\/|rename (?:from|to) ")(.+)"\t?$/;
const SAME_QUOTED = /^"a\/(.+)" "b\/\1"$/;
const SAME_PLAIN = /^a\/(.+) b\/\1$/;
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

/** The path a `+++ b/`, `--- a/`, `rename from` or `rename to` header line names, unquoted; undefined for any other line. */
function pathOf(line: string): string | undefined {
	const quoted = QUOTED_PATH.exec(line)?.[1];
	return quoted === undefined ? PLAIN_PATH.exec(line)?.[1] : unquote(quoted);
}

/** The path a header naming one path twice, as a mode change, an empty new file and a binary file do, names. */
function sameBothSides(header: string): string | undefined {
	const first = header.split("\n")[0] ?? "";
	const quoted = SAME_QUOTED.exec(first)?.[1];
	if (quoted !== undefined) return unquote(quoted);
	const plain = SAME_PLAIN.exec(first)?.[1];
	return plain === undefined || plain.length < 1 ? undefined : plain;
}

/**
 * The paths one file's diff touches, each with the lines its hunks add and remove: the new path holds them all, any
 * other path, a rename's old one among them, counts 0.
 */
function countFile(file: string): [string, Changed][] {
	const [header = "", ...hunks] = file.split(HUNK_START);
	const named = header.split("\n").flatMap((line) => pathOf(line) ?? []);
	// A rename's header names both paths already, so the same-side header is a fallback only.
	const same = named.length ? undefined : sameBothSides(header);
	const path = named.at(-1) ?? same;
	if (path === undefined) return [];
	const lines = hunks.join("\n").split("\n");
	const counts = {
		added: lines.filter((line) => line.startsWith("+")).length,
		removed: lines.filter((line) => line.startsWith("-")).length,
	};
	const others = new Set([...named, ...(same === undefined ? [] : [same])]);
	others.delete(path);
	return [
		[path, counts],
		...[...others].map((p): [string, Changed] => [p, { added: 0, removed: 0 }]),
	];
}

/**
 * The diff of one format-patch `mail`, from its first `diff --git` line, without its message and without git's default
 * signature: the last `-- ` line when only a version line that starts with a digit and blank lines follow it. Empty when
 * the mail holds no diff.
 */
export function mailDiff(mail: string): string {
	const end = mail.indexOf(MESSAGE_END);
	if (end < 0) return "";
	const afterMessage = mail.slice(end);
	const start = afterMessage.search(DIFF_START);
	if (start < 0) return "";
	const signed = SIGNATURE.exec(afterMessage)?.index;
	return afterMessage.slice(
		start,
		signed === undefined ? undefined : signed + 1,
	);
}

/**
 * Adds to `lines`, by path, the lines the diffs of `patch` add and remove inside a hunk.
 * A path touched without a hunk counts 0; a commit message and git's default signature count none.
 */
function countPatch(patch: string, lines: Map<string, Changed>) {
	for (const mail of patch.split(MAIL_START)) {
		for (const file of mailDiff(mail).split(DIFF_START).slice(1)) {
			for (const [path, { added, removed }] of countFile(file)) {
				const before = lines.get(path) ?? { added: 0, removed: 0 };
				lines.set(path, {
					added: before.added + added,
					removed: before.removed + removed,
				});
			}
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
