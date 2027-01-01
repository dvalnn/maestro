import { rm } from "node:fs/promises";
import { join } from "node:path";
import { type Host, hostStore } from "@maestro/core/host";
import {
	type ConcertFilter,
	type ConcertRecord,
	type DiskUse,
	diskUseOf,
	type Unmeasured,
	Unprunable,
} from "@maestro/core/perform";
import { DURATION_EXAMPLE, messageOf } from "@maestro/ir";
import { duration, stateWord } from "@maestro/render-text/live";
import {
	type Command,
	colorOf,
	declinedExit,
	FILTER_OPTIONS,
	filterOf,
	isSet,
	type Options,
	RECORDED,
	textOf,
	type Values,
	warn,
} from "./command";
import {
	EXIT,
	elapsedOf,
	formatBytes,
	jsonOf,
	parseDuration,
	STATUSES,
	stillRunning,
	table,
	usageError,
} from "./output";
import { concertsOf, type Located, type Stored, withStore } from "./session";

const SETTLED = STATUSES.filter((s) => s !== "running");

const PRUNE_OPTIONS = {
	...RECORDED,
	before: {
		type: "string",
		arg: "duration",
		desc: `Prune concerts that settled longer ago than this, such as ${DURATION_EXAMPLE}`,
	},
	all: {
		type: "boolean",
		desc: "Prune every settled concert, leaving out running ones and, without --work, those marked to keep",
	},
	...FILTER_OPTIONS,
	status: {
		...FILTER_OPTIONS.status,
		desc: `Only concerts that are ${SETTLED.join(", ")}`,
	},
	work: {
		type: "boolean",
		desc: "Delete only the working copies hosts hold, and keep the concerts",
	},
	yes: { type: "boolean", desc: "Do not ask before deleting" },
	"dry-run": {
		type: "boolean",
		short: "n",
		desc: "List the concerts it would prune, and prune nothing; one per line, full id first, no header",
	},
} as const satisfies Options;

type Failure = { id: string; reason: string; fix?: false };

const FILTER_FLAGS = [
	"before",
	"tour",
	"workspace",
	"status",
	"composition",
] as const;

function prunable(values: Values): ConcertFilter {
	const filter = filterOf(values);
	if (filter.status === "running")
		throw usageError(
			"--status running cannot be pruned, a running concert has not settled",
			"Pick another status, or stop the concert with 'maestro kill <concert>' first",
		);
	return filter;
}

function cutoffOf(values: Values): number {
	const before = textOf(values, "before");
	return before === undefined
		? Number.POSITIVE_INFINITY
		: Date.now() - parseDuration("--before", before);
}

type Selection =
	{ named: readonly string[] } | { filter: ConcertFilter; cutoff: number };

function selectionChecked(
	values: Values,
	positionals: readonly string[],
): Selection {
	const filtered = FILTER_FLAGS.some((f) => textOf(values, f) !== undefined);
	if (isSet(values, "all")) return everyChecked(positionals, filtered);
	if (positionals.length > 0 && filtered)
		throw usageError(
			"prune takes concert ids or filters, not both",
			"Drop the ids, or drop --before, --tour, --workspace, --status and --composition",
		);
	if (positionals.length > 0) return { named: positionals };
	if (!filtered)
		throw usageError(
			"prune needs concert ids, --all, --before, --tour, --workspace, --status or --composition",
			"Name concerts, pass --all, or pick them with a filter from 'maestro prune --help'",
		);
	return { cutoff: cutoffOf(values), filter: prunable(values) };
}

function everyChecked(
	positionals: readonly string[],
	filtered: boolean,
): Selection {
	if (positionals.length > 0 || filtered)
		throw usageError(
			"prune takes --all alone, without concert ids or filters",
			"Drop --all, or drop the ids and --before, --tour, --workspace, --status and --composition",
		);
	return { filter: {}, cutoff: Number.POSITIVE_INFINITY };
}

// `marked` counts the matching concerts left out for their mark, and is absent where none can be.
type Chosen = { concerts: readonly ConcertRecord[]; marked?: number };

function selected({ store, values }: Stored, selection: Selection): Chosen {
	if ("named" in selection) {
		const named = concertsOf(store, selection.named);
		const running = named.find((c) => c.status === "running");
		if (running) throw stillRunning(running.id, running.pid);
		return { concerts: named };
	}
	const { filter, cutoff } = selection;
	const matching = store
		.concerts(filter)
		.filter((c) => c.settledAt !== undefined && c.settledAt < cutoff);
	if (isSet(values, "work")) return { concerts: matching };
	const concerts = matching.filter((c) => !c.keep);
	return { concerts, marked: matching.length - concerts.length };
}

const unmeasuredText = (id: string, failure: Unmeasured) =>
	failure.part === "host"
		? `host '${failure.host}' cannot measure concert ${id}: ${messageOf(failure.error)}`
		: `cannot measure the directory of concert ${id}: ${messageOf(failure.error)}`;

// From the data root alone: a concert is freed whatever the state of its config (ADR 0010).
const storeOf = ({ dataPaths }: Located, host: Host) =>
	hostStore(dataPaths.root, host.name);

async function measured(
	{ session, values }: Stored,
	concert: ConcertRecord,
): Promise<DiskUse> {
	const use = await diskUseOf(
		session.dataPaths.concerts,
		concert.id,
		session.deps.hosts,
		(host) => storeOf(session, host),
	);
	for (const failure of use.failures)
		warn(session.deps, values, unmeasuredText(concert.id, failure));
	return use;
}

const wholeBytes = ({ bytes, failures }: DiskUse) =>
	failures.length === 0 ? bytes : undefined;

const sizeText = (use: DiskUse) =>
	`${wholeBytes(use) === undefined ? "at least " : ""}${formatBytes(use.bytes)}`;

const totalOf = (uses: readonly DiskUse[]): DiskUse => ({
	bytes: uses.reduce((sum, use) => sum + use.bytes, 0),
	failures: uses.flatMap((use) => use.failures),
});

// Another prune may remove the concert while this one runs, which leaves no record to keep its size.
function recordDiskUse({ store }: Stored, id: string, use: DiskUse) {
	try {
		store.setDiskUse(id, use);
	} catch (error) {
		if (store.find(id)) throw error;
	}
}

async function remeasured(
	stored: Stored,
	concert: ConcertRecord,
): Promise<DiskUse> {
	const use = await measured(stored, concert);
	recordDiskUse(stored, concert.id, use);
	return use;
}

async function diskOf(
	stored: Stored,
	concert: ConcertRecord,
): Promise<DiskUse> {
	return concert.diskUse === undefined
		? remeasured(stored, concert)
		: { bytes: concert.diskUse, failures: [] };
}

type Freeing = {
	verb: "release" | "drop";
	free: (host: Host, concert: string, store: string) => unknown;
};

const RELEASE: Freeing = {
	verb: "release",
	free: (host, concert, store) => host.resources?.release(concert, store),
};

const DROP: Freeing = {
	verb: "drop",
	free: (host, concert, store) => host.resources?.dropWork?.(concert, store),
};

async function released(
	{ session }: Stored,
	id: string,
	{ verb, free }: Freeing,
): Promise<Failure | undefined> {
	for (const host of session.deps.hosts) {
		try {
			await free(host, id, storeOf(session, host));
		} catch (error) {
			return {
				id,
				reason: `host '${host.name}' could not ${verb} it: ${messageOf(error)}`,
			};
		}
	}
	return undefined;
}

// `undefined` when another prune has removed the concert.
async function claimed<T>(
	{ store }: Stored,
	id: string,
	body: (row: ConcertRecord) => Promise<T>,
): Promise<T | Failure | undefined> {
	try {
		return await store.pruning(id, body);
	} catch (error) {
		// A maestro older than the claim may resume or prune the concert while `body` runs.
		const refused = error instanceof Unprunable;
		const left = refused ? error.concert : store.find(id);
		if (!left) return undefined;
		const { status, pid } = left;
		if (status === "running")
			return { id, reason: `it is running in process ${pid}` };
		if (refused) return { id, reason: `process ${pid} is pruning it` };
		throw error;
	}
}

const pruneOne = (
	stored: Stored,
	{ id, keep }: ConcertRecord,
): Promise<Failure | undefined> =>
	claimed(stored, id, async (row) => {
		if (row.keep && !keep)
			return {
				id,
				reason: "it was marked to keep after this prune chose it",
				fix: false,
			};
		const kept = await released(stored, id, RELEASE);
		if (kept) return kept;
		const dir = join(stored.session.dataPaths.concerts, id);
		try {
			await rm(dir, { recursive: true, force: true });
		} catch (error) {
			return {
				id,
				reason: `cannot delete its directory ${dir}: ${messageOf(error)}`,
			};
		}
		// Last, so a concert whose files stay is still listed and can be pruned again.
		stored.store.remove(id);
		return undefined;
	});

// `freed` is undefined when not even a least size is known.
type Freed = { freed: DiskUse | undefined };

type Outcome = Freed & {
	pruned: string[];
	failures: Failure[];
	marked?: number;
};

type Sized = { concert: ConcertRecord; size: DiskUse };

type Step = (target: Sized) => Promise<Freed | Failure>;

function freedBetween(before: DiskUse, after: DiskUse): Freed {
	const [held, left] = [wholeBytes(before), wholeBytes(after)];
	return {
		freed:
			held === undefined || left === undefined
				? undefined
				: { bytes: held - left, failures: [] },
	};
}

function freedIn(steps: readonly Freed[]): DiskUse | undefined {
	const known = steps.flatMap(({ freed }) => freed ?? []);
	return known.length === steps.length ? totalOf(known) : undefined;
}

async function pruneAll(
	targets: readonly Sized[],
	step: Step,
): Promise<Outcome> {
	const pruned: string[] = [];
	const steps: Freed[] = [];
	const failures: Failure[] = [];
	for (const target of targets) {
		const done = await step(target);
		if ("reason" in done) failures.push(done);
		else {
			pruned.push(target.concert.id);
			steps.push(done);
		}
	}
	return { pruned, freed: freedIn(steps), failures };
}

function report({ session: { deps }, json }: Stored, outcome: Outcome) {
	if (json)
		return deps.stdout(
			jsonOf(
				{
					...outcome,
					freed: outcome.freed && wholeBytes(outcome.freed),
					failures: outcome.failures.map(({ id, reason }) => ({ id, reason })),
				},
				deps,
			),
		);
	for (const id of outcome.pruned) deps.stdout(id);
	const freed =
		outcome.freed === undefined
			? "freed size unknown"
			: `freed ${sizeText(outcome.freed)}`;
	deps.stderr(`pruned ${outcome.pruned.length}, ${freed}`);
	for (const f of outcome.failures)
		deps.stderr(
			f.fix === false
				? `concert ${f.id} kept: ${f.reason}`
				: `concert ${f.id} kept: ${f.reason}\nFix that, then prune it again`,
		);
}

const concertsWord = (count: number) =>
	`${count} concert${count === 1 ? "" : "s"}`;

function rehearsed(
	{ session: { deps }, values, json }: Stored,
	targets: readonly Sized[],
	total: DiskUse | undefined,
	marked?: number,
) {
	if (json)
		deps.stdout(
			jsonOf(
				{
					pruned: [],
					wouldPrune: targets.map(({ concert, size }) => ({
						id: concert.id,
						bytes: wholeBytes(size),
					})),
					freed: 0,
					wouldFree: total && wholeBytes(total),
					failures: [],
					marked,
				},
				deps,
			),
		);
	else {
		if (targets.length > 0)
			deps.stdout(
				table(
					targets.map(({ concert, size }) => [
						concert.id,
						stateWord(concert.status, colorOf(deps, values).out),
						duration(elapsedOf(concert)),
						sizeText(size),
					]),
				),
			);
		deps.stderr(
			total === undefined
				? `would delete the working copies of ${concertsWord(targets.length)}`
				: `would prune ${concertsWord(targets.length)}, freeing ${sizeText(total)}`,
		);
	}
	return EXIT.ok;
}

async function declinedPrune(
	{ session: { deps }, values, json }: Stored,
	count: number,
	text: string,
	marked?: number,
): Promise<number | undefined> {
	if (count === 0) return undefined;
	return declinedExit(deps, values, {
		text,
		reason: "prune asks before it deletes",
		declined: () => {
			if (json)
				deps.stdout(
					jsonOf({ pruned: [], freed: 0, failures: [], marked }, deps),
				);
			else deps.stderr("nothing pruned");
		},
	});
}

function finished(stored: Stored, outcome: Outcome) {
	report(stored, outcome);
	return outcome.failures.length > 0 ? EXIT.failed : EXIT.ok;
}

const sizedBy = (
	concerts: readonly ConcertRecord[],
	sizeOf: (concert: ConcertRecord) => Promise<DiskUse>,
): Promise<Sized[]> =>
	Promise.all(
		concerts.map(async (concert) => ({ concert, size: await sizeOf(concert) })),
	);

async function prunedWhole(stored: Stored, { concerts, marked }: Chosen) {
	if (marked && !stored.json)
		stored.session.deps.stderr(
			`left out ${concertsWord(marked)} marked to keep`,
		);
	const targets = await sizedBy(concerts, (c) => diskOf(stored, c));
	const total = totalOf(targets.map(({ size }) => size));
	if (isSet(stored.values, "dry-run"))
		return rehearsed(stored, targets, total, marked);
	const question = `Prune ${concertsWord(targets.length)}, freeing ${sizeText(total)}?`;
	const declined = await declinedPrune(
		stored,
		targets.length,
		question,
		marked,
	);
	if (declined !== undefined) return declined;
	const whole: Step = async ({ concert, size }) =>
		(await pruneOne(stored, concert)) ?? { freed: size };
	return finished(stored, { ...(await pruneAll(targets, whole)), marked });
}

async function leanOne(
	stored: Stored,
	{ concert: { id }, size }: Sized,
): Promise<Freed | Failure> {
	const done = await claimed(stored, id, async (row) => {
		const kept = await released(stored, id, DROP);
		if (kept) return kept;
		return freedBetween(size, await remeasured(stored, row));
	});
	return done ?? { freed: size };
}

async function prunedWork(stored: Stored, concerts: readonly ConcertRecord[]) {
	const targets = await sizedBy(concerts, (c) => measured(stored, c));
	if (isSet(stored.values, "dry-run"))
		return rehearsed(stored, targets, undefined);
	const question = `Delete the working copies of ${concertsWord(targets.length)}?`;
	const declined = await declinedPrune(stored, targets.length, question);
	if (declined !== undefined) return declined;
	const lean: Step = (target) => leanOne(stored, target);
	return finished(stored, await pruneAll(targets, lean));
}

function pruned(stored: Stored, selection: Selection) {
	const chosen = selected(stored, selection);
	return isSet(stored.values, "work")
		? prunedWork(stored, chosen.concerts)
		: prunedWhole(stored, chosen);
}

export const prune: Command = {
	usage: "prune <concert>... | <filter>... | --all [flags]",
	arguments: [["<concert>", "A settled concert, as 'maestro ls' lists it"]],
	options: PRUNE_OPTIONS,
	examples: [
		[
			"See what pruning week-old concerts would free",
			"maestro prune --before 7d -n",
		],
		["Prune them", "maestro prune --before 7d"],
		[
			"Free the working copies of every concert, keeping the concerts",
			"maestro prune --work --all",
		],
	],
	execute: (args, deps) =>
		withStore(
			{
				options: PRUNE_OPTIONS,
				fix: "Flags are listed in 'maestro prune --help'",
				check: selectionChecked,
			},
			args,
			deps,
			pruned,
		),
};
