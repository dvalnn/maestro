// Prints one day of the factory as the day file `classics.digest` draws: bun scripts/digest-day.ts --date 2026-12-30
import { parseArgs } from "node:util";
import type { Day } from "@maestro/classics";
import {
	type Commit,
	type Forge,
	forge,
	type Issue,
	loadEnvFile,
	type Merged,
	type Posted,
	type Pull,
} from "../.maestro/forge";
import { concertsBetween, isTriage, ticketOf } from "./factory/concerts";
import { type Concert, type Maestro, maestro } from "./factory/maestro";
import { areaOf, stateOf } from "./factory/pick";
import {
	type AskedQuestion,
	changesOf,
	childSectionsOf,
	closesOf,
	dataOf,
	decisionsOf,
	isAsked,
	movesOf,
	type Point,
	parseTriage,
	questionCommentOf,
	specCommentOf,
	ticketsOf,
} from "./factory/route";
import { message } from "./factory/text";
import {
	branchOf,
	mergesItself,
	milestoneIdOf,
	milestoneOf,
} from "./factory/tick";

/** The name the digest gives this repository. */
export const PROJECT = "maestro";
// The account agents write as (docs/agents/issue-tracker.md).
const AGENT = "forge-bot";
const EXIT_FAILED = 1;
const EXIT_USAGE = 2;
const MS_PER_HOUR = 3_600_000;
const SHORT_SHA = 12;
const USAGE =
	"usage: bun scripts/digest-day.ts [--date YYYY-MM-DD] [--milestone <name>]";

export type Deps = {
	forge: Forge;
	maestro: Maestro;
	now: () => number;
	out: (line: string) => void;
	err: (line: string) => void;
};

type Item = Day["items"][number];
type Of<K extends Item["kind"]> = Extract<Item, { kind: K }>;
type Source = Item["sources"][number];

const pad = (n: number, width = 2) => String(n).padStart(width, "0");

/** The calendar date where the machine is. */
export const dateOf = (d: Date) =>
	`${pad(d.getFullYear(), 4)}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

// ISO 8601 in the machine's time zone.
function localTime(ms: number) {
	const d = new Date(ms);
	const east = -d.getTimezoneOffset();
	const offset = `${east < 0 ? "-" : "+"}${pad(Math.floor(Math.abs(east) / 60))}:${pad(Math.abs(east) % 60)}`;
	const clock = [d.getHours(), d.getMinutes(), d.getSeconds()].map((n) =>
		pad(n),
	);
	return `${dateOf(d)}T${clock.join(":")}${offset}`;
}

type Span = { date: string; from: number; to: number };

// Through the calendar, not by 24 hours, so a day that changes the clock stays whole.
function spanOf(date: string): Span | undefined {
	const [, y, m, d] = /^(\d{4})-(\d\d)-(\d\d)$/.exec(date) ?? [];
	const start = new Date(Number(y), Number(m) - 1, Number(d));
	if (dateOf(start) !== date) return undefined;
	const to = new Date(Number(y), Number(m) - 1, Number(d) + 1);
	return { date, from: start.getTime(), to: to.getTime() };
}

/** Whether `text` is a calendar date, as YYYY-MM-DD. */
export const isDate = (text: string) => spanOf(text) !== undefined;

const within = ({ from, to }: Span, at: number | undefined) =>
	at !== undefined && at >= from && at < to;

export const yesterday = (now: number) => {
	const d = new Date(now);
	return dateOf(new Date(d.getFullYear(), d.getMonth(), d.getDate() - 1));
};

type Read = Deps & {
	span: Span;
	login: string;
	issue: (number: number) => Promise<Issue | undefined>;
};

const cachedIssues = (forge: Forge) => {
	const read = new Map<number, Promise<Issue | undefined>>();
	return (number: number) => {
		const found = read.get(number) ?? forge.findIssue(number);
		read.set(number, found);
		return found;
	};
};

const linkTo = ({ number, url }: Issue): Source => ({
	label: `#${number}`,
	url,
});

// What every item about `tickets` shares: their names, links to those the forge has and the first area among them.
async function about(read: Read, tickets: readonly number[]) {
	const issues = await Promise.all(tickets.map(read.issue));
	const areas = issues.map((i) => i && areaOf(i));
	return {
		about: tickets.map((n) => `#${n}`),
		links: issues.flatMap((i): Source[] => (i ? [linkTo(i)] : [])),
		group: areas.find(Boolean),
	};
}

type Landing = { commit: Commit; at: number; pull?: Merged };

async function landingsOf({ forge, span }: Read) {
	const [commits, pulls] = await Promise.all([
		forge.commitsSince(span.from),
		forge.mergedSince(span.from),
	]);
	const held = pulls
		.toSorted((a, b) => a.at - b.at)
		.flatMap((pull) =>
			pull.commits.map((commit) => ({ commit, at: pull.at, pull })),
		);
	const landed = new Map<string, Landing>();
	const pushed = commits.map((commit) => ({ commit, at: commit.at }));
	for (const landing of [...held, ...pushed])
		if (!landed.has(landing.commit.sha))
			landed.set(landing.commit.sha, landing);
	return [...landed.values()]
		.filter(({ at }) => within(span, at))
		.sort((a, b) => a.at - b.at || a.commit.at - b.commit.at);
}

const pullSources = (pull: Merged | undefined): Source[] =>
	pull ? [{ label: `PR #${pull.number}`, url: pull.url }] : [];

function wording(pull: Merged | undefined, own: readonly number[]) {
	const pairs = pull ? changesOf(pull.body, own, pull.commits.length) : [];
	if (!pairs.length) return {};
	const befores = pairs.map((p) => p.was);
	const afters = pairs.map((p) => p.now);
	return { was: befores.join("\n"), now: afters.join("\n") };
}

async function shippedOf(
	read: Read,
	{ commit, at, pull }: Landing,
): Promise<Of<"shipped">> {
	const own = ticketsOf(commit.message);
	const tickets = own.length ? own : closesOf(pull?.body ?? "");
	const { links, ...shared } = await about(read, tickets);
	const short = commit.sha.slice(0, SHORT_SHA);
	const [first = { label: short, url: commit.url }, ...rest] = [
		...pullSources(pull),
		...links,
	];
	return {
		kind: "shipped",
		id: `commit-${commit.sha}`,
		at: localTime(at),
		title: commit.message.split("\n")[0] || short,
		...shared,
		...wording(pull, own),
		sources: [first, ...rest],
	};
}

const shipped = async (read: Read) =>
	Promise.all((await landingsOf(read)).map((l) => shippedOf(read, l)));

// The concert of each ticket that started last.
function newestByTicket(concerts: readonly Concert[]) {
	const byTicket = new Map<number, Concert>();
	for (const c of concerts.toSorted(
		(a, b) => (a.startedAt ?? 0) - (b.startedAt ?? 0),
	)) {
		const ticket = ticketOf(c.tour);
		if (ticket !== undefined) byTicket.set(ticket, c);
	}
	return [...byTicket];
}

async function movedOf(
	read: Read,
	[number, concert]: [number, Concert],
): Promise<Of<"moved">[]> {
	const issue = await read.issue(number);
	const state = issue && stateOf(issue);
	if (!state || issue.closed !== undefined) return [];
	const { links: _, ...shared } = await about(read, [number]);
	return [
		{
			kind: "moved",
			id: `moved-${number}`,
			at: localTime(concert.startedAt ?? read.span.from),
			title: issue.title,
			state,
			...shared,
			sources: [linkTo(issue)],
		},
	];
}

async function markedIn(read: Read, comment: Posted): Promise<Of<"decided">[]> {
	const tickets = comment.pull ? [] : [comment.issue];
	const { links: _, ...shared } = await about(read, tickets);
	const label = `${comment.pull ? "PR " : ""}#${comment.issue} comment`;
	return decisionsOf(comment.body).flatMap((marked, i) => {
		if ("lacks" in marked) {
			read.err(
				`digest day: ${comment.url}: a decision marker lacks its **Decided:** or **Undo:** line; edit the comment`,
			);
			return [];
		}
		return [
			{
				kind: "decided" as const,
				id: `decision-${comment.id}-${i}`,
				at: localTime(comment.at),
				...marked,
				...shared,
				sources: [{ label, url: comment.url }] as Item["sources"],
			},
		];
	});
}

async function marked(read: Read) {
	const comments = await read.forge.commentsSince(read.span.from);
	const theirs = comments.filter(
		(c) => c.author === AGENT && within(read.span, c.at),
	);
	return (await Promise.all(theirs.map((c) => markedIn(read, c)))).flat();
}

// What `read` gives, or undefined, once said: an old or hand-edited record of one ticket must not cost the day its page.
function readable<T>({ err }: Read, what: string, read: () => T) {
	try {
		return read();
	} catch (error) {
		err(`digest day: ${what} cannot be read: ${message(error)}`);
		return undefined;
	}
}

// The spec comment is edited in place, so it is evidence only while it still shows the decision. Otherwise the
// concert's record is, which has no URL, so the ticket carries the link.
function evidenceOf(
	shown: readonly Point[],
	decision: Point,
	comment: Posted | undefined,
	[ticket]: Source[],
	concert: string,
): Item["sources"] | undefined {
	if (comment && shown.some((d) => Bun.deepEquals(d, decision)))
		return [{ label: `#${comment.issue} spec`, url: comment.url }];
	return ticket && [ticket, { label: `triage concert \`${concert}\`` }];
}

// The decisions of a spec that `concert`'s triage ruled ready to build with no approval, and did not keep.
async function ruledBy(read: Read, concert: Concert): Promise<Of<"decided">[]> {
	const number = ticketOf(concert.tour);
	if (number === undefined) return [];
	const { outputs } = await read.maestro.result(concert.id);
	const ruling = readable(read, `the triage of concert ${concert.id}`, () =>
		parseTriage(outputs.triage),
	);
	if (ruling?.verdict !== "ready-for-agent" || ruling.kept || !ruling.spec)
		return [];
	const comment = specCommentOf(await read.forge.commentsSince(0, number));
	const data = readable(read, `the spec comment of #${number}`, () =>
		dataOf(comment?.body ?? ""),
	);
	const shown = data?.result?.spec?.decisions ?? [];
	const { links, ...shared } = await about(read, [number]);
	return ruling.spec.decisions.flatMap((decision, i) => {
		const sources = evidenceOf(shown, decision, comment, links, concert.id);
		if (!sources) return [];
		return [
			{
				kind: "decided" as const,
				id: `triage-${concert.id}-${i}`,
				at: localTime(concert.settledAt ?? read.span.from),
				title: decision.lead,
				body: decision.points.join("\n"),
				...shared,
				sources,
			},
		];
	});
}

// Two specs of one ticket can hold the same decision.
function once(decided: readonly Of<"decided">[]) {
	const byWords = new Map(
		decided.map((item) => [
			JSON.stringify([item.about, item.title, item.body]),
			item,
		]),
	);
	return [...byWords.values()];
}

async function triaged(read: Read, concerts: readonly Concert[]) {
	const settled = concerts
		.filter(
			(c) => isTriage(c) && c.status === "ok" && within(read.span, c.settledAt),
		)
		.sort((a, b) => (a.settledAt ?? 0) - (b.settledAt ?? 0));
	return once((await Promise.all(settled.map((c) => ruledBy(read, c)))).flat());
}

// What the items of one waiting ticket share.
type Waiting = Pick<Of<"waits">, "about" | "group"> & {
	number: number;
	title: string;
};

// The newest question comment still waits until the tour manager has read past it; a notice never does.
function waitingQuestion(comments: readonly Posted[], login: string) {
	const { read = 0 } = dataOf(specCommentOf(comments)?.body ?? "");
	const newest = comments
		.filter((c) => isAsked(c, login))
		.flatMap((comment) => {
			const asked = questionCommentOf(comment.body);
			return asked?.needsReply ? [{ comment, ...asked }] : [];
		})
		.at(-1);
	return newest && newest.comment.id >= read ? newest : undefined;
}

function questionItem(
	{ number, title: _, ...shared }: Waiting,
	{ n, ask, lead, options, recommend }: AskedQuestion,
	comment: Posted,
): Of<"waits"> {
	const offered = options.some((o) => o.label === recommend?.label);
	return {
		kind: "waits",
		id: `waits-${number}-q${n}`,
		at: localTime(comment.at),
		...shared,
		sources: [{ label: `#${number}`, url: comment.url }],
		name: `Q${n}`,
		title: ask,
		text: lead,
		options,
		recommend: offered ? recommend : undefined,
	};
}

const pendingItem = (
	{ number, ...shared }: Waiting,
	issue: Issue,
	body: string,
): Of<"pending"> => ({
	kind: "pending",
	id: `pending-${number}`,
	at: null,
	...shared,
	sources: [linkTo(issue)],
	body,
});

async function asksOf(
	read: Read,
	waiting: Waiting,
	issue: Issue,
): Promise<Item[]> {
	const { number } = waiting;
	const comments = await read.forge.commentsSince(0, number);
	const found = readable(read, `the spec comment of #${number}`, () => ({
		asked: waitingQuestion(comments, read.login),
	}));
	if (!found)
		return [pendingItem(waiting, issue, "Its spec comment cannot be read.")];
	const { asked } = found;
	if (!asked?.questions.length)
		return [
			pendingItem(waiting, issue, "No question is open. It waits for a label."),
		];
	return asked.questions.map((q) => questionItem(waiting, q, asked.comment));
}

// A proposal issue has no spec comment and shows its moves in its body.
async function approvalOf(
	{ forge }: Read,
	{ number, ...shared }: Waiting,
	issue: Issue,
): Promise<Of<"waits">> {
	const spec = specCommentOf(await forge.commentsSince(0, number));
	return {
		kind: "waits",
		id: `waits-${number}`,
		at: spec ? localTime(spec.at) : null,
		...shared,
		sources: [{ label: `#${number}`, url: spec?.url ?? issue.url }],
		options: movesOf(spec?.body ?? issue.body),
	};
}

// The PR that holds the change of ticket `number`, with the tickets of all its changes.
function pullHolding(pulls: readonly Pull[], number: number) {
	const lone = pulls.find((p) => p.head === branchOf(number));
	if (lone) return { pull: lone, held: [number] };
	for (const pull of pulls) {
		const sections = childSectionsOf(pull.body);
		if (sections.has(number)) return { pull, held: [...sections.keys()] };
	}
	return { held: [number] };
}

// Undefined when the ticket is gone or its record cannot be read, so nothing shows that its change is low risk.
async function changeOf(read: Read, number: number) {
	const issue = await read.issue(number);
	if (!issue) return undefined;
	const spec = specCommentOf(await read.forge.comments(number));
	const data = readable(read, `the spec comment of #${number}`, () =>
		dataOf(spec?.body ?? ""),
	);
	return data && { issue, data };
}

async function mergeOf(
	read: Read,
	waiting: Waiting,
	issue: Issue,
	pulls: readonly Pull[],
) {
	const { pull, held } = pullHolding(pulls, issue.number);
	const found = await Promise.all(held.map((n) => changeOf(read, n)));
	const known = found.filter((change) => change !== undefined);
	if (known.length === held.length && mergesItself(known)) return [];
	const name = pull ? `PR #${pull.number}` : "its PR";
	return [pendingItem(waiting, issue, `Waits for you to merge ${name}.`)];
}

// In the order the page numbers them.
const WAITING_STATES = ["needs-info", "needs-approval", "in-review"] as const;

async function waitingOn(
	read: Read,
	issue: Issue,
	pulls: readonly Pull[],
): Promise<Item[]> {
	const { number, title } = issue;
	const { links: _, ...shared } = await about(read, [number]);
	const waiting = { number, title, ...shared };
	const state = stateOf(issue);
	if (state === "needs-info") return asksOf(read, waiting, issue);
	if (state === "needs-approval")
		return [await approvalOf(read, waiting, issue)];
	return mergeOf(read, waiting, issue, pulls);
}

async function waits(read: Read, milestone: string) {
	const [open, pulls] = await Promise.all([
		read.forge.open({ milestone }),
		read.forge.pulls(),
	]);
	const waiting = WAITING_STATES.flatMap((state) =>
		open.filter((i) => stateOf(i) === state),
	);
	const items = waiting.map((issue) => waitingOn(read, issue, pulls));
	return (await Promise.all(items)).flat();
}

function footOf(started: readonly Concert[]) {
	const work = started.reduce((sum, c) => sum + (c.workMs ?? 0), 0);
	const concerts = `${started.length} factory concert${started.length === 1 ? "" : "s"} started`;
	return `${concerts}, ${(work / MS_PER_HOUR).toFixed(1)} hours of work`;
}

async function dayOf(deps: Deps, span: Span, milestone: string): Promise<Day> {
	// The forge ignores a milestone it does not know and lists every issue.
	await milestoneIdOf(deps.forge, milestone);
	const asOf = localTime(deps.now());
	const login = await deps.forge.login();
	const read = { ...deps, span, login, issue: cachedIssues(deps.forge) };
	const concerts = await concertsBetween(deps.maestro, span.from, span.to);
	const started = concerts.filter((c) => within(span, c.startedAt));
	const moved = newestByTicket(concerts).map((n) => movedOf(read, n));
	const items = await Promise.all([
		shipped(read),
		Promise.all(moved).then((m) => m.flat()),
		marked(read),
		triaged(read, concerts),
		waits(read, milestone),
	]);
	return {
		project: PROJECT,
		date: span.date,
		asOf,
		mention: `@${login}`,
		items: items.flat(),
		foot: footOf(started),
	};
}

function asked(argv: readonly string[], now: number) {
	const { values } = parseArgs({
		args: [...argv],
		options: { date: { type: "string" }, milestone: { type: "string" } },
	});
	const date = values.date ?? yesterday(now);
	const span = spanOf(date);
	if (!span)
		throw new Error(
			`--date ${date} is no calendar date; give it as YYYY-MM-DD`,
		);
	return { span, milestone: values.milestone };
}

export async function digestDay(argv: readonly string[], deps: Deps) {
	let given: ReturnType<typeof asked>;
	try {
		given = asked(argv, deps.now());
	} catch (error) {
		deps.err(`digest day: ${message(error)}\n${USAGE}`);
		return EXIT_USAGE;
	}
	try {
		const milestone = milestoneOf(given.milestone, process.env);
		const day = await dayOf(deps, given.span, milestone);
		deps.out(JSON.stringify(day, null, 2));
		return 0;
	} catch (error) {
		deps.err(`digest day: ${message(error)}`);
		return EXIT_FAILED;
	}
}

if (import.meta.main) {
	try {
		loadEnvFile();
		process.exitCode = await digestDay(process.argv.slice(2), {
			forge: forge(),
			maestro: maestro(),
			now: Date.now,
			out: console.log,
			err: console.error,
		});
	} catch (error) {
		console.error(`digest day: ${message(error)}`);
		process.exitCode = EXIT_FAILED;
	}
}
