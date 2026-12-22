import { expect, test } from "bun:test";
import { join, resolve } from "node:path";
import { transcript } from "@maestro/transcript";

const run = (...args: string[]) => {
	const ran = Bun.spawnSync(
		["bash", join(import.meta.dir, "maestro-stub.sh"), ...args],
		{ stdout: "pipe", stderr: "pipe" },
	);
	return {
		code: ran.exitCode,
		out: ran.stdout.toString(),
		err: ran.stderr.toString(),
	};
};

test("maestro-stub refuses a word that is no maestro command and names the test route", async () => {
	const ran = run("publish");
	expect(ran.code).toBe(2);
	expect(ran.out).toBe("");
	await transcript(new URL("./transcripts/maestro-stub.txt", import.meta.url), [
		{
			name: "just maestro-stub publish",
			columns: 120,
			shown: ran.err.trimEnd(),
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
