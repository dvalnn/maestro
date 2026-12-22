import { expect, test } from "bun:test";
import {
	cpSync,
	mkdirSync,
	mkdtempSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";

const ROOT = resolve(import.meta.dir, "..");

async function withRepo(use: (repo: string) => Promise<void>) {
	const repo = mkdtempSync(join(tmpdir(), "pictures-"));
	try {
		mkdirSync(join(repo, "scripts"));
		symlinkSync(
			join(ROOT, "scripts/pictures.ts"),
			join(repo, "scripts/pictures.ts"),
		);
		symlinkSync(
			join(ROOT, "scripts/parallel.sh"),
			join(repo, "scripts/parallel.sh"),
		);
		const transcript = "packages/transcript";
		cpSync(join(ROOT, transcript), join(repo, transcript), {
			recursive: true,
			verbatimSymlinks: true,
		});
		await use(repo);
	} finally {
		rmSync(repo, { recursive: true, force: true });
	}
}

function command(repo: string, ...args: string[]) {
	const result = Bun.spawnSync(args, { cwd: repo });
	expect(result.exitCode, result.stderr.toString()).toBe(0);
}

function pictures(repo: string, ...args: string[]) {
	command(
		repo,
		"just",
		"--justfile",
		join(ROOT, "justfile"),
		"--working-directory",
		repo,
		"pictures",
		"out",
		...args,
	);
}

function screenSuite(repo: string, directory: string) {
	const dir = join(repo, directory);
	mkdirSync(dir, { recursive: true });
	const library = relative(dir, join(repo, "packages/transcript/src/index.ts"));
	writeFileSync(
		join(dir, "screen.test.ts"),
		`import { test } from "bun:test";
import { transcript } from "${library}";
import { shown } from "./shown";

test("holds the screen", async () => {
	await Bun.write(new URL("./ran-screen-suite", import.meta.url), "ran");
	await transcript(new URL("./screen.txt", import.meta.url), [
		{ name: "screen", columns: 8, shown },
	]);
});
`,
	);
	return dir;
}

function screen(dir: string, shown: string) {
	writeFileSync(
		join(dir, "shown.ts"),
		`export const shown = ${JSON.stringify(shown)};\n`,
	);
	writeFileSync(join(dir, "screen.txt"), `## screen\n───────┐\n${shown}\n`);
}

async function expectPicture(repo: string) {
	const svg = Bun.file(join(repo, "out/screen.svg"));
	const png = Bun.file(join(repo, "out/screen.png"));
	expect((await svg.exists()) || (await png.exists())).toBe(true);
}

test("just pictures draws a transcript without running a suite that only imports until", async () => {
	await withRepo(async (repo) => {
		const suites = screenSuite(repo, "packages/sample");
		screen(suites, "ready");
		writeFileSync(
			join(suites, "wait.test.ts"),
			`import { test } from "bun:test";
import { until } from "../transcript/src/index.ts";

test("waits for readiness", async () => {
	await until(() => true);
	await Bun.write(new URL("./ran-wait-suite", import.meta.url), "ran");
});
`,
		);
		pictures(repo);
		await expectPicture(repo);
		expect(await Bun.file(join(suites, "ran-wait-suite")).exists()).toBe(false);
	});
});

test("just pictures compares a script transcript with its base", async () => {
	await withRepo(async (repo) => {
		const scripts = screenSuite(repo, "scripts");
		screen(scripts, "waiting");
		writeFileSync(
			join(repo, "package.json"),
			'{"name":"pictures-fixture","private":true}\n',
		);
		command(repo, "git", "init", "-q");
		command(
			repo,
			"git",
			"add",
			"packages",
			"package.json",
			"scripts/screen.test.ts",
			"scripts/screen.txt",
			"scripts/shown.ts",
		);
		command(
			repo,
			"git",
			"-c",
			"user.name=maestro",
			"-c",
			"user.email=maestro@localhost",
			"-c",
			"commit.gpgsign=false",
			"commit",
			"-qm",
			"base",
		);
		screen(scripts, "ready");

		pictures(repo, "HEAD");
		const diff = Bun.file(join(repo, "out/screen.diff"));
		expect(await diff.exists()).toBe(true);
		const lines = (await diff.text()).split("\n");
		expect(lines).toContain("-waiting");
		expect(lines).toContain("+ready");
	});
});

test("just pictures runs transcript tests in .maestro but not in other hidden directories", async () => {
	await withRepo(async (repo) => {
		const maestro = screenSuite(repo, ".maestro");
		const hidden = screenSuite(repo, ".scratch");
		const nested = screenSuite(repo, "packages/.scratch");
		for (const dir of [maestro, hidden, nested]) screen(dir, "ready");

		pictures(repo);
		expect(await Bun.file(join(maestro, "ran-screen-suite")).exists()).toBe(
			true,
		);
		expect(await Bun.file(join(hidden, "ran-screen-suite")).exists()).toBe(
			false,
		);
		expect(await Bun.file(join(nested, "ran-screen-suite")).exists()).toBe(
			false,
		);
	});
});
