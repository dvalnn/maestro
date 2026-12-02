import { afterEach, expect, test } from "bun:test";
import {
	copyFileSync,
	cpSync,
	mkdirSync,
	mkdtempSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { diagnosticsOf } from "./lint-sites";

const ROOT = resolve(import.meta.dir, "..");
const dirs: string[] = [];

afterEach(() => {
	for (const dir of dirs.splice(0))
		rmSync(dir, { recursive: true, force: true });
});

const MATCHER_SOURCE =
	'import { carrying } from "@maestro/ir/fixtures/matchers";\n\nexport { carrying };\n';

async function checkImports(paths: string[], source = MATCHER_SOURCE) {
	const dir = mkdtempSync(join(tmpdir(), "import-rules-"));
	dirs.push(dir);
	copyFileSync(join(ROOT, "biome.json"), join(dir, "biome.json"));
	copyFileSync(join(ROOT, ".gitignore"), join(dir, ".gitignore"));
	cpSync(join(ROOT, "lint"), join(dir, "lint"), {
		recursive: true,
		verbatimSymlinks: true,
	});
	symlinkSync(join(ROOT, "node_modules"), join(dir, "node_modules"));
	for (const rel of paths) {
		const full = join(dir, rel);
		mkdirSync(dirname(full), { recursive: true });
		writeFileSync(full, source);
	}
	const child = Bun.spawn(
		[
			"bunx",
			"biome",
			"check",
			"--formatter-enabled=false",
			"--error-on-warnings",
			"--reporter=json",
			...paths,
		],
		{ cwd: dir, stdout: "pipe", stderr: "pipe" },
	);
	const [stdout, exitCode] = await Promise.all([
		new Response(child.stdout).text(),
		child.exited,
	]);
	return { exitCode, diagnostics: diagnosticsOf(stdout) };
}

const TEST_FILES = [
	"packages/core/src/sample.test.ts",
	"packages/sdk/src/sample.test.ts",
	"packages/render-text/src/sample.test.ts",
	"packages/render-other/src/sample.test.ts",
	"packages/host-repo/src/sample.test.ts",
	"packages/host-repo-sdk/src/sample.test.ts",
];

const SOURCE_FILES = [
	"packages/core/src/sample.ts",
	"packages/sdk/src/sample.ts",
	"packages/render-text/src/sample.ts",
	"packages/render-other/src/sample.ts",
	"packages/host-repo/src/sample.ts",
	"packages/host-repo-sdk/src/sample.ts",
];

test("lint accepts @maestro/ir/fixtures/matchers in test files of core, sdk, render-*, host-repo and host-repo-sdk", async () => {
	const { exitCode, diagnostics } = await checkImports(TEST_FILES);
	expect(diagnostics).toEqual([]);
	expect(exitCode).toBe(0);
});

test("lint refuses @maestro/ir/fixtures/matchers in non-test files of core, sdk, render-*, host-repo and host-repo-sdk", async () => {
	const { exitCode, diagnostics } = await checkImports(SOURCE_FILES);
	expect(exitCode).not.toBe(0);
	expect(
		diagnostics
			.filter((d) => d.category === "lint/style/noRestrictedImports")
			.map((d) => d.path)
			.toSorted(),
	).toEqual(SOURCE_FILES.toSorted());
});

test("lint still refuses ir's other fixtures in test files of core, sdk, render-*, host-repo and host-repo-sdk", async () => {
	const { exitCode, diagnostics } = await checkImports(
		TEST_FILES,
		'import { greet } from "@maestro/ir/fixtures/greet";\n\nexport { greet };\n',
	);
	expect(exitCode).not.toBe(0);
	expect(
		diagnostics
			.filter((d) => d.category === "lint/style/noRestrictedImports")
			.map((d) => d.path)
			.toSorted(),
	).toEqual(TEST_FILES.toSorted());
});
