import { expect, test } from "bun:test";
import { exportDelta, exportsOf, packagesOf } from "./shape";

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
