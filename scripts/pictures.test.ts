import { expect, test } from "bun:test";
import {
	mkdirSync,
	mkdtempSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dir, "..");

// Seam: the suites run and the pictures left by `just pictures`.
test("just pictures draws a transcript without running a suite that only imports until", async () => {
	const repo = mkdtempSync(join(tmpdir(), "pictures-"));
	try {
		symlinkSync(join(ROOT, "scripts"), join(repo, "scripts"));
		const scope = join(repo, "node_modules", "@maestro");
		mkdirSync(scope, { recursive: true });
		symlinkSync(
			join(ROOT, "packages", "transcript"),
			join(scope, "transcript"),
		);
		const suites = join(repo, "packages", "sample");
		mkdirSync(suites, { recursive: true });
		writeFileSync(join(suites, "screen.txt"), "## screen\n───┐\nready\n");
		writeFileSync(
			join(suites, "screen.test.ts"),
			`import { test } from "bun:test";
import { transcript } from "@maestro/transcript";

test("holds the screen", () => transcript(new URL("./screen.txt", import.meta.url), [
	{ name: "screen", columns: 4, shown: "ready" },
]));
`,
		);
		writeFileSync(
			join(suites, "wait.test.ts"),
			`import { test } from "bun:test";
import { until } from "@maestro/transcript";

test("waits for readiness", async () => {
	await until(() => true);
	await Bun.write(new URL("./ran-wait-suite", import.meta.url), "ran");
});
`,
		);
		const result = Bun.spawnSync(
			[
				"just",
				"--justfile",
				join(ROOT, "justfile"),
				"--working-directory",
				repo,
				"pictures",
				"out",
			],
			{ cwd: repo },
		);
		expect(result.exitCode, result.stderr.toString()).toBe(0);
		const svg = Bun.file(join(repo, "out/screen.svg"));
		const png = Bun.file(join(repo, "out/screen.png"));
		expect((await svg.exists()) || (await png.exists())).toBe(true);
		expect(await Bun.file(join(suites, "ran-wait-suite")).exists()).toBe(false);
	} finally {
		rmSync(repo, { recursive: true, force: true });
	}
});
