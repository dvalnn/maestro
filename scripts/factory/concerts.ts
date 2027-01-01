// The tick's concerts run in a tree of its `main` (factory.md, Rules, Landing and PRs: Tick base).
import { realpathSync } from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import type { Issue } from "../../.maestro/forge";
import type { Risk } from "../../.maestro/triage/risk";
import { halt } from "./halt";
import type { Concert, Maestro } from "./maestro";
import { areaOf, riskOf } from "./pick";
import { message } from "./text";
import type { Tick } from "./tick";

type Kind = {
	file: string;
	pack: string;
	composition: string;
	/** What its tours start with, in place of the milestone. */
	tour?: string;
};
// A bare composition file's pack is its stem.
const TRIAGE: Kind = {
	file: "triage.ts",
	pack: "triage",
	composition: "triage",
};
export const SLICE: Kind = {
	file: "slice.ts",
	pack: "slice",
	composition: "slice",
};
const PUBLISH: Kind = {
	file: "publish.ts",
	pack: "publish",
	composition: "publish",
};
const STACK_REVIEW: Kind = {
	file: "review.ts",
	pack: "review",
	composition: "review",
};
const RESTACK: Kind = {
	file: "restack.ts",
	pack: "restack",
	composition: "restack",
};
const MASTERCLASS: Kind = {
	file: "masterclass.ts",
	pack: "masterclass",
	composition: "masterclass",
};
const BUMP_NOTES: Kind = {
	file: "bump-notes.ts",
	pack: "bump-notes",
	composition: "bump-notes",
};
const DIGEST: Kind = {
	file: "digest.ts",
	pack: "digest",
	composition: "digest",
	tour: "digest",
};
// No factory kind: it fills no slot, and no slice, spend or masterclass counts it.
const LANDING_CHECK: Kind = {
	file: "landing-check.ts",
	pack: "landing-check",
	composition: "landing-check",
};
const TRIAGE_PRESET = "triage";
const STACK_REVIEW_PRESET = "high";
const FIXES_REVIEW_PRESET = "medium";
const RESTACK_PRESET = "medium";
const DIGEST_PRESET = "digest";
const TITLE_CHARS = 60;

const FACTORY_KINDS: Kind[] = [
	SLICE,
	PUBLISH,
	TRIAGE,
	STACK_REVIEW,
	RESTACK,
	MASTERCLASS,
	BUMP_NOTES,
	DIGEST,
];
/** Every kind of concert the factory starts, the landing check too. */
export const FACTORY_CONCERT_KINDS = [...FACTORY_KINDS, LANDING_CHECK];

const is = (kind: Kind) => (c: Concert) =>
	c.pack === kind.pack && c.composition === kind.composition;
export const isTriage = is(TRIAGE);
export const isSlice = is(SLICE);
export const isPublish = is(PUBLISH);
export const isStackReview = is(STACK_REVIEW);

export const fillsCode = (c: Concert) =>
	isSlice(c) || isStackReview(c) || is(RESTACK)(c);

/**
 * `code` once `codeSlots` of slices, encores, stack reviews and restacks run; `second` while any other concert does.
 */
export type Slots = { code: boolean; second: boolean };

export function busySlots(
	concerts: readonly Concert[],
	codeSlots: number,
): Slots {
	const running = concerts.filter((c) => c.status === "running");
	return {
		code: running.filter(fillsCode).length >= codeSlots,
		second: running.some((c) => !fillsCode(c)),
	};
}

/**
 * The newest concerts of `milestone` and the newest digests, newest first, listed kind by kind so that a kind's running
 * concert and newest settle are never crowded out by another kind's.
 */
export async function listConcerts(
	maestro: Maestro,
	milestone: string,
): Promise<Concert[]> {
	const lists = await Promise.all(
		FACTORY_KINDS.map((k) =>
			maestro.concerts(k.tour ?? milestone, undefined, k),
		),
	);
	// Equal start times order by descending id, as maestro's own list does.
	return lists
		.flat()
		.sort(
			(a, b) =>
				(b.startedAt ?? 0) - (a.startedAt ?? 0) || (a.id < b.id ? 1 : -1),
		);
}

// A ticket's tour, a milestone's masterclass, a notes read's and a digest's: every tour the tick performs on.
const FACTORY_TOUR =
	/\.(i\d+|masterclass|n[0-9a-f]+)$|^digest\.\d{4}-\d\d-\d\d$/;

const onFactoryTour = ({ tour = "" }: Concert) =>
	!BENCH_REPLAY.test(tour) && FACTORY_TOUR.test(tour);

/** The factory concerts of any milestone that started or settled from `from` to before `to`. */
export async function concertsBetween(
	maestro: Maestro,
	from: number,
	to: number,
): Promise<Concert[]> {
	const lists = await Promise.all(
		FACTORY_CONCERT_KINDS.map((k) => maestro.ofKind(k)),
	);
	const within = (at?: number) => at !== undefined && at >= from && at < to;
	return lists
		.flat()
		.filter(
			(c) => onFactoryTour(c) && (within(c.startedAt) || within(c.settledAt)),
		);
}

export const tourOf = (milestone: string, issue: number) =>
	`${milestone}.i${issue}`;

/** The tour the replay bench performs under. */
export const BENCH_TOUR = "bench";
const TICKET_TOUR = /^.+\.i(\d+)$/;
/** A replay's tour, capturing its arm and ticket. It names an arm, so a milestone called `bench` has ticket tours. */
export const BENCH_REPLAY = new RegExp(`^${BENCH_TOUR}\\.([^.]+)\\.i(\\d+)$`);

/** The ticket whose tour this is; none for a bench replay or a tour of no ticket. */
export function ticketOf(tour = ""): number | undefined {
	if (BENCH_REPLAY.test(tour)) return undefined;
	const issue = TICKET_TOUR.exec(tour)?.[1];
	return issue === undefined ? undefined : Number(issue);
}

export const titleOf = ({ title }: Issue) =>
	`factory: ${title.length > TITLE_CHARS ? `${title.slice(0, TITLE_CHARS - 1)}…` : title}`;

export const masterclassTour = (milestone: string) =>
	`${milestone}.masterclass`;
export const isMasterclass = (c: Concert, milestone: string) =>
	is(MASTERCLASS)(c) && c.tour === masterclassTour(milestone);

const named = (tick: Tick, issue: Issue) => ({
	tour: tourOf(tick.milestone, issue.number),
	title: titleOf(issue),
});

type Run = {
	kind: Kind;
	/** What halts the tick when it does not start, such as "masterclass". */
	what: string;
	/** The commit the concert's lane is cut from, which `-c target.base` pins. */
	cut: string;
	/** The concert to continue, else a fresh one performs `kind`'s composition in a tree of the tick's `main`. */
	encore?: string;
	params: string[];
	/** The kind's presets, ahead of the tick's. */
	presets: string[];
	tour: string;
	title: string;
	log?: string;
};

const COMMIT = /^[0-9a-f]{40}$/;

const refused = (run: Run, error: unknown) =>
	[
		`${run.what} did not start`,
		`${run.what[0]?.toUpperCase()}${run.what.slice(1)} did not start:`,
		message(error),
	] as const;

// The commit encore `id` ran at: its recorded tree sits under `root` as `<commit>/maestro-tm`, or, made before that
// layout, as `<commit>`.
// @throws Error when the tree is at no commit or the repository lacks it.
async function encoreCommit(tick: Tick, id: string, root: string) {
	const tree = await tick.maestro.tree(id);
	const commit = treeNameUnder(root, tree) ?? "";
	if (!COMMIT.test(commit))
		throw new Error(
			`${id}'s tree is not at a commit under ${root}: ${tree}\nStart a fresh concert for it instead`,
		);
	try {
		return await tick.landing.commit(commit);
	} catch {
		throw new Error(
			`${id}'s tree is at commit ${commit}, which the repository does not have\nStart a fresh concert for it instead`,
		);
	}
}

function located(path: string): string {
	try {
		return realpathSync(path);
	} catch {
		const up = dirname(resolve(path));
		return up === resolve(path)
			? up
			: join(located(up), basename(resolve(path)));
	}
}

function treeNameUnder(root: string, dir: string) {
	const [name, ...rest] = relative(located(root), located(dir)).split(sep);
	return name && name !== ".." && rest.length > 0 ? name : undefined;
}

// The commits whose trees a running factory concert of any milestone performs in, which no tree being made may remove;
// "all" when a tree cannot be read, so none is removed on a guess.
async function busyTrees(tick: Tick, root: string) {
	const running = (await tick.maestro.running()).filter((c) =>
		FACTORY_CONCERT_KINDS.some((k) => is(k)(c)),
	);
	const reads = await Promise.allSettled(
		running.map((c) => tick.maestro.tree(c.id)),
	);
	let unreadable = false;
	const keep: string[] = [];
	reads.forEach((read, i) => {
		if (read.status === "fulfilled") {
			const name = treeNameUnder(root, read.value);
			if (name) keep.push(name);
			return;
		}
		unreadable = true;
		const reason = message(read.reason).replace(/\s+/g, " ").trim();
		tick.say(
			`kept every tree: cannot read ${running[i]?.id}'s tree: ${reason}`,
		);
	});
	return unreadable ? "all" : keep;
}

// The tree of the tick's `main`, so only approved code runs.
async function mainTree(tick: Tick) {
	const root = join(tick.workspaceCache, "trees");
	return tick.landing.tree(tick.main, root, await busyTrees(tick, root));
}

// At the tick's `main` whatever its cut, so only approved code runs; an encore at the commit its first concert's tree
// holds. A tree that cannot be made throws, so the tick ends without a halt and the next retries.
async function treeOf(tick: Tick, run: Run) {
	if (!run.encore) return mainTree(tick);
	const root = join(tick.workspaceCache, "trees");
	const keep = await busyTrees(tick, root);
	let commit: string;
	try {
		commit = await encoreCommit(tick, run.encore, root);
	} catch (error) {
		await halt(tick, ...refused(run, error));
		return undefined;
	}
	return tick.landing.tree(commit, root, keep);
}

// What changed is in the params, which hold the whole text for an agent that starts anew.
const GUIDANCE = "Address the newest instructions in the task.";

// The exact directories, so that no later move of a mise link reaches a running concert.
async function toolsAt(tick: Tick, cut: string) {
	const config = await tick.landing.source(cut, "mise.toml");
	return tick.tools.directories(config, cut);
}

async function launch(tick: Tick, run: Run, dir: string) {
	const head = run.encore
		? ["encore", run.encore, GUIDANCE]
		: ["perform", join(dir, ".maestro", run.kind.file)];
	// An encore runs under its concert's recorded config, presets included, and takes no --preset (ADR 0019).
	const presets = run.encore ? [] : [...run.presets, ...tick.presets];
	const args = [
		...head,
		...run.params,
		...presets.flatMap((p) => ["--preset", p]),
		"--tour",
		run.tour,
		"--title",
		run.title,
		"-c",
		`sandbox.path=${JSON.stringify(await toolsAt(tick, run.cut))}`,
		"-c",
		`target.base=${run.cut}`,
	];
	const id = await tick.maestro.start(args, run.log, dir);
	if (ticketOf(run.tour) !== undefined) await tick.keeper.started(id);
	return id;
}

async function tryConcert(tick: Tick, run: Run) {
	const dir = await treeOf(tick, run);
	return dir && tryLaunch(tick, run, dir);
}

async function tryLaunch(tick: Tick, run: Run, dir: string) {
	try {
		return await launch(tick, run, dir);
	} catch (error) {
		return error instanceof Error ? error : new Error(message(error));
	}
}

async function startConcert(tick: Tick, run: Run) {
	const started = await tryConcert(tick, run);
	if (!(started instanceof Error)) return started;
	await halt(tick, ...refused(run, started));
	return undefined;
}

/** An encore rereads the sightings file its recorded params name. */
export const startTriage = (
	tick: Tick,
	issue: Issue,
	input: { text: string; backlog: string; respec: boolean } & (
		| { sightings: string; encore?: undefined }
		| { encore: string }
	),
) =>
	startConcert(tick, {
		kind: TRIAGE,
		what: `triage of #${issue.number}`,
		cut: tick.main,
		encore: input.encore,
		params: [
			"--issue",
			input.text,
			"--backlog",
			input.backlog,
			...(input.encore === undefined ? ["--sightings", input.sightings] : []),
			input.respec ? "--respec" : "--no-respec",
		],
		presets: [TRIAGE_PRESET],
		...named(tick, issue),
	});

/** `risk` is the triaged one; the issue's `risk/` label overrides it. */
export function startSlice(
	tick: Tick,
	issue: Issue,
	input: {
		request: string;
		risk: Risk;
		encore?: string;
		revisionBase?: string;
		base?: string;
	},
) {
	const { revisionBase } = input;
	const area = areaOf(issue);
	return startConcert(tick, {
		kind: SLICE,
		what: `build of #${issue.number}`,
		cut: revisionBase ?? input.base ?? tick.main,
		encore: input.encore,
		params: [
			"--request",
			input.request,
			"--revises",
			revisionBase ? `${revisionBase}^!` : "",
			// Tests come first only on the first build: an encore's change already holds them.
			...(input.encore ? ["-c", "classics.build.testFirst=false"] : []),
		],
		presets: [
			riskOf(issue, input.risk),
			...(area && tick.has(`.maestro/presets/area-${area}.yaml`)
				? [`area-${area}`]
				: []),
		],
		...named(tick, issue),
	});
}

/** Returns a refused start as an `Error` and files no halt: the PR opens from the build's report. */
export function startPublish(
	tick: Tick,
	issue: Issue,
	input: {
		commit: string;
		risk: Risk;
		files: { spec: string; upheld: string; review?: string; brief?: string };
		/** What the spec's proof claims, as `claims` takes them; empty for none. */
		claims?: string;
		/** The spec's hand runs, as `runs` takes them; empty for none. */
		runs?: string;
		/** The one-way door the planner named. */
		contract?: string;
	},
) {
	const { files } = input;
	return tryConcert(tick, {
		kind: PUBLISH,
		what: `publish of #${issue.number}`,
		cut: input.commit,
		params: [
			"--revs",
			`${input.commit}^!`,
			"--spec",
			files.spec,
			"--upheld",
			files.upheld,
			...(files.review ? ["--review", files.review] : []),
			...(files.brief ? ["--brief", files.brief] : []),
			...(input.claims ? ["--claims", input.claims] : []),
			...(input.runs ? ["--runs", input.runs] : []),
			...(input.contract ? ["--contract", input.contract] : []),
		],
		presets: [riskOf(issue, input.risk)],
		...named(tick, issue),
	});
}

const TOUR_HASH_CHARS = 10;

/** One read's own tour. It is hashed to be no longer than the masterclass's, which bounds the milestone. */
export function bumpNotesTour(milestone: string, key: string) {
	const hash = new Bun.CryptoHasher("sha256").update(key).digest("hex");
	return `${milestone}.n${hash.slice(0, TOUR_HASH_CHARS)}`;
}

/** Returns a refused start as an `Error` and files no halt: the PR says that it has no read. */
export async function startBumpNotes(
	tick: Tick,
	input: {
		harness: string;
		version: string;
		/** Oldest first, `version` last. */
		releases: readonly string[];
		notes: string;
		tour: string;
	},
) {
	const run: Run = {
		kind: BUMP_NOTES,
		what: `notes read of ${input.harness} ${input.version}`,
		cut: tick.main,
		params: [
			"--harness",
			input.harness,
			"--releases",
			input.releases.join(","),
			"--notes",
			input.notes,
		],
		presets: [TRIAGE_PRESET],
		tour: input.tour,
		title: `factory: notes of ${input.harness} ${input.version}`,
	};
	return tryLaunch(tick, run, await mainTree(tick));
}

export const digestTour = (date: string) => `${DIGEST.tour}.${date}`;

/** @throws Error when the concert does not start. */
export async function startDigest(tick: Tick, date: string, dayFile: string) {
	const run: Run = {
		kind: DIGEST,
		what: `digest of ${date}`,
		cut: tick.main,
		params: ["--day", dayFile],
		presets: [DIGEST_PRESET],
		tour: digestTour(date),
		title: `factory: digest of ${date}`,
	};
	return launch(tick, run, await mainTree(tick));
}

/** What a start that gave no id left on `tour`: its concert, a launch that may still record one, or neither. */
export async function leftOn({ maestro }: Tick, tour: string) {
	// Asked before the list: a launch that ends between the two has recorded its concert by then, or never will.
	const launching = await maestro.isPerforming(tour);
	const [concert] = await maestro.concerts(tour);
	return concert ?? (launching ? "launching" : "none");
}

const RANGES = {
	review: {
		kind: STACK_REVIEW,
		what: "stack review",
		preset: STACK_REVIEW_PRESET,
	},
	fixes: {
		kind: STACK_REVIEW,
		what: "stack review",
		preset: FIXES_REVIEW_PRESET,
	},
	restack: { kind: RESTACK, what: "restack", preset: RESTACK_PRESET },
};

export const startRange = (
	tick: Tick,
	issue: Issue,
	input: { request: string; base: string; head: string; cut: string },
	as: keyof typeof RANGES,
) =>
	startConcert(tick, {
		kind: RANGES[as].kind,
		what: `${RANGES[as].what} of #${issue.number}`,
		cut: input.cut,
		params: [
			"--request",
			input.request,
			"--revs",
			`${input.base}..${input.head}`,
		],
		presets: [RANGES[as].preset],
		...named(tick, issue),
	});

export const startMasterclass = (
	tick: Tick,
	files: { lessons: string; reports: string; backlog: string },
) =>
	startConcert(tick, {
		kind: MASTERCLASS,
		what: "masterclass",
		cut: tick.main,
		params: [
			"--lessons",
			files.lessons,
			"--reports",
			files.reports,
			"--backlog",
			files.backlog,
		],
		presets: [TRIAGE_PRESET],
		tour: masterclassTour(tick.milestone),
		title: "factory: masterclass",
		log: join(tick.snapshotDir, "masterclass.log"),
	});

/**
 * @throws Error when the check does not start, for the landing to halt on.
 */
export async function startLandingCheck(
	tick: Tick,
	issue: Issue,
	merge: string,
) {
	const run: Run = {
		kind: LANDING_CHECK,
		what: `landing check of #${issue.number}`,
		cut: merge,
		params: [],
		presets: [],
		...named(tick, issue),
	};
	return launch(tick, run, await mainTree(tick));
}
