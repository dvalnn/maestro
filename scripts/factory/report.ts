// The seat report: how each seat did in the factory's recorded builds, by model, thinking level, risk and area.
import { parseArgs } from "node:util";
import { hintLine } from "@maestro/render-text/live";
import { type Forge, forge, loadEnvFile } from "../../.maestro/forge";
import { RISKS, type Risk } from "../../.maestro/triage/risk";
import {
	absent,
	giving,
	laidOut,
	paint,
	prose,
} from "../../packages/cli/src/output";
import { SLICE, ticketOf } from "./concerts";
import {
	type Concert,
	type Maestro,
	maestro,
	type SeatRun,
	type Slice,
} from "./maestro";
import { areaOf, isEpic } from "./pick";
import { shorthand } from "./route";
import { message } from "./text";

const EXIT_FAILED = 1;
const EXIT_USAGE = 2;
const USAGE = "usage: bun scripts/factory/report.ts [--json]";
const LIMIT =
	"A preset ties the model to the risk, so a row suggests a choice and does not prove one.";
const ENOUGH_SLICES = 20;
// Each slice takes several maestro processes, so only so many are read at once.
const BATCH = 8;
const NONE = "-";

type Share = { share: number | "too few runs"; runs: number };

type Key = {
	seat: string;
	model: string;
	thinking: string;
	risk: Risk | typeof NONE;
	/** Null in the row that covers every area. */
	area: string | null;
};

type Row = Key & { slices: number; tokens: number } & (
		| {
				role: "work";
				passShare: Share;
				/** Null with no reviewed slice. */
				fixRounds: number | null;
				unreviewed: number;
		  }
		| { role: "lens"; upheldShare: Share }
		| { role: "consolidator" }
	);

type Document = {
	rows: Row[];
	totals: { slices: number; leftOut: number; unclaimedTokens: number };
	limit: string;
};

export type Deps = {
	maestro: Maestro;
	forge: Pick<Forge, "findIssue">;
	/** `columns` is 0 off a terminal, where nothing is cut. */
	terminal: { columns: number; color: boolean };
	out: (text: string) => void;
	err: (text: string) => void;
};

type Ticketed = { slice: Slice; area: string };

type Outcome = {
	key: Key;
	role: SeatRun["role"];
	tokens: number;
	/** Absent when the slice is unreviewed. */
	review?: { passed: boolean; fixes: number };
	ruled: number;
	upheld: number;
};

async function inBatches<T, R>(
	items: readonly T[],
	read: (item: T) => Promise<R>,
): Promise<R[]> {
	const results: R[] = [];
	for (let at = 0; at < items.length; at += BATCH)
		results.push(...(await Promise.all(items.slice(at, at + BATCH).map(read))));
	return results;
}

const firstBuildsOf = (concerts: readonly Concert[]) =>
	concerts.flatMap(({ id, tour, status, encoreOf }) => {
		const ticket = ticketOf(tour);
		return status === "running" ||
			encoreOf !== undefined ||
			ticket === undefined
			? []
			: [{ id, ticket }];
	});

async function issuesOf(deps: Deps, tickets: readonly number[]) {
	const issues = await inBatches([...new Set(tickets)], async (n) => {
		return [n, await deps.forge.findIssue(n)] as const;
	});
	return new Map(issues);
}

async function readSlices(deps: Deps) {
	const builds = firstBuildsOf(await deps.maestro.ofKind(SLICE));
	const issues = await issuesOf(
		deps,
		builds.map((b) => b.ticket),
	);
	// A slice on an epic's tour fixes its stack, so it is no ticket's first build.
	const tickets = builds
		.map((b) => ({ id: b.id, issue: issues.get(b.ticket) }))
		.filter(({ issue }) => !(issue && isEpic(issue)));
	const reads = await inBatches(tickets, async ({ id, issue }) => ({
		issue,
		slice: await deps.maestro.slice(id),
	}));
	return {
		slices: reads.flatMap(({ issue, slice }): Ticketed[] =>
			typeof slice === "string"
				? []
				: [{ slice, area: (issue && areaOf(issue)) ?? NONE }],
		),
		leftOut: reads.filter((r) => r.slice === "untiered").length,
	};
}

// The first review passes as the review itself rules; a review no behaviour lens delivered is none.
function reviewedOf({ reviews: [first], fixes }: Slice) {
	if (!first || first.delivered === 0) return undefined;
	return { passed: first.upheld === 0, fixes };
}

const total = <T>(items: readonly T[], of: (item: T) => number) =>
	items.reduce((sum, item) => sum + of(item), 0);

function outcomesOf({ slice, area }: Ticketed): Outcome[] {
	const review = reviewedOf(slice);
	const ruled = slice.reviews.flatMap((r) => r.ruled);
	const seats = Map.groupBy(slice.seats, (s) =>
		JSON.stringify([s.profile, s.model, s.thinking, s.role]),
	);
	return [...seats.values()].map((runs) => {
		const [{ profile, model = NONE, thinking = NONE, role }] = runs as [
			SeatRun,
		];
		const names = new Set(runs.map((r) => r.name));
		const own = ruled.filter((f) => names.has(f.lens));
		return {
			key: {
				seat: profile,
				model,
				thinking,
				risk: slice.risk ?? NONE,
				area,
			},
			role,
			tokens: total(runs, (r) => r.tokens),
			review,
			ruled: own.length,
			upheld: own.filter((f) => f.upheld).length,
		};
	});
}

const shareOf = (part: number, whole: number, runs: number): Share => ({
	share: runs < ENOUGH_SLICES ? "too few runs" : part / whole,
	runs,
});

function workColumns(outcomes: readonly Outcome[]) {
	const reviewed = outcomes.flatMap((o) => (o.review ? [o.review] : []));
	const passes = reviewed.filter((r) => r.passed).length;
	return {
		role: "work" as const,
		passShare: shareOf(passes, reviewed.length, reviewed.length),
		fixRounds: reviewed.length
			? total(reviewed, (r) => r.fixes) / reviewed.length
			: null,
		unreviewed: outcomes.length - reviewed.length,
	};
}

function lensColumns(outcomes: readonly Outcome[]) {
	return {
		role: "lens" as const,
		upheldShare: shareOf(
			total(outcomes, (o) => o.upheld),
			total(outcomes, (o) => o.ruled),
			outcomes.filter((o) => o.ruled > 0).length,
		),
	};
}

const COLUMNS = {
	work: workColumns,
	lens: lensColumns,
	consolidator: () => ({ role: "consolidator" as const }),
};

function rowOf(key: Key, outcomes: readonly Outcome[]): Row {
	const [{ role }] = outcomes as [Outcome];
	return {
		...key,
		slices: outcomes.length,
		tokens: Math.round(total(outcomes, (o) => o.tokens) / outcomes.length),
		...COLUMNS[role](outcomes),
	};
}

const riskRank = (risk: Key["risk"]) => RISKS.findIndex((r) => r === risk);

// The row over every area comes before the rows of its areas.
const byKey = (a: Row, b: Row) =>
	a.seat.localeCompare(b.seat) ||
	a.model.localeCompare(b.model) ||
	a.thinking.localeCompare(b.thinking) ||
	riskRank(a.risk) - riskRank(b.risk) ||
	(a.area ?? "").localeCompare(b.area ?? "");

function rowsOf(slices: readonly Ticketed[]): Row[] {
	const outcomes = slices.flatMap(outcomesOf);
	const everyArea = outcomes.map((o) => ({
		...o,
		key: { ...o.key, area: null },
	}));
	const groups = Map.groupBy([...outcomes, ...everyArea], (o) =>
		JSON.stringify([o.key, o.role]),
	);
	return [...groups.values()]
		.map((group) => rowOf((group[0] as Outcome).key, group))
		.sort(byKey);
}

async function documentOf(deps: Deps): Promise<Document> {
	const { slices, leftOut } = await readSlices(deps);
	return {
		rows: rowsOf(slices),
		totals: {
			slices: slices.length,
			leftOut,
			unclaimedTokens: total(slices, (s) => s.slice.unclaimedTokens),
		},
		limit: LIMIT,
	};
}

const percent = ({ share, runs }: Share) =>
	share === "too few runs"
		? `${share} (${runs})`
		: `${Math.round(share * 100)}%`;

function roleColumns(row: Row): [string, string][] {
	if (row.role === "work")
		return [
			["passed", percent(row.passShare)],
			["fix rounds", row.fixRounds?.toFixed(1) ?? NONE],
			["unreviewed", `${row.unreviewed}`],
		];
	return row.role === "lens" ? [["upheld", percent(row.upheldShare)]] : [];
}

const columnsOf = (row: Row): [string, string][] => [
	["risk", row.risk],
	["area", row.area ?? "all"],
	["slices", `${row.slices}`],
	["tokens", shorthand(row.tokens)],
	...roleColumns(row),
];

// Only the area and two long column names are cut: a share's cell holds the slice count, which must stay readable.
const FLOORS: Record<string, number> = {
	area: 3,
	"fix rounds": 3,
	unreviewed: 3,
};

const WHOLE = "Whole values: bun scripts/factory/report.ts --json";

// The seat, model and thinking level head their rows, so a narrow terminal never cuts them.
function sectionOf(rows: readonly Row[], { columns, color }: Deps["terminal"]) {
	const [first] = rows as [Row];
	const name = `${first.seat}  ${first.model}  ${first.thinking}`;
	const header = columnsOf(first).map(([title]) => title);
	const cells = rows.map((row) =>
		columnsOf(row).map(([, cell]) => (cell === NONE ? absent(color) : cell)),
	);
	const give = header.flatMap((title, column) => {
		const floor = FLOORS[title];
		return floor === undefined ? [] : [{ column, floor }];
	});
	const table = laidOut([header, ...cells], color, giving(columns, give));
	return {
		text: `${paint("bold", prose(name, columns), color)}\n${table.text}`,
		cut: table.cut,
	};
}

function render({ rows, totals, limit }: Document, terminal: Deps["terminal"]) {
	const seats = Map.groupBy(rows, (r) =>
		JSON.stringify([r.seat, r.model, r.thinking, r.role]),
	);
	const sections = [...seats.values()].map((own) => sectionOf(own, terminal));
	const notes = [
		`Slices read: ${totals.slices}`,
		`Left out with no tiered review: ${totals.leftOut}`,
		`Tokens of replaced attempts, claimed by no seat: ${shorthand(totals.unclaimedTokens)}`,
		limit,
	].map((note) => prose(note, terminal.columns));
	return [
		...sections.map((s) => s.text),
		...(sections.some((s) => s.cut) ? [hintLine(WHOLE, terminal.color)] : []),
		notes.join("\n"),
	].join("\n\n");
}

function flagsOf(argv: string[]) {
	try {
		return parseArgs({
			args: argv,
			options: { json: { type: "boolean", default: false } },
		}).values;
	} catch (error) {
		return message(error);
	}
}

/** Returns the exit code. */
export async function report(argv: string[], deps: Deps): Promise<number> {
	const flags = flagsOf(argv);
	if (typeof flags === "string") {
		deps.err(`${flags}\n${USAGE}`);
		return EXIT_USAGE;
	}
	try {
		const document = await documentOf(deps);
		deps.out(
			flags.json
				? JSON.stringify(document, null, 2)
				: render(document, deps.terminal),
		);
		return 0;
	} catch (error) {
		deps.err(`seat report: ${message(error)}`);
		return EXIT_FAILED;
	}
}

if (import.meta.main) {
	try {
		loadEnvFile();
		process.exitCode = await report(process.argv.slice(2), {
			maestro: maestro(),
			forge: forge(),
			terminal: {
				columns: process.stdout.isTTY ? process.stdout.columns : 0,
				color: process.stdout.isTTY && !process.env.NO_COLOR,
			},
			out: console.log,
			err: console.error,
		});
	} catch (error) {
		console.error(`seat report: ${message(error)}`);
		process.exitCode = EXIT_FAILED;
	}
}
