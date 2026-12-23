import { expect, test } from "bun:test";
import { lint, lintSources, ROOT } from "./biome";

const MESSAGE =
	"A poll with no deadline ends at the test timeout with no cause. Wait through `until`, which throws with what it waited for.";

const lintSample = (file: string, loop: string) =>
	lintSources({ [file]: `declare function done(): boolean;\n${loop}\n` });

// Seam: Biome's lint result with the repository's rules enabled.
test.each([
	["while", "while (!done()) await Bun.sleep(5);"],
	["do", "do { await Bun.sleep(5); } while (!done());"],
	["for", "for (; !done();) { await Bun.sleep(5); }"],
])(
	"refuses a sleep in a test's %s loop with deadline guidance",
	(_kind, loop) => {
		const result = lintSample("poll.test.ts", loop);
		expect(result.exitCode, result.stderr.toString()).not.toBe(0);
		const report: unknown = JSON.parse(result.stdout.toString());
		expect(report).toMatchObject({
			diagnostics: expect.arrayContaining([
				expect.objectContaining({ message: MESSAGE }),
			]),
		});
	},
);

test("allows sleep loops outside test files, including the shared wait", () => {
	const nonTest = lintSample("poll.ts", "while (!done()) await Bun.sleep(5);");
	expect(nonTest.exitCode, nonTest.stdout.toString()).toBe(0);
	const shared = lint(ROOT, "packages/transcript/src/fixed.ts");
	expect(shared.exitCode, shared.stdout.toString()).toBe(0);
});
