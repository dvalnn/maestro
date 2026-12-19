import { expect, test } from "bun:test";
import { join } from "node:path";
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
