import { expect, test } from "bun:test";
import { lintSources } from "./biome";

const PROFILE = "packages/host-repo/src/profile/index.ts";
const HOST = "packages/host-repo/src/host/config.ts";
const LOADER = "packages/cli/src/loader.ts";
const OUTSIDE = "packages/ir/src/schema.ts";
const BARE = 'export const schema = { pattern: "^a" };\n';

function at(path: string, line: number) {
	return expect.objectContaining({
		location: expect.objectContaining({
			path,
			start: expect.objectContaining({ line }),
		}),
	});
}

test("lint points to unworded patterns only in the three config schema files", () => {
	const outside = lintSources({ [OUTSIDE]: BARE });
	expect(outside.exitCode, outside.stdout.toString()).toBe(0);
	const result = lintSources({
		[PROFILE]: BARE,
		[HOST]: 'const pattern = "^a";\nexport const schema = { pattern };\n',
		[LOADER]: [
			'const PATTERN_RULE = "x-maestro-rule";',
			"export const schema = {",
			'\tpattern: "^a",',
			'\tinner: { pattern: "^b", [PATTERN_RULE]: "a name starting with b" },',
			"};",
			"export const worded = {",
			'\tpattern: "^a",',
			'\t[PATTERN_RULE]: "a name starting with a",',
			'\tinner: { pattern: "^b" },',
			"};",
			"",
		].join("\n"),
	});
	const report: unknown = JSON.parse(result.stdout.toString());
	// First, as Bun's toMatchObject writes its matchers into the report.
	expect(report).toHaveProperty("diagnostics.length", 4);
	expect(report).toMatchObject({
		diagnostics: expect.arrayContaining([
			at(PROFILE, 1),
			at(HOST, 2),
			at(LOADER, 3),
			at(LOADER, 9),
		]),
	});
	expect(result.exitCode, result.stderr.toString()).not.toBe(0);
});
