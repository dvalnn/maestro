// The views of a change a tool draws on base and head, for the PR's Target and Health (factory.md, PRs).

/** A package's exports that a change adds and removes, by name; a type-only one reads `type <name>`. */
export type ExportDelta = {
	package: string;
	added: string[];
	removed: string[];
};

const PACKAGE = /^((?:packages|packs)\/[^/]+)\//;
const INDEX = "src/index.ts";

/** The packages `paths` reach, each by its directory, such as `packs/classics`. */
export const packagesOf = (paths: readonly string[]) =>
	[...new Set(paths.flatMap((p) => PACKAGE.exec(p)?.[1] ?? []))].sort();

export const indexOf = (pkg: string) => `${pkg}/${INDEX}`;

const COMMENT = /\/\*[\s\S]*?\*\/|\/\/.*$/gm;
const LIST = /export\s+(type\s+)?\{([^}]*)\}/g;
const ITEM = /^(type\s+)?(\S+)(?:\s+as\s+(\S+))?$/;
const DECLARED =
	/export\s+(?:declare\s+)?(?:async\s+)?(const|let|var|function\*?|class|type|interface|enum)\s+(\w+)/g;
const STAR =
	/export\s+(type\s+)?\*\s*(?:as\s+(\w+)\s+)?from\s+["']([^"']+)["']/g;

const typed = (type: unknown, name: string) => `${type ? "type " : ""}${name}`;

// `export { a, type B as C }` and `export type { D }`.
const listed = (code: string) =>
	[...code.matchAll(LIST)].flatMap(([, type, list = ""]) =>
		list.split(",").flatMap((item) => {
			const [, own, name, as] = ITEM.exec(item.trim()) ?? [];
			return name ? [typed(type || own, as ?? name)] : [];
		}),
	);

const declared = (code: string) =>
	[...code.matchAll(DECLARED)].map(([, kind, name = ""]) =>
		typed(kind === "type" || kind === "interface", name),
	);

const starred = (code: string) =>
	[...code.matchAll(STAR)].map(([, type, as, from = ""]) =>
		typed(type, as ?? `* from ${from}`),
	);

/** The names a barrel file such as a package's `index.ts` exports, sorted; `export * from` stays one name, hiding those behind it. */
export function exportsOf(source: string) {
	const code = source.replace(COMMENT, "");
	const defaulted = /export\s+default\b/.test(code) ? ["default"] : [];
	return [
		...new Set([
			...listed(code),
			...declared(code),
			...starred(code),
			...defaulted,
		]),
	].sort();
}

/** What `head` exports that `base` does not, and the reverse; an absent file exports nothing. */
export function exportDelta(
	pkg: string,
	base: string | undefined,
	head: string | undefined,
): ExportDelta {
	const before = exportsOf(base ?? "");
	const after = exportsOf(head ?? "");
	return {
		package: pkg,
		added: after.filter((n) => !before.includes(n)),
		removed: before.filter((n) => !after.includes(n)),
	};
}

/** A check the change turns off, at its line on the change's side. */
export type Suppression = { path: string; line: number; kind: string };

const SUPPRESSION =
	/\/[/*]\s*(biome-ignore(?:-all|-start)?(?!-end)(?: [\w/]+)?|@ts-expect-error|@ts-ignore|@ts-nocheck)/;
const FILE = /^diff --git a\/.* b\/(.*)$/m;
const HUNK = /^@@ -\d+(?:,\d+)? \+(\d+)/;

// The hunk lines of one file's diff, each at its line on the change's side; a removed line takes the next one's.
function hunkLines(file: string) {
	const path = FILE.exec(file)?.[1] ?? "";
	const lines: { path: string; line: number; text: string }[] = [];
	let line = -1;
	for (const text of file.split("\n")) {
		const hunk = HUNK.exec(text)?.[1];
		if (hunk) line = Number(hunk);
		else if (line >= 0 && !text.startsWith("\\")) {
			lines.push({ path, line, text });
			if (!text.startsWith("-")) line++;
		}
	}
	return lines;
}

/** The suppressions a git diff adds and removes; a removed one is at the line that follows it. */
export function suppressionsOf(diff: string) {
	const lines = diff.split(/^(?=diff --git )/m).flatMap(hunkLines);
	const found = (sign: string) =>
		lines.flatMap(({ path, line, text }): Suppression[] => {
			const kind = text.startsWith(sign) && SUPPRESSION.exec(text)?.[1];
			return kind ? [{ path, line, kind }] : [];
		});
	return { added: found("+"), removed: found("-") };
}

/** The baselines a change may only shrink, each with how it counts what it holds. */
export const BASELINES = [
	{
		name: "Plain English baseline",
		path: "scripts/plain-english-baseline.json",
		count: (data: unknown) =>
			Object.values(data as Record<string, number>).reduce((a, n) => a + n, 0),
	},
	{
		name: "doc comment exceptions",
		path: "scripts/doc-comments-exceptions.json",
		count: (data: unknown) => (data as unknown[]).length,
	},
] as const;

/** The checks a change turns off and on, and each baseline's count on base and head; a count is absent with its file. */
export type Health = ReturnType<typeof suppressionsOf> & {
	baselines: { name: string; before?: number; after?: number }[];
};

/** What a baseline holds in `text`, its file's JSON. */
export const countOf = (baseline: (typeof BASELINES)[number], text?: string) =>
	text === undefined ? undefined : baseline.count(JSON.parse(text));
