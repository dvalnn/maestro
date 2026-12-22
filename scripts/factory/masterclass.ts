// The masterclass step (factory.md, Rules, Masterclass).
import { join } from "node:path";
import { isMasterclass, isSlice, isTriage, startMasterclass } from "./concerts";
import type { Concert, Report, Result, Sighting } from "./maestro";
import { snapshot } from "./pick";
import {
	type Masterclass,
	parseMasterclass,
	proposalIssue,
	proposalLine,
} from "./route";
import { message } from "./text";
import { CLOSED, type Entry, type Tick } from "./tick";

const MASTERCLASS_LABEL = "maestro-tm:masterclass";
const MASTERCLASS_EVERY = 10;
// Overdue: the masterclass starts ahead of triage.
const MASTERCLASS_OVERDUE = 2 * MASTERCLASS_EVERY;
// The newest factory runs a masterclass reads, or every run past the watermark when more.
const MASTERCLASS_READS = 30;
const MASTERCLASS_WINDOW = 200;

function isFactoryRun(c: Concert, milestone: string) {
	const prefix = `${milestone}.i`;
	if (!(isSlice(c) || isTriage(c)) || c.status === "running") return false;
	return (
		!!c.tour?.startsWith(prefix) && /^\d+$/.test(c.tour.slice(prefix.length))
	);
}

function masterclassOf(result: Result): Masterclass | string {
	if (result.status !== "ok")
		return `settled ${result.status}: ${result.reason ?? "no reason given"}`;
	try {
		return parseMasterclass(result.outputs.masterclass);
	} catch (error) {
		return `gave a malformed output: ${message(error)}`;
	}
}

async function linkOpen(
	tick: Tick,
	number: number,
	after: readonly number[],
	openNumbers: ReadonlySet<number>,
) {
	const skipped: string[] = [];
	for (const blocker of after) {
		if (openNumbers.has(blocker)) await tick.forge.depend(number, blocker);
		else skipped.push(`#${number} on #${blocker}`);
	}
	return skipped;
}

async function fileProposal(
	tick: Tick,
	proposal: Masterclass["proposals"][number],
	known: { number: number; body: string }[],
) {
	const filed = proposalIssue(proposal);
	const number = await tick.forge.file({
		...filed,
		milestone: tick.milestoneId,
		labels: [
			"state/needs-approval",
			`kind/${proposal.kind}`,
			MASTERCLASS_LABEL,
		],
	});
	known.push({ number, body: filed.body });
	return number;
}

async function fileProposals(tick: Tick, id: string, masterclass: Masterclass) {
	const [open, closed] = await Promise.all([
		tick.forge.open({}),
		tick.forge.closed(CLOSED),
	]);
	const closedBodies = closed.map((i) => i.body);
	const openNumbers = new Set(open.map((i) => i.number));
	const known = open.map((i) => ({ number: i.number, body: i.body }));
	for (const proposal of masterclass.proposals) {
		const line = proposalLine(proposal);
		const matched = known.find((i) => i.body.includes(line));
		if (!matched && closedBodies.some((b) => b.includes(line))) continue;
		const number =
			matched?.number ?? (await fileProposal(tick, proposal, known));
		const skipped = await linkOpen(
			tick,
			number,
			proposal.after.filter((n) => n !== number),
			openNumbers,
		);
		if (matched) continue;
		tick.say(
			`filed #${number}, proposed by masterclass ${id}${
				skipped.length ? `; skipped links: ${skipped.join(", ")}` : ""
			}`,
		);
	}
}

/**
 * Stops routing once a triage starts after it; a slice, an encore or a stack review does not. One that settled wrong is
 * said, not halted on.
 */
export async function routeMasterclass(tick: Tick) {
	const at = tick.concerts.findIndex((c) => isMasterclass(c, tick.milestone));
	const newest = tick.concerts[at];
	if (!newest || newest.status === "running") return;
	if (tick.concerts.slice(0, at).some(isTriage)) return;
	const masterclass = masterclassOf(await tick.maestro.result(newest.id));
	if (typeof masterclass === "string")
		return tick.say(`masterclass ${newest.id} ${masterclass}`);
	await fileProposals(tick, newest.id, masterclass);
}

const markOf = (concerts: readonly Concert[], milestone: string) =>
	concerts.find((c) => isMasterclass(c, milestone) && c.status === "ok");

// Read beside the factory runs, but never counted toward `MASTERCLASS_EVERY`.
const HAND_TOURS = ["release", "trial"];

// Compared with the mark's start, not its settle: a run that settled while the masterclass ran was not in what it read.
const unreadSince = (c: Concert, mark: Concert | undefined) =>
	c.status !== "running" &&
	(!mark || (c.settledAt ?? -Infinity) >= (mark.startedAt ?? 0));

function handRuns(
	tours: readonly (readonly Concert[])[],
	concerts: readonly Concert[],
	milestone: string,
): Concert[] {
	const mark = markOf(concerts, milestone);
	return tours
		.flat()
		.filter(
			(c) => isSlice(c) && !isFactoryRun(c, milestone) && unreadSince(c, mark),
		)
		.sort((a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0));
}

// The watermark is read from the record, not kept by the tick (factory.md, Rules, Masterclass).
function unreadRuns(concerts: readonly Concert[], milestone: string) {
	const mark = markOf(concerts, milestone);
	return concerts.filter(
		(c) => isFactoryRun(c, milestone) && unreadSince(c, mark),
	);
}

function sinceWatermark(
	concerts: readonly Concert[],
	milestone: string,
	due: number,
): Concert[] | undefined {
	if (
		concerts.some((c) => isMasterclass(c, milestone) && c.status === "running")
	)
		return undefined;
	const newest = concerts.find((c) => isMasterclass(c, milestone));
	if (newest && newest.status !== "ok") {
		const at = newest.settledAt ?? -Infinity;
		const later = concerts.some(
			(c) => isFactoryRun(c, milestone) && (c.settledAt ?? -Infinity) > at,
		);
		if (!later) return undefined;
	}
	const runs = unreadRuns(concerts, milestone);
	return runs.length >= due ? runs : undefined;
}

async function listAll(tick: Tick, tour: string) {
	let limit = MASTERCLASS_WINDOW;
	for (;;) {
		const listed = await tick.maestro.concerts(tour, limit);
		if (listed.length < limit) return listed;
		limit *= 2;
	}
}

const listHandRuns = async (tick: Tick, listed: readonly Concert[]) =>
	handRuns(
		await Promise.all(HAND_TOURS.map((t) => listAll(tick, t))),
		listed,
		tick.milestone,
	);

const heading = (concert: Concert, read: ReadonlySet<string>) =>
	`## ${concert.id} · ${concert.tour}${read.has(concert.id) ? " · read" : ""}`;

const bullet = (text: string) => `- ${text.replaceAll("\n", "\n  ")}`;

function lessonsText(
	reports: readonly { concert: Concert; report: Report }[],
	read: ReadonlySet<string>,
) {
	return [
		"# Lessons of the newest factory runs",
		"",
		...reports
			.filter(({ report }) => report.lessons.some((l) => l.trim()))
			.flatMap(({ concert, report }) => [
				heading(concert, read),
				"",
				...[...new Set(report.lessons.map((l) => l.trim()))].map(bullet),
				"",
			]),
	].join("\n");
}

// A sighting reads `path · cites · text`, as the host writes its note.
const reportLine = (r: string | Sighting) =>
	(typeof r === "string" ? r : `${r.path} · ${r.cites} · ${r.text}`).trim();

function reportsText(
	reports: readonly { concert: Concert; report: Report }[],
	read: ReadonlySet<string>,
) {
	return [
		"# Obstacles and sightings of the newest factory runs",
		"",
		...reports.flatMap(({ concert, report }) => {
			const lines = [
				...new Set(
					[...report.obstacles, ...report.sightings]
						.map(reportLine)
						.filter(Boolean),
				),
			];
			return lines.length
				? [heading(concert, read), "", ...lines.map(bullet), ""]
				: [];
		}),
	].join("\n");
}

/** It moves no watermark, so those runs stay unread. */
export async function writeUnreadSightings(tick: Tick, file: string) {
	const listed = await listAll(tick, tick.milestone);
	const runs = [
		...unreadRuns(listed, tick.milestone),
		...(await listHandRuns(tick, listed)),
	];
	const lines = new Set<string>();
	for (const run of runs)
		for (const sighting of (await tick.maestro.report(run.id)).sightings) {
			const line = reportLine(sighting);
			if (line) lines.add(line);
		}
	await Bun.write(
		file,
		[
			"# Sightings of the factory runs no masterclass has read",
			"",
			...(lines.size
				? [...lines].map(bullet)
				: ["No unread factory run reported a sighting."]),
			"",
		].join("\n"),
	);
}

// True when it started no masterclass.
async function hold(tick: Tick, entries: Entry[], due: number) {
	const listed = await listAll(tick, tick.milestone);
	const counted = sinceWatermark(listed, tick.milestone, due);
	if (!counted) return true;
	const hand = await listHandRuns(tick, listed);
	const fresh = new Set(counted.map((c) => c.id));
	const window = [
		...counted,
		...listed
			.filter((c) => isFactoryRun(c, tick.milestone) && !fresh.has(c.id))
			.slice(0, Math.max(0, MASTERCLASS_READS - counted.length)),
	];
	const read = new Set(window.filter((c) => !fresh.has(c.id)).map((c) => c.id));
	const runs = [...window, ...hand].sort(
		(a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0),
	);
	const reports = [];
	for (const concert of runs.toReversed())
		reports.push({ concert, report: await tick.maestro.report(concert.id) });
	const lessons = join(tick.dir, "masterclass-lessons.md");
	await Bun.write(lessons, lessonsText(reports, read));
	const reported = join(tick.dir, "masterclass-reports.md");
	await Bun.write(reported, reportsText(reports, read));
	const [closed, pulls] = await Promise.all([
		tick.forge.closed(CLOSED),
		tick.forge.pulls(),
	]);
	const backlog = join(tick.dir, "backlog-masterclass.md");
	await Bun.write(
		backlog,
		snapshot(
			tick.milestone,
			undefined,
			entries.map((e) => e.issue),
			closed,
			pulls,
		),
	);
	const id = await startMasterclass(tick, {
		lessons,
		reports: reported,
		backlog,
	});
	if (id !== undefined)
		tick.say(
			`holding a masterclass on the lessons of ${runs.length} concerts: concert ${id}`,
		);
	return false;
}

export const masterclass = (tick: Tick, entries: Entry[]) =>
	hold(tick, entries, MASTERCLASS_EVERY);

export const overdueMasterclass = (tick: Tick, entries: Entry[]) =>
	hold(tick, entries, MASTERCLASS_OVERDUE);
