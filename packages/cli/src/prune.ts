import { rm } from "node:fs/promises";
import { join } from "node:path";
import type { Host, HostSetup } from "@maestro/core/host";
import {
	type ConcertFilter,
	type ConcertRecord,
	type DiskUse,
	diskUseOf,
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

/** A concert that stays, and why. */
type Failure = { id: string; reason: string; fix: boolean };

const FILTER_FLAGS = [
	"before",
	"tour",
	"workspace",
	"status",
	"composition",
] as const;

/**
 * The filter of the prune flags.
 * @throws CliError, a usage error, for a bad filter value or `--status running`.
 */
function prunable(values: Values): ConcertFilter {
	const filter = filterOf(values);
	if (filter.status === "running")
		throw usageError(
			"--status running cannot be pruned, a running concert has not settled",
			"Pick another status, or stop the concert with 'maestro kill <concert>' first",
		);
	return filter;
}

/** The time before which a concert must have settled to be pruned, or infinity when `--before` is absent. */
function cutoffOf(values: Values): number {
	const before = textOf(values, "before");
	return before === undefined
		? Number.POSITIVE_INFINITY
		: Date.now() - parseDuration("--before", before);
}

/** The concerts to prune: those named, or those matching `filter` that settled before `cutoff`; `--all` is the empty filter at any age. */
type Selection =
	{ named: readonly string[] } | { filter: ConcertFilter; cutoff: number };

/**
 * The selection the flags and positionals make.
 * @throws CliError, a usage error, for a selection that is none or more than one, or a bad filter value.
 */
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

/**
 * The selection of `--all`: every settled concert.
 * @throws CliError, a usage error, when ids or a filter come with it.
 */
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

/**
 * The settled concerts to prune: those named, or those matching the filters, at any age when `--before` is absent.
 * @throws CliError for a named concert that is running.
 */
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

/**
 * The bytes `concert` holds now: its directory under the data root, and what each host reports holding for it under
 * its config as `openRecorded` opens it. A host that cannot measure its share counts none, and why goes to stderr.
 */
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
	for (const { host, error } of use.failures)
		warn(
			session.deps,
			values,
			`host '${host}' cannot measure concert ${concert.id}: ${messageOf(error)}`,
		);
	return use;
}

/** `measured`, kept in the record when every host measured its share. */
async function remeasured(
	stored: Stored,
	concert: ConcertRecord,
): Promise<number> {
	const { bytes, failures } = await measured(stored, concert);
	if (failures.length === 0) stored.store.setDiskUse(concert.id, bytes);
	return bytes;
}

/** The bytes `concert` holds: the record's size, else `remeasured`. */
async function diskOf(stored: Stored, concert: ConcertRecord): Promise<number> {
	return concert.diskUse ?? remeasured(stored, concert);
}

/** What prune has each host free for a concert: all it holds, or only what it can make again, such as working copies. */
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

/**
 * Frees what each host holds for `row` as `freeing` says, under its recorded config.
 * @returns why the concert stays as it was, if it does: its snapshot does not read or compose, or a host cannot free
 * it. Only the host's failure is one the user can fix and prune again.
 */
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

/**
 * Releases what each host holds for `concert`, then drops its rows and directory. The concert stays when it is running
 * by now, or `released` says why it stays.
 * @returns why it stays, if it does.
 */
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
		store.remove(concert);
	}
	await rm(join(session.files.concerts, concert), {
		recursive: true,
		force: true,
	});
	return undefined;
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

type Outcome = { pruned: string[]; freed: number; failures: Failure[] };

/** What prune does to one concert, `size` being what it holds: the bytes freed, or why it stays as it was. */
type Step = (concert: ConcertRecord, size: number) => Promise<number | Failure>;

/** Takes `step` on each of `targets` in turn, `sizes` being what each holds. */
async function pruneAll(
	targets: readonly ConcertRecord[],
	sizes: readonly number[],
	step: Step,
): Promise<Outcome> {
	const outcome: Outcome = { pruned: [], freed: 0, failures: [] };
	for (const [i, concert] of targets.entries()) {
		const done = await step(concert, sizes[i] ?? 0);
		if (typeof done !== "number") outcome.failures.push(done);
		else {
			outcome.pruned.push(concert.id);
			outcome.freed += done;
		}
	}
	return outcome;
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
	deps.stderr(
		`pruned ${outcome.pruned.length}, freed ${formatBytes(outcome.freed)}`,
	);
	for (const f of outcome.failures)
		deps.stderr(
			f.fix
				? `concert ${f.id} kept: ${f.reason}\nFix that, then prune it again`
				: `concert ${f.id} kept: ${f.reason}`,
		);
}

const concertsWord = (count: number) =>
	`${count} concert${count === 1 ? "" : "s"}`;

/**
 * Lists `targets`, each with its status, time and size, and prunes nothing. `total` is what pruning them would free,
 * undefined when that cannot be told before, as for `--work`.
 */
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

/** Whether to go on with `count` concerts: none to change, `--yes`, or the user says yes to `question`. */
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

/** Prunes `targets` whole, each sized as the record keeps it. */
async function prunedWhole(stored: Stored, targets: readonly ConcertRecord[]) {
	const sizes = await Promise.all(targets.map((c) => diskOf(stored, c)));
	const total = sizes.reduce((sum, size) => sum + size, 0);
	if (isSet(stored.values, "dry-run"))
		return rehearsed(stored, targets, sizes, total);
	const question = `Prune ${concertsWord(targets.length)}, freeing ${formatBytes(total)}?`;
	if (!(await proceeds(stored, targets.length, question)))
		return declined(stored);
	const whole: Step = async ({ id }, size) =>
		(await pruneOne(stored, id)) ?? size;
	return finished(stored, await pruneAll(targets, sizes, whole));
}

/**
 * Has each host drop what it can make again for `concert`, then keeps the size it measures after.
 * @returns the bytes freed from `before`, the size measured just before, or why the concert stays as it was.
 */
async function leanOne(
	stored: Stored,
	concert: ConcertRecord,
	before: number,
): Promise<number | Failure> {
	const row = stored.store.find(concert.id) ?? concert;
	if (row.status === "running") return running(row);
	const kept = await released(stored, row, DROP);
	if (kept) return { id: row.id, ...kept };
	return before - (await remeasured(stored, row));
}

/** Drops the working copies of each of `targets`, sized afresh, and keeps the rest of each. */
async function prunedWork(stored: Stored, targets: readonly ConcertRecord[]) {
	const sizes = await Promise.all(
		targets.map(async (c) => (await measured(stored, c)).bytes),
	);
	if (isSet(stored.values, "dry-run"))
		return rehearsed(stored, targets, sizes, undefined);
	const question = `Delete the working copies of ${concertsWord(targets.length)}?`;
	if (!(await proceeds(stored, targets.length, question)))
		return declined(stored);
	const lean: Step = (concert, before) => leanOne(stored, concert, before);
	return finished(stored, await pruneAll(targets, sizes, lean));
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
