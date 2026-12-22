// The views of a change's shape a tool draws on base and head, for the PR's Target (factory.md, PRs).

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
