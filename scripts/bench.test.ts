import { expect, test } from "bun:test";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { until } from "@maestro/transcript";
import { classics, root, scratch, targetRepo } from "../.maestro/testing/stub";
import { rowOf, TICKETS } from "./bench";

const BENCH = join(root, "scripts/bench.ts");
const CLI = join(root, "packages/cli/src/maestro.ts");
const RISKY = 382;
const ARM = "main-abc1234";
const REPLAY_MS = 180_000;
// Stop polling 5 s before the test timeout, so a slow run fails on the wait, not the timeout.
const POLL_DEADLINE_MS = REPLAY_MS - 5_000;

const checks = ["lint", "types", "test", "fmt"].flatMap((name) => [
	"-c",
	`target.checks.${name}={run: "true", hint: ${name}}`,
]);

const bench = async (env: Record<string, string>, ...args: string[]) => {
	const run = Bun.spawn(["bun", BENCH, ...args], {
		env: { ...process.env, ...env },
		stdout: "pipe",
		stderr: "pipe",
	});
	const [out, err] = await Promise.all([
		new Response(run.stdout).text(),
		new Response(run.stderr).text(),
		run.exited,
	]);
	return { code: await run.exited, out, err };
};

// `table --json` prints nothing until the first row exists; that is an empty list, not a parse error.
const tableRows = async (
	env: Record<string, string>,
): Promise<{ ticket: number; status: string; converged: boolean | null }[]> => {
	const out = (await bench(env, "table", "--json")).out.trim();
	return out === "" ? [] : JSON.parse(out);
};

test(
	"start replays the six tickets detached on stubs, and table prints a row for each",
	async () => {
		// Taken as the body starts, the same instant Bun starts the REPLAY_MS timer.
		const deadline = Date.now() + POLL_DEADLINE_MS;
		const bin = mkdtempSync(join(scratch, "bin-"));
		writeFileSync(
			join(bin, "maestro"),
			`#!/bin/sh\nexec ${process.execPath} ${CLI} "$@"\n`,
		);
		chmodSync(join(bin, "maestro"), 0o755);
		const recorded = mkdtempSync(join(scratch, "recorded-"));
		for (const n of TICKETS) {
			writeFileSync(join(recorded, `${n}.md`), `# #${n} ticket\n`);
			writeFileSync(join(recorded, `${n}.base`), "main\n");
			writeFileSync(
				join(recorded, `${n}.presets`),
				`${n === RISKY ? "high" : "medium"}\nstub\n`,
			);
		}
		const env = {
			PATH: `${bin}:${process.env.PATH}`,
			XDG_DATA_HOME: mkdtempSync(join(scratch, "data-")),
			XDG_CONFIG_HOME: join(scratch, "config"),
		};
		const started = await bench(
			env,
			"start",
			ARM,
			recorded,
			"--",
			"-c",
			`packs=[${await classics}]`,
			"-c",
			`target.repo=${targetRepo()}`,
			"-c",
			'target.prepare="true"',
			"-c",
			'target.checks.all={run: "echo x > b.ts", hint: all}',
			...checks,
		);
		expect(started.code).toBe(0);
		const ids = started.out.trim().split("\n");
		expect(ids).toHaveLength(TICKETS.length);
		const first = await Bun.spawn(
			["maestro", "config", ids[0]?.split(" ")[1] ?? "", "--json"],
			{ env: { ...process.env, ...env }, stdout: "pipe" },
		);
		const origin = JSON.parse(await new Response(first.stdout).text());
		expect(origin.presets).toEqual(["medium", "stub"]);
		expect(origin.flags).toContain("target.base=main");
		expect(origin.params.request).toBe("# #1128 ticket");

		let rows: Awaited<ReturnType<typeof tableRows>> = [];
		await until(async () => {
			rows = await tableRows(env);
			return (
				rows.length === TICKETS.length &&
				rows.every((r) => r.converged !== null)
			);
		}, deadline - Date.now());
		expect(rows.map((r) => [r.ticket, r.status, r.converged])).toEqual(
			[...TICKETS].sort((a, b) => a - b).map((n) => [n, "ok", true]),
		);
		const cols = (line: string) => line.trim().split(/ {2,}/);
		const table = (await bench(env, "table")).out.split("\n");
		expect(cols(table[0] ?? "").slice(7, 11)).toEqual([
			"untestable",
			"test lines",
			"source lines",
			"tokens",
		]);
		expect(table[1]).toMatch(/^main-abc1234\s+#382\s+ok/);
		expect(cols(table[1] ?? "").slice(8, 10)).toEqual(["0", "1"]);
	},
	REPLAY_MS,
);

test("start without a recorded file exits 1 naming it, and a bad verb exits 2", async () => {
	const empty = mkdtempSync(join(scratch, "empty-"));
	const missing = await bench({}, "start", ARM, empty);
	expect([missing.code, missing.err]).toEqual([
		1,
		expect.stringContaining(join(empty, "1128.presets")),
	]);
	expect((await bench({}, "nope")).code).toBe(2);
	const dotted = await bench({}, "start", "a.b", empty);
	expect([dotted.code, dotted.err]).toEqual([
		1,
		expect.stringContaining("arm 'a.b' holds a dot"),
	]);
	expect((await bench({}, "start", ARM, empty, "999")).code).toBe(2);
});

const SPEND = {
	short: "c",
	elapsedMs: 0,
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	fixes: 0,
	encore: false,
};
const concertOf = (status: string) => ({
	id: "c",
	status,
	pack: "",
	composition: "slice",
});

test.each([
	[1, true],
	[0, false],
	[undefined, true],
])(
	"a settled ok run with nothing upheld whose last review's delivered is %p converged: %p",
	(delivered, converged) => {
		const report = { obstacles: [], lessons: [], sightings: [], delivered };
		expect(
			rowOf(concertOf("ok"), ["", ARM, "246"], SPEND, report).converged,
		).toBe(converged);
	},
);

test("a run's tokens weigh each kind by its relative price", () => {
	const spend = {
		...SPEND,
		input: 10,
		output: 2,
		cacheRead: 100,
		cacheWrite: 4,
	};
	expect(rowOf(concertOf("ok"), ["", ARM, "246"], spend).tokens).toBe(35);
});

test.each([
	[
		"a settled run whose changeset adds",
		"ok",
		{ "a.test.ts": 2, "a.ts": 3, "a.md": 4 },
		2,
		3,
	],
	[
		"a settled run whose changeset adds Python, a transcript and a generated file",
		"ok",
		{
			"a.py": 5,
			"x/transcripts/t.json": 7,
			"src/x.generated.ts": 9,
			"src/x.generated.test.ts": 4,
			"a_test.go": 1,
		},
		1,
		5,
	],
	["a settled run with no changeset on disk", "ok", undefined, null, null],
])(
	"%s shows its test and source lines",
	(_, status, added, testLines, sourceLines) => {
		const report =
			status === "running"
				? undefined
				: { obstacles: [], lessons: [], sightings: [], added };
		const row = rowOf(concertOf(status), ["", ARM, "246"], SPEND, report);
		expect([row.testLines, row.sourceLines]).toEqual([testLines, sourceLines]);
	},
);
