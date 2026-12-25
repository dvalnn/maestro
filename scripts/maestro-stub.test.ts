import { expect, test } from "bun:test";
import {
	existsSync,
	mkdtempSync,
	readdirSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { transcript } from "@maestro/transcript";

const runIn = (
	cwd: string | undefined,
	args: string[],
	env?: Record<string, string>,
) => {
	const ran = Bun.spawnSync(
		["bash", join(import.meta.dir, "maestro-stub.sh"), ...args],
		{ cwd, env: { ...process.env, ...env }, stdout: "pipe", stderr: "pipe" },
	);
	return {
		code: ran.exitCode,
		out: ran.stdout.toString(),
		err: ran.stderr.toString(),
	};
};
const run = (...args: string[]) => runIn(undefined, args);

const temp = () => mkdtempSync(join(tmpdir(), "maestro-stub-test-"));

test("maestro-stub --in keeps a relative directory and performs its stub concert once", async () => {
	const caller = temp();
	const first = runIn(caller, ["--in", "kept", "ls", "--json"]);
	expect(first.code, first.err).toBe(0);
	const second = runIn(caller, ["--in", "kept", "ls", "--json"]);
	expect(second.code, second.err).toBe(0);
	expect(JSON.parse(second.out)).toEqual([
		expect.objectContaining({ composition: "hello", status: "ok" }),
	]);
	expect(second.out).toBe(first.out);
	expect(existsSync(join(caller, "kept/data/maestro/record.db"))).toBe(true);
	const later = runIn(caller, [
		"--in",
		"kept",
		"ls",
		"--status",
		"failed",
		"--json",
	]);
	await transcript(
		new URL("./transcripts/maestro-stub-in.txt", import.meta.url),
		[
			{
				name: "just maestro-stub --in kept ls --status failed --json, a later call",
				columns: 120,
				shown: `${later.err}${later.out}`.trimEnd(),
			},
		],
	);
	rmSync(caller, { recursive: true });
}, 30_000);

test("maestro-stub --in performs the stub concert again after it failed", () => {
	const dir = temp();
	const blocker = join(dir, "data/maestro");
	Bun.spawnSync(["mkdir", join(dir, "data")]);
	writeFileSync(blocker, "");
	expect(run("--in", dir, "ls", "--json").code).not.toBe(0);
	rmSync(blocker);
	const ran = run("--in", dir, "ls", "--json");
	expect(ran.code, ran.err).toBe(0);
	expect(JSON.parse(ran.out)).toEqual([
		expect.objectContaining({ composition: "hello", status: "ok" }),
	]);
	rmSync(dir, { recursive: true });
}, 30_000);

test("maestro-stub without --in leaves no temporary folder", () => {
	const tmp = temp();
	const ran = runIn(undefined, ["ls"], { TMPDIR: tmp });
	expect(ran.code, ran.err).toBe(0);
	expect(readdirSync(tmp).filter((name) => name.startsWith("tmp."))).toEqual(
		[],
	);
	rmSync(tmp, { recursive: true });
});

test("maestro-stub refuses a word that is no maestro command after --in <dir>", () => {
	const caller = temp();
	const ran = runIn(caller, ["--in", "kept", "publish"]);
	expect(ran.code).toBe(2);
	expect(existsSync(join(caller, "kept"))).toBe(false);
	rmSync(caller, { recursive: true });
});

test("maestro-stub refuses a word that is no maestro command and names the test route", async () => {
	const ran = run("publish");
	expect(ran.code).toBe(2);
	expect(ran.out).toBe("");
	const bare = run("--in");
	expect(bare.code).toBe(2);
	await transcript(new URL("./transcripts/maestro-stub.txt", import.meta.url), [
		{
			name: "just maestro-stub publish",
			columns: 120,
			shown: ran.err.trimEnd(),
		},
		{
			name: "just maestro-stub --in",
			columns: 120,
			shown: bare.err.trimEnd(),
		},
	]);
});

test.each([
	["a command", ["help"]],
	["a flag", ["--help"]],
])(
	"maestro-stub performs the stub concert and passes %s on to maestro",
	(_, args) => {
		const ran = run(...args);
		expect(ran.code).toBe(0);
		expect(ran.err).toContain("concert ");
		expect(ran.out).toContain("Usage: maestro");
	},
);

test.each([
	["a flag no command takes", ["--bogus"], 2],
	["no arguments", [], 2],
])(
	"maestro-stub performs the stub concert and passes %s on to maestro",
	(_, args, code) => {
		const ran = run(...args);
		expect(ran.code).toBe(code);
		expect(ran.err).toContain("concert ");
	},
);

test("concurrent just maestro-stub runs each perform their own stub concert", async () => {
	const cwd = resolve(import.meta.dir, "..");
	const runs = Array.from({ length: 3 }, () =>
		Bun.spawn(["just", "maestro-stub", "ls", "--json"], {
			cwd,
			stdout: "pipe",
			stderr: "pipe",
		}),
	);
	const results = await Promise.all(
		runs.map((run) =>
			Promise.all([
				run.exited,
				new Response(run.stdout).text(),
				new Response(run.stderr).text(),
			]),
		),
	);
	const ids = results.map(([code, out, err]) => {
		expect(code, err).toBe(0);
		const rows: unknown = JSON.parse(out);
		expect(rows).toEqual([
			expect.objectContaining({
				composition: "hello",
				status: "ok",
				id: expect.any(String),
			}),
		]);
		const row: unknown = Array.isArray(rows) ? rows[0] : undefined;
		return row && typeof row === "object" && "id" in row ? row.id : undefined;
	});
	expect(new Set(ids).size).toBe(3);
}, 30_000);
