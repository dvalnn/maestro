import { afterEach, expect, test } from "bun:test";
import {
	copyFileSync,
	cpSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

const ROOT = resolve(import.meta.dir, "..");
const dirs: string[] = [];

afterEach(() => {
	for (const dir of dirs.splice(0))
		rmSync(dir, { recursive: true, force: true });
});

const STUB_BUN = `#!/bin/sh
for arg in "$@"; do
  printf '%s\\0' "$arg" >>"$BUN_ARGS_FILE"
done
`;

/** Runs `just test ...args` against the repository's `justfile` with a stub `bun` recording its arguments. */
function runJustTest(...args: string[]) {
	const dir = mkdtempSync(join(tmpdir(), "justfile-test-"));
	dirs.push(dir);
	const bin = join(dir, "bin");
	mkdirSync(bin);
	writeFileSync(join(bin, "bun"), STUB_BUN, { mode: 0o755 });
	const log = join(dir, "bun.args");
	const ran = Bun.spawnSync(["just", "test", ...args], {
		cwd: ROOT,
		env: {
			...process.env,
			PATH: `${bin}:${process.env.PATH ?? ""}`,
			BUN_ARGS_FILE: log,
		},
	});
	const raw = existsSync(log) ? readFileSync(log, "utf8") : "";
	const bunArgs = raw.endsWith("\0") ? raw.slice(0, -1).split("\0") : [];
	return {
		exitCode: ran.exitCode,
		stdout: ran.stdout.toString(),
		stderr: ran.stderr.toString(),
		bunArgs,
	};
}

const hasAdjacentPair = (args: string[], flag: string, value: string) =>
	args.some((arg, i) => arg === flag && args[i + 1] === value);

function expectPatternRun(
	input: string[],
	flag: string,
	pattern: string,
	targets: string[],
	omitted: string[] = [],
) {
	const ran = runJustTest(...input);
	expect(ran.exitCode).toBe(0);
	expect(ran.bunArgs[0]).toBe("test");
	expect(hasAdjacentPair(ran.bunArgs, flag, pattern)).toBe(true);
	expect(ran.bunArgs).not.toContain(`./${pattern}`);
	expect(ran.bunArgs).toEqual(expect.arrayContaining(targets));
	expect(omitted.filter((target) => ran.bunArgs.includes(target))).toEqual([]);
}

test("just test passes -t and --test-name-pattern with an unprefixed pattern to bun, keeping ./ on paths and the default targets when no path is given", () => {
	expectPatternRun(["-t", "mypattern"], "-t", "mypattern", [
		"./",
		"./.maestro",
	]);
	expectPatternRun(
		["--test-name-pattern", "mypattern"],
		"--test-name-pattern",
		"mypattern",
		["./", "./.maestro"],
	);
	expectPatternRun(
		["scripts/install.test.ts", "-t", "mypattern"],
		"-t",
		"mypattern",
		["./scripts/install.test.ts"],
		["./", "./.maestro"],
	);
	expectPatternRun(
		["--test-name-pattern", "mypattern", "scripts/install.test.ts"],
		"--test-name-pattern",
		"mypattern",
		["./scripts/install.test.ts"],
		["./", "./.maestro"],
	);
});

test("just test exits 2 with the ./<file> bun test refusal when given any other flag", () => {
	const ran = runJustTest("--bail");
	expect(ran.exitCode).toBe(2);
	expect(ran.stderr).toContain(
		"just test takes test file paths and -t <pattern>; for other flags, run bun test ./<file> <flag>",
	);
	expect(ran.bunArgs).toEqual([]);
});

test("just test refuses a -t or --test-name-pattern given without a pattern", () => {
	for (const flag of ["-t", "--test-name-pattern"]) {
		const ran = runJustTest("scripts/install.test.ts", flag);
		expect(ran.exitCode).toBe(2);
		expect(ran.stderr).toContain(
			"just test takes test file paths and -t <pattern>; for other flags, run bun test ./<file> <flag>",
		);
		expect(ran.bunArgs).toEqual([]);
	}
});

test("just test runs the default targets without a pattern flag when given no arguments", () => {
	const ran = runJustTest();
	expect(ran.exitCode).toBe(0);
	expect(ran.bunArgs).toEqual(expect.arrayContaining(["./", "./.maestro"]));
	expect(ran.bunArgs).not.toContain("-t");
	expect(ran.bunArgs).not.toContain("--test-name-pattern");
});

const RULE_A = `language js

\`targetA($x)\` where {
\tregister_diagnostic(span=$x, message="Avoid targetA")
}
`;

const RULE_B = `language js

\`targetB($x)\` where {
\tregister_diagnostic(span=$x, message="Avoid targetB")
}
`;

const LEGACY_RULE_A = `language js

\`legacyOnly($x)\` where {
\tregister_diagnostic(span=$x, message="Avoid legacyOnly")
}
`;

function writeTreeFiles(root: string, files: Record<string, string>) {
	for (const [path, content] of Object.entries(files)) {
		const full = join(root, path);
		mkdirSync(dirname(full), { recursive: true });
		writeFileSync(full, content);
	}
}

function runGit(cwd: string, ...args: string[]) {
	const ran = Bun.spawnSync(["git", ...args], { cwd });
	if (ran.exitCode !== 0) {
		throw new Error(ran.stderr.toString() || ran.stdout.toString());
	}
}

function attachTooling(repo: string) {
	copyFileSync(join(ROOT, "justfile"), join(repo, "justfile"));
	cpSync(join(ROOT, "scripts"), join(repo, "scripts"), {
		recursive: true,
		verbatimSymlinks: true,
	});
	symlinkSync(join(ROOT, "node_modules"), join(repo, "node_modules"));
}

function makeLintRepo(files: Record<string, string>) {
	const repo = mkdtempSync(join(tmpdir(), "justfile-lint-sites-"));
	dirs.push(repo);
	writeTreeFiles(repo, { ".gitignore": "node_modules\n", ...files });
	attachTooling(repo);
	return repo;
}

function runLintSites(repo: string, ...args: string[]) {
	const ran = Bun.spawnSync(["just", "lint-sites", ...args], { cwd: repo });
	return {
		exitCode: ran.exitCode,
		stdout: ran.stdout.toString(),
		stderr: ran.stderr.toString(),
	};
}

const escapeRegExp = (text: string) =>
	text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function lineIndexOf(lines: string[], site: string) {
	const pattern = new RegExp(`(?:^|\\s)${escapeRegExp(site)}(?:\\s|$)`);
	return lines.findIndex((line) => pattern.test(line));
}

function hasTotalAfter(lines: string[], sites: string[], total: number) {
	const indices = sites.map((site) => lineIndexOf(lines, site));
	if (indices.includes(-1)) return false;
	const last = Math.max(...indices);
	const totalPattern = new RegExp(`\\b${total}\\b`);
	return lines.slice(last + 1).some((line) => totalPattern.test(line));
}

test("just lint-sites prints <path>:<line> for each plugin diagnostic of the given rule and then a total", () => {
	const repo = makeLintRepo({
		"biome.json": JSON.stringify({
			vcs: { enabled: true, clientKind: "git", useIgnoreFile: true },
			files: { includes: ["**"] },
			linter: { enabled: true, rules: { preset: "recommended" } },
			plugins: ["./lint/rule-a.grit", "./lint/rule-b.grit"],
		}),
		"lint/rule-a.grit": RULE_A,
		"lint/rule-b.grit": RULE_B,
		"packages/a.ts": [
			"export const keep = 1;",
			"export const second = 2;",
			"export const third = 3;",
			"export const fourth = 4;",
			"targetA(keep);",
			"targetB(second);",
			"",
		].join("\n"),
		".maestro/b.ts": [
			"export const x = 1;",
			"export const y = 2;",
			"export const z = 3;",
			"export const w = 4;",
			"export const v = 5;",
			"export const u = 6;",
			"targetA(x);",
			"debugger;",
			"",
		].join("\n"),
	});
	const ran = runLintSites(repo, "lint/rule-a.grit");
	const lines = ran.stdout.trim().split("\n");
	const sites = ["packages/a.ts:5", ".maestro/b.ts:7"];
	expect(ran.exitCode).toBe(0);
	expect(sites.filter((site) => lineIndexOf(lines, site) === -1)).toEqual([]);
	expect(ran.stdout).not.toContain("packages/a.ts:6");
	expect(ran.stdout).not.toContain(".maestro/b.ts:8");
	expect(hasTotalAfter(lines, sites, 2)).toBe(true);
}, 30_000);

test("just lint-sites counts every site when the tree has more than 20 sites", () => {
	const body = [1, 2, 3, 4, 5].map((n) => `targetA(${n});`).join("\n");
	const files: Record<string, string> = {
		"biome.json": JSON.stringify({
			vcs: { enabled: true, clientKind: "git", useIgnoreFile: true },
			files: { includes: ["**"] },
			plugins: ["./lint/rule-a.grit"],
		}),
		"lint/rule-a.grit": RULE_A,
		".maestro/keep.ts": "export {};\n",
	};
	const expectedSites: string[] = [];
	for (let i = 1; i <= 5; i++) {
		const file = `packages/f${i}.ts`;
		files[file] = `${body}\n`;
		for (let line = 1; line <= 5; line++) {
			expectedSites.push(`${file}:${line}`);
		}
	}
	const repo = makeLintRepo(files);
	const ran = runLintSites(repo, "lint/rule-a.grit");
	const lines = ran.stdout.trim().split("\n");
	expect(ran.exitCode).toBe(0);
	expect(
		expectedSites.filter((site) => lineIndexOf(lines, site) === -1),
	).toEqual([]);
	expect(hasTotalAfter(lines, expectedSites, 25)).toBe(true);
}, 30_000);

test("just lint-sites also counts the sites on the given base with the given .grit file copied in and node_modules linked", () => {
	const repo = mkdtempSync(join(tmpdir(), "justfile-lint-sites-base-"));
	dirs.push(repo);
	writeTreeFiles(repo, {
		".gitignore": "node_modules\n",
		"biome.json": JSON.stringify({
			vcs: { enabled: true, clientKind: "git", useIgnoreFile: true },
			files: { includes: ["**"] },
			plugins: ["./lint/rule-a.grit"],
		}),
		"lint/rule-a.grit": LEGACY_RULE_A,
		"packages/base-only.ts": [
			"export const a = 1;",
			"export const b = 2;",
			"export const c = 3;",
			"targetA(a);",
			"targetA(b);",
			"",
		].join("\n"),
		".maestro/keep.ts": "export {};\n",
	});
	runGit(repo, "init", "-q");
	runGit(repo, "add", "-A");
	runGit(
		repo,
		"-c",
		"user.name=test",
		"-c",
		"user.email=test@test",
		"-c",
		"commit.gpgsign=false",
		"commit",
		"-q",
		"-m",
		"base",
	);
	rmSync(join(repo, "packages/base-only.ts"));
	writeTreeFiles(repo, {
		"lint/rule-a.grit": RULE_A,
		"packages/head-only.ts": [
			"export const d = 1;",
			"export const e = 2;",
			"export const f = 3;",
			"export const g = 4;",
			"export const h = 5;",
			"targetA(d);",
			"targetA(e);",
			"targetA(f);",
			"",
		].join("\n"),
	});
	attachTooling(repo);
	runGit(repo, "add", "-A");
	runGit(
		repo,
		"-c",
		"user.name=test",
		"-c",
		"user.email=test@test",
		"-c",
		"commit.gpgsign=false",
		"commit",
		"-q",
		"-m",
		"head",
	);
	const ran = runLintSites(repo, "lint/rule-a.grit", "HEAD~1");
	const lines = ran.stdout.trim().split("\n");
	const treeSites = [
		"packages/head-only.ts:6",
		"packages/head-only.ts:7",
		"packages/head-only.ts:8",
	];
	const baseSites = ["packages/base-only.ts:4", "packages/base-only.ts:5"];
	expect(ran.exitCode).toBe(0);
	expect(treeSites.filter((site) => lineIndexOf(lines, site) === -1)).toEqual(
		[],
	);
	expect(hasTotalAfter(lines, treeSites, 3)).toBe(true);
	expect(baseSites.filter((site) => lineIndexOf(lines, site) === -1)).toEqual(
		[],
	);
	expect(hasTotalAfter(lines, baseSites, 2)).toBe(true);
}, 30_000);

test("just lint-sites counts the sites on a base whose biome.json does not list the given .grit file", () => {
	const repo = makeLintRepo({
		"biome.json": JSON.stringify({
			vcs: { enabled: true, clientKind: "git", useIgnoreFile: true },
			files: { includes: ["**"] },
		}),
		"packages/old.ts": "export const a = 1;\ntargetA(a);\n",
		".maestro/keep.ts": "export {};\n",
	});
	runGit(repo, "init", "-q");
	runGit(repo, "add", "-A");
	runGit(
		repo,
		"-c",
		"user.name=test",
		"-c",
		"user.email=test@test",
		"-c",
		"commit.gpgsign=false",
		"commit",
		"-q",
		"-m",
		"base",
	);
	writeTreeFiles(repo, { "lint/rule-a.grit": RULE_A });
	const ran = runLintSites(repo, "lint/rule-a.grit", "HEAD");
	const lines = ran.stdout.trim().split("\n");
	expect(ran.exitCode).toBe(0);
	expect(hasTotalAfter(lines, ["packages/old.ts:2"], 1)).toBe(true);
}, 30_000);

test("just lint-sites names a missing base revision and exits non-zero", () => {
	const repo = makeLintRepo({
		"biome.json": JSON.stringify({ plugins: ["./lint/rule-a.grit"] }),
		"lint/rule-a.grit": RULE_A,
		"packages/a.ts": "export {};\n",
		".maestro/keep.ts": "export {};\n",
	});
	runGit(repo, "init", "-q");
	const ran = runLintSites(repo, "lint/rule-a.grit", "no-such-rev");
	expect(ran.exitCode).not.toBe(0);
	expect(ran.stderr).toContain("no-such-rev");
}, 30_000);

test("just lint-sites reports Biome's failure and exits non-zero when the .grit file does not compile", () => {
	const repo = makeLintRepo({
		"biome.json": JSON.stringify({ plugins: ["./lint/bad.grit"] }),
		"lint/bad.grit": "this is not valid grit {{{{\n",
		"packages/a.ts": "export {};\n",
		".maestro/keep.ts": "export {};\n",
	});
	const ran = runLintSites(repo, "lint/bad.grit");
	expect(ran.exitCode).not.toBe(0);
	expect(ran.stderr).toContain("Failed to compile the Grit plugin");
}, 30_000);

const FMT_CONFIG_FILES = [
	".prettierignore",
	".gitignore",
	"biome.json",
	"justfile",
	"package.json",
];

/** Creates an isolated workspace carrying the repository's formatting config and seed files. */
function fmtWorkspace(files: Record<string, string>) {
	const dir = mkdtempSync(join(tmpdir(), "justfile-fmt-"));
	dirs.push(dir);
	for (const file of FMT_CONFIG_FILES) {
		copyFileSync(join(ROOT, file), join(dir, file));
	}
	cpSync(join(ROOT, "lint"), join(dir, "lint"), {
		recursive: true,
		verbatimSymlinks: true,
	});
	symlinkSync(join(ROOT, "node_modules"), join(dir, "node_modules"));
	writeTreeFiles(dir, files);
	return dir;
}

const readFiles = (dir: string, paths: string[]) =>
	Object.fromEntries(
		paths.map((rel) => [rel, readFileSync(join(dir, rel), "utf8")]),
	);

test("prettier --write exits 0 and leaves code, JSON and YAML files unchanged", () => {
	const files = {
		"src/sample.ts": "const  x=1\n",
		"src/sample.js": "let  y=2\n",
		"data.json": '{"a":  1}\n',
		"config.yaml": "a:   1\n",
		"nested/other.yml": "b:   2\n",
	};
	const dir = fmtWorkspace(files);
	const paths = Object.keys(files);
	const ran = Bun.spawnSync(["bunx", "prettier", "--write", ...paths], {
		cwd: dir,
	});
	expect(ran.exitCode).toBe(0);
	expect(readFiles(dir, paths)).toEqual(files);
});

test("just fmt formats root and nested Markdown files not listed in .prettierignore", () => {
	const dir = fmtWorkspace({
		"README.md": "#   Root heading\n",
		"docs/guide/intro.md": "#   Nested   heading\n\nFirst   sentence.\n",
	});
	const ran = Bun.spawnSync(["just", "fmt"], { cwd: dir });
	expect(ran.exitCode).toBe(0);
	expect(readFiles(dir, ["README.md", "docs/guide/intro.md"])).toEqual({
		"README.md": "# Root heading\n",
		"docs/guide/intro.md": "# Nested heading\n\nFirst sentence.\n",
	});
});

test("just fmt keeps skipping the Markdown paths listed in .prettierignore", () => {
	const ignored = {
		".scratch/ticket/spec.md": "#   Scratch   spec\n",
		"packs/classics/skills/good-tests/tests.md": "#   Good   tests\n",
		"packs/classics/skills/good-tests/mocking.md": "#   Mocking   guide\n",
		".proof/report.md": "#   Proof   report\n",
	};
	const dir = fmtWorkspace(ignored);
	const ran = Bun.spawnSync(["just", "fmt"], { cwd: dir });
	expect(ran.exitCode).toBe(0);
	expect(readFiles(dir, Object.keys(ignored))).toEqual(ignored);
});
