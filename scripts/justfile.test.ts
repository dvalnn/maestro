import { afterEach, expect, test } from "bun:test";
import {
	chmodSync,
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
import { transcript } from "@maestro/transcript";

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

function runJustTest(...args: string[]) {
	return runJustTestWith({}, ...args);
}

function runJustTestWith(
	{
		env = {},
		nproc,
		justfile = join(ROOT, "justfile"),
	}: { env?: Record<string, string>; nproc?: number; justfile?: string },
	...args: string[]
) {
	const dir = mkdtempSync(join(tmpdir(), "justfile-test-"));
	dirs.push(dir);
	const bin = join(dir, "bin");
	mkdirSync(bin);
	writeFileSync(join(bin, "bun"), STUB_BUN, { mode: 0o755 });
	if (nproc !== undefined)
		writeFileSync(join(bin, "nproc"), `#!/bin/sh\necho ${nproc}\n`, {
			mode: 0o755,
		});
	const log = join(dir, "bun.args");
	const ran = Bun.spawnSync(
		[
			"just",
			"--justfile",
			justfile,
			"--working-directory",
			ROOT,
			"test",
			...args,
		],
		{
			cwd: ROOT,
			env: {
				...process.env,
				PATH: `${bin}:${process.env.PATH ?? ""}`,
				TEST_WORKERS: "",
				MAESTRO_CORES: "",
				BUN_ARGS_FILE: log,
				...env,
			},
		},
	);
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

test("just test refuses a flag it does not take, exiting 2 with the error on stderr", () => {
	const ran = runJustTest("--bail");
	expect(ran.exitCode).toBe(2);
	expect(ran.stderr).not.toBe("");
	expect(ran.bunArgs).toEqual([]);
});

test("just test refuses a -t or --test-name-pattern given without a pattern, exiting 2 with the error on stderr", () => {
	for (const flag of ["-t", "--test-name-pattern"]) {
		const ran = runJustTest("scripts/install.test.ts", flag);
		expect(ran.exitCode).toBe(2);
		expect(ran.stderr).not.toBe("");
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

const parallelFlag = (args: string[]) =>
	args.find((arg) => arg.startsWith("--parallel"));

// `load` stands in for /proc/loadavg, a missing file when undefined; `runnable` is its fourth field.
function runWithLoad(
	nproc: number,
	load?: string,
	runnable = 1,
	env: Record<string, string> = {},
) {
	const dir = mkdtempSync(join(tmpdir(), "justfile-load-"));
	dirs.push(dir);
	const file = join(dir, "loadavg");
	if (load !== undefined)
		writeFileSync(file, `${load} 0.50 0.40 ${runnable}/100 42\n`);
	const justfile = join(dir, "justfile");
	writeFileSync(
		justfile,
		readFileSync(join(ROOT, "justfile"), "utf8").replaceAll(
			"/proc/loadavg",
			file,
		),
	);
	return runJustTestWith({ env, nproc, justfile });
}

test("just test runs bun on TEST_WORKERS workers when it is set", () => {
	const env = { TEST_WORKERS: "3", MAESTRO_CORES: "2" };
	const ran = runJustTestWith({ env, nproc: 64 });
	expect(parallelFlag(ran.bunArgs)).toBe("--parallel=3");
});

test("just test sizes the workers to nproc minus the whole one-minute load, at least 2", () => {
	expect(parallelFlag(runWithLoad(16, "5.90").bunArgs)).toBe("--parallel=11");
	expect(parallelFlag(runWithLoad(16, "193.20").bunArgs)).toBe("--parallel=2");
});

test("just test sizes the workers to nproc minus the runnable count when it exceeds the load", () => {
	expect(parallelFlag(runWithLoad(16, "5.90", 12).bunArgs)).toBe(
		"--parallel=4",
	);
});

test("just test runs a bare --parallel without a load file", () => {
	expect(parallelFlag(runWithLoad(16).bunArgs)).toBe("--parallel");
});

test.each([
	["the share below the free cores", "5", "4.00", "--parallel=5"],
	["the free cores below the share", "5", "13.00", "--parallel=3"],
	["a share of 1, under the least of 2", "1", "14.00", "--parallel=1"],
	["the share without a load file", "5", undefined, "--parallel=5"],
])("just test sizes the workers to %s", (_, share, load, flag) => {
	const ran = runWithLoad(16, load, 1, { MAESTRO_CORES: share });
	expect(parallelFlag(ran.bunArgs)).toBe(flag);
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

function commitAll(repo: string, message: string) {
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
		message,
	);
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
	commitAll(repo, "base");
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
	commitAll(repo, "head");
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
	commitAll(repo, "base");
	writeTreeFiles(repo, { "lint/rule-a.grit": RULE_A });
	const ran = runLintSites(repo, "lint/rule-a.grit", "HEAD");
	const lines = ran.stdout.trim().split("\n");
	expect(ran.exitCode).toBe(0);
	expect(hasTotalAfter(lines, ["packages/old.ts:2"], 1)).toBe(true);
}, 30_000);

const scoped = (includes: string) => ({
	path: "./lint/rule-a.grit",
	includes: [includes],
});

const lintConfig = (plugins: unknown[]) =>
	JSON.stringify({
		vcs: { enabled: true, clientKind: "git", useIgnoreFile: true },
		files: { includes: ["**"] },
		plugins,
	});

function runScopedBase(base: unknown[], tree: unknown[] | undefined) {
	const repo = makeLintRepo({
		"biome.json": lintConfig(base),
		"lint/rule-a.grit": RULE_A,
		"packages/a.ts": "targetA(1);\n",
		"packages/a.test.ts": "targetA(2);\n",
		".maestro/keep.ts": "export {};\n",
	});
	runGit(repo, "init", "-q");
	commitAll(repo, "base");
	if (tree) writeTreeFiles(repo, { "biome.json": lintConfig(tree) });
	else rmSync(join(repo, "biome.json"));
	return runLintSites(repo, "lint/rule-a.grit", "HEAD");
}

test("just lint-sites counts the base's sites in the scope of the tree's entry, else of the base's", async () => {
	const tests = scoped("**/*.test.ts");
	const cases = [
		{ when: "the base predates the rule", base: [], tree: [tests] },
		{
			when: "the base lists another scope",
			base: [scoped("**")],
			tree: [tests],
		},
		{
			when: "the tree does not list the rule",
			base: [{ ...tests, path: "lint/rule-a.grit" }],
			tree: [],
		},
		{ when: "the tree has no biome.json", base: [tests], tree: undefined },
	];
	const runs = cases.map(({ when, base, tree }) => ({
		when,
		...runScopedBase(base, tree),
	}));
	expect(runs.filter((ran) => ran.exitCode !== 0)).toEqual([]);
	await transcript(
		new URL("./transcripts/lint-sites.txt", import.meta.url),
		runs.map((ran) => ({
			name: `just lint-sites lint/rule-a.grit HEAD, ${ran.when}`,
			columns: 80,
			shown: ran.stdout.trimEnd(),
		})),
	);
}, 60_000);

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

// Built by repetition, so that no line of this file is one the marker check flags.
const marker = (char: string, rest = "") => `${char.repeat(7)}${rest}`;

test("just markers fails on each conflict marker git or jj leaves, naming its path, line and text", () => {
	const lines = [
		marker("<", " HEAD"),
		marker(">", " 1a2b3c4 (subject)"),
		marker("<", " conflict 1 of 1"),
		marker("%", " diff from: abc"),
		marker("+", " contents of side #2"),
		marker(">", " conflict 1 of 1 ends"),
		marker(">"),
		`${"> ".repeat(6)}> conflict 1 of 1 ends`,
	];
	const repo = makeLintRepo({ "notes.md": `${lines.join("\n")}\n` });
	const ran = Bun.spawnSync(["just", "markers"], { cwd: repo });
	const stderr = ran.stderr.toString();
	expect(ran.exitCode).not.toBe(0);
	expect(
		lines.filter(
			(line, i) => !stderr.includes(`./notes.md:${i + 1}:${line}\n`),
		),
	).toEqual([]);
});

test("just markers passes a tree that names a marker only inside a line or underlines a heading", () => {
	const repo = makeLintRepo({
		"notes.md": `Title\n${marker("=")}\n\nThe ${marker("<", " ")}line opens it.\n`,
	});
	const ran = Bun.spawnSync(["just", "markers"], { cwd: repo });
	expect(ran.exitCode).toBe(0);
});

test("just check fails on a conflict marker before it rewrites any file", () => {
	const text = `- item\n${marker("<", " conflict 1 of 1")}\n`;
	const repo = makeLintRepo({ "notes.md": text });
	const ran = Bun.spawnSync(["just", "check"], { cwd: repo });
	expect(ran.exitCode).not.toBe(0);
	expect(readFileSync(join(repo, "notes.md"), "utf8")).toBe(text);
}, 30_000);

test("just markers fails when it cannot read a file, naming it", () => {
	const repo = makeLintRepo({ "hidden.txt": `${marker("<", " HEAD")}\n` });
	chmodSync(join(repo, "hidden.txt"), 0o000);
	const ran = Bun.spawnSync(["just", "markers"], { cwd: repo });
	expect(ran.exitCode).not.toBe(0);
	expect(ran.stderr.toString()).toContain("./hidden.txt");
});
