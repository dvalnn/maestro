// One tick of the tour manager (docs/agents/factory.md, One tick).
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { isTourSlug, TOUR_MAX_LENGTH, takeLock } from "@maestro/core";
import {
	type Comment,
	dotenvPath,
	forge,
	type Issue,
	loadEnvFile,
	type Pull,
	REQUEST_CHANGES,
	type Review,
	signingKeyOf,
} from "../../.maestro/forge";
import { childBody, subjectType } from "../../.maestro/triage/spec-body";
import { isSigned, startBump } from "../bump-harness";
import { pushLimit, pushPage, wantsPages } from "../push-page";
import { cacheOf } from "./bump-runs";
import { followBumps, readBumpNotes } from "./bumps";
import {
	busySlots,
	fillsCode,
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
import { digestDirOf, digestStep, markActive, settleDigests } from "./digest";
import { HALT, halt, openHalt } from "./halt";
import { type Keeper, keeper } from "./keep";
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
	citedIn,
	hasStarted,
	isEpic,
	isIntake,
	issueText,
	pick,
	readyTickets,
	snapshot,
	stateOf,
} from "./pick";
import {
	armIfLow,
	awaitsLanding,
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
	askHashOf,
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
	noticeOf,
	type Option,
	type Publish,
	parseTriage,
	questionOf,
	type Restack,
	refs,
	relabelled,
	repliesOf,
	replyHow,
	reportIssue,
	requestOf,
	restackComment,
	reviewComment,
	reviewHeading,
	reviewRequest,
	runsOf,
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
	type Deps,
	type Entry,
	firstLine,
	headMoved,
	move,
	type Options,
	partOf,
	pullOf,
	REPO,
	RETRIAGE,
	SNAPSHOT_CLOSED_ISSUES,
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
import { tools } from "./tools";
import type { State } from "./transitions";

export { type Deps, HALT, type Options };

const EXIT_FAILED = 1;
const EXIT_USAGE = 2;
function requireSlug(milestone: string): void {
	if (isTourSlug(masterclassTour(milestone))) return;
	throw new Error(
		`${MILESTONE_KEY} or --milestone takes a slug of at most ${TOUR_MAX_LENGTH - masterclassTour("").length} characters, not '${milestone}'\nWrite it as lower-case words joined by hyphens, such as factory-self-build: a tour is <milestone>.i<issue>`,
	);
}
const MILESTONE_KEY = "MAESTRO_TM_MILESTONE";
// How a slice's agent reports it blocked (ADR 0012).
const BLOCKED = "blocked:";
// A settle parks on an issue the owner moved elsewhere.
const SETTLE_STATES: readonly State[] = ["in-progress", "ready-for-agent"];
// `in-review`: a revision's start cut before its label.
const CUT_START_STATES: readonly State[] = [...SETTLE_STATES, "in-review"];
// `in-review`: a tick cut before it recorded the PR.
const PUBLISH_STATES: readonly (State | undefined)[] = [
	"in-progress",
	"in-review",
];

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

function triageOf(result: Result): Triage | string {
	if (result.status !== "ok")
		return `settled ${result.status}: ${result.reason ?? "no reason given"}`;
	try {
		return parseTriage(result.outputs.triage);
	} catch (error) {
		return `gave a malformed triage: ${message(error)}`;
	}
}

const NOT_DONE = ["state/wontfix", "state/duplicate"];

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

async function liveOriginal(tick: Tick, number: number, result: Triage) {
	const { duplicateOf: original, ...rest } = result;
	if (result.verdict !== "duplicate" || original === undefined) return result;
	const found = await tick.forge.issue(original).catch(() => undefined);
	const ask = untracked(number, original, found);
	if (!ask) return result;
	const question = { ask, options: [], context: [] };
	return { ...rest, verdict: "needs-info" as const, questions: [question] };
}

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

const isApproved = ({ approved, version, askHash }: Data, body: string) =>
	approved !== undefined &&
	approved === version &&
	(askHash === undefined || askHash === askHashOf(body));

// A restored spec was approved for its own ask, which an edit undone during this triage does not change. A tick cut
// after the triage's start recorded no hash, so the ask found now stands in.
const recordedAsk = (
	{ askHash, triageAskHash }: Data,
	body: string,
	restored: boolean,
) => (restored && askHash) || (triageAskHash ?? askHashOf(body));

// (factory.md, Routing a settle).
async function settle(tick: Tick, { issue, data }: Entry, concert: Concert) {
	const { id } = concert;
	const triaged = triageOf(await tick.maestro.result(id));
	const live =
		typeof triaged === "string"
			? triaged
			: await liveOriginal(tick, issue.number, triaged);
	const approved = isApproved(data, issue.body) ? data.result : undefined;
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
			triageAskHash: undefined,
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
		specBase: await tick.maestro.base(id),
		approved: undefined,
		askHash: recordedAsk(data, issue.body, reapproved),
		triageAskHash: undefined,
		// A new result is a new split, so the children the last one filed do not carry over.
		filed: undefined,
	};
	if (reapproved)
		await ask(
			tick,
			issue.number,
			noticeOf(
				`Triage found the approved spec v${data.version} still holds against current main, so v${routed.version} keeps it as approved.`,
				"the next tick builds it.",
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

async function fileReport(tick: Tick, epic: Issue, text: string) {
	const report = {
		...reportIssue(text, epic.number),
		milestone: epic.milestone,
		labels: ["state/needs-triage", "kind/bug"],
	};
	const number = await tick.forge.file(report);
	tick.say(`filed #${number}, found by #${epic.number}`);
	return { ...report, number };
}

// What holds the findings of an epic's stack review until its batch lands.
async function holdOf(tick: Tick, epic: number) {
	const { filed = [] } = await epicData(tick, epic);
	return {
		epic,
		family: [epic, ...filed],
		blockers: await tick.forge.blockers(epic),
		pull: pullOf(await tick.forge.pulls(), epic, undefined)?.number,
	};
}

type Filed = Pick<Issue, "number" | "body" | "labels">;

// The forge refuses two issues that block each other, and an epic or child that waits on the epic never closes.
async function holdFinding(
	tick: Tick,
	issue: Filed,
	{ epic, family, blockers, pull }: Awaited<ReturnType<typeof holdOf>>,
) {
	const state = stateOf(issue);
	if (family.includes(issue.number) || (state && hasStarted(state))) return;
	if (!blockers.includes(issue.number))
		await tick.forge.depend(issue.number, epic);
	if (pull !== undefined) await tick.forge.depend(issue.number, pull);
}

// Files no text an open issue already carries, and links the carrier again, so a rerun adds the links a cut tick
// missed (factory.md, Stack fix limits).
async function fileReports(tick: Tick, epic: Issue, texts: readonly string[]) {
	const open: Filed[] = await tick.forge.open({});
	const hold = await holdOf(tick, epic.number);
	for (const text of texts) {
		const line = fingerprintLine(text);
		const carriers = open.filter((i) => i.body.includes(line));
		if (!carriers.length) {
			const filed = await fileReport(tick, epic, text);
			open.push(filed);
			carriers.push(filed);
		}
		for (const carrier of carriers) await holdFinding(tick, carrier, hold);
	}
}

const YOUR_CHOICE = "your choice";
const BLOCKED_OPTIONS: Option[] = [
	{ label: "`ready-for-agent`", text: "continue with my answer" },
	RETRIAGE,
];

const BLOCKED_ASK =
	"The build stopped on the reason under Last failure in the spec comment. How should it go on?";

// (factory.md, Rules, Build: Blocked).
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

// (factory.md, Rules, Policy: Halt).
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

// (factory.md, Rules, Build). A slice routed to `needs-info` is the concert to continue; a retry is fresh.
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

// (factory.md, Routing a settle); its reports wait for a masterclass.
async function settleSlice(tick: Tick, entry: Entry, id: string) {
	const result = await tick.maestro.result(id);
	if (result.status === "ok") return land(tick, entry, id);
	const reason = result.reason ?? `settled ${result.status}`;
	return fail(tick, entry, id, result.status, reason);
}

const onTour = (tick: Tick, issue: Issue) => {
	const tour = tourOf(tick.milestone, issue.number);
	return tick.concerts.filter((c) => c.tour === tour);
};

// A split epic builds no slice of its own, so its slices are stack fixes, routed by `settleFix`.
const newestOnTour = (tick: Tick, { issue, data }: Entry) =>
	onTour(tick, issue).find(
		(c) => (isSlice(c) && !data.filed) || isTriage(c) || isStackReview(c),
	);

function unrouted(tick: Tick, entry: Entry) {
	const { data } = entry;
	const concert = newestOnTour(tick, entry);
	if (concert?.status === "running") return undefined;
	return concert?.id === data.concert ? undefined : concert;
}

const runningOn = (tick: Tick, issue: Issue) =>
	onTour(tick, issue).find((c) => c.status === "running");

const idle = (tick: Tick, issue: Issue) => !runningOn(tick, issue);

function expected(concert: Concert, issue: Issue) {
	const state = stateOf(issue);
	if (!isSlice(concert)) return isIntake(issue);
	return state !== undefined && SETTLE_STATES.includes(state);
}

// A slice is kept as `parked`; a triage's verdict is dropped, since a triage is cheap and its verdict stale.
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
		triageAskHash: undefined,
		concert: concert.id,
		...(slice ? { parked: concert.id } : await dropped(tick, concert.id)),
	});
	tick.say(`parked #${issue.number}'s concert ${concert.id} in needs-info`);
}

async function dropped(tick: Tick, id: string): Promise<Data> {
	const ok = typeof triageOf(await tick.maestro.result(id)) !== "string";
	return { result: undefined, ...(ok ? { triage: id } : {}) };
}

// A slice that `slice` does not name had its start cut, so `starting` holds what it was built on.
const asStarted = (entry: Entry, id: string): Entry => {
	const { starting, slice } = entry.data;
	if (!starting || id === slice) return entry;
	return { ...entry, data: { ...starting, slice: id } };
};

async function unpark(tick: Tick, entry: Entry, parked: string) {
	const { issue } = entry;
	const state = stateOf(issue) ?? "needs-triage";
	if (state === "needs-info") return true;
	const data = { ...entry.data, parked: undefined };
	if (state === "in-progress")
		return settleSlice(tick, asStarted({ ...entry, data }, parked), parked);
	await writeSpec(tick, issue.number, state, data);
	tick.say(`cleared #${issue.number}'s parked concert ${parked}`);
	return true;
}

const splitOfEpic = ({ issue, data }: Entry): Split | undefined =>
	data.filed && { epic: issue.number, filed: data.filed };

const findingsText = ({ review, blocking = [] }: Report) =>
	review ?? blocking.map((b) => `- ${b}`).join("\n");

async function routeFindings(
	tick: Tick,
	epic: Issue,
	id: string,
	tip: Entry | undefined,
	spent: number,
): Promise<boolean> {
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
		return false;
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
	return true;
}

// `filed` keeps the stack fix step from filing and announcing the same findings again.
const markFiled = ({ stackFix }: Data): Data["stackFix"] => ({
	attempts: 0,
	...stackFix,
	filed: true,
});

function reviewHalt(result: Result) {
	if (result.status === "rejected" && result.outputs.delivered === 0)
		return "delivered no review";
	if (result.status === "ok" || result.status === "rejected") return undefined;
	return "failed";
}

// An ok review whose PR head moved meanwhile runs again (factory.md, Routing a settle). A failed one, or a rejected one no lens delivered, halts and runs again once the halt closes.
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
	if (result.status === "ok" && (await reviewMoved(tick, entry))) {
		// A publish replaced the head while the review ran, so it passed commits it did not read.
		await writeSpec(tick, issue.number, state, {
			...unreviewed(data),
			concert: id,
		});
		tick.say(`#${issue.number}'s batch PR moved during stack review ${id}`);
		return true;
	}
	const rejected = result.status === "rejected";
	const filed =
		rejected &&
		(await routeFindings(
			tick,
			issue,
			id,
			await tipEntry(tick, entry, entries),
			data.stackFix?.attempts ?? 0,
		));
	await writeSpec(tick, issue.number, state, {
		...data,
		concert: id,
		stackReview: id,
		findings: rejected ? id : undefined,
		stackFix: filed ? markFiled(data) : data.stackFix,
	});
	tick.say(`routed #${issue.number}'s stack review ${id}: ${result.status}`);
	return true;
}

async function tipEntry(tick: Tick, entry: Entry, entries: readonly Entry[]) {
	const split = splitOfEpic(entry);
	const pull =
		split && pullOf(await tick.forge.pulls(), entry.issue.number, split);
	const tip = pull && tipOf(split, childSectionsOf(pull.body));
	return entries.find((e) => e.issue.number === tip);
}

async function reviewMoved(tick: Tick, entry: Entry) {
	const split = splitOfEpic(entry);
	const pull =
		split && pullOf(await tick.forge.pulls(), entry.issue.number, split);
	return !!pull && pull.sha !== entry.data.reviewHead;
}

// The `before` writes precede the push: a tick killed before it redoes the restack, one killed after leaves the PR held. A review no small fix keeps is cleared and its PR drafted, so no armed PR merges unread commits.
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
			if (answered && fix?.small) return;
			// The epic first, so every partial state leaves the PR drafted; a rerun finishes the clear.
			if (data.stackReview !== undefined)
				await writeSpec(
					tick,
					issue.number,
					stateOf(issue) ?? "in-progress",
					unreviewed(data),
				);
			await retitleBatch(tick, split);
		},
	});
	if (!done) return false;
	if (done === "moved") return done;
	if (typeof done !== "object" || !("commit" in done) || !fix) return "failed";
	const pushed = { fix, answered, commit: done.commit };
	await sayRestacked(tick, { issue, data }, restack, pull, pushed);
	return pushed;
}

// What says the batch was restacked follows the push, so a refused one leaves nothing false.
async function sayRestacked(
	tick: Tick,
	{ issue, data }: Pick<Entry, "issue" | "data">,
	{ head, main, concert }: Restack & { concert: string },
	pull: Pull,
	pushed: Pushed,
) {
	if (!keeps(pushed)) return dropFindings(tick, issue.number, data);
	const { diff } = pushed.fix;
	if (diff.trim())
		await tick.forge.comment(
			pull.number,
			restackComment(concert, head, main, diff),
		);
}

// The rewrite of the comment is idempotent, so a tick killed after it reruns.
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

type Pushed = { answered: boolean; fix: Fix; commit: string };

const keeps = ({ answered, fix }: Pushed) => answered && fix.small;

// `fixed` stays undefined when a rejected apply had no resolver patch, so the review reads the batch in full. The same head is not restacked onto the same `main` again.
function afterRestack(data: Data, restack: Restack, pushed?: Pushed): Data {
	const { head, main } = restack;
	if (!pushed) return { ...data, restack: { head, main } };
	if (keeps(pushed)) {
		// A small fix is a reviewed push: the review covers its commit as it covered the head it fixed.
		const reviewHead =
			data.reviewHead === head ? pushed.commit : data.reviewHead;
		return { ...data, reviewHead, restack: { head, main } };
	}
	const fixed = pushed.answered ? pushed.fix.files : undefined;
	return { ...unreviewed(data), restack: { head, main, fixed } };
}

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

// (factory.md, Routing a settle). Either way this head and `main` are not restacked again.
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

// `"moved"` when the PR's head is neither the one the fix was cut at nor the recorded commit. A PR already at the
// recorded commit was pushed by a tick cut before it routed the fix.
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

// Keeps the PR a draft for the owner.
async function fileSpentFindings(tick: Tick, epic: Issue, id: string) {
	await ask(
		tick,
		epic.number,
		`The ${STACK_FIXES} stack fixes left the findings of stack review \`${id}\` standing, so each is filed as an issue.`,
	);
	await fileReports(tick, epic, (await tick.maestro.report(id)).blocking ?? []);
}

// (factory.md, Routing a settle). Any other settle pushes nothing and leaves the findings for the next fix, or for
// issues once the fixes are spent.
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
			draft: fix.draft || draft || undefined,
		},
	});
	tick.say(
		`#${issue.number}'s stack fix ${concert} landed as ${commit.slice(0, 12)}`,
	);
	return true;
}

// An epic builds no slice of its own, so a tick cut before it recorded the fix finds the newest slice not on the tour
// when it started.
function startedFix(tick: Tick, { issue, data }: Entry) {
	const routed = data.stackFix?.routed ?? [];
	// No base is compared: it is unknown for a concert whose config cannot be read.
	return onTour(tick, issue).find((c) => isSlice(c) && !routed.includes(c.id))
		?.id;
}

function settleBatchWork(tick: Tick, entry: Entry, entries: readonly Entry[]) {
	const { restack, stackFix } = entry.data;
	if (restack?.concert)
		return settleRestack(tick, entry, entries, restack, restack.concert);
	return stackFix?.running ? settleFix(tick, entry, stackFix) : undefined;
}

// A tick cut before it recorded its publish leaves it on the tour, cut at the commit.
async function publishOf(tick: Tick, issue: Issue, publish: Publish) {
	if (publish.concert) return publish.concert;
	for (const { id } of onTour(tick, issue).filter(isPublish))
		if ((await tick.maestro.base(id)) === publish.commit) return id;
	return undefined;
}

// A slice whose start a tick was cut before recording, with the entry as that start would have recorded it.
function settleCutStart(tick: Tick, entry: Entry) {
	const { starting, slice, concert: routed } = entry.data;
	const state = stateOf(entry.issue);
	if (!starting || !state || !CUT_START_STATES.includes(state))
		return undefined;
	const concert = newestOnTour(tick, entry);
	if (!concert || !isSlice(concert)) return undefined;
	if (concert.id === slice || concert.id === routed) return undefined;
	if (concert.status === "running") return true;
	return settleSlice(tick, asStarted(entry, concert.id), concert.id);
}

// A cut start comes ahead of the entry's publish: one a moved head left behind is not this build's.
const settleStarted = (tick: Tick, entry: Entry, entries: readonly Entry[]) =>
	settleCutStart(tick, entry) ?? settleBatchWork(tick, entry, entries);

async function routeOne(tick: Tick, entry: Entry, entries: Entry[]) {
	if (entry.data.parked) return unpark(tick, entry, entry.data.parked);
	const started = settleStarted(tick, entry, entries);
	if (started) return started;
	const { publish } = entry.data;
	const publishing = publish && (await publishOf(tick, entry.issue, publish));
	// A publish left behind by a ticket the owner moved is no one's to route.
	// An `in-review` ticket still holds its publish only when a tick was cut after it moved the ticket, whether or not a
	// publish concert ran.
	const state = stateOf(entry.issue);
	if (
		publish &&
		PUBLISH_STATES.includes(state) &&
		(publishing || state === "in-review")
	)
		return settlePublish(tick, entry, { ...publish, concert: publishing });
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

async function route(tick: Tick, entries: Entry[]) {
	for (const entry of entries)
		if (!(await routeOne(tick, entry, entries))) return false;
	await routeMasterclass(tick);
	return true;
}

const scopeOf = (label: string) => label.split("/")[0];

// A tick cut between filing a child and recording it leaves an issue `filed` lacks, so an unrecorded child first matches an open issue by title and `Part of` line.
async function fileChild(
	{ forge }: Tick,
	epic: Issue,
	child: Child,
	entries: Entry[],
	recorded: number | undefined,
	taken: readonly number[],
) {
	const head = partOf(epic.number);
	const kind =
		subjectType(child.subject) === "fix" ? "kind/bug" : "kind/enhancement";
	const labels = ["state/ready-for-agent", kind];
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

// A forward link would deadlock the stack, where each child waits on the one before it.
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

// Each child's issue is recorded in the epic's data as it is filed, and a recorded child is not filed again.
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

// (factory.md, Rules, Triage: Splits).
async function closeEpic(
	tick: Tick,
	issue: Issue,
	filed: number[],
	entries: Entry[],
) {
	if (entries.some((e) => filed.includes(e.issue.number))) return;
	const children = await Promise.all(filed.map((n) => tick.forge.issue(n)));
	if (children.some((c) => c.closed === undefined)) return;
	// Others read a closed epic as work on `main`, and the forge refuses to close a blocked issue.
	if (pullOf(await tick.forge.pulls(), issue.number, undefined)) return;
	if ((await tick.forge.blockers(issue.number)).length) return;
	await tick.forge.edit(issue.number, { closed: true });
	tick.say(`closed epic #${issue.number}, its children all closed`);
}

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

// A running review is left for its settle to judge.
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

async function sync(tick: Tick, entries: Entry[]) {
	for (const entry of entries) await syncOne(tick, entry, entries);
	return true;
}

type Perform = { request: string; encore?: string; data: Data };

// One numbered claim per line, as the slice and the publish take them.
const claimsOf = (result: Triage) =>
	(result.spec?.proof ?? [])
		.map((c, i) => `P${i + 1} ${c.replace(/\s+/g, " ")}`)
		.join("\n");

type Start = Awaited<ReturnType<typeof startOf>>;

// `kind/epic` means an ask split into children, which a ticket built as one change is not.
// Read afresh: the owner may have changed the kind since this tick loaded the ticket.
async function relabelEpic({ forge }: Tick, number: number) {
	const issue = await forge.issue(number);
	if (!isEpic(issue)) return;
	await forge.setLabels(
		number,
		relabelled(issue.labels, ["kind"], ["kind/enhancement"]),
	);
}

async function startBuild(
	tick: Tick,
	{ issue, data }: Entry,
	perform: Perform,
	start: Start,
) {
	const result = data.result;
	if (!result) return;
	// Ahead of the start: a tick cut after it routes the concert without coming back here.
	await relabelEpic(tick, issue.number);
	const saved = headMoved(perform.data, start.head)
		? undefined
		: perform.data.revisionBase;
	// A PR that holds the child holds its last good landing, so a retry is cut at its head, as a revision is.
	const revisionBase = saved ?? (start.revises ? start.base : undefined);
	const building: Data = {
		...perform.data,
		revisionBase,
		head: start.head,
		publish: undefined,
		starting: undefined,
	};
	// Recorded first, so a tick cut after the slice starts routes it with what it was built on.
	await writeSpec(tick, issue.number, stateOf(issue) ?? "ready-for-agent", {
		...data,
		starting: building,
	});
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
		...building,
		slice: id,
	});
	tick.say(`building #${issue.number}: concert ${id}`);
}

const HEAD_MOVED: Change = {
	heading: "The batch PR's head moved",
	body: "The batch PR's head is no longer the one your last build stood on, so this build starts from the new head. Keep what is already there, and make again whatever of your last change is missing.",
};

// A conflict's markers are only in the tree of the head it was cut on, so a moved head drops it.
const conflictChanges = ({ conflict, conflicted = [] }: Data): Change[] =>
	conflict
		? [
				conflictChange(
					"slice",
					conflict.head,
					conflict.main,
					{ ...conflict, paths: conflicted },
					conflict.batch === true,
				),
			]
		: [];

// The reviews and replies no PR has taken yet, with those this build is the first to be told. A failed triage clears
// `read`, so a reply already told can be unread again.
const toldWith = ({ told = [] }: Data, changes: readonly Change[]) => {
	const added = changes.filter(
		(c) => !told.some((t) => t.heading === c.heading && t.body === c.body),
	);
	const all = [...told, ...added];
	return all.length ? all : undefined;
};

// With no change to tell an encore of, a fresh slice runs instead (factory.md, Rules, Build: Encore).
async function performOf(
	tick: Tick,
	{ issue, comments, data }: Entry,
	spec: Spec,
	{ head }: Start,
): Promise<Perform> {
	const request = requestOf(issue, spec);
	const considered = repliesOf(comments, data.read);
	const replies: Change[] = considered
		.filter((c) => isReply(c, tick.login))
		.map((c) => ({ heading: `Reply by ${c.author}`, body: c.body }));
	// The mark stays with no reply to tell, so the next triage is still fed an unanswered question.
	const read = replies.length ? considered.at(-1)?.id : data.read;
	const told = toldWith(data, replies);
	const fresh = {
		request: encoreRequest(request, told ?? []),
		data: { ...data, ...UNCONTINUED, encore: data.encore, read, told },
	};
	if (!data.encore) return fresh;
	const changes = [...replies];
	// A failed landing check is told whatever the owner replied: its encore is cut at the merge that failed.
	if (data.checked)
		changes.push({ heading: "Check on main", body: data.checked });
	const moved = headMoved(data, head);
	const kept = moved
		? { ...data, conflict: undefined, conflicted: undefined }
		: data;
	// A landing conflict is told whatever the owner replied: its encore is cut at the merge that holds the markers.
	changes.push(...(moved ? [HEAD_MOVED] : conflictChanges(data)));
	if (!changes.length) return fresh;
	return {
		request: encoreRequest(request, changes),
		encore: data.encore,
		data: {
			...kept,
			read: considered.at(-1)?.id ?? data.read,
			told,
			// Fed once: an empty tail still marks a ticket with no PR yet.
			checked: data.checked === undefined ? undefined : "",
		},
	};
}

const requested = (reviews: readonly Review[], { review = 0 }: Data) =>
	reviews.filter(
		(r) =>
			r.official &&
			!r.dismissed &&
			r.state === REQUEST_CHANGES &&
			r.id > review,
	);

const reviewChange = (r: Review): Change => ({
	heading: reviewHeading(r.author),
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

const pathList = (paths: readonly string[]) =>
	paths.map((p) => `- \`${p}\``).join("\n");

// The encore is cut at the merge of both sides, whose markers it resolves (factory.md, Rules, Build: Encore).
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

// A PR to another branch is not checked, and one no build can be told about is said, for a rebase by hand.
async function conflictsOf(tick: Tick, pull: Pull) {
	if (pull.base !== BASE) return undefined;
	const found = await tick.landing.conflicts(pull.sha, tick.main);
	if (found && "untold" in found)
		tick.say(
			`PR #${pull.number} conflicts with main where no build can be told how, so it waits for a rebase by hand: ${found.untold.join(", ")}`,
		);
	return found;
}

async function recorded(tick: Tick, concert: string, { unresolved }: Data) {
	const upheld = unresolved
		? unresolvedOf((await tick.maestro.report(concert)).upheld)
		: undefined;
	return upheld ? [{ heading: "Unresolved review", body: upheld }] : [];
}

// A split's PR belongs to its tip, the last child it holds, whose commit is its head, while that child is in review.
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

// `revisionBase` is the commit the build is cut at: the PR's head, or its merge onto `main` when they conflict. On a
// batch, the landing folds into it only as factory.md, Rules, Build: Fold on a batch says.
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
			told: toldWith(data, reviews.map(reviewChange)),
			unresolved: undefined,
			revisionBase: conflicts?.commit ?? pull.sha,
			conflicted: conflicts?.paths,
			conflict: undefined,
		},
	};
}

function runsCodeOn(tick: Tick, { epic, filed }: Split) {
	const tours = [epic, ...filed].map((n) => tourOf(tick.milestone, n));
	return tick.concerts.some(
		(c) =>
			c.status === "running" && fillsCode(c) && tours.includes(c.tour ?? ""),
	);
}

const holdsSettle = (entries: readonly Entry[], split: Split) =>
	entries.some(
		(e) =>
			(split.filed.includes(e.issue.number) &&
				stateOf(e.issue) === "in-progress" &&
				e.data.publish) ||
			(e.issue.number === split.epic && e.data.stackFix?.running),
	);

// A settle pushes or lands a commit built on the PR's head as it stood, which a revision, rebase or rebuild made
// meanwhile would cost. With several code slots, only this holds a split back while its code runs.
const inFlight = (
	tick: Tick,
	entries: readonly Entry[],
	split: Split | undefined,
) =>
	split !== undefined &&
	(runsCodeOn(tick, split) || holdsSettle(entries, split));

async function revise(tick: Tick, entries: Entry[]) {
	const reviewed = entries
		.filter((e) => stateOf(e.issue) === "in-review" && idle(tick, e.issue))
		.sort((a, b) => a.issue.number - b.issue.number);
	if (!reviewed.length) return true;
	const pulls = await tick.forge.pulls();
	for (const entry of reviewed) {
		const split = await splitOf(tick, entry.issue);
		if (inFlight(tick, entries, split)) continue;
		const perform = await revision(tick, entry, pulls, split);
		if (!perform) continue;
		const start = await startOf(tick, entry, split);
		await startBuild(tick, entry, perform, start);
		return false;
	}
	return true;
}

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

// (factory.md, Rules, Build: Stack review).
async function stackReview(tick: Tick, entries: Entry[]) {
	for (const entry of entries) {
		if (!idle(tick, entry.issue)) continue;
		const pull = await reviewDue(tick, entry);
		if (!pull || inFlight(tick, entries, splitOfEpic(entry))) continue;
		await reviewEpic(tick, entry, pull.sha);
		return false;
	}
	return true;
}

function awaitsFix(tick: Tick, entry: Entry, entries: readonly Entry[]) {
	const { issue, data } = entry;
	const split = splitOfEpic(entry);
	const settled = stackReviewOf(data).kind === "settled";
	if (!split || !data.findings || !settled || stateOf(issue) !== "in-progress")
		return undefined;
	if ((data.stackFix?.attempts ?? 0) >= STACK_FIXES || data.stackFix?.filed)
		return undefined;
	return inFlight(tick, entries, split) ? undefined : split;
}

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
		stackFix: markFiled(data),
	});
}

// A head the rejected review did not read is for a new review, not a fix.
async function reviewedHead(tick: Tick, entry: Entry, split: Split) {
	const head = pullOf(await tick.forge.pulls(), entry.issue.number, split)?.sha;
	return head === entry.data.reviewHead ? head : undefined;
}

// (factory.md, Rules, Build: Stack fix). Spends one of the epic's attempts.
async function stackFix(tick: Tick, entries: Entry[]) {
	for (const entry of entries) {
		if (!idle(tick, entry.issue)) continue;
		const split = awaitsFix(tick, entry, entries);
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
	// The slices on the epic's own tour are earlier fixes, so recovery never takes one for this fix.
	const earlier = (
		await tick.maestro.concerts(
			tourOf(tick.milestone, issue.number),
			"all",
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

// `base` is where the PR forked from the tick's `main`.
const rangeOf = async (tick: Tick, { issue, data }: Entry, head: string) => ({
	request: reviewRequest(issue, data.result?.children ?? [], data.filed ?? []),
	base: await tick.landing.mergeBase(head, tick.main),
	head,
});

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

async function queue(
	tick: Tick,
	{ issue, comments, data }: Entry,
	waiting: number[],
) {
	const comment = commentOf(data, "ready-for-agent", tick.login, waiting);
	if (specCommentOf(comments)?.body.trim() === comment.trim()) return;
	await writeSpec(tick, issue.number, "ready-for-agent", data, waiting);
}

const staleLead = (base: string, files: readonly string[]) =>
	`The spec was written on main at ${base.slice(0, 12)}; main has since changed ${files
		.map((f) => `\`${f}\``)
		.join(", ")}. Re-triaging against current main.`;

// Returns false for a brief, a spec with no `specBase` or one whose files are unchanged, and the ticket builds
// (factory.md, Rules, Build: Stale spec).
async function retriage(tick: Tick, { issue, data }: Entry, spec: Spec) {
	if (isBrief(spec) || data.specBase === undefined) return false;
	const files = await tick.landing.changed(
		data.specBase,
		tick.main,
		spec.touches,
	);
	if (!files.length) return false;
	await ask(
		tick,
		issue.number,
		noticeOf(
			staleLead(data.specBase, files),
			"the next tick triages it again.",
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

// A body that is no spec moves to `needs-info` with a question naming each fault, and returns undefined (factory.md,
// Rules, Build: Spec ticket).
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
	const data: Data = {
		result: spec.result,
		version: 1,
		specBase: tick.main,
		askHash: askHashOf(issue.body),
	};
	const { labels } = await tick.forge.issue(issue.number);
	await tick.forge.setLabels(issue.number, triaged(labels, spec.result));
	await writeSpec(tick, issue.number, "ready-for-agent", data);
	tick.say(`#${issue.number}: spec recorded from its body`);
	return { ...entry, data };
}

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

function buildSpec(tick: Tick, { issue, data }: Entry) {
	const running = runningOn(tick, issue);
	const spec = data.result?.spec;
	if (running)
		tick.say(`#${issue.number} waits: its concert ${running.id} still runs`);
	else if (!spec)
		tick.say(
			`#${issue.number} waits: its spec comment holds no spec, so label it needs-triage to triage it again`,
		);
	else return spec;
	return undefined;
}

async function build(tick: Tick, entries: Entry[]) {
	if (!(await revise(tick, entries))) return false;
	const specced = await fromBodies(tick, entries);
	for (const entry of readyTickets(specced, await tick.forge.pinned())) {
		const spec = buildSpec(tick, entry);
		if (!spec) continue;
		const split = await splitOf(tick, entry.issue);
		if (await held(tick, entry, entries, split)) continue;
		// Read once, so what the build is told and the head it records agree.
		const start = await startOf(tick, entry, split);
		const perform = await performOf(tick, entry, spec, start);
		if (!perform.encore && (await retriage(tick, entry, spec))) continue;
		await startBuild(tick, entry, perform, start);
		return false;
	}
	return true;
}

async function held(
	tick: Tick,
	entry: Entry,
	entries: readonly Entry[],
	split: Split | undefined,
) {
	const { number } = entry.issue;
	if (await buried(tick, number, entries, split)) return true;
	const waiting = await waitingOn(tick, entry, entries, split);
	if (!waiting.length) return waitsForBatch(tick, number, entries, split);
	await queue(tick, entry, waiting);
	tick.say(`#${number} waits on ${refs(waiting)}`);
	return true;
}

function waitsForBatch(
	tick: Tick,
	number: number,
	entries: readonly Entry[],
	split: Split | undefined,
) {
	if (!inFlight(tick, entries, split)) return false;
	tick.say(`#${number} waits: its batch has work in flight`);
	return true;
}

// Whether building would force-push over commits of the open PR on the ticket's branch.
async function buried(
	tick: Tick,
	number: number,
	entries: readonly Entry[],
	split: Split | undefined,
) {
	const pull = pullOf(await tick.forge.pulls(), number, split);
	if (!pull) return false;
	const sections = childSectionsOf(pull.body);
	// A ticket with no split owns its branch, so sections there are of a split it no longer is.
	if (!split) {
		if (!sections.size) return false;
		tick.say(
			`#${number} waits: PR #${pull.number} holds children of an earlier split, so land or close it`,
		);
		return true;
	}
	if (!sections.has(number)) return false;
	if (waitsForBatch(tick, number, entries, split)) return true;
	if (tipOf(split, sections) === number) return false;
	tick.say(
		`#${number} is not the tip of PR #${pull.number}, so building it again would drop the later children's commits`,
	);
	return true;
}

// (factory.md, Rules, Build: Dependencies). A blocker that is an earlier sibling is freed by that rule alone.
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

async function closedCited(tick: Tick, issue: number, text: string) {
	const cited = await Promise.all(
		citedIn(text)
			.filter((n) => n !== issue)
			.map((n) => tick.forge.findIssue(n)),
	);
	return cited.filter((i): i is Issue => i?.closed !== undefined);
}

const COMMENT_CITE =
	/(?:#issuecomment-|(?<![\p{L}\p{N}_])comment\s+)(\d+)(?![\p{L}\p{N}_])/giu;

// The issue text sections for the comments the fed replies cite; one level only.
function citedComments(
	comments: readonly Comment[],
	fed: readonly Comment[],
	login: string,
) {
	const cited = new Set(
		fed
			.filter((c) => isReply(c, login))
			.flatMap((c) =>
				Array.from(c.body.matchAll(COMMENT_CITE), (m) => Number(m[1])),
			),
	);
	const skipped = new Set([...fed, specCommentOf(comments)].map((c) => c?.id));
	return comments
		.filter((c) => cited.has(c.id) && !skipped.has(c.id))
		.sort((a, b) => a.id - b.id)
		.flatMap((c) => [
			"",
			`## Comment ${c.id} by ${c.author}, cited in a reply`,
			"",
			c.body.trim(),
		]);
}

// `maestro prune` may have deleted it.
const continuable = async (tick: Tick, id: string | undefined) =>
	id && (await tick.maestro.has(id)) ? id : undefined;

const needsPlanner = (last: Triage | undefined): boolean =>
	last?.children !== undefined ||
	(last?.spec !== undefined && !isBrief(last.spec));

// A re-triage with nothing new to feed asks for a reply instead. True only when it started nothing, so a masterclass
// may follow.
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
	const fed = considered.filter((c) => isFed(c, tick.login));
	if (data.triage && fed.length === 0) {
		await askReply(tick, entry);
		return true;
	}
	const last = data.triage ? data.result : undefined;
	const text = [
		issueText(
			entry.issue,
			fed,
			tick.login,
			last,
			isApproved(data, entry.issue.body),
			data.filed,
		),
		...citedComments(comments, fed, tick.login),
	].join("\n");
	const [closed, pulls, cited] = await Promise.all([
		tick.closed(),
		tick.forge.pulls(),
		closedCited(tick, number, text),
	]);
	const issues = entries.map((e) => e.issue);
	const backlog = join(tick.snapshotDir, `backlog-i${number}.md`);
	await Bun.write(
		backlog,
		snapshot(tick.milestone, number, issues, closed, pulls, cited),
	);
	// Rewritten before an encore too: the encore of a triage the tick started rereads this path from its params.
	const sightings = join(tick.snapshotDir, `sightings-i${number}.md`);
	await writeUnreadSightings(tick, sightings);
	const encore = await continuable(tick, data.triage);
	const id = await startTriage(tick, entry.issue, {
		text,
		backlog,
		respec: needsPlanner(last),
		...(encore ? { encore } : { sightings }),
	});
	if (id === undefined) return false;
	tick.say(`triaging #${number}: concert ${id}`);
	await writeSpec(tick, number, stateOf(entry.issue) ?? "needs-triage", {
		...data,
		read: considered.at(-1)?.id ?? data.read,
		triageAskHash: askHashOf(entry.issue.body),
	});
	return false;
}

// A lone PR must hold one commit past `main`'s history, or the tick says it waits for a rebase by hand.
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

// (factory.md, Rules, Build: Restack). False when it started the concert or halted, so the tick ends.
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
	if (busySlots(tick.concerts, tick.codeSlots).code) return undefined;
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

// Whether the tick goes on; undefined when it did nothing for `entry`.
async function rebaseEntry(
	tick: Tick,
	entries: readonly Entry[],
	entry: Entry,
	pulls: readonly Pull[],
) {
	const split = await splitOf(tick, entry.issue);
	if (inFlight(tick, entries, split)) return undefined;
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

// (factory.md, Rules, Landing and PRs). A build that left no files, or a fresh one whose review measured `tiny`,
// opens the PR from its own report with no publish.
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
		runs: runsOf(result),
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

// Stands in for the build step, which a tick with no free code slot skips.
async function sayFull(tick: Tick, entries: Entry[]) {
	const waiting = readyTickets(entries).map((e) => e.issue.number);
	if (waiting.length)
		tick.say(`no code slot is free, so ready tickets wait: ${refs(waiting)}`);
	return true;
}

// In the second slot a due digest comes first, and its start ends the tick. The publish of a landed slice comes next,
// since it finishes work.
const stepsFor = (busy: Slots) => [
	route,
	sync,
	busy.second ? settleDigests : digestStep,
	followBumps,
	// Ahead of the rebase, which can end the tick.
	...(busy.code ? [sayFull] : []),
	rebaseBehind,
	...(busy.code ? [] : [stackFix, stackReview, build]),
	...(busy.second
		? []
		: [publishDue, readBumpNotes, overdueMasterclass, triage, masterclass]),
];

async function advance(deps: Deps, options: Options, keeps: Keeper) {
	if (await openHalt(deps.forge))
		return deps.say(`halted: close the open ${HALT} issue to resume`);
	const days = markActive(deps, options.digestDir);
	const milestoneId = await deps.forge.milestone(options.milestone);
	if (milestoneId === undefined)
		throw new Error(
			`no milestone ${options.milestone} upstream\nCreate it, or set ${MILESTONE_KEY} or --milestone to an existing one`,
		);
	const concerts = await listConcerts(deps.maestro, options.milestone);
	const busy = busySlots(concerts, options.codeSlots);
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
		keeper: keeps,
		main,
		closed: () => (closed ??= deps.forge.closed(SNAPSHOT_CLOSED_ISSUES)),
		days,
	};
	const steps = options.routeOnly
		? [route, sync, settleDigests]
		: stepsFor(busy);
	for (const step of steps) {
		const entries = await load(tick);
		if (!entries || !(await step(tick, entries))) return;
	}
	if (options.routeOnly)
		tick.say("route-only: routed and synced, started nothing");
}

/**
 * The order is in `docs/agents/factory.md`, One tick. Each step returns whether the tick goes on.
 * @throws Error when the milestone is unknown, the forge or maestro fails, or a keep mark cannot change.
 */
export async function tick(deps: Deps, options: Options): Promise<void> {
	requireSlug(options.milestone);
	if (!deps.lock()) return deps.say("another tick holds the lock");
	const keeps = keeper(deps);
	// Swept before the halt check, so a halt stops no mark.
	await keeps.sweep(await deps.forge.open({}));
	await advance(deps, options, keeps);
	keeps.check();
}

/** The exit code of `run` as the command ends it: a failure goes to `warn`. */
export async function exitCodeOf(
	warn: Deps["warn"],
	run: () => Promise<void>,
): Promise<number> {
	try {
		await run();
		return 0;
	} catch (error) {
		warn(`tour manager: ${message(error)}`);
		return EXIT_FAILED;
	}
}

function codeSlotsOf(flag = "1") {
	if (/^[1-9]\d*$/.test(flag)) return Number(flag);
	throw new Error(
		`--code-slots takes a whole number of at least 1, got "${flag}"`,
	);
}

/** @throws Error naming `MAESTRO_TM_MILESTONE` and its file when neither is set. */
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
	let values: {
		milestone?: string;
		preset?: string[];
		"route-only"?: boolean;
		"code-slots"?: string;
	};
	let codeSlots: number;
	try {
		({ values } = parseArgs({
			options: {
				milestone: { type: "string" },
				preset: { type: "string", multiple: true },
				"route-only": { type: "boolean" },
				"code-slots": { type: "string" },
			},
		}));
		codeSlots = codeSlotsOf(values["code-slots"]);
	} catch (error) {
		console.error(
			`${message(error)}\nusage: bun scripts/factory/index.ts [--milestone <name>] [--preset <name>]... [--route-only] [--code-slots <n>]`,
		);
		process.exit(EXIT_USAGE);
	}
	const code = await exitCodeOf(console.error, async () => {
		loadEnvFile();
		const runtime = process.env.XDG_RUNTIME_DIR;
		if (!runtime)
			throw new Error(
				"XDG_RUNTIME_DIR is not set\nRun the tick in a user session, such as under systemctl --user",
			);
		const options: Options = {
			presets: values.preset ?? [],
			routeOnly: values["route-only"],
			codeSlots,
			milestone: milestoneOf(values.milestone, process.env),
			snapshotDir: join(runtime, "maestro-factory"),
			workspaceCache: cacheOf(process.env),
			digestDir: digestDirOf(process.env),
		};
		mkdirSync(options.snapshotDir, { recursive: true });
		await checkMaestroVersion();
		const tm = forge();
		const account = await tm.account();
		await tick(
			{
				forge: tm,
				maestro: maestro(),
				landing: landing(REPO, account, signingKeyOf(process.env)),
				tools: tools(),
				lock: () => takeLock(join(options.snapshotDir, "lock")) !== undefined,
				say: console.log,
				now: Date.now,
				bumps: {
					start: startBump,
					signed: (commit) => isSigned(REPO, commit),
				},
				pages: wantsPages(process.env)
					? {
							push: (file, signal) =>
								pushPage(file, { env: process.env, forge: tm, signal }),
							limit: pushLimit,
						}
					: undefined,
				warn: console.error,
				has: (path) => existsSync(join(REPO, path)),
			},
			options,
		);
	});
	if (code !== 0) process.exit(code);
}
