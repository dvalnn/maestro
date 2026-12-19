// One tick of the tour manager (docs/agents/factory.md, One tick): it routes settles, reviews an epic's stack, builds a
// ready ticket, triages one or holds a masterclass.
import { dlopen, FFIType, read } from "bun:ffi";
import { existsSync, mkdirSync, openSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { isTourSlug, TOUR_MAX_LENGTH } from "@maestro/core";
import {
	dotenvPath,
	forge,
	type Issue,
	loadEnvFile,
	type Pull,
	REQUEST_CHANGES,
	type Review,
	signingKeyOf,
} from "../../.maestro/forge";
import { childBody } from "../../.maestro/triage/spec-body";
import {
	busySlots,
	isPublish,
	isSlice,
	isStackReview,
	isTriage,
	listConcerts,
	masterclassTour,
	SLICE,
	type Slots,
	startPublish,
	startRange,
	startSlice,
	startTriage,
	tourOf,
} from "./concerts";
import { HALT, halt, openHalt } from "./halt";
import { type Conflicts, type Fix, landing } from "./land";
import {
	type Concert,
	checkMaestroVersion,
	maestro,
	type Report,
	type Result,
} from "./maestro";
import {
	masterclass,
	overdueMasterclass,
	routeMasterclass,
	writeUnreadSightings,
} from "./masterclass";
import {
	buildable,
	citedIn,
	isIntake,
	issueText,
	pick,
	snapshot,
	stateOf,
} from "./pick";
import {
	armIfLow,
	awaitsLanding,
	carryFix,
	DRAFT_PREFIX,
	epicData,
	land,
	landFix,
	rebase,
	republish,
	retitleBatch,
	settlePublish,
	unreviewed,
} from "./publish";
import {
	ATTEMPTS,
	askOf,
	type Change,
	type Child,
	childSectionsOf,
	commentOf,
	type Data,
	dataOf,
	encoreRequest,
	fingerprintLine,
	fixesRequest,
	isBrief,
	isFed,
	isReply,
	type Option,
	parseTriage,
	questionOf,
	type Restack,
	relabelled,
	repliesOf,
	replyHow,
	reportIssue,
	requestOf,
	restackComment,
	reviewComment,
	reviewRequest,
	type Spec,
	STACK_FIXES,
	type StackFix,
	specCommentOf,
	stackFixComment,
	stackReviewOf,
	type Triage,
	triaged,
	unresolvedOf,
	VERDICT_STATE,
} from "./route";
import { specOfBody } from "./spec-body";
import { message } from "./text";
import {
	ask,
	BASE,
	CLOSED,
	type Deps,
	type Entry,
	firstLine,
	move,
	type Options,
	partOf,
	pullOf,
	REPO,
	RETRIAGE,
	type Split,
	splitOf,
	startOf,
	type Tick,
	tipOf,
	UNCONTINUED,
	waitsForHand,
	whichWay,
	writeSpec,
} from "./tick";
import type { State } from "./transitions";

export { type Deps, HALT, type Options };

const EXIT_FAILED = 1;
const EXIT_USAGE = 2;
const LOCK_EX = 2;
const LOCK_NB = 4;
/** Linux's EWOULDBLOCK, which is EAGAIN. */
const EWOULDBLOCK = 11;
function requireSlug(milestone: string): void {
	if (isTourSlug(masterclassTour(milestone))) return;
	throw new Error(
		`${MILESTONE_KEY} or --milestone takes a slug of at most ${TOUR_MAX_LENGTH - masterclassTour("").length} characters, not '${milestone}'\nWrite it as lower-case words joined by hyphens, such as factory-self-build: a tour is <milestone>.i<issue>`,
	);
}
const MILESTONE_KEY = "MAESTRO_TM_MILESTONE";
/** How a slice's agent reports it blocked (ADR 0012). */
const BLOCKED = "blocked:";
/** The states a slice's settle is routed in; on an issue the owner moved elsewhere it is parked. */
const BUILDING: readonly State[] = ["in-progress", "ready-for-agent"];
/** The states a landed slice's publish is routed in; `in-review` is where a tick cut before it recorded the PR left it. */
const PUBLISHING: readonly (State | undefined)[] = ["in-progress", "in-review"];

/**
 * Takes an exclusive `flock` on `path`, false when another holder has it. The descriptor stays open, holding the
 * lock, until the process exits.
 * @throws Error when `flock` fails for any other reason.
 */
export function lock(path: string): boolean {
	const libc = dlopen("libc.so.6", {
		flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
		__errno_location: { args: [], returns: FFIType.ptr },
	});
	if (libc.symbols.flock(openSync(path, "w"), LOCK_EX | LOCK_NB) === 0)
		return true;
	const errno = read.i32(libc.symbols.__errno_location() ?? 0, 0);
	if (errno === EWOULDBLOCK) return false;
	throw new Error(`cannot lock ${path}: errno ${errno}`);
}

/** The milestone's open issues with their data, or undefined once it halted on data it cannot read. */
async function load(tick: Tick): Promise<Entry[] | undefined> {
	const issues = (await tick.forge.open({ milestone: tick.milestone })).filter(
		(i) => i.milestone === tick.milestoneId,
	);
	const entries: Entry[] = [];
	for (const issue of issues) {
		const comments = await tick.forge.comments(issue.number);
		try {
			const data = dataOf(specCommentOf(comments)?.body ?? "");
			entries.push({ issue, comments, data });
		} catch (error) {
			await halt(
				tick,
				`#${issue.number} has a malformed maestro-tm-data line`,
				`The maestro-tm-data line of #${issue.number}'s spec comment cannot be read:`,
				message(error),
				"Fix the line, or delete the spec comment.",
			);
			return undefined;
		}
	}
	return entries;
}

/** The settled triage, or what went wrong with it. */
function triageOf(result: Result): Triage | string {
	if (result.status !== "ok")
		return `settled ${result.status}: ${result.reason ?? "no reason given"}`;
	try {
		return parseTriage(result.outputs.triage);
	} catch (error) {
		return `gave a malformed triage: ${message(error)}`;
	}
}

/** The labels of an issue closed without being done. */
const NOT_DONE = ["state/wontfix", "state/duplicate"];

/** The ask of a `needs-info` for duplicate `number` whose `original` tracks nothing, undefined when it tracks it. */
function untracked(number: number, original: number, found?: Issue) {
	const head = `Triage found #${number} a duplicate of #${original}, which`;
	const tail = `so nothing live tracks it.`;
	if (!found)
		return `${head} does not exist, ${tail} Name the original, or say what to do with #${number}.`;
	const label =
		found.closed !== undefined &&
		NOT_DONE.find((l) => found.labels.includes(l));
	return (
		label &&
		`${head} is closed as \`${label}\`, ${tail} Reopen #${original}, or say what to do with #${number}.`
	);
}

/**
 * `result`, or a `needs-info` asking the owner where the request lives when it is a duplicate of an issue that does
 * not exist or is closed as `wontfix` or `duplicate`, which tracks nothing.
 */
async function liveOriginal(tick: Tick, number: number, result: Triage) {
	const { duplicateOf: original, ...rest } = result;
	if (result.verdict !== "duplicate" || original === undefined) return result;
	const found = await tick.forge.issue(original).catch(() => undefined);
	const ask = untracked(number, original, found);
	if (!ask) return result;
	const question = { ask, options: [], context: [] };
	return { ...rest, verdict: "needs-info" as const, questions: [question] };
}

/**
 * Posts the questions of `data`'s routed result on `number`, sets its labels, closes a duplicate, then clears
 * `pending`.
 */
async function apply(tick: Tick, number: number, data: Data, result: Triage) {
	const state = VERDICT_STATE[result.verdict];
	if (result.questions.length)
		await ask(
			tick,
			number,
			questionOf(
				result.questions,
				replyHow(result.questions, tick.login),
				result.ahead,
			),
		);
	const { labels } = await tick.forge.issue(number);
	await tick.forge.setLabels(number, triaged(labels, result));
	if (result.verdict === "duplicate")
		await tick.forge.edit(number, { closed: true });
	await writeSpec(tick, number, state, { ...data, pending: undefined });
	tick.say(`routed #${number} to ${state}`);
}

/** Whether `data`'s spec is the one a stale bounce took off `ready-for-agent`. */
const isApproved = ({ approved, version }: Data) =>
	approved !== undefined && approved === version;

/** Routes triage `concert`'s settle onto `issue` (factory.md, Routing a settle), and returns false when it halted. */
async function settle(tick: Tick, { issue, data }: Entry, concert: Concert) {
	const { id } = concert;
	const triaged = triageOf(await tick.maestro.result(id));
	const live =
		typeof triaged === "string"
			? triaged
			: await liveOriginal(tick, issue.number, triaged);
	const approved = isApproved(data) ? data.result : undefined;
	const reapproved =
		typeof live !== "string" && live.kept === true && approved !== undefined;
	// A kept spec builds as the owner approved it, word for word.
	const result =
		reapproved && approved
			? { ...approved, verdict: "ready-for-agent" as const, questions: [] }
			: live;
	const state = stateOf(issue) ?? "needs-triage";
	if (typeof result === "string") {
		const [what, ...why] = result.split(": ");
		// The replies it was fed go to the next triage again, since an encore continues the last ok one.
		await writeSpec(tick, issue.number, state, {
			...data,
			concert: id,
			read: undefined,
		});
		await halt(
			tick,
			`triage of #${issue.number} ${what}`,
			`The triage concert \`${id}\` of #${issue.number} ${what}:`,
			why.join(": "),
			`Read it with \`maestro ls ${id}\`. The next tick triages #${issue.number} again.`,
		);
		return false;
	}
	const routed: Data = {
		...data,
		...UNCONTINUED,
		concert: id,
		triage: id,
		result,
		version: (data.version ?? 0) + 1,
		specBase: concert.base,
		approved: undefined,
		// A new result is a new split, so the children the last one filed do not carry over.
		filed: undefined,
	};
	if (reapproved)
		await ask(
			tick,
			issue.number,
			questionOf(
				[
					{
						ask: `Triage found the approved spec v${data.version} still holds against current main, so v${routed.version} keeps it as approved.`,
						options: [],
						context: [],
					},
				],
				"No reply needed: the next tick builds it.",
			),
			data.read,
		);
	await writeSpec(tick, issue.number, VERDICT_STATE[result.verdict], {
		...routed,
		pending: true,
	});
	await apply(tick, issue.number, routed, result);
	return true;
}

/** Files each of `texts` as a `needs-triage` bug found by `issue`, unless an open issue carries it (factory.md, Stack review). */
async function fileReports(tick: Tick, issue: Issue, texts: readonly string[]) {
	const bodies = (await tick.forge.open({})).map((i) => i.body);
	for (const text of texts) {
		const line = fingerprintLine(text);
		if (bodies.some((b) => b.includes(line))) continue;
		const filed = reportIssue(text, issue.number);
		const number = await tick.forge.file({
			...filed,
			milestone: issue.milestone,
			labels: ["state/needs-triage", "kind/bug"],
		});
		bodies.push(filed.body);
		tick.say(`filed #${number}, found by #${issue.number}`);
	}
}

const YOUR_CHOICE = "your choice";
const BLOCKED_OPTIONS: Option[] = [
	{ label: "`ready-for-agent`", text: "continue with my answer" },
	RETRIAGE,
];

/** The blocked agent's question: its reason is shown once, under the spec comment's Last failure. */
const BLOCKED_ASK =
	"The build stopped on the reason under Last failure in the spec comment. How should it go on?";

/** Asks the owner about issue `number`'s blocked build, answered by a reply (factory.md, Rules, Build: Blocked). */
async function block(tick: Tick, number: number) {
	const questions = [
		{ ask: BLOCKED_ASK, options: BLOCKED_OPTIONS, context: [] },
	];
	await ask(
		tick,
		number,
		questionOf(questions, replyHow(questions, tick.login, YOUR_CHOICE)),
	);
}

/**
 * Halts the tour manager on slice `id` of `entry` that failed to run, requeuing the ticket to `ready-for-agent` with
 * its attempts kept and no concert to continue (factory.md, Rules, Policy: Halt).
 */
async function haltSlice(
	tick: Tick,
	{ issue, data }: Entry,
	id: string,
	reason: string,
) {
	await move(tick, issue.number, "ready-for-agent");
	await writeSpec(tick, issue.number, "ready-for-agent", {
		...data,
		concert: id,
		failure: reason,
		...UNCONTINUED,
	});
	await halt(
		tick,
		`slice of #${issue.number} could not run`,
		`The slice concert \`${id}\` of #${issue.number} could not run:`,
		reason,
		`Read it with \`maestro ls ${id}\`. The ticket is back in \`ready-for-agent\` with its attempts kept.`,
	);
}

/**
 * Routes unlanded slice `id` of `entry` by its outcome (factory.md, Rules, Build): `blocked:` to `needs-info` asking
 * its question; any other `failed` halts the tour manager; `rejected` spends an attempt. One routed to `needs-info` is
 * the concert to continue; a retry is fresh. Returns false when it halted.
 */
async function fail(
	tick: Tick,
	entry: Entry,
	id: string,
	status: string,
	reason: string,
) {
	const { issue, data } = entry;
	const blocked = status === "failed" && reason.startsWith(BLOCKED);
	if (status === "failed" && !blocked) {
		await haltSlice(tick, entry, id, reason);
		return false;
	}
	const attempts = (data.attempts ?? 0) + (blocked ? 0 : 1);
	const waits = blocked || attempts >= ATTEMPTS;
	const state = waits ? "needs-info" : "ready-for-agent";
	if (blocked) await block(tick, issue.number);
	await move(tick, issue.number, state);
	await writeSpec(tick, issue.number, state, {
		...data,
		concert: id,
		attempts: attempts || undefined,
		failure: reason,
		...(waits ? { encore: id } : UNCONTINUED),
	});
	tick.say(`routed #${issue.number}'s slice to ${state}: ${reason}`);
	return true;
}

/**
 * Routes slice `id`'s settle onto `entry` (factory.md, Routing a settle); its reports wait for a masterclass. False
 * when it halted.
 */
async function settleSlice(tick: Tick, entry: Entry, id: string) {
	const result = await tick.maestro.result(id);
	if (result.status === "ok") return land(tick, entry, id);
	const reason = result.reason ?? `settled ${result.status}`;
	return fail(tick, entry, id, result.status, reason);
}

/** The concerts of `issue`'s tour, newest first. */
const onTour = (tick: Tick, issue: Issue) => {
	const tour = tourOf(tick.milestone, issue.number);
	return tick.concerts.filter((c) => c.tour === tour);
};

/**
 * The newest triage, slice or stack review of `entry`'s tour the tick has yet to route; none while it runs. A split
 * epic builds no slice of its own, so its slices are stack fixes, routed by `settleFix`.
 */
function unrouted(tick: Tick, { issue, data }: Entry) {
	const concert = onTour(tick, issue).find(
		(c) => (isSlice(c) && !data.filed) || isTriage(c) || isStackReview(c),
	);
	if (concert?.status === "running") return undefined;
	return concert?.id === data.concert ? undefined : concert;
}

/** Whether no concert of `issue`'s tour runs, so a step may triage, build, bounce or queue it. */
function idle(tick: Tick, issue: Issue) {
	return !onTour(tick, issue).some((c) => c.status === "running");
}

/** Whether `issue` is still where `concert` left it: being built for a slice, in intake for a triage. */
function expected(concert: Concert, issue: Issue) {
	const state = stateOf(issue);
	if (!isSlice(concert)) return isIntake(issue);
	return state !== undefined && BUILDING.includes(state);
}

/**
 * Routes `concert` without applying it, since the owner moved `entry` during its run: asks which way, moves the issue
 * to `needs-info`, then marks it routed. A slice is kept as `parked`; a triage's verdict is dropped, since a triage is
 * cheap and its verdict stale.
 */
async function park(tick: Tick, { issue, data }: Entry, concert: Concert) {
	const slice = isSlice(concert);
	const lead = slice
		? `The slice concert \`${concert.id}\` settled after this ticket was moved, so its result is parked.`
		: `Triage \`${concert.id}\` settled after this ticket was moved, so its verdict is not applied.`;
	const options = slice
		? [
				{ label: "`in-progress`", text: "apply the parked result" },
				{ label: "`ready-for-agent`", text: "build it again" },
				RETRIAGE,
			]
		: [RETRIAGE];
	await ask(tick, issue.number, whichWay(lead, options));
	await move(tick, issue.number, "needs-info");
	await writeSpec(tick, issue.number, "needs-info", {
		...data,
		encore: undefined,
		concert: concert.id,
		...(slice ? { parked: concert.id } : await dropped(tick, concert.id)),
	});
	tick.say(`parked #${issue.number}'s concert ${concert.id} in needs-info`);
}

/** The data a dropped triage `id` leaves: no stale result, and `id` as the triage to continue when it settled ok. */
async function dropped(tick: Tick, id: string): Promise<Data> {
	const ok = typeof triageOf(await tick.maestro.result(id)) !== "string";
	return { result: undefined, ...(ok ? { triage: id } : {}) };
}

/**
 * Routes the parked concert of `entry` once the owner chose: applies it in `in-progress`, waits in `needs-info`, and
 * clears it on any other move; false when it halted.
 */
async function unpark(tick: Tick, entry: Entry, parked: string) {
	const { issue } = entry;
	const state = stateOf(issue) ?? "needs-triage";
	if (state === "needs-info") return true;
	const data = { ...entry.data, parked: undefined };
	if (state === "in-progress")
		return settleSlice(tick, { ...entry, data }, parked);
	await writeSpec(tick, issue.number, state, data);
	tick.say(`cleared #${issue.number}'s parked concert ${parked}`);
	return true;
}

/** The split epic `entry` files, none while it has filed no children. */
const splitOfEpic = ({ issue, data }: Entry): Split | undefined =>
	data.filed && { epic: issue.number, filed: data.filed };

/** A stack review's findings as Markdown: its review, else the findings its verdict blocks on. */
const findingsText = ({ review, blocking = [] }: Report) =>
	review ?? blocking.map((b) => `- ${b}`).join("\n");

/**
 * Says what becomes of the findings of stack review `id` of `epic`: they go to a stack fix while the `tip` of its batch
 * PR is open and `spent` of the stack fixes leaves one, else each is filed as an issue.
 */
async function routeFindings(
	tick: Tick,
	epic: Issue,
	id: string,
	tip: Entry | undefined,
	spent: number,
) {
	const report = await tick.maestro.report(id);
	const review = findingsText(report);
	if (tip && spent < STACK_FIXES) {
		await ask(
			tick,
			epic.number,
			reviewComment(
				id,
				review,
				"Its findings go to a stack fix, a new commit on top of the batch.",
			),
		);
		return;
	}
	const why = tip
		? `The ${STACK_FIXES} stack fixes are spent`
		: "The tip of its PR is not open to take a stack fix";
	await ask(
		tick,
		epic.number,
		reviewComment(id, review, `${why}, so each finding is filed as an issue.`),
	);
	await fileReports(tick, epic, report.blocking ?? []);
}

/** The title of the halt stack review `result` raises, none when it settled ok or rejected with a lens delivered. */
function reviewHalt(result: Result) {
	if (result.status === "rejected" && result.outputs.delivered === 0)
		return "delivered no review";
	if (result.status === "ok" || result.status === "rejected") return undefined;
	return "failed";
}

/**
 * Routes stack review `id` of epic `entry` (factory.md, Routing a settle): an ok one is recorded, and the sync frees
 * and arms its batch PR, unless the PR's head moved during the review, which clears the review to run again; a rejected one some lens delivered routes its findings, any other halts and runs again once the
 * halt closes. Returns false when it halted.
 */
async function settleReview(
	tick: Tick,
	entry: Entry,
	id: string,
	entries: Entry[],
) {
	const { issue, data } = entry;
	const state = stateOf(issue) ?? "in-progress";
	const result = await tick.maestro.result(id);
	const halted = reviewHalt(result);
	if (halted) {
		await writeSpec(tick, issue.number, state, {
			...data,
			concert: id,
			stackReview: undefined,
		});
		await halt(
			tick,
			`stack review of #${issue.number} ${halted}`,
			`The stack review \`${id}\` of #${issue.number} settled ${result.status}:`,
			result.reason ?? "no reason given",
			`Read it with \`maestro ls ${id}\`. Closing this issue runs the review again.`,
		);
		return false;
	}
	if (result.status === "ok" && (await headMoved(tick, entry))) {
		// A publish replaced the head while the review ran, so it passed commits it did not read.
		await writeSpec(tick, issue.number, state, {
			...unreviewed(data),
			concert: id,
		});
		tick.say(`#${issue.number}'s batch PR moved during stack review ${id}`);
		return true;
	}
	const rejected = result.status === "rejected";
	if (rejected)
		await routeFindings(
			tick,
			issue,
			id,
			await tipEntry(tick, entry, entries),
			data.stackFix?.attempts ?? 0,
		);
	await writeSpec(tick, issue.number, state, {
		...data,
		concert: id,
		stackReview: id,
		findings: rejected ? id : undefined,
	});
	tick.say(`routed #${issue.number}'s stack review ${id}: ${result.status}`);
	return true;
}

/** The entry among `entries` of the tip of epic `entry`'s batch PR, if it is open. */
async function tipEntry(tick: Tick, entry: Entry, entries: readonly Entry[]) {
	const split = splitOfEpic(entry);
	const pull =
		split && pullOf(await tick.forge.pulls(), entry.issue.number, split);
	const tip = pull && tipOf(split, childSectionsOf(pull.body));
	return entries.find((e) => e.issue.number === tip);
}

/** Whether epic `entry`'s open batch PR has a head other than the one its stack review read. */
async function headMoved(tick: Tick, entry: Entry) {
	const split = splitOfEpic(entry);
	const pull =
		split && pullOf(await tick.forge.pulls(), entry.issue.number, split);
	return !!pull && pull.sha !== entry.data.reviewHead;
}

/**
 * Pushes the commits of ok restack `restack` as batch PR `pull`'s. Gives `"failed"` when the concert did not settle ok,
 * the PR moved since or its tip is not open, else what the push left of the review: a batch whose review passed (its PR
 * is no draft), and whose fix is small, keeps it, and the fix is posted on the PR first, so a kill leaves a trace of it
 * (the push may then not have landed). Any other batch whose review ran has it cleared first, and its PR drafted, so
 * the stack review reads the restacked commits and no armed PR merges them unseen. All come before the push, so a tick
 * killed after it leaves the PR held and a tick killed before it redoes the restack. False when it halted.
 */
async function pushRestack(
	tick: Tick,
	{ issue, data }: Entry,
	entries: readonly Entry[],
	restack: Restack & { concert: string },
	pull: Pull,
	split: Split,
) {
	const { head, main, concert } = restack;
	const tip = entries.find(
		(e) => e.issue.number === tipOf(split, childSectionsOf(pull.body)),
	);
	const subject = tip?.data.result?.spec?.subject;
	const ok =
		(await tick.maestro.has(concert)) &&
		(await tick.maestro.result(concert)).status === "ok";
	if (pull.sha !== head) return "moved";
	if (!tip || !subject || !ok) return "failed";
	const answered =
		stackReviewOf(data).kind !== "none" && !pull.title.startsWith(DRAFT_PREFIX);
	let fix: Fix | undefined;
	const done = await republish(tick, tip, pull, concert, {
		base: main,
		recreate: async (dir) => {
			const changes = await tick.maestro.changeset(concert);
			const made = changes
				? await tick.landing.restack(
						dir,
						head,
						main,
						changes,
						await tick.maestro.rejected(concert),
					)
				: "refused";
			if (typeof made === "object") fix = made.fix;
			return made;
		},
		before: async () => {
			if (answered && fix?.small) {
				if (fix.diff.trim())
					await tick.forge.comment(
						pull.number,
						restackComment(concert, head, main, fix.diff),
					);
				return;
			}
			// The epic first, so every partial state leaves the PR drafted; a rerun finishes the clear.
			if (data.stackReview !== undefined)
				await writeSpec(
					tick,
					issue.number,
					stateOf(issue) ?? "in-progress",
					unreviewed(data),
				);
			await dropFindings(tick, issue.number, data);
			await retitleBatch(tick, split);
		},
	});
	if (!done) return false;
	if (typeof done !== "object" || !("commit" in done) || !fix) return "failed";
	return { fix, answered, commit: done.commit };
}

/**
 * Says on the comment of epic `epic`'s stack review whose findings `data` holds that they are dropped, as a restack's
 * new commits get a new review. The rewrite of the comment is idempotent, so a tick killed after it reruns.
 */
async function dropFindings(
	tick: Tick,
	epic: number,
	{ findings }: Data,
	cause: "restacked" | "moved" = "restacked",
) {
	if (!findings) return;
	const outcome = `Dropped: the batch ${cause === "moved" ? "moved" : "was restacked"}, and a new stack review reads it.`;
	const comment = (await tick.forge.comments(epic)).find((c) =>
		c.body.startsWith(`### Stack review · \`${findings}\``),
	);
	if (!comment) return;
	const lines = comment.body.trimEnd().split("\n");
	await tick.forge.editComment(
		comment.id,
		[...lines.slice(0, -1), outcome, ""].join("\n"),
	);
	tick.say(
		`#${epic}'s unanswered stack review findings were dropped by its ${cause === "moved" ? "move" : "restack"}`,
	);
}

/** What a restack's push left: whether the review was `answered`, the `fix` and the pushed `commit`. */
type Pushed = { answered: boolean; fix: Fix; commit: string };

/** Whether a restack's push left the review of an answered batch alone: its fix was small. */
const keeps = ({ answered, fix }: Pushed) => answered && fix.small;

/**
 * `data` of an epic after its restack `restack` settled: pushed, it holds no review unless the fix was small, which
 * covers the pushed commit, and the
 * files of a large fix of an answered review for the review to read, none when a rejected apply had no resolver, so the
 * review is in full; any other holds what it did. Neither this head nor
 * `main` is restacked again.
 */
function afterRestack(data: Data, restack: Restack, pushed?: Pushed): Data {
	const { head, main } = restack;
	if (!pushed) return { ...data, restack: { head, main } };
	// The restack rewrote the head's commit, which is the stack fix commit when the head was.
	const carried = carryFix(data, head, pushed.commit);
	if (keeps(pushed)) {
		// A small fix is a reviewed push: the review covers its commit as it covered the head it fixed.
		const reviewHead =
			data.reviewHead === head ? pushed.commit : data.reviewHead;
		return { ...carried, reviewHead, restack: { head, main } };
	}
	const fixed = pushed.answered ? pushed.fix.files : undefined;
	return { ...unreviewed(carried), restack: { head, main, fixed } };
}

/**
 * Says what became of the restack of epic `issue`'s batch PR `pull`, which `done` is the push of: it waits for a rebase
 * by hand, or was restacked, and a PR that keeps its review is armed again, as a rebase does.
 */
async function announceRestack(
	tick: Tick,
	issue: Issue,
	pull: Pull,
	done: "moved" | "failed" | Pushed,
) {
	if (done === "failed") waitsForHand(tick, pull);
	if (typeof done !== "object") return;
	tick.say(
		`#${issue.number}'s batch PR conflicted with main, restacked as its commits in a line`,
	);
	if (keeps(done))
		await armIfLow(tick, pull.number, [...childSectionsOf(pull.body).keys()]);
}

/**
 * Routes the settle of the restack `id` of epic `entry`'s batch PR (factory.md, Routing a settle): an ok one is pushed
 * as the PR's commits, any other leaves the PR waiting for a rebase by hand. Either way this head and `main` are not
 * restacked again. False when it halted.
 */
async function settleRestack(
	tick: Tick,
	entry: Entry,
	entries: readonly Entry[],
	restack: Restack,
	id: string,
) {
	if (tick.concerts.find((c) => c.id === id)?.status === "running") return true;
	const { issue, data } = entry;
	const split = splitOfEpic(entry);
	const pull = split && pullOf(await tick.forge.pulls(), issue.number, split);
	const done =
		split && pull
			? await pushRestack(
					tick,
					entry,
					entries,
					{ ...restack, concert: id },
					pull,
					split,
				)
			: "failed";
	if (done === false) return false;
	const pushed = typeof done === "object" ? done : undefined;
	await writeSpec(
		tick,
		issue.number,
		stateOf(issue) ?? "in-progress",
		afterRestack(data, restack, pushed),
	);
	if (pull) await announceRestack(tick, issue, pull, done);
	return true;
}

/**
 * Lands ok stack fix `running`, concert `concert`, of an epic as a new commit on its batch PR `pull`: the `commit`,
 * `"failed"` when the fix did not settle ok or its landing check failed, `"moved"` when the PR's head is neither the one
 * the fix was cut at nor the commit it recorded, or moved as the fix was pushed, and false when it halted. A PR already at the recorded commit was pushed by a tick cut
 * before it routed the fix.
 */
async function landedFix(
	tick: Tick,
	entry: Entry,
	fix: StackFix,
	{ head, commit }: NonNullable<StackFix["running"]>,
	concert: string,
	pull: Pull | undefined,
) {
	if ((await tick.maestro.result(concert)).status !== "ok") return "failed";
	if (commit && pull?.sha === commit) return { commit };
	if (pull?.sha !== head) return "moved";
	const recorded = async (made: string) =>
		writeSpec(tick, entry.issue.number, stateOf(entry.issue) ?? "in-progress", {
			...entry.data,
			stackFix: { ...fix, running: { concert, head, commit: made } },
		});
	const made = await landFix(tick, entry, concert, pull, recorded);
	return typeof made === "string" && made !== "failed" && made !== "moved"
		? { commit: made }
		: made;
}

/**
 * Files the findings of stack review `id` of `epic`, which its spent stack fixes left standing, as issues, and keeps
 * its PR a draft for the owner.
 */
async function fileSpentFindings(tick: Tick, epic: Issue, id: string) {
	await ask(
		tick,
		epic.number,
		`The ${STACK_FIXES} stack fixes left the findings of stack review \`${id}\` standing, so each is filed as an issue.`,
	);
	await fileReports(tick, epic, (await tick.maestro.report(id)).blocking ?? []);
}

/**
 * Routes the settle of the stack fix of epic `entry` (factory.md, Routing a settle): an ok one is pushed as a new commit
 * on the batch PR, which the stack review reads again, any other pushes nothing and leaves the findings for the next
 * fix, or for issues once the fixes are spent. False when it halted.
 */
async function settleFix(tick: Tick, entry: Entry, fix: StackFix) {
	const { running } = fix;
	if (!running) return true;
	const concert = running.concert ?? startedFix(tick, entry);
	if (concert === undefined) return settledNothing(tick, entry, fix);
	if (tick.concerts.find((c) => c.id === concert)?.status === "running")
		return true;
	const { issue } = entry;
	const split = splitOfEpic(entry);
	const pull = split && pullOf(await tick.forge.pulls(), issue.number, split);
	const landed = await landedFix(tick, entry, fix, running, concert, pull);
	if (landed === false) return false;
	if (typeof landed === "object" && pull)
		return recordLandedFix(tick, entry, fix, pull, concert, landed.commit);
	return settledNothing(tick, entry, fix, concert);
}

/**
 * Routes a stack fix of epic `entry` that pushed nothing, its `concert` if it started one: its attempt stays spent, and
 * the standing findings are filed once the attempts are.
 */
async function settledNothing(
	tick: Tick,
	{ issue, data }: Entry,
	fix: StackFix,
	concert?: string,
) {
	// Filed first: a tick cut before the write below reruns this settle, and `fileReports` skips what it filed.
	if (fix.attempts >= STACK_FIXES && data.findings)
		await fileSpentFindings(tick, issue, data.findings);
	const routed = concert ? [...(fix.routed ?? []), concert] : fix.routed;
	await writeSpec(tick, issue.number, stateOf(issue) ?? "in-progress", {
		...data,
		stackFix: { ...fix, routed, running: undefined },
	});
	tick.say(
		`#${issue.number}'s stack fix ${concert ?? "that never started"} pushed nothing`,
	);
	return true;
}

/** Says on `pull` that stack fix `concert` of epic `entry` landed as `commit`, and records it, so the stack review runs again. */
async function recordLandedFix(
	tick: Tick,
	{ issue, data }: Entry,
	fix: StackFix,
	pull: Pull,
	concert: string,
	commit: string,
) {
	const { draft, notice } = await tick.maestro.report(concert);
	await tick.forge.comment(
		pull.number,
		stackFixComment(concert, commit, notice),
	);
	await writeSpec(tick, issue.number, stateOf(issue) ?? "in-progress", {
		...unreviewed(data),
		stackFix: {
			attempts: fix.attempts,
			routed: [...(fix.routed ?? []), concert],
			landed: commit,
			draft: fix.draft || draft || undefined,
		},
	});
	tick.say(
		`#${issue.number}'s stack fix ${concert} landed as ${commit.slice(0, 12)}`,
	);
	return true;
}

/**
 * The concert of the stack fix of epic `entry` that a tick cut before it recorded it left on the tour: an epic builds
 * no slice of its own, so the newest slice that was not on the tour when the fix started. None when the fix never started.
 */
function startedFix(tick: Tick, { issue, data }: Entry) {
	const routed = data.stackFix?.routed ?? [];
	// No base is compared: maestro lists none for a concert whose config cannot be read.
	return onTour(tick, issue).find((c) => isSlice(c) && !routed.includes(c.id))
		?.id;
}

/** The settle of the restack or stack fix epic `entry` waits on, if it records one: whether the tick goes on. */
function settleBatchWork(tick: Tick, entry: Entry, entries: readonly Entry[]) {
	const { restack, stackFix } = entry.data;
	if (restack?.concert)
		return settleRestack(tick, entry, entries, restack, restack.concert);
	return stackFix?.running ? settleFix(tick, entry, stackFix) : undefined;
}

/**
 * Routes one issue's newest concert the tick has not routed yet, or its parked one, its restack, or the publish of its
 * landed slice; false when it halted.
 */
async function routeOne(tick: Tick, entry: Entry, entries: Entry[]) {
	if (entry.data.parked) return unpark(tick, entry, entry.data.parked);
	const batch = settleBatchWork(tick, entry, entries);
	if (batch) return batch;
	const { publish } = entry.data;
	// A tick cut before it recorded its publish leaves it on the tour, cut at the commit.
	const started =
		publish?.concert ??
		onTour(tick, entry.issue).find(
			(c) => isPublish(c) && c.base === publish?.commit,
		)?.id;
	// A publish left behind by a ticket the owner moved is no one's to route.
	// An `in-review` ticket still holds its publish only when a tick was cut after it moved the ticket, whether or not a publish concert ran.
	const state = stateOf(entry.issue);
	if (
		publish &&
		PUBLISHING.includes(state) &&
		(started || state === "in-review")
	)
		return settlePublish(tick, entry, { ...publish, concert: started });
	const concert = unrouted(tick, entry);
	if (!concert) return true;
	if (isStackReview(concert))
		return settleReview(tick, entry, concert.id, entries);
	if (!expected(concert, entry.issue)) {
		await park(tick, entry, concert);
		return true;
	}
	return isSlice(concert)
		? settleSlice(tick, entry, concert.id)
		: settle(tick, entry, concert);
}

/** Routes each issue's settles, then the newest concert when it is a masterclass; false when it halted. */
async function route(tick: Tick, entries: Entry[]) {
	for (const entry of entries)
		if (!(await routeOne(tick, entry, entries))) return false;
	await routeMasterclass(tick);
	return true;
}

const scopeOf = (label: string) => label.split("/")[0];

/**
 * The number of child `child` of `epic`: the issue `recorded` for its position, else an open issue of `entries` with its
 * title and `Part of` line that no earlier child holds (`taken`), else a new one. Gives a reused open issue any label
 * scope it lacks.
 */
async function fileChild(
	{ forge }: Tick,
	epic: Issue,
	child: Child,
	entries: Entry[],
	recorded: number | undefined,
	taken: readonly number[],
) {
	const head = partOf(epic.number);
	const kinds = epic.labels.filter(
		(l) => l.startsWith("kind/") && l !== "kind/epic",
	);
	const labels = ["state/ready-for-agent", ...kinds];
	const open = entries.find(({ issue }) =>
		recorded === undefined
			? issue.title === child.title &&
				firstLine(issue.body) === head &&
				!taken.includes(issue.number)
			: issue.number === recorded,
	)?.issue;
	if (recorded !== undefined && !open) return recorded;
	if (!open)
		return forge.file({
			title: child.title,
			body: `${head}\n\n${childBody(child)}`,
			milestone: epic.milestone,
			labels,
		});
	const missing = labels.filter(
		(l) => !open.labels.some((has) => scopeOf(has) === scopeOf(l)),
	);
	if (missing.length)
		await forge.setLabels(open.number, [...open.labels, ...missing]);
	return open.number;
}

/**
 * Makes `number` depend on each earlier child in `filed` that `dependsOn` names, and returns a note for each position it
 * skips. A forward link would deadlock the stack, where each child waits on the one before it.
 */
async function linkEarlier(
	tick: Tick,
	number: number,
	dependsOn: number[],
	filed: number[],
) {
	const skipped: string[] = [];
	// `filed` ends at `number`, so a position is an earlier child only when it indexes a filed issue before it.
	const own = filed.length - 1;
	for (const blocker of dependsOn) {
		if (blocker >= 0 && blocker < own)
			await tick.forge.depend(number, filed[blocker] as number);
		else skipped.push(`#${number} on position ${blocker}`);
	}
	return skipped;
}

/**
 * Files approved split `epic`'s children with their dependencies, then moves it to `in-progress`. Each child's issue is
 * recorded in the epic's data as it is filed, and a recorded child is not filed again.
 */
async function fileSplit(tick: Tick, { issue, data }: Entry, entries: Entry[]) {
	const recorded = data.filed ?? [];
	const filed: number[] = [];
	const skipped: string[] = [];
	for (const [i, child] of (data.result?.children ?? []).entries()) {
		const taken = [...recorded, ...filed];
		const number = await fileChild(
			tick,
			issue,
			child,
			entries,
			recorded[i],
			taken,
		);
		filed.push(number);
		if (recorded[i] === undefined)
			await writeSpec(tick, issue.number, "ready-for-agent", {
				...data,
				filed: [...filed, ...recorded.slice(filed.length)],
			});
		skipped.push(...(await linkEarlier(tick, number, child.dependsOn, filed)));
	}
	await writeSpec(tick, issue.number, "in-progress", {
		...data,
		filed,
	});
	const { labels } = await tick.forge.issue(issue.number);
	await tick.forge.setLabels(
		issue.number,
		relabelled(labels, ["state", "kind"], ["state/in-progress", "kind/epic"]),
	);
	const skips = skipped.length
		? `; skipped dependencies: ${skipped.join(", ")}`
		: "";
	tick.say(`filed #${issue.number}'s children: ${filed.join(", ")}${skips}`);
}

/** Closes epic `issue` once every child in `filed` has closed (factory.md, Rules, Triage: Splits). */
async function closeEpic(
	tick: Tick,
	issue: Issue,
	filed: number[],
	entries: Entry[],
) {
	if (entries.some((e) => filed.includes(e.issue.number))) return;
	const children = await Promise.all(filed.map((n) => tick.forge.issue(n)));
	if (children.some((c) => c.closed === undefined)) return;
	await tick.forge.edit(issue.number, { closed: true });
	tick.say(`closed epic #${issue.number}, its children all closed`);
}

/**
 * Sets the labels of a routed result a cut tick left unset, files a split the owner approved, closes an epic whose
 * children all closed.
 */
async function syncOne(tick: Tick, entry: Entry, entries: Entry[]) {
	const { issue, data } = entry;
	const state = stateOf(issue);
	if (data.pending && data.result)
		await apply(tick, issue.number, data, data.result);
	else if (state === "ready-for-agent" && data.result?.children)
		await fileSplit(tick, entry, entries);
	else if (state === "in-progress" && data.filed) {
		const split = { epic: issue.number, filed: data.filed };
		await closeEpic(tick, issue, data.filed, entries);
		await dropMovedReview(tick, issue, split);
		await retitleBatch(tick, split);
	}
}

/**
 * Drops the settled stack review of epic `issue`, and its findings, when its batch PR, draft or freed, is off the head
 * the review covers, as a restack drops it. A running review is left for its settle to judge.
 */
async function dropMovedReview(tick: Tick, issue: Issue, split: Split) {
	const pull = pullOf(await tick.forge.pulls(), issue.number, split);
	if (!pull) return;
	// Read afresh: a landing earlier in this tick may have recorded the head the review covers.
	const data = await epicData(tick, issue.number);
	const stack = stackReviewOf(data);
	if (stack.kind !== "settled" || stack.head === pull.sha) return;
	// Findings first, so a tick cut between the two reruns with the review still settled and finishes the drop.
	await dropFindings(tick, issue.number, data, "moved");
	await writeSpec(
		tick,
		issue.number,
		stateOf(issue) ?? "in-progress",
		unreviewed(data),
	);
}

/** Syncs each issue (factory.md, One tick). */
async function sync(tick: Tick, entries: Entry[]) {
	for (const entry of entries) await syncOne(tick, entry, entries);
	return true;
}

type Perform = { request: string; encore?: string; data: Data };

/** What the spec's proof claims, one numbered claim per line, as the slice and the publish take them; empty for none. */
const claimsOf = (result: Triage) =>
	(result.spec?.proof ?? [])
		.map((c, i) => `P${i + 1} ${c.replace(/\s+/g, " ")}`)
		.join("\n");

/**
 * Performs `perform` for `entry`, cut at its PR's head and revising that commit when it revises or its `split`'s PR
 * holds it, else on the head of that PR, else on `main`, and moves it to `in-progress`; halts on a refusal.
 */
async function startBuild(
	tick: Tick,
	{ issue, data }: Entry,
	perform: Perform,
	split: Split | undefined,
) {
	const result = data.result;
	if (!result) return;
	const start = await startOf(tick, issue.number, split);
	// The head of a PR that holds the child is its last good landing, so a retry folds into it as a revision does.
	const revisionBase =
		perform.data.revisionBase ?? (start.revises ? start.base : undefined);
	const id = await startSlice(tick, issue, {
		request: perform.request,
		risk: result.risk,
		encore: perform.encore,
		revisionBase,
		base: start.base,
	});
	if (id === undefined) return;
	await move(tick, issue.number, "in-progress");
	await writeSpec(tick, issue.number, "in-progress", {
		...perform.data,
		revisionBase,
		slice: id,
		publish: undefined,
	});
	tick.say(`building #${issue.number}: concert ${id}`);
}

/**
 * What a build of ready `entry` performs: an encore of its concert to continue, fed the replies mentioning the login
 * newer than `read`, the conflict its landing left and the `checked` tail of a landing check that failed, else a
 * fresh slice, since an encore with nothing changed is refused
 * (factory.md, Rules, Build: Encore).
 */
async function performOf(
	tick: Tick,
	{ issue, comments, data }: Entry,
	spec: Spec,
): Promise<Perform> {
	const request = requestOf(issue, spec);
	const fresh = {
		request,
		data: { ...data, ...UNCONTINUED, encore: data.encore },
	};
	if (!data.encore) return fresh;
	const considered = repliesOf(comments, data.read);
	const changes: Change[] = considered
		.filter((c) => isReply(c, tick.login))
		.map((c) => ({ heading: `Reply by ${c.author}`, body: c.body }));
	// A failed landing check is told whatever the owner replied: its encore is cut at the merge that failed.
	if (data.checked)
		changes.push({ heading: "Check on main", body: data.checked });
	// A landing conflict is told whatever the owner replied: its encore is cut at the merge that holds the markers.
	if (data.conflict)
		changes.push(
			conflictChange(
				"slice",
				data.conflict.head,
				data.conflict.main,
				{ ...data.conflict, paths: data.conflicted ?? [] },
				data.conflict.batch === true,
			),
		);
	if (!changes.length) return fresh;
	return {
		request: encoreRequest(request, changes),
		encore: data.encore,
		data: {
			...data,
			read: considered.at(-1)?.id ?? data.read,
			// Fed once: an empty tail still marks a ticket with no PR yet.
			checked: data.checked === undefined ? undefined : "",
		},
	};
}

/** The reviews among `reviews` an encore of `data` has yet to be fed: official, not dismissed, asking for changes. */
const requested = (reviews: readonly Review[], { review = 0 }: Data) =>
	reviews.filter(
		(r) =>
			r.official &&
			!r.dismissed &&
			r.state === REQUEST_CHANGES &&
			r.id > review,
	);

/** Review `r` as an encore is fed it: its body, then each inline comment as a `path:line` item. */
const reviewChange = (r: Review): Change => ({
	heading: `Review by ${r.author}`,
	body: [
		r.body.trim(),
		r.comments
			.map(
				(c) =>
					`- \`${c.line ? `${c.path}:${c.line}` : c.path}\`: ${c.body.trim().replaceAll("\n", "\n  ")}`,
			)
			.join("\n"),
	]
		.filter(Boolean)
		.join("\n\n"),
});

/** `paths` as a Markdown list of code spans. */
const pathList = (paths: readonly string[]) =>
	paths.map((p) => `- \`${p}\``).join("\n");

/**
 * What an encore is fed when `side`, a PR or a fresh slice, whose commit is `head`, conflicts with `main`, or with a split's
 * PR head when `batch`: it is cut at
 * their merge, whose markers it resolves, and is told which paths one side deleted (factory.md, Rules, Build: Encore).
 */
function conflictChange(
	side: "PR" | "slice",
	head: string,
	main: string,
	{ paths, deletedOnto, deletedInHead }: Omit<Conflicts, "commit">,
	batch = false,
): Change {
	const into = batch ? "the batch PR's head" : "`main`";
	const intos = batch ? "the batch PR head's" : "`main`'s";
	const lead = `${into.charAt(0).toUpperCase()}${into.slice(1)}`;
	const marked = paths.filter(
		(p) => !deletedOnto.includes(p) && !deletedInHead.includes(p),
	);
	return {
		heading: `Conflict with ${batch ? "the batch PR's head" : "main"}`,
		body: [
			`The ${side} conflicts with ${into}, so this build starts from the ${side} merged onto ${intos} \`${main}\`.`,
			...(marked.length
				? [
						`Resolve every conflict marker git left, keeping what ${into} changed and what the ${side} does: \`<<<<<<< ${main}\` opens ${intos} side and \`>>>>>>> ${head}\` closes the ${side}'s, each label followed by \`:<path>\` where a rename is involved. In:`,
						pathList(marked),
					]
				: []),
			...(deletedOnto.length
				? [
						`${lead} deleted these and the ${side} changed them, and the build holds the ${side}'s version: delete each, or keep it if the ${side} still needs it:`,
						pathList(deletedOnto),
					]
				: []),
			...(deletedInHead.length
				? [
						`The ${side} deleted these and ${into} changed them, and the build holds ${intos} version: delete each as the ${side} does, or keep ${intos} change if the ${side} still needs it:`,
						pathList(deletedInHead),
					]
				: []),
		].join("\n\n"),
	};
}

/**
 * How PR `pull` to `main` conflicts with the tick's `main`, if it does; a PR to another branch is not checked, and one
 * no build can be told about is said, for a rebase by hand.
 */
async function conflictsOf(tick: Tick, pull: Pull) {
	if (pull.base !== BASE) return undefined;
	const found = await tick.landing.conflicts(pull.sha, tick.main);
	if (found && "untold" in found)
		tick.say(
			`PR #${pull.number} conflicts with main where no build can be told how, so it waits for a rebase by hand: ${found.untold.join(", ")}`,
		);
	return found;
}

/** What a ticket's own record feeds the encore of its landed `concert`: the findings its own review left upheld while it is `unresolved`. */
async function recorded(tick: Tick, concert: string, { unresolved }: Data) {
	const upheld = unresolved
		? unresolvedOf((await tick.maestro.report(concert)).upheld)
		: undefined;
	return upheld ? [{ heading: "Unresolved review", body: upheld }] : [];
}

/**
 * What PR `pull` asks of its `entry`'s encore: the reviews above `review` and its conflict with `main`. A split's PR
 * belongs to its tip, the last child it holds, whose commit is its head, while that child is in review. Undefined when
 * `entry` is another child, when no build can be told the conflict, or when a split's PR conflicts, for a restack.
 */
async function askedOf(
	tick: Tick,
	{ issue, data }: Entry,
	pull: Pull,
	split: Split | undefined,
) {
	if (split && tipOf(split, childSectionsOf(pull.body)) !== issue.number)
		return undefined;
	const conflicts = await conflictsOf(tick, pull);
	if (conflicts && "untold" in conflicts) return undefined;
	// A split's PR that conflicts is restacked by the rebase step.
	if (conflicts && split) return undefined;
	const reviews = requested(
		await tick.forge.reviews(pull.number, data.review ?? 0),
		data,
	);
	return { reviews, conflicts };
}

/**
 * The encore of in-review `entry`'s landed concert its PR among `pulls` asks for with changes requested, a conflict
 * with `main` or its own `unresolved` findings, if any, and none while it conflicts in a way no build can be told. It is
 * fed each review above `review`, the conflict and the findings, moves `review` to the newest, clears `unresolved`, and records as `revisionBase` the commit the build is cut
 * at and lands folded into, so the PR keeps one commit per ticket: the PR's head, or its merge onto `main` when they
 * conflict, with the conflicted paths as `conflicted`. A child of a `split` is revised through the split's PR.
 */
async function revision(
	tick: Tick,
	entry: Entry,
	pulls: readonly Pull[],
	split: Split | undefined,
): Promise<Perform | undefined> {
	const { issue, data } = entry;
	const pull = pullOf(pulls, issue.number, split);
	const spec = data.result?.spec;
	if (!pull || !spec || !data.concert) return undefined;
	const asked = await askedOf(tick, entry, pull, split);
	if (!asked) return undefined;
	const { reviews, conflicts } = asked;
	const changes = reviews.map(reviewChange);
	if (conflicts)
		changes.push(conflictChange("PR", pull.sha, tick.main, conflicts));
	changes.push(...(await recorded(tick, data.concert, data)));
	if (!changes.length) return undefined;
	return {
		request: encoreRequest(requestOf(issue, spec), changes),
		encore: data.concert,
		data: {
			...data,
			review: reviews.length
				? Math.max(...reviews.map((r) => r.id))
				: data.review,
			unresolved: undefined,
			revisionBase: conflicts?.commit ?? pull.sha,
			conflicted: conflicts?.paths,
			conflict: undefined,
		},
	};
}

/**
 * Whether the batch PR of `split` has work in flight that pushes to its head: an `in-progress` child with a publish
 * recorded, as `routeOne` settles one, or a stack fix running on its epic. A settle force-pushes or lands a commit built
 * on the PR's head as it stood, which would undo a revision, rebase or rebuild made meanwhile.
 */
const inFlight = (entries: readonly Entry[], split: Split | undefined) =>
	split !== undefined &&
	entries.some(
		(e) =>
			(split.filed.includes(e.issue.number) &&
				stateOf(e.issue) === "in-progress" &&
				e.data.publish) ||
			(e.issue.number === split.epic && e.data.stackFix?.running),
	);

/**
 * Starts the encore of the oldest in-review ticket with changes requested where a build would; true when it started
 * none.
 */
async function revise(tick: Tick, entries: Entry[]) {
	const reviewed = entries
		.filter((e) => stateOf(e.issue) === "in-review" && idle(tick, e.issue))
		.sort((a, b) => a.issue.number - b.issue.number);
	if (!reviewed.length) return true;
	const pulls = await tick.forge.pulls();
	for (const entry of reviewed) {
		const split = await splitOf(tick, entry.issue);
		if (inFlight(entries, split)) continue;
		const perform = await revision(tick, entry, pulls, split);
		if (!perform) continue;
		await startBuild(tick, entry, perform, split);
		return false;
	}
	return true;
}

/**
 * The batch PR of in-progress epic `entry`, which holds one landed child at least, once every other filed child has
 * landed on it or closed and no stack review ran yet.
 */
async function reviewDue(tick: Tick, entry: Entry) {
	const { issue, data } = entry;
	const split = splitOfEpic(entry);
	if (
		stateOf(issue) !== "in-progress" ||
		!split ||
		stackReviewOf(data).kind !== "none"
	)
		return undefined;
	const pull = pullOf(await tick.forge.pulls(), issue.number, split);
	if (!pull) return undefined;
	return (await awaitsLanding(tick, split, childSectionsOf(pull.body)))
		? undefined
		: pull;
}

/**
 * Starts the stack review of the first epic whose batch PR holds every child that is not closed (factory.md, Rules,
 * Build: Stack review), over the PR's commits from its base on `main` to its head; halts on a refusal. True when it
 * started none.
 */
async function stackReview(tick: Tick, entries: Entry[]) {
	for (const entry of entries) {
		if (!idle(tick, entry.issue)) continue;
		const pull = await reviewDue(tick, entry);
		if (!pull || inFlight(entries, splitOfEpic(entry))) continue;
		await reviewEpic(tick, entry, pull.sha);
		return false;
	}
	return true;
}

/**
 * The split of in-progress epic `entry` whose settled stack review rejected and awaits a stack fix: one is left and no
 * work is in flight on its batch PR.
 */
function awaitsFix(entry: Entry, entries: readonly Entry[]) {
	const { issue, data } = entry;
	const split = splitOfEpic(entry);
	const settled = stackReviewOf(data).kind === "settled";
	if (!split || !data.findings || !settled || stateOf(issue) !== "in-progress")
		return undefined;
	if ((data.stackFix?.attempts ?? 0) >= STACK_FIXES || data.stackFix?.filed)
		return undefined;
	return inFlight(entries, split) ? undefined : split;
}

/**
 * Files the findings of epic `entry`'s rejected stack review, whose stack fix cannot run since the tip of its batch PR
 * is no longer open, and marks them `filed` so no tick files them again.
 */
async function fileUnfixed(tick: Tick, { issue, data }: Entry, id: string) {
	await ask(
		tick,
		issue.number,
		`The tip of the batch PR is not open to take a stack fix, so each finding of stack review \`${id}\` is filed as an issue.`,
	);
	await fileReports(
		tick,
		issue,
		(await tick.maestro.report(id)).blocking ?? [],
	);
	await writeSpec(tick, issue.number, stateOf(issue) ?? "in-progress", {
		...data,
		stackFix: { attempts: 0, ...data.stackFix, filed: true },
	});
}

/** The head of epic `entry`'s batch PR `split` when it is the one its rejected review read; a head it did not read is for a new review, not a fix. */
async function reviewedHead(tick: Tick, entry: Entry, split: Split) {
	const head = pullOf(await tick.forge.pulls(), entry.issue.number, split)?.sha;
	return head === entry.data.reviewHead ? head : undefined;
}

/**
 * Starts the stack fix of the first epic whose stack review rejected (factory.md, Rules, Build: Stack fix): a slice on
 * the epic's tour, cut at its batch PR's head and fed the epic's ask and the review's findings. It spends one of the
 * epic's attempts. True when it started none.
 */
async function stackFix(tick: Tick, entries: Entry[]) {
	for (const entry of entries) {
		if (!idle(tick, entry.issue)) continue;
		const split = awaitsFix(entry, entries);
		if (!split || !entry.data.findings) continue;
		if (!(await tipEntry(tick, entry, entries))) {
			await fileUnfixed(tick, entry, entry.data.findings);
			continue;
		}
		const head = await reviewedHead(tick, entry, split);
		if (head === undefined) continue;
		await startFix(tick, entry, head);
		return false;
	}
	return true;
}

/** Starts the stack fix of epic `entry` at the batch PR head `head`, and records it; halts on a refusal. */
async function startFix(tick: Tick, entry: Entry, head: string) {
	const { issue, data } = entry;
	if (!data.result || !data.findings) return;
	const review = reviewRequest(
		issue,
		data.result.children ?? [],
		data.filed ?? [],
	);
	const findings = findingsText(await tick.maestro.report(data.findings));
	const state = stateOf(issue) ?? "in-progress";
	// The slices already on the tour are earlier fixes, so recovery never takes one of them for this fix.
	// Read from the epic's own tour: the tick's snapshot holds only the newest concerts of the milestone.
	// Only slices are listed, so the reviews of the tour never push an earlier fix out of the window.
	const earlier = (
		await tick.maestro.concerts(
			tourOf(tick.milestone, issue.number),
			100,
			SLICE,
		)
	).map((c) => c.id);
	const started = {
		...data,
		stackFix: {
			...data.stackFix,
			routed: [...new Set([...(data.stackFix?.routed ?? []), ...earlier])],
			attempts: (data.stackFix?.attempts ?? 0) + 1,
			running: { head },
		},
	};
	// Recorded first, so a tick cut after the slice starts finds it on the tour.
	await writeSpec(tick, issue.number, state, started);
	const concert = await startSlice(tick, issue, {
		request: encoreRequest(review, [
			{ heading: "Stack review", body: findings },
		]),
		risk: data.result.risk,
		base: head,
	});
	if (concert === undefined) return;
	await writeSpec(tick, issue.number, state, {
		...started,
		stackFix: { ...started.stackFix, running: { concert, head } },
	});
	tick.say(`fixing #${issue.number}'s stack: concert ${concert}`);
}

/**
 * What a concert over the commits of epic `entry`'s batch PR at `head` takes: its request, the epic's ask and children,
 * and its `base`, where the PR forked from the tick's `main`.
 */
const rangeOf = async (tick: Tick, { issue, data }: Entry, head: string) => ({
	request: reviewRequest(issue, data.result?.children ?? [], data.filed ?? []),
	base: await tick.landing.mergeBase(head, tick.main),
	head,
});

/**
 * Performs the stack review of epic `entry` over the commits of its batch PR up to `head`, and records it; halts on a
 * refusal.
 */
async function reviewEpic(tick: Tick, entry: Entry, head: string) {
	const { issue, data } = entry;
	const range = await rangeOf(tick, entry, head);
	// A restack's large fix of a reviewed batch has the fixes alone read, as of the head it was reviewed at.
	const { restack } = data;
	const id = await startRange(
		tick,
		issue,
		{
			...range,
			request: restack?.fixed
				? fixesRequest(range.request, restack.head, restack.fixed)
				: range.request,
			cut: range.base,
		},
		restack?.fixed ? "fixes" : "review",
	);
	if (id === undefined) return;
	await writeSpec(tick, issue.number, "in-progress", {
		...data,
		stackReview: id,
		reviewHead: head,
		restack: restack && { ...restack, fixed: undefined },
	});
	tick.say(`reviewing #${issue.number}'s stack: concert ${id}`);
}

/** Says in the spec comment of ready `entry` which open dependencies, `waiting`, it waits on, writing only when that changes it. */
async function queue(
	tick: Tick,
	{ issue, comments, data }: Entry,
	waiting: number[],
) {
	const comment = commentOf(data, "ready-for-agent", tick.login, waiting);
	if (specCommentOf(comments)?.body.trim() === comment.trim()) return;
	await writeSpec(tick, issue.number, "ready-for-agent", data, waiting);
}

/** The lead of the comment saying main changed `files` since `base`, the commit the spec was written on. */
const staleLead = (base: string, files: readonly string[]) =>
	`The spec was written on main at ${base.slice(0, 12)}; main has since changed ${files
		.map((f) => `\`${f}\``)
		.join(", ")}. Re-triaging against current main.`;

/**
 * Moves ready `entry` to `needs-triage` with a question comment naming the files of its spec that changed on main since
 * the commit its triage read, and returns true; false when none did, or it holds no `specBase`, and builds (factory.md,
 * Rules, Build: Stale spec).
 */
async function retriage(tick: Tick, { issue, data }: Entry, spec: Spec) {
	if (data.specBase === undefined) return false;
	const files = await tick.landing.changed(
		data.specBase,
		tick.main,
		spec.touches,
	);
	if (!files.length) return false;
	await ask(
		tick,
		issue.number,
		questionOf(
			[{ ask: staleLead(data.specBase, files), options: [], context: [] }],
			"No reply needed: the next tick triages it again.",
		),
		data.read,
	);
	await move(tick, issue.number, "needs-triage");
	await writeSpec(tick, issue.number, "needs-triage", {
		...data,
		approved: data.version,
	});
	tick.say(`#${issue.number}: spec is stale, moved to needs-triage`);
	return true;
}

const FIX_BODY: Option = {
	label: "`ready-for-agent`",
	text: "fix the spec in the issue body, then build it from the body",
};

/**
 * Records the spec in the body of idle ready `entry`, which has no spec comment and no result, as its spec comment and
 * returns the entry as recorded. A body that is no spec moves to `needs-info` with a question naming each fault, and
 * returns undefined (factory.md, Rules, Build: Spec ticket).
 */
async function recordBody(tick: Tick, entry: Entry) {
	const { issue } = entry;
	const spec = specOfBody(askOf(issue.body));
	if ("faults" in spec) {
		await ask(
			tick,
			issue.number,
			whichWay(
				`The body of this ticket holds no spec the tour manager can build from:\n\n${spec.faults.map((f) => `- ${f}`).join("\n")}`,
				[FIX_BODY, RETRIAGE],
			),
		);
		await move(tick, issue.number, "needs-info");
		tick.say(`#${issue.number}: its body is no spec, moved to needs-info`);
		return undefined;
	}
	const data: Data = { result: spec.result, version: 1, specBase: tick.main };
	const { labels } = await tick.forge.issue(issue.number);
	await tick.forge.setLabels(issue.number, triaged(labels, spec.result));
	await writeSpec(tick, issue.number, "ready-for-agent", data);
	tick.say(`#${issue.number}: spec recorded from its body`);
	return { ...entry, data };
}

/** `entries` with each idle ready one that holds a spec in its body, and no spec comment or result, recorded from it. */
async function fromBodies(tick: Tick, entries: Entry[]) {
	const out: Entry[] = [];
	for (const entry of entries) {
		const isSpecTicket =
			stateOf(entry.issue) === "ready-for-agent" &&
			!specCommentOf(entry.comments) &&
			idle(tick, entry.issue);
		const next = isSpecTicket ? await recordBody(tick, entry) : entry;
		if (next) out.push(next);
	}
	return out;
}

/**
 * Finishes work first: continues a ticket with changes requested, else builds the first buildable issue, pinned ones
 * first, that its blockers let build and whose spec is not stale; true when it started none.
 */
async function build(tick: Tick, entries: Entry[]) {
	if (!(await revise(tick, entries))) return false;
	const specced = await fromBodies(tick, entries);
	for (const entry of buildable(specced, await tick.forge.pinned()).filter(
		(e) => idle(tick, e.issue),
	)) {
		const spec = entry.data.result?.spec;
		if (!spec) continue;
		const split = await splitOf(tick, entry.issue);
		if (await held(tick, entry, entries, split)) continue;
		const perform = await performOf(tick, entry, spec);
		if (!perform.encore && (await retriage(tick, entry, spec))) continue;
		await startBuild(tick, entry, perform, split);
		return false;
	}
	return true;
}

/** Whether ready `entry` cannot build now: it is buried on its `split`'s PR, or it waits and is queued. */
async function held(
	tick: Tick,
	entry: Entry,
	entries: readonly Entry[],
	split: Split | undefined,
) {
	if (await buried(tick, entry.issue.number, entries, split)) return true;
	const waiting = await waitingOn(tick, entry, entries, split);
	if (waiting.length) await queue(tick, entry, waiting);
	return waiting.length > 0;
}

/**
 * Whether issue `number`'s commit lies under a later child's on its `split`'s PR, so building it again would drop theirs;
 * the tick says so.
 */
async function buried(
	tick: Tick,
	number: number,
	entries: readonly Entry[],
	split: Split | undefined,
) {
	const pull = split && pullOf(await tick.forge.pulls(), number, split);
	if (!pull || !childSectionsOf(pull.body).has(number)) return false;
	if (inFlight(entries, split)) return true;
	if (split && tipOf(split, childSectionsOf(pull.body)) === number)
		return false;
	tick.say(
		`#${number} is not the tip of PR #${pull.number}, so building it again would drop the later children's commits`,
	);
	return true;
}

/**
 * The open issues `entry`, a ready or an intake ticket, waits on, in order: its forge blockers, and for a `split`'s child each earlier sibling
 * that is open and has not landed on the split's PR or is `unresolved` (factory.md, Rules, Build: Dependencies). A
 * blocker that is an earlier sibling is freed by that rule alone.
 */
async function waitingOn(
	tick: Tick,
	{ issue }: Entry,
	entries: readonly Entry[],
	split: Split | undefined,
) {
	const blockers = await tick.forge.blockers(issue.number);
	if (!split) return blockers.sort((a, b) => a - b);
	const landed = ({ issue: i, data }: Entry) =>
		stateOf(i) === "in-review" && !data.unresolved;
	const earlier = split.filed.slice(0, split.filed.indexOf(issue.number));
	const holding = await Promise.all(
		earlier.map(async (n) => {
			const sibling = entries.find((e) => e.issue.number === n);
			return sibling
				? !landed(sibling)
				: (await tick.forge.issue(n)).closed === undefined;
		}),
	);
	return [
		...new Set([
			...blockers.filter((b) => !earlier.includes(b)),
			...earlier.filter((_, i) => holding[i]),
		]),
	].sort((a, b) => a - b);
}

/** Asks for the reply a re-triage of `entry` needs, then moves it to `needs-info` with `read` past that question. */
async function askReply(tick: Tick, { issue, data }: Entry) {
	const questions = [
		{
			ask: `What changed since the last triage? No reply mentions \`@${tick.login}\` yet.`,
			options: [],
			context: [],
		},
	];
	const how = `Reply \`@${tick.login} …\`, then label \`needs-triage\`.`;
	const read = await tick.forge.comment(
		issue.number,
		questionOf(questions, how),
	);
	await move(tick, issue.number, "needs-info");
	await writeSpec(tick, issue.number, "needs-info", { ...data, read });
	tick.say(
		`#${issue.number}: no reply since the last triage, moved to needs-info`,
	);
}

/** The closed issues `text` cites but `issue`; a number the forge does not have is skipped. */
async function closedCited(tick: Tick, issue: number, text: string) {
	const cited = await Promise.all(
		citedIn(text)
			.filter((n) => n !== issue)
			.map((n) => tick.forge.findIssue(n)),
	);
	return cited.filter((i): i is Issue => i?.closed !== undefined);
}

/** The triage concert `id` an encore continues; undefined when there is none or `maestro prune` deleted it, so triage afresh. */
const continuable = async (tick: Tick, id: string | undefined) =>
	id && (await tick.maestro.has(id)) ? id : undefined;

/** Whether the last triage's result proposed a split or a spec that is not a brief, which a re-triage hands to the planner. */
const proposedMore = (last: Triage | undefined): boolean =>
	last?.children !== undefined ||
	(last?.spec !== undefined && !isBrief(last.spec));

/**
 * Starts triage of the first intake issue that waits on nothing (`waitingOn`), pinned ones first, on its ask and the comments since
 * the last triage read that it is fed and the unread sightings, an encore of its last triage when it has one, respecced when that triage proposed a split or a spec that is
 * not a brief, then records the newest comment it considered; halts on a refusal. A re-triage with nothing new to feed asks
 * for a reply instead. True only when it started nothing, so a masterclass may follow.
 */
async function triage(tick: Tick, entries: Entry[]) {
	const issue = await pick(
		entries
			.filter((e) => !e.data.pending && idle(tick, e.issue))
			.map((e) => e.issue),
		await tick.forge.pinned(),
		async (n) => {
			const candidate = entries.find((e) => e.issue.number === n);
			if (!candidate) return false;
			const split = await splitOf(tick, candidate.issue);
			return (await waitingOn(tick, candidate, entries, split)).length === 0;
		},
	);
	const entry = entries.find((e) => e.issue === issue);
	if (!entry) {
		tick.say("nothing to triage");
		return true;
	}
	const { data, comments } = entry;
	const { number } = entry.issue;
	const considered = repliesOf(comments, data.read);
	if (data.triage && !considered.some((c) => isFed(c, tick.login))) {
		await askReply(tick, entry);
		return true;
	}
	const last = data.triage ? data.result : undefined;
	const text = issueText(
		entry.issue,
		considered.filter((c) => isFed(c, tick.login)),
		tick.login,
		last,
		isApproved(data),
		data.filed,
	);
	const [closed, pulls, cited] = await Promise.all([
		tick.closed(),
		tick.forge.pulls(),
		closedCited(tick, number, text),
	]);
	const issues = entries.map((e) => e.issue);
	const backlog = join(tick.dir, `backlog-i${number}.md`);
	await Bun.write(
		backlog,
		snapshot(tick.milestone, number, issues, closed, pulls, cited),
	);
	// Rewritten before an encore too: the encore of a triage the tick started rereads this path from its params.
	const sightings = join(tick.dir, `sightings-i${number}.md`);
	await writeUnreadSightings(tick, sightings);
	const encore = await continuable(tick, data.triage);
	const id = await startTriage(tick, entry.issue, {
		text,
		backlog,
		respec: proposedMore(last),
		...(encore ? { encore } : { sightings }),
	});
	if (id === undefined) return false;
	tick.say(`triaging #${number}: concert ${id}`);
	const read = considered.at(-1)?.id;
	if (read !== undefined)
		await writeSpec(tick, number, stateOf(entry.issue) ?? "needs-triage", {
			...data,
			read,
		});
	return false;
}

/**
 * The PR to `main` of in-review `entry` among `pulls` that `main` is no ancestor of: the batch of its `split` for its
 * tip alone, else its own, which must hold one commit past `main`'s history or the tick says it waits for a rebase by
 * hand.
 */
async function behindPull(
	tick: Tick,
	{ issue }: Entry,
	pulls: readonly Pull[],
	split: Split | undefined,
) {
	const pull = pullOf(pulls, issue.number, split);
	if (!pull || pull.base !== BASE) return undefined;
	if (split && tipOf(split, childSectionsOf(pull.body)) !== issue.number)
		return undefined;
	if (!(await tick.landing.behind(pull.sha, tick.main))) return undefined;
	// `<head>-` names the head's parents, which must all be on main's history for the head to be one commit on it.
	if (!split && (await tick.landing.behind(tick.main, `${pull.sha}-`))) {
		tick.say(
			`PR #${pull.number} holds more than one commit past main, so it waits for a rebase by hand`,
		);
		return undefined;
	}
	return pull;
}

/**
 * Restacks batch PR `pull` of `split`, whose commits conflict with `main`, in a restack concert on its epic's tour
 * (factory.md, Rules, Build: Restack). It says the PR waits for a rebase by hand when this head and `main` were restacked already, and waits quietly for the code slot, and for a restack in flight.
 * False when it started the concert or halted, so the tick ends.
 */
async function restackBatch(
	tick: Tick,
	entries: readonly Entry[],
	pull: Pull,
	split: Split,
) {
	const epic = entries.find((e) => e.issue.number === split.epic);
	const tried = epic?.data.restack;
	const again = tried?.head === pull.sha && tried.main === tick.main;
	if (!epic || again) {
		if (!tried?.concert) waitsForHand(tick, pull);
		return undefined;
	}
	if (busySlots(tick.concerts).code) return undefined;
	const { issue, data } = epic;
	const range = await rangeOf(tick, epic, pull.sha);
	const id = await startRange(
		tick,
		issue,
		{ ...range, cut: tick.main },
		"restack",
	);
	if (id === undefined) return false;
	await writeSpec(tick, issue.number, stateOf(issue) ?? "in-progress", {
		...data,
		restack: { head: pull.sha, main: tick.main, concert: id },
	});
	tick.say(`restacking PR #${pull.number} of #${issue.number}: concert ${id}`);
	return false;
}

/**
 * Rebases the PR of in-review `entry` that fell behind `main` without a conflict, where an encore would start nothing
 * for it, and restacks a batch PR that conflicts. Whether the tick goes on; undefined when it did nothing for `entry`.
 */
async function rebaseEntry(
	tick: Tick,
	entries: readonly Entry[],
	entry: Entry,
	pulls: readonly Pull[],
) {
	const split = await splitOf(tick, entry.issue);
	if (inFlight(entries, split)) return undefined;
	const pull = await behindPull(tick, entry, pulls, split);
	const subject = entry.data.result?.spec?.subject;
	const { concert } = entry.data;
	if (!pull || !subject || !concert) return undefined;
	const merged = await tick.landing.conflicts(pull.sha, tick.main);
	// A conflict no build can be told is said by the encore step, and a lone PR's goes to its encore.
	if (merged)
		return split && !("untold" in merged)
			? restackBatch(tick, entries, pull, split)
			: undefined;
	if (await revision(tick, entry, pulls, split)) return undefined;
	const rebased = await rebase(tick, entry, pull, concert, split);
	if (rebased !== "conflicted") return rebased;
	if (split) return restackBatch(tick, entries, pull, split);
	waitsForHand(tick, pull);
	return undefined;
}

/**
 * Rebases the PR of the oldest in-review ticket whose PR to `main` fell behind it without a conflict, where an encore
 * would start nothing for it; true unless it halted or started a restack.
 */
async function rebaseBehind(tick: Tick, entries: Entry[]) {
	const reviewed = entries
		.filter((e) => stateOf(e.issue) === "in-review" && idle(tick, e.issue))
		.sort((a, b) => a.issue.number - b.issue.number);
	if (!reviewed.length) return true;
	const pulls = await tick.forge.pulls();
	for (const entry of reviewed) {
		const goesOn = await rebaseEntry(tick, entries, entry, pulls);
		if (goesOn !== undefined) return goesOn;
	}
	return true;
}

/**
 * Starts the publish of the oldest idle in-progress ticket whose slice landed and has no publish yet, written from the
 * files its build left (factory.md, Rules, Landing and PRs); true when it started none. A build that left none, as one
 * started before publishes were concerts did, and a fresh build whose review measured `tiny`, opens the PR from its own
 * report with no publish.
 */
async function publishDue(tick: Tick, entries: Entry[]) {
	const due = entries
		.filter(
			(e) =>
				stateOf(e.issue) === "in-progress" &&
				e.data.publish &&
				idle(tick, e.issue),
		)
		.sort((a, b) => a.issue.number - b.issue.number)[0];
	const { publish, result } = due?.data ?? {};
	if (!due || !publish || !result) return true;
	const { issue, data } = due;
	const { built, tier } = await tick.maestro.report(publish.build);
	// A revision's review measures only the revision's lines, so only a fresh build's tier tells the PR's size.
	if (!built || (tier === "tiny" && !data.revisionBase)) {
		await settlePublish(tick, due, publish);
		return false;
	}
	const id = await startPublish(tick, issue, {
		commit: publish.commit,
		risk: result.risk,
		files: built,
		claims: claimsOf(result),
		contract: result.contract,
	});
	if (id instanceof Error) {
		tick.say(`#${issue.number}'s publish did not start: ${id.message}`);
		await settlePublish(tick, due, publish);
		return false;
	}
	await writeSpec(tick, issue.number, "in-progress", {
		...data,
		publish: { ...publish, concert: id },
	});
	tick.say(`publishing #${issue.number}: concert ${id}`);
	return false;
}

/**
 * The tick's steps: route and sync, then the rebase, then each start step whose slot is free, in pick order: the
 * publish of a landed slice first in the second slot, since it finishes work.
 */
const stepsFor = (busy: Slots) => [
	route,
	sync,
	rebaseBehind,
	...(busy.code ? [] : [stackFix, stackReview, build]),
	...(busy.second ? [] : [publishDue, overdueMasterclass, triage, masterclass]),
];

/**
 * One tick: routes settled concerts, syncs, and starts at most one concert in a free slot; the order is in
 * `docs/agents/factory.md`, One tick. Each step returns whether the tick goes on.
 * @throws Error when the milestone does not exist, or the forge or maestro fails or answers what the tick cannot read.
 */
export async function tick(deps: Deps, options: Options): Promise<void> {
	requireSlug(options.milestone);
	if (!deps.lock()) return deps.say("another tick holds the lock");
	if (await openHalt(deps.forge))
		return deps.say(`halted: close the open ${HALT} issue to resume`);
	const milestoneId = await deps.forge.milestone(options.milestone);
	if (milestoneId === undefined)
		throw new Error(
			`no milestone ${options.milestone} upstream\nCreate it, or set ${MILESTONE_KEY} or --milestone to an existing one`,
		);
	const concerts = await listConcerts(deps.maestro, options.milestone);
	const busy = busySlots(concerts);
	const login = await deps.forge.login();
	const main = await deps.forge.head(BASE);
	await deps.landing.fetch();
	let closed: Promise<Issue[]> | undefined;
	const tick: Tick = {
		...deps,
		...options,
		milestoneId,
		concerts,
		login,
		main,
		closed: () => (closed ??= deps.forge.closed(CLOSED)),
	};
	const steps = options.routeOnly ? [route, sync] : stepsFor(busy);
	for (const step of steps) {
		const entries = await load(tick);
		if (!entries || !(await step(tick, entries))) return;
	}
	if (options.routeOnly)
		tick.say("route-only: routed and synced, started nothing");
}

/**
 * The milestone a tick serves: `flag` when non-empty, else `MAESTRO_TM_MILESTONE` from `env` when non-empty.
 * @throws Error naming `MAESTRO_TM_MILESTONE` and its file when neither is set.
 */
export function milestoneOf(
	flag: string | undefined,
	env: NodeJS.ProcessEnv,
): string {
	if (flag) return flag;
	const milestone = env[MILESTONE_KEY];
	if (milestone) return milestone;
	throw new Error(
		`${MILESTONE_KEY} is not set\nSet it in ${dotenvPath(env)}, or pass --milestone <name>`,
	);
}

if (import.meta.main) {
	try {
		loadEnvFile();
	} catch (error) {
		console.error(`tour manager: ${message(error)}`);
		process.exit(EXIT_FAILED);
	}
	let values: {
		milestone?: string;
		preset?: string[];
		"route-only"?: boolean;
	};
	try {
		({ values } = parseArgs({
			options: {
				milestone: { type: "string" },
				preset: { type: "string", multiple: true },
				"route-only": { type: "boolean" },
			},
		}));
	} catch (error) {
		console.error(
			`${message(error)}\nusage: bun scripts/factory/index.ts [--milestone <name>] [--preset <name>]... [--route-only]`,
		);
		process.exit(EXIT_USAGE);
	}
	let options: Options;
	try {
		const runtime = process.env.XDG_RUNTIME_DIR;
		if (!runtime)
			throw new Error(
				"XDG_RUNTIME_DIR is not set\nRun the tick in a user session, such as under systemctl --user",
			);
		options = {
			presets: values.preset ?? [],
			routeOnly: values["route-only"],
			milestone: milestoneOf(values.milestone, process.env),
			dir: join(runtime, "maestro-factory"),
			cache: join(
				process.env.XDG_CACHE_HOME || join(homedir(), ".cache"),
				"maestro-factory",
			),
		};
	} catch (error) {
		console.error(`tour manager: ${message(error)}`);
		process.exit(EXIT_FAILED);
	}
	mkdirSync(options.dir, { recursive: true });
	try {
		await checkMaestroVersion();
		const tm = forge();
		const account = await tm.account();
		await tick(
			{
				forge: tm,
				maestro: maestro(),
				landing: landing(REPO, account, signingKeyOf(process.env)),
				lock: () => lock(join(options.dir, "lock")),
				say: console.log,
				has: (path) => existsSync(join(REPO, path)),
			},
			options,
		);
	} catch (error) {
		console.error(`tour manager: ${message(error)}`);
		process.exit(EXIT_FAILED);
	}
}
