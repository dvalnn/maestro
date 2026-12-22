import { expect, test } from "bun:test";
import {
	BASELINES,
	countOf,
	exportDelta,
	exportsOf,
	packagesOf,
	suppressionsOf,
} from "./shape";

test("a barrel's exports are read by name in each form, a type-only one marked, and comments left out", () => {
	const barrel = [
		"// export const commented = 1;",
		'export { a, b as c, type D } from "./x";',
		'export type { E, F as G } from "./y";',
		"export const h = 1;",
		"export async function i() {}",
		"export type J = string;",
		"export interface K {}",
		'export * from "./z";',
		'export * as l from "./w";',
		"export default h;",
	].join("\n");
	expect(exportsOf(barrel)).toEqual(
		[
			"* from ./z",
			"a",
			"c",
			"default",
			"h",
			"i",
			"l",
			"type D",
			"type E",
			"type G",
			"type J",
			"type K",
		].sort(),
	);
});

test("an export delta names what the head adds and removes, and an absent index exports nothing", () => {
	expect(
		exportDelta("packs/p", "export { a, b };", "export { b, c };"),
	).toEqual({ package: "packs/p", added: ["c"], removed: ["a"] });
	expect(exportDelta("packs/p", undefined, "export const a = 1;")).toEqual({
		package: "packs/p",
		added: ["a"],
		removed: [],
	});
	expect(
		packagesOf([
			"packs/classics/src/a.ts",
			"packages/ir/x.ts",
			"packs/classics/README.md",
			"scripts/a.ts",
		]),
	).toEqual(["packages/ir", "packs/classics"]);
});

test("the suppressions a diff adds are each at its line on the change's side, as are those it removes", () => {
	const diff = [
		"diff --git a/a.ts b/a.ts",
		"--- a/a.ts",
		"+++ b/a.ts",
		"@@ -1,3 +1,3 @@",
		" keep",
		"-// biome-ignore lint/style/noX: old",
		"+const r = /@ts-ignore/;",
		"+// @ts-expect-error a reason",
		"\\ No newline at end of file",
		"diff --git a/b.ts b/b.ts",
		"new file mode 100644",
		"--- /dev/null",
		"+++ b/b.ts",
		"@@ -0,0 +1,2 @@",
		"+/* biome-ignore lint/a: x */",
		"+// @ts-nocheck",
		"+// biome-ignore-end lint/a: x",
	].join("\n");
	expect(suppressionsOf(diff)).toEqual({
		added: [
			{ path: "a.ts", line: 3, kind: "@ts-expect-error" },
			{ path: "b.ts", line: 1, kind: "biome-ignore lint/a" },
			{ path: "b.ts", line: 2, kind: "@ts-nocheck" },
		],
		removed: [{ path: "a.ts", line: 2, kind: "biome-ignore lint/style/noX" }],
	});
});

test("a baseline counts what its file holds, and nothing without one", () => {
	const [plain, docs] = BASELINES;
	expect(countOf(plain, '{"a.md": 2, "b.md": 3}')).toBe(5);
	expect(countOf(docs, '[{"file": "a.ts"}]')).toBe(1);
	expect(countOf(plain)).toBeUndefined();
});
