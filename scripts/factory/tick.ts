import { resolve } from "node:path";
import {
	type Comment,
	dotenvPath,
	type Forge,
	type Issue,
	type Pull,
} from "../../.maestro/forge";
import type { Run } from "./bump-runs";
import type { Days } from "./digest";
import type { Keeper } from "./keep";
import type { Landing } from "./land";
import type { Concert, Maestro } from "./maestro";
import { riskOf } from "./pick";
import {
	type ChildSection,
	childSectionsOf,
	commentOf,
	type Data,
	dataOf,
	isReview,
	type Option,
	questionOf,
	relabelled,
	specCommentOf,
	tracked,
} from "./route";
import type { Tools } from "./tools";
import type { State } from "./transitions";

export const REPO = resolve(import.meta.dir, "../..");
export const BASE = "main";
export const SNAPSHOT_CLOSED_ISSUES = 20;
export const MILESTONE_KEY = "MAESTRO_TM_MILESTONE";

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

/** @throws Error when the forge has no such milestone. */
export async function milestoneIdOf(
	forge: Pick<Forge, "milestone">,
	milestone: string,
) {
	const id = await forge.milestone(milestone);
	if (id !== undefined) return id;
	throw new Error(
		`no milestone ${milestone} upstream\nCreate it, or set ${MILESTONE_KEY} or --milestone to an existing one`,
	);
}

export type Options = {
	milestone: string;
	/** Layered last, in order, on each triage, build, masterclass and digest. */
	presets: string[];
	/** Only route settled concerts, sync, and copy and push a digest's page; start no build, triage, masterclass or digest. */
	routeOnly?: boolean;
	/** How many code-slot concerts may run at once. */
	codeSlots: number;
	snapshotDir: string;
	workspaceCache: string;
	/** Holds the page of each day, and the file of days beside them. */
	digestDir: string;
};
export type Deps = {
	forge: Forge;
	maestro: Maestro;
	landing: Landing;
	tools: Tools;
	/** Returns false when another tick holds the lock. */
	lock: () => boolean;
	say: (line: string) => void;
	/** In milliseconds since the epoch. */
	now: () => number;
	bumps: {
		/** Tests the release in a process that outlives the tick, once `begin` made the run's folder. */
		start: (run: Run) => void;
		/** Whether the tour manager's key signed `commit`. */
		signed: (commit: string) => Promise<boolean>;
	};
	/** Absent while none of the pages settings is set. */
	pages?: {
		/** Returns the path the page got in the pages repository, and throws the reason when it is not pushed. */
		push: (file: string, signal: AbortSignal) => Promise<string>;
		/** Starts the time that all pushes of one tick share. */
		limit: () => AbortSignal;
	};
	/** Takes a diagnostic, for stderr. */
	warn: (line: string) => void;
	/** `path` is relative to the repo root. */
	has: (path: string) => boolean;
};

export type Entry = { issue: Issue; comments: Comment[]; data: Data };
/** One tick's view: `login` is the account the tick acts as on the forge. */
export type Tick = Deps &
	Options & {
		milestoneId: number;
		concerts: Concert[];
		login: string;
		keeper: Keeper;
		/** Read once per tick, after its guards. */
		main: string;
		/** Read once per tick. */
		closed: () => Promise<Issue[]>;
		/** Absent when the file of days cannot be read or written, which the tick has said. */
		days?: Days;
	};

export const branchOf = (issue: number) => `maestro-tm/i${issue}`;
export const firstLine = (body: string) => body.split("\n")[0]?.trimEnd();
export const partOf = (epic: number) => `Part of #${epic}`;

export function epicOf(issue: Issue) {
	const found = /^#(\d+)$/.exec(
		firstLine(issue.body)?.replace(partOf(0).slice(0, -2), "") ?? "",
	);
	return found ? Number(found[1]) : undefined;
}

/** An approved split: `filed` lists its children in order. */
export type Split = { epic: number; filed: number[] };

/** Its children build into one PR on the epic's branch (factory.md, Rules, Landing and PRs: PRs). */
export async function splitOf(
	{ forge }: Deps,
	issue: Issue,
): Promise<Split | undefined> {
	const epic = epicOf(issue);
	if (epic === undefined) return undefined;
	const { filed } = dataOf(
		specCommentOf(await forge.comments(epic))?.body ?? "",
	);
	return filed?.includes(issue.number) ? { epic, filed } : undefined;
}

export const pullOf = (
	pulls: readonly Pull[],
	number: number,
	split: Split | undefined,
) => {
	const head = branchOf(split ? split.epic : number);
	return pulls.find((p) => p.head === head);
};

/** The tip: its commit is its PR's head. */
export const tipOf = (
	split: Split,
	sections: ReadonlyMap<number, ChildSection>,
) => split.filed.findLast((n) => sections.has(n));

export const waitsForHand = ({ say }: Pick<Deps, "say">, pull: Pull) =>
	say(
		`PR #${pull.number} of the split conflicts with main, so it waits for a rebase by hand`,
	);

// A retry with a review to answer is cut at the PR under review, else it can find its work done.
async function startOfLone(tick: Tick, { issue, data }: Entry) {
	const pull = data.told?.some(isReview)
		? pullOf(await tick.forge.pulls(), issue.number, undefined)
		: undefined;
	return {
		base: pull?.sha ?? tick.main,
		head: undefined,
		revises: pull !== undefined,
	};
}

/**
 * `head` is the open batch PR's. `revises` when the build is cut at an open PR: a batch PR that holds the child's
 * section, or a lone PR whose review was told.
 */
export async function startOf(
	tick: Tick,
	entry: Entry,
	split: Split | undefined,
) {
	if (!split) return startOfLone(tick, entry);
	const { number } = entry.issue;
	const pull = pullOf(await tick.forge.pulls(), number, split);
	return {
		base: pull?.sha ?? tick.main,
		head: pull?.sha,
		revises: pull !== undefined && childSectionsOf(pull.body).has(number),
	};
}

/** Whether an open batch PR is at another head than the one the last build stands on. */
export const headMoved = ({ head }: Data, now: string | undefined) =>
	now !== undefined && head !== now;

/** `waiting` lists the open dependencies a queued ticket waits on. */
export async function writeSpec(
	{ forge, login }: Tick,
	number: number,
	state: State,
	data: Data,
	waiting: readonly number[] = [],
) {
	const comment = commentOf(data, state, login, waiting);
	const found = specCommentOf(await forge.comments(number));
	if (found) await forge.editComment(found.id, comment);
	const id = found?.id ?? (await forge.comment(number, comment));
	const { body } = await forge.issue(number);
	const next = tracked(body, id, data);
	if (next !== body) await forge.edit(number, { body: next });
}

const WHICH_WAY = "Which way should this ticket go?";

export const whichWay = (lead: string, options: Option[]) =>
	questionOf(
		[{ ask: WHICH_WAY, lead, options, context: [] }],
		"Label the ticket with your choice.",
	);

/** Dedupes on comments newer than `after`, so a repeat of an answered question is posted again. */
export async function ask(
	{ forge }: Deps,
	number: number,
	body: string,
	after = 0,
) {
	const comments = await forge.comments(number);
	if (comments.some((c) => c.id > after && c.body.trim() === body.trim()))
		return;
	await forge.comment(number, body);
}

export async function move({ forge }: Deps, number: number, state: State) {
	const { labels } = await forge.issue(number);
	if (labels.includes(`state/${state}`)) return;
	await forge.setLabels(
		number,
		relabelled(labels, ["state"], [`state/${state}`]),
	);
}

export const RETRIAGE: Option = {
	label: "`needs-triage`",
	text: "triage it again",
};

export const UNCONTINUED: Data = {
	encore: undefined,
	revisionBase: undefined,
	conflicted: undefined,
	conflict: undefined,
	checked: undefined,
	publish: undefined,
};

const isLow = ({ issue, data: { result } }: Pick<Entry, "issue" | "data">) =>
	result !== undefined && riskOf(issue, result.risk) === "low";

/** Whether the PR to `main` that holds these changes merges on its own (factory.md, Rules, Policy: Risk). */
export const mergesItself = (held: readonly Pick<Entry, "issue" | "data">[]) =>
	held.every(isLow);
