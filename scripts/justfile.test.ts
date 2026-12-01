import { afterEach, expect, test } from "bun:test";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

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
