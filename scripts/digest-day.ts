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
} from "../.maestro/forge";
import { concertsBetween, isTriage, ticketOf } from "./factory/concerts";
import { type Concert, type Maestro, maestro } from "./factory/maestro";
import {
	type AskedQuestion,
	changesOf,
	closesOf,
	dataOf,
	decisionsOf,
	isAsked,
	isAsking,
	isReply,
	movesOf,
	type Point,
	parseTriage,
	questionCommentOf,
	questionsNamed,
	specCommentOf,
	ticketsOf,
} from "./factory/route";
import { message } from "./factory/text";

/** The name the digest gives this repository. */
export const PROJECT = "maestro";
// The account agents write as (docs/agents/issue-tracker.md).
const AGENT = "forge-bot";
const EXIT_FAILED = 1;
const EXIT_USAGE = 2;
const MS_PER_HOUR = 3_600_000;
const SHORT_SHA = 12;
const USAGE = "usage: bun scripts/digest-day.ts [--date YYYY-MM-DD]";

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

const labelled = (issue: Issue | undefined, scope: string) =>
	issue?.labels.find((l) => l.startsWith(`${scope}/`))?.slice(scope.length + 1);

const linkTo = ({ number, url }: Issue): Source => ({
	label: `#${number}`,
	url,
});

// What every item about `tickets` shares: their names, links to those the forge has and the first area among them.
async function about(read: Read, tickets: readonly number[]) {
	const issues = await Promise.all(tickets.map(read.issue));
	const areas = issues.map((i) => labelled(i, "area"));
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

// The newest concert of each ticket by `time`.
function newestByTicket(
	concerts: readonly Concert[],
	time: "startedAt" | "settledAt",
) {
	const byTicket = new Map<number, Concert>();
	for (const c of concerts.toSorted(
		(a, b) => (a[time] ?? 0) - (b[time] ?? 0),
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
	const state = labelled(issue, "state");
	if (!issue || issue.closed !== undefined || !state) return [];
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
async function ruledBy(
	read: Read,
	[number, concert]: [number, Concert],
): Promise<Of<"decided">[]> {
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

async function triaged(read: Read, concerts: readonly Concert[]) {
	const settled = concerts.filter(
		(c) => isTriage(c) && c.status === "ok" && within(read.span, c.settledAt),
	);
	const newest = newestByTicket(settled, "settledAt");
	return (await Promise.all(newest.map((n) => ruledBy(read, n)))).flat();
}

// What the items of one waiting ticket share.
type Waiting = Pick<Of<"waits">, "about" | "group"> & {
	number: number;
	title: string;
};

function titleItem(
	{ number, ...shared }: Waiting,
	source: Source,
	at: number | undefined,
	options: Of<"waits">["options"] = [],
): Of<"waits"> {
	return {
		kind: "waits",
		id: `waits-${number}`,
		at: at === undefined ? null : localTime(at),
		...shared,
		sources: [source],
		options,
		replied: null,
	};
}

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

// A later comment that asks nothing answers the questions it names as `Q<n>:`, else all of them. One that does not
// mention the tour manager is never read, so its question stays open and says why.
function replyTo(
	n: number,
	later: readonly Posted[],
	login: string,
): Pick<Of<"waits">, "replied" | "body"> {
	const replies = later.filter((c) => {
		const named = questionsNamed(c.body);
		return !named.length || named.includes(n);
	});
	const said = (c: Posted) => `${c.author}, ${localTime(c.at)}`;
	const read = replies.findLast((c) => isReply(c, login));
	if (read) return { replied: said(read) };
	const unread = replies.at(-1);
	return {
		replied: null,
		body:
			unread &&
			`${said(unread)}: a comment without a mention of @${login}, so the tour manager still waits.`,
	};
}

function questionItem(
	{ number, title: _, ...shared }: Waiting,
	{ n, ask, lead, options, recommend }: AskedQuestion,
	comment: Posted,
	reply: ReturnType<typeof replyTo>,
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
		...reply,
	};
}

function asksOf(
	waiting: Waiting,
	issue: Issue,
	comments: readonly Posted[],
	login: string,
): Of<"waits">[] {
	const asked = waitingQuestion(comments, login);
	if (!asked?.questions.length)
		return [titleItem(waiting, linkTo(issue), undefined)];
	const later = comments.filter(
		(c) => c.id > asked.comment.id && c.author !== login && !isAsking(c.body),
	);
	return asked.questions.map((q) =>
		questionItem(waiting, q, asked.comment, replyTo(q.n, later, login)),
	);
}

// A proposal issue has no spec comment and shows its moves in its body.
function approvalOf(
	waiting: Waiting,
	issue: Issue,
	comments: readonly Posted[],
) {
	const spec = specCommentOf(comments);
	const source = {
		label: `#${waiting.number}`,
		url: spec?.url ?? issue.url,
	};
	return titleItem(
		waiting,
		source,
		spec?.at,
		movesOf(spec?.body ?? issue.body),
	);
}

async function waitingOn(read: Read, issue: Issue): Promise<Of<"waits">[]> {
	const { number, title } = issue;
	const comments = await read.forge.commentsSince(0, number);
	const { links: _, ...shared } = await about(read, [number]);
	const waiting = { number, title, ...shared };
	if (issue.labels.includes("state/needs-approval"))
		return [approvalOf(waiting, issue, comments)];
	const asks = readable(read, `the spec comment of #${number}`, () =>
		asksOf(waiting, issue, comments, read.login),
	);
	return asks ?? [titleItem(waiting, linkTo(issue), undefined)];
}

async function waits(read: Read) {
	const states = ["state/needs-info", "state/needs-approval"];
	const found = await Promise.all(
		states.map(async (label) => {
			// The forge ignores a label it does not know and lists every issue.
			const open = await read.forge.open({ label });
			return open.filter((i) => i.labels.includes(label));
		}),
	);
	const items = found.flat().map((issue) => waitingOn(read, issue));
	return (await Promise.all(items)).flat();
}

function footOf(started: readonly Concert[]) {
	const work = started.reduce((sum, c) => sum + (c.workMs ?? 0), 0);
	const concerts = `${started.length} factory concert${started.length === 1 ? "" : "s"} started`;
	return `${concerts}, ${(work / MS_PER_HOUR).toFixed(1)} hours of work`;
}

async function dayOf(deps: Deps, span: Span): Promise<Day> {
	const asOf = localTime(deps.now());
	const login = await deps.forge.login();
	const read = { ...deps, span, login, issue: cachedIssues(deps.forge) };
	const concerts = await concertsBetween(deps.maestro, span.from, span.to);
	const started = concerts.filter((c) => within(span, c.startedAt));
	const moved = newestByTicket(started, "startedAt").map((n) =>
		movedOf(read, n),
	);
	const items = await Promise.all([
		shipped(read),
		Promise.all(moved).then((m) => m.flat()),
		marked(read),
		triaged(read, concerts),
		waits(read),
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

function spanAsked(argv: readonly string[], now: number) {
	const { values } = parseArgs({
		args: [...argv],
		options: { date: { type: "string" } },
	});
	const date = values.date ?? yesterday(now);
	const span = spanOf(date);
	if (!span)
		throw new Error(
			`--date ${date} is no calendar date; give it as YYYY-MM-DD`,
		);
	return span;
}

export async function digestDay(argv: readonly string[], deps: Deps) {
	let span: Span;
	try {
		span = spanAsked(argv, deps.now());
	} catch (error) {
		deps.err(`digest day: ${message(error)}\n${USAGE}`);
		return EXIT_USAGE;
	}
	try {
		deps.out(JSON.stringify(await dayOf(deps, span), null, 2));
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
