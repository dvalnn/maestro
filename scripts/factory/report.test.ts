import { expect, test } from "bun:test";
import { transcript } from "@maestro/transcript";
import type { Concert, SeatRun, Slice, SliceRead } from "./maestro";
import { report } from "./report";
import { fakeForge, fakeMaestro, type Stored } from "./test-support";

const LENS = "tiered_review/lens[lens]/lens";

const issue = (number: number, labels: string[] = []): Stored => ({
	number,
	title: `ticket ${number}`,
	url: `https://forge.example/issues/${number}`,
	body: "",
	labels,
	open: false,
	comments: [],
});

const slot = (id: string, tour: string, rest: Partial<Concert> = {}) => ({
	id,
	status: "ok",
	pack: "slice",
	composition: "slice",
	tour,
	...rest,
});

const seat = (role: SeatRun["role"], rest: Partial<SeatRun> = {}): SeatRun => ({
	name: role === "lens" ? LENS : role,
	role,
	profile: `classics/${role === "work" ? "builder" : role}`,
	model: "m",
	thinking: "high",
	tokens: 1_000,
	...rest,
});

const passed = { delivered: 1, upheld: 0, ruled: [] };

const built = (rest: Partial<Slice> = {}): Slice => ({
	risk: "low",
	seats: [seat("work")],
	reviews: [passed],
	fixes: 0,
	unclaimedTokens: 0,
	...rest,
});

async function run(
	slices: [Concert, SliceRead][],
	issues: Stored[] = [],
	argv = ["--json"],
	terminal = { columns: 0, color: false },
) {
	const out: string[] = [];
	const err: string[] = [];
	const { maestro } = fakeMaestro(
		slices.map(([c]) => c),
		{},
		{},
		[],
		Object.fromEntries(slices.map(([c, s]) => [c.id, s])),
	);
	const code = await report(argv, {
		maestro,
		forge: fakeForge(issues).forge,
		terminal,
		out: (text) => out.push(text),
		err: (text) => err.push(text),
	});
	return { code, out: out.join("\n"), err: err.join("\n") };
}

const tickets = (count: number, slice: (n: number) => Slice) =>
	Array.from({ length: count }, (_, n): [Concert, Slice] => [
		slot(`s${n}`, `v0.1.0.i${n}`),
		slice(n),
	]);

test("rows each seat by model, thinking, risk and area, and once over every area, across milestones", async () => {
	const { code, out } = await run(
		[
			[
				slot("a", "v0.1.0.i1"),
				built({
					seats: [
						// two instances of one seat are one slice
						seat("work", { tokens: 1_000 }),
						seat("work", { tokens: 2_000 }),
						seat("consolidator"),
					],
					fixes: 2,
					unclaimedTokens: 40,
				}),
			],
			[
				slot("b", "v0.2.0.i2"),
				built({
					seats: [seat("work", { tokens: 5_000 })],
					reviews: [{ delivered: 1, upheld: 1, ruled: [] }, passed],
					fixes: 1,
					unclaimedTokens: 2,
				}),
			],
			// never reviewed, and reviewed by no behaviour lens
			[slot("c", "v0.1.0.i3"), built({ reviews: [] })],
			[
				slot("d", "v0.1.0.i4"),
				built({ reviews: [{ delivered: 0, upheld: 0, ruled: [] }] }),
			],
		],
		[issue(1, ["area/cli"]), issue(2)],
	);
	expect(code).toBe(0);
	const document = JSON.parse(out);
	const builder = {
		seat: "classics/builder",
		model: "m",
		thinking: "high",
		risk: "low",
		role: "work",
	};
	expect(
		document.rows.filter((r: { role: string }) => r.role === "work"),
	).toEqual([
		{
			...builder,
			area: null,
			slices: 4,
			tokens: 2_500,
			passShare: { share: "too few runs", runs: 2 },
			fixRounds: 1.5,
			unreviewed: 2,
		},
		{
			...builder,
			area: "-",
			slices: 3,
			tokens: 2_333,
			passShare: { share: "too few runs", runs: 1 },
			fixRounds: 1,
			unreviewed: 2,
		},
		{
			...builder,
			area: "cli",
			slices: 1,
			tokens: 3_000,
			passShare: { share: "too few runs", runs: 1 },
			fixRounds: 2,
			unreviewed: 0,
		},
	]);
	expect(
		document.rows.find((r: { role: string }) => r.role === "consolidator"),
	).toEqual({
		seat: "classics/consolidator",
		model: "m",
		thinking: "high",
		risk: "low",
		area: null,
		role: "consolidator",
		slices: 1,
		tokens: 1_000,
	});
	expect(document.totals).toEqual({
		slices: 4,
		leftOut: 0,
		unclaimedTokens: 42,
	});
	expect(document.limit).toContain("does not prove");
});

test("prints a share once 20 slices stand behind it", async () => {
	// 25 slices: the first 20 reviewed, of which 15 pass, and each lens of those rules 2 findings, 1 upheld
	const slices = tickets(25, (n) =>
		built({
			seats: [
				seat("work", { model: "anthropic/claude-sonnet-5-6" }),
				seat("lens", { model: "anthropic/claude-opus-5-6" }),
				// a second lens, which raised none of them
				seat("lens", { name: "other", model: "anthropic/claude-sonnet-5-6" }),
			],
			reviews:
				n < 20
					? [
							{
								delivered: 1,
								upheld: n < 15 ? 0 : 1,
								ruled: [{ lens: LENS, upheld: true }],
							},
							// every review counts for a lens
							{ ...passed, ruled: [{ lens: LENS, upheld: false }] },
						]
					: [],
		}),
	);
	const { out } = await run(slices);
	const rows = JSON.parse(out).rows.filter(
		(r: { area: string | null }) => r.area === null,
	);
	expect(rows).toMatchObject([
		{ role: "work", passShare: { share: 0.75, runs: 20 } },
		{ role: "lens", upheldShare: { share: 0.5, runs: 20 } },
		{ role: "lens", upheldShare: { share: "too few runs", runs: 0 } },
	]);
	// one short of the limit
	const short = JSON.parse((await run(slices.slice(1))).out);
	expect(short.rows[0].passShare).toEqual({ share: "too few runs", runs: 19 });
	// however narrow the terminal, the count behind a share is never cut
	const narrowest = await run(slices, [], [], { columns: 20, color: false });
	expect(narrowest.out).toContain("too few runs (0)");
	const at = async (columns: number) => ({
		name: `the seat report, ${columns} columns`,
		columns,
		shown: (await run(slices, [], [], { columns, color: true })).out,
	});
	await transcript(
		new URL("./transcripts/factory-seat-report.txt", import.meta.url),
		[await at(80), await at(50)],
	);
});

test("leaves out encores, revisions, stack fixes, bench replays, running slices and hand runs, and counts those with no tiered review", async () => {
	const slices: [Concert, SliceRead][] = [
		[slot("a", "v0.1.0.i1"), built()],
		[slot("b", "v0.1.0.i2", { encoreOf: "a" }), built()],
		[slot("c", "v0.1.0.i3"), "revision"],
		[slot("d", "bench.main.i4"), built()],
		[slot("e", "v0.1.0.i5", { status: "running" }), built()],
		[slot("f", "scratch"), built()],
		[slot("g", "v0.1.0.i7"), "untiered"],
		// a stack fix runs on its epic's tour
		[slot("h", "v0.1.0.i9"), built()],
	];
	const { out } = await run(slices, [issue(9, ["kind/epic"])]);
	const { rows, totals } = JSON.parse(out);
	expect(rows.map((r: { slices: number }) => r.slices)).toEqual([1, 1]);
	expect(totals).toMatchObject({ slices: 1, leftOut: 1 });
});

test.each([
	[
		["--csv"],
		2,
		/'--csv'.*\nusage: bun scripts\/factory\/report\.ts \[--json\]$/s,
	],
	[["extra"], 2, /'extra'.*\nusage: /s],
	[[], 1, /maestro ls: no record/],
])("given %p it exits %i and says why on stderr", async (argv, code, said) => {
	const out: string[] = [];
	const err: string[] = [];
	const { maestro } = fakeMaestro([], {}, {});
	maestro.ofKind = async () => {
		throw new Error("maestro ls: no record");
	};
	expect(
		await report(argv, {
			maestro,
			forge: fakeForge([]).forge,
			terminal: { columns: 0, color: false },
			out: (text) => out.push(text),
			err: (text) => err.push(text),
		}),
	).toBe(code);
	expect(err.join("\n")).toMatch(said);
	expect(out).toEqual([]);
});
