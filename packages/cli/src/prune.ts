import { rm } from "node:fs/promises";
import { join } from "node:path";
import type { Host, HostSetup } from "@maestro/core/host";
import {
	type ConcertFilter,
	type ConcertRecord,
	type DiskUse,
	diskUseOf,
	type Unmeasured,
} from "@maestro/core/perform";
import { DURATION_EXAMPLE, messageOf } from "@maestro/ir";
import { duration, stateWord } from "@maestro/render-text/live";
import {
	type Command,
	colorOf,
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
import {
	concertsOf,
	type Located,
	openRecorded,
	type Stored,
	setupsOf,
	withStore,
} from "./session";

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
		desc: "Prune every settled concert, leaving running ones out",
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

type Failure = { id: string; reason: string; fix: boolean };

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

function selected({ store }: Stored, selection: Selection): ConcertRecord[] {
	if ("named" in selection) {
		const named = concertsOf(store, selection.named);
		const running = named.find((c) => c.status === "running");
		if (running) throw stillRunning(running.id, running.pid);
		return named;
	}
	const { filter, cutoff } = selection;
	return store
		.concerts(filter)
		.filter((c) => c.settledAt !== undefined && c.settledAt < cutoff);
}

const unmeasuredText = (id: string, failure: Unmeasured) =>
	failure.part === "host"
		? `host '${failure.host}' cannot measure concert ${id}: ${messageOf(failure.error)}`
		: `cannot measure the directory of concert ${id}: ${messageOf(failure.error)}`;

async function measured(
	{ session, store, values }: Stored,
	concert: ConcertRecord,
): Promise<DiskUse> {
	const use = await diskUseOf(
		session.files.concerts,
		concert.id,
		session.deps.hosts,
		await setupsOf(session, openRecorded(session, store, concert)),
	);
	for (const failure of use.failures)
		warn(session.deps, values, unmeasuredText(concert.id, failure));
	return use;
}

const wholeBytes = ({ bytes, failures }: DiskUse) =>
	failures.length === 0 ? bytes : undefined;

// Another prune may remove the concert while this one runs, which leaves no record to keep its size.
function recordDiskUse({ store }: Stored, id: string, bytes: number) {
	try {
		store.setDiskUse(id, bytes);
	} catch (error) {
		if (store.find(id)) throw error;
	}
}

async function remeasured(
	stored: Stored,
	concert: ConcertRecord,
): Promise<DiskUse> {
	const use = await measured(stored, concert);
	const whole = wholeBytes(use);
	if (whole !== undefined) recordDiskUse(stored, concert.id, whole);
	return use;
}

async function diskOf(stored: Stored, concert: ConcertRecord): Promise<number> {
	return concert.diskUse ?? (await remeasured(stored, concert)).bytes;
}

type Freeing = {
	verb: "release" | "drop";
	free: (host: Host, concert: string, setup: HostSetup) => unknown;
};

const RELEASE: Freeing = {
	verb: "release",
	free: (host, concert, setup) => host.resources?.release(concert, setup),
};

const DROP: Freeing = {
	verb: "drop",
	free: (host, concert, setup) => host.resources?.dropWork?.(concert, setup),
};

// Only the host's failure is one the user can fix and prune again.
async function released(
	{ session, store }: Stored,
	row: ConcertRecord,
	{ verb, free }: Freeing,
): Promise<Pick<Failure, "reason" | "fix"> | undefined> {
	const opened = openRecorded(session, store, row);
	if (opened.kind !== "composes")
		return {
			reason: "problem" in opened ? opened.problem : messageOf(opened.error),
			fix: false,
		};
	const setup = await setupsOf(session, opened);
	for (const host of session.deps.hosts) {
		try {
			await free(host, row.id, setup(host));
		} catch (error) {
			return {
				reason: `host '${host.name}' could not ${verb} it: ${messageOf(error)}`,
				fix: true,
			};
		}
	}
	return undefined;
}

const running = (row: ConcertRecord): Failure => ({
	id: row.id,
	reason: `it is running in process ${row.pid}`,
	fix: true,
});

// Another prune may have removed the record, and a resume may have started the concert.
function forgotten({ store }: Stored, concert: string): Failure | undefined {
	try {
		store.remove(concert);
	} catch (error) {
		const left = store.find(concert);
		if (left?.status === "running") return running(left);
		if (left) throw error;
	}
	return undefined;
}

async function pruneOne(
	stored: Stored,
	concert: string,
): Promise<Failure | undefined> {
	const { session, store } = stored;
	const row = store.find(concert);
	if (row?.status === "running") return running(row);
	if (row) {
		const kept = await released(stored, row, RELEASE);
		if (kept) return { id: concert, ...kept };
		const now = store.find(concert);
		if (now?.status === "running") return running(now);
	}
	const dir = join(session.files.concerts, concert);
	try {
		await rm(dir, { recursive: true, force: true });
	} catch (error) {
		return {
			id: concert,
			reason: `cannot delete its directory ${dir}: ${messageOf(error)}`,
			fix: true,
		};
	}
	// Last, so a concert whose files stay is still listed and can be pruned again.
	return row && forgotten(stored, concert);
}

async function confirmed(
	session: Located,
	yes: boolean,
	question: string,
): Promise<boolean> {
	if (yes) return true;
	if (!session.deps.confirm)
		throw usageError(
			"prune asks before it deletes, and there is no terminal to ask on",
			"Pass --yes",
		);
	return session.deps.confirm(question);
}

// `freed` is undefined when it is not known.
type Freed = { freed: number | undefined };

type Outcome = Freed & { pruned: string[]; failures: Failure[] };

type Step = (
	concert: ConcertRecord,
	size: number | undefined,
) => Promise<Freed | Failure>;

const freedBetween = (
	before: number | undefined,
	after: number | undefined,
): Freed => ({
	freed:
		before === undefined || after === undefined ? undefined : before - after,
});

function freedIn(steps: readonly Freed[]): number | undefined {
	let sum = 0;
	for (const { freed } of steps) {
		if (freed === undefined) return undefined;
		sum += freed;
	}
	return sum;
}

async function pruneAll(
	targets: readonly ConcertRecord[],
	sizes: readonly (number | undefined)[],
	step: Step,
): Promise<Outcome> {
	const pruned: string[] = [];
	const steps: Freed[] = [];
	const failures: Failure[] = [];
	for (const [i, concert] of targets.entries()) {
		const done = await step(concert, sizes[i]);
		if ("reason" in done) failures.push(done);
		else {
			pruned.push(concert.id);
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
					failures: outcome.failures.map(({ id, reason }) => ({ id, reason })),
				},
				deps,
			),
		);
	for (const id of outcome.pruned) deps.stdout(id);
	const freed =
		outcome.freed === undefined
			? "freed size unknown"
			: `freed ${formatBytes(outcome.freed)}`;
	deps.stderr(`pruned ${outcome.pruned.length}, ${freed}`);
	for (const f of outcome.failures)
		deps.stderr(
			f.fix
				? `concert ${f.id} kept: ${f.reason}\nFix that, then prune it again`
				: `concert ${f.id} kept: ${f.reason}`,
		);
}

const concertsWord = (count: number) =>
	`${count} concert${count === 1 ? "" : "s"}`;

function rehearsed(
	{ session: { deps }, values, json }: Stored,
	targets: readonly ConcertRecord[],
	sizes: readonly number[],
	total: number | undefined,
) {
	if (json)
		deps.stdout(
			jsonOf(
				{
					pruned: [],
					wouldPrune: targets.map((c, i) => ({ id: c.id, bytes: sizes[i] })),
					freed: 0,
					wouldFree: total,
					failures: [],
				},
				deps,
			),
		);
	else {
		if (targets.length > 0)
			deps.stdout(
				table(
					targets.map((c, i) => [
						c.id,
						stateWord(c.status, colorOf(deps, values).out),
						duration(elapsedOf(c)),
						formatBytes(sizes[i] ?? 0),
					]),
				),
			);
		deps.stderr(
			total === undefined
				? `would delete the working copies of ${concertsWord(targets.length)}`
				: `would prune ${concertsWord(targets.length)}, freeing ${formatBytes(total)}`,
		);
	}
	return EXIT.ok;
}

async function proceeds(
	{ session, values }: Stored,
	count: number,
	question: string,
): Promise<boolean> {
	return (
		count === 0 || (await confirmed(session, isSet(values, "yes"), question))
	);
}

function declined({ session: { deps }, json }: Stored) {
	if (json) deps.stdout(jsonOf({ pruned: [], freed: 0, failures: [] }, deps));
	else deps.stderr("nothing pruned");
	return EXIT.ok;
}

function finished(stored: Stored, outcome: Outcome) {
	report(stored, outcome);
	return outcome.failures.length > 0 ? EXIT.failed : EXIT.ok;
}

async function prunedWhole(stored: Stored, targets: readonly ConcertRecord[]) {
	const sizes = await Promise.all(targets.map((c) => diskOf(stored, c)));
	const total = sizes.reduce((sum, size) => sum + size, 0);
	if (isSet(stored.values, "dry-run"))
		return rehearsed(stored, targets, sizes, total);
	const question = `Prune ${concertsWord(targets.length)}, freeing ${formatBytes(total)}?`;
	if (!(await proceeds(stored, targets.length, question)))
		return declined(stored);
	const whole: Step = async ({ id }, size) =>
		(await pruneOne(stored, id)) ?? { freed: size };
	return finished(stored, await pruneAll(targets, sizes, whole));
}

async function leanOne(
	stored: Stored,
	concert: ConcertRecord,
	before: number | undefined,
): Promise<Freed | Failure> {
	const row = stored.store.find(concert.id) ?? concert;
	if (row.status === "running") return running(row);
	const kept = await released(stored, row, DROP);
	if (kept) return { id: row.id, ...kept };
	return freedBetween(before, wholeBytes(await remeasured(stored, row)));
}

async function prunedWork(stored: Stored, targets: readonly ConcertRecord[]) {
	const uses = await Promise.all(targets.map((c) => measured(stored, c)));
	if (isSet(stored.values, "dry-run"))
		return rehearsed(
			stored,
			targets,
			uses.map((use) => use.bytes),
			undefined,
		);
	const question = `Delete the working copies of ${concertsWord(targets.length)}?`;
	if (!(await proceeds(stored, targets.length, question)))
		return declined(stored);
	const lean: Step = (concert, before) => leanOne(stored, concert, before);
	return finished(stored, await pruneAll(targets, uses.map(wholeBytes), lean));
}

function pruned(stored: Stored, selection: Selection) {
	const targets = selected(stored, selection);
	return isSet(stored.values, "work")
		? prunedWork(stored, targets)
		: prunedWhole(stored, targets);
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
