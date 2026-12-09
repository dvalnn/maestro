// What every step of a tick shares: its view of the forge and maestro, and the writes a step routes an issue with.
import { resolve } from "node:path";
import type { Comment, Forge, Issue, Pull } from "../../.maestro/forge";
import type { Landing } from "./land";
import type { Concert, Maestro } from "./maestro";
import { riskOf } from "./pick";
import {
	type ChildSection,
	childSectionsOf,
	commentOf,
	type Data,
	dataOf,
	fenced,
	type Option,
	questionOf,
	relabelled,
	specCommentOf,
	tracked,
} from "./route";
import type { State } from "./transitions";

export const HALT = "maestro-tm:halt";
export const REPO = resolve(import.meta.dir, "../..");
export const BASE = "main";
/** How many closed issues the backlog snapshot lists. */
export const CLOSED = 20;

export type Options = {
	milestone: string;
	/** The presets layered last, in order, on each triage, build and masterclass. */
	presets: string[];
	/** Only route settled concerts and sync; start no build, triage or masterclass. */
	routeOnly?: boolean;
	/** Where the tick keeps its snapshots and perform logs. */
	dir: string;
	/** Where the landing workspaces and the concerts' trees live. */
	cache: string;
};
export type Deps = {
	forge: Forge;
	maestro: Maestro;
	landing: Landing;
	/** Takes the tick's lock, false when another tick holds it. */
	lock: () => boolean;
	say: (line: string) => void;
	/** Whether the repo has a file at `path`, relative to its root. */
	has: (path: string) => boolean;
};

export type Entry = { issue: Issue; comments: Comment[]; data: Data };
/** One tick's view: `login` is the account the tick acts as on the forge. */
export type Tick = Deps &
	Options & {
		milestoneId: number;
		concerts: Concert[];
		login: string;
		/** The commit the forge holds as `main`, read once per tick after its guards. */
		main: string;
		/** The newest closed issues, read once per tick. */
		closed: () => Promise<Issue[]>;
	};

export const message = (error: unknown) =>
	error instanceof Error ? error.message : String(error);

export const branchOf = (issue: number) => `maestro-tm/i${issue}`;
export const firstLine = (body: string) => body.split("\n")[0]?.trimEnd();
/** The first line of a child of epic `epic`. */
export const partOf = (epic: number) => `Part of #${epic}`;

/** The epic issue `issue` is a child of, by its `Part of #N` first line. */
export function epicOf(issue: Issue) {
	const found = /^#(\d+)$/.exec(
		firstLine(issue.body)?.replace(partOf(0).slice(0, -2), "") ?? "",
	);
	return found ? Number(found[1]) : undefined;
}

/** An approved split: its `epic` and its `filed` children in order. */
export type Split = { epic: number; filed: number[] };

/**
 * The approved split `issue` is a child of; its children build into one PR on the epic's branch (factory.md, Rules,
 * Landing and PRs: PRs).
 */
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

/** The PR of a change among `pulls`: its `split`'s, else issue `number`'s own. */
export const pullOf = (
	pulls: readonly Pull[],
	number: number,
	split: Split | undefined,
) => {
	const head = branchOf(split ? split.epic : number);
	return pulls.find((p) => p.head === head);
};

/** The last child of `split` that holds a section among `sections`: the tip, whose commit is its PR's head. */
export const tipOf = (
	split: Split,
	sections: ReadonlyMap<number, ChildSection>,
) => split.filed.findLast((n) => sections.has(n));

/** Says that batch PR `pull` conflicts with `main` where no restack resolves it, so it waits for a rebase by hand. */
export const waitsForHand = ({ say }: Pick<Deps, "say">, pull: Pull) =>
	say(
		`PR #${pull.number} of the split conflicts with main, so it waits for a rebase by hand`,
	);

/**
 * Where a build of issue `number` starts: the head of its `split`'s open PR, else the tick's `main`. It `revises` that
 * head when the PR holds the child's section, so the build is folded into it.
 */
export async function startOf(
	tick: Tick,
	number: number,
	split: Split | undefined,
) {
	const pull = split && pullOf(await tick.forge.pulls(), number, split);
	return {
		base: pull?.sha ?? tick.main,
		revises: pull !== undefined && childSectionsOf(pull.body).has(number),
	};
}

/** Files the halt issue: `lead`, then `detail` verbatim in a code block, then what to do next. */
export async function halt(
	{ forge, say }: Pick<Deps, "forge" | "say">,
	title: string,
	lead: string,
	detail: string,
	next?: string,
) {
	const halted = await forge.file({
		title: `Tour manager halted: ${title}`,
		body: [lead, fenced(detail), next, "Close this issue to lift the halt."]
			.filter(Boolean)
			.join("\n\n"),
		labels: [HALT],
	});
	say(`halted on #${halted}: ${title}`);
}

/**
 * Writes `data` to the spec comment of issue `number` for `state`, creating it on the first write, then rewrites the
 * closing line of its body when the comment is new or its version changed. `waiting` lists the open dependencies a
 * queued ticket waits on.
 */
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

/** The tick's question comment: `lead` says what happened, and each of `options` names a label to choose by. */
export const whichWay = (lead: string, options: Option[]) =>
	questionOf(
		[{ ask: WHICH_WAY, lead, options, context: [] }],
		"Label the ticket with your choice.",
	);

/**
 * Posts comment `body` on issue `number` unless one above comment id `after` holds it already, so a repeated tick
 * posts it once and a repeat of an answered question is posted again.
 */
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

/** Moves issue `number` to `state`, keeping its other labels. */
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

/** The data of a ticket with no concert to continue. */
export const UNCONTINUED: Data = {
	encore: undefined,
	revisionBase: undefined,
	conflicted: undefined,
	conflict: undefined,
	checked: undefined,
	publish: undefined,
};

/** Whether `issue` is low risk, so its PR to `main` merges on its own (factory.md, Rules, Policy: Risk). */
export const isLow = (issue: Issue, { result }: Data) =>
	result !== undefined && riskOf(issue, result.risk) === "low";
