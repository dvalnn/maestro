import { expect, test } from "bun:test";
import {
	copyFileSync,
	mkdtempSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dir, "..");
const MESSAGE =
	"A poll with no deadline ends at the test timeout with no cause. Wait through `until`, which throws with what it waited for.";

function lint(cwd: string, ...files: string[]) {
	return Bun.spawnSync(
		[
			join(ROOT, "node_modules/.bin/biome"),
			"lint",
			"--vcs-enabled=false",
			"--error-on-warnings",
			"--reporter=json",
			...files,
		],
		{ cwd },
	);
}

function lintSample(file: string, loop: string) {
	const dir = mkdtempSync(join(tmpdir(), "poll-deadline-"));
	try {
		copyFileSync(join(ROOT, "biome.json"), join(dir, "biome.json"));
		symlinkSync(join(ROOT, "lint"), join(dir, "lint"));
		writeFileSync(
			join(dir, file),
			`declare function done(): boolean;\n${loop}\n`,
		);
		return lint(dir, file);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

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
