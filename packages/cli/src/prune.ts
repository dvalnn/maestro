import { rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { takeLock } from "@maestro/core";
import { ConfigError } from "@maestro/core/config";
import { type Host, hostStore } from "@maestro/core/host";
import {
	type ConcertFilter,
	type ConcertRecord,
	type DiskUse,
	diskUseOf,
	type Unmeasured,
	Unprunable,
	UnreadableConcert,
} from "@maestro/core/perform";
import { DURATION_EXAMPLE, messageOf } from "@maestro/ir";
import { duration, shortIds, stateWord } from "@maestro/render-text/live";
import {
	type Command,
	colorOf,
	declinedExit,
	FILTER_OPTIONS,
	filterOf,
	isSet,
	type Look,
	type Options,
	RECORDED,
	stderrLook,
	textOf,
	type Values,
	warn,
} from "./command";
import { RETENTION, userRule } from "./config";
import {
	EXIT,
	elapsedOf,
	failure,
	fittedTable,
	formatBytes,
	giving,
	hung,
	jsonOf,
	parseDuration,
	renderWarning,
	STATUSES,
	stillRunning,
	table,
	usageError,
} from "./output";
import {
	type Candidate,
	choose,
	chooseShown,
	LIMIT_NAMES,
	LIMITS,
	type Limit,
	parseLimit,
	type Rule,
	ruleFrom,
	type Short,
	shortsOf,
	tourTimes,
} from "./retention";
import { concertsOf, type Located, type Stored, withStore } from "./session";
import { stoppable } from "./signals";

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
	"max-size": {
		type: "string",
		arg: "size",
		desc: "Prune by a retention rule: the oldest concerts, until the settled ones take at most this, such as 50GiB",
	},
	"max-age": {
		type: "string",
		arg: "days",
		desc: "Prune by a retention rule: the concerts older than this, such as 90d",
	},
	"max-count": {
		type: "string",
		arg: "n",
		desc: "Prune by a retention rule: the oldest concerts, until at most this many settled ones are left",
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

type Selected =
	{ named: readonly string[] } | { filter: ConcertFilter; cutoff: number };

type Selection = Selected | { rule: Rule };

const flagNamed = (limit: Limit) => `--${LIMITS[limit].flag}`;

function limitOf(values: Values, limit: Limit) {
	const text = textOf(values, LIMITS[limit].flag);
	if (text === undefined) return [];
	const value = parseLimit(limit, text);
	if (value !== undefined) return [[limit, value] as const];
	const { takes, example } = LIMITS[limit];
	throw usageError(
		`${flagNamed(limit)} takes ${takes}, not '${text}'`,
		`Write it as ${example}`,
	);
}

function ruleChecked(values: Values, mixed: boolean): Selection | undefined {
	const limits = LIMIT_NAMES.flatMap((limit) => limitOf(values, limit));
	const rule = ruleFrom(Object.fromEntries(limits));
	if (!rule) return undefined;
	if (mixed)
		throw usageError(
			`prune takes ${LIMIT_NAMES.map(flagNamed).join(", ")} without concert ids, filters, --all or --work`,
			"Drop the limits, or drop the rest",
		);
	return { rule };
}

function selectionChecked(
	values: Values,
	positionals: readonly string[],
): Selection {
	const filtered = FILTER_FLAGS.some((f) => textOf(values, f) !== undefined);
	const mixed =
		filtered ||
		positionals.length > 0 ||
		isSet(values, "all") ||
		isSet(values, "work");
	const ruled = ruleChecked(values, mixed);
	if (ruled) return ruled;
	if (isSet(values, "all")) return everyChecked(positionals, filtered);
	if (positionals.length > 0 && filtered)
		throw usageError(
			"prune takes concert ids or filters, not both",
			"Drop the ids, or drop --before, --tour, --workspace, --status and --composition",
		);
	if (positionals.length > 0) return { named: positionals };
	if (!filtered)
		throw usageError(
			"prune needs concert ids, --all, --before, --tour, --workspace, --status, --composition or a limit such as --max-size",
			"Name concerts, pass --all, or pick them with a filter or a limit from 'maestro prune --help'",
		);
	return { cutoff: cutoffOf(values), filter: prunable(values) };
}

function everyChecked(
	positionals: readonly string[],
	filtered: boolean,
): Selected {
	if (positionals.length > 0 || filtered)
		throw usageError(
			"prune takes --all alone, without concert ids or filters",
			"Drop --all, or drop the ids and --before, --tour, --workspace, --status and --composition",
		);
	return { filter: {}, cutoff: Number.POSITIVE_INFINITY };
}

// `marked` counts the matching concerts left out for their mark, and is absent where none can be.
type Chosen = { concerts: readonly ConcertRecord[]; marked?: number };

function selected({ store, values }: Stored, selection: Selected): Chosen {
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

const measure = ({ session }: Stored, { id }: ConcertRecord) =>
	diskUseOf(session.dataPaths.concerts, id, session.deps.hosts, (host) =>
		storeOf(session, host),
	);

type Unmeasurable = (id: string, failure: Unmeasured) => void;

const warnUnmeasured =
	({ session, values }: Stored): Unmeasurable =>
	(id, failure) =>
		warn(session.deps, values, unmeasuredText(id, failure));

async function measured(
	stored: Stored,
	concert: ConcertRecord,
	unmeasurable = warnUnmeasured(stored),
): Promise<DiskUse> {
	const use = await measure(stored, concert);
	for (const failure of use.failures) unmeasurable(concert.id, failure);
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
	unmeasurable?: Unmeasurable,
): Promise<DiskUse> {
	const use = await measured(stored, concert, unmeasurable);
	recordDiskUse(stored, concert.id, use);
	return use;
}

async function diskOf(
	stored: Stored,
	concert: ConcertRecord,
	unmeasurable?: Unmeasurable,
): Promise<DiskUse> {
	return concert.diskUse === undefined
		? remeasured(stored, concert, unmeasurable)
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

// Frees what the hosts hold for no one concert, once the prune has deleted its own. It never throws, as those are gone.
async function swept(
	{ session, store }: Stored,
	signal?: AbortSignal,
): Promise<Warning[]> {
	const recorded = () => store.concerts().map(({ facts }) => facts);
	const warnings: Warning[] = [];
	for (const host of session.deps.hosts) {
		try {
			const dir = storeOf(session, host);
			const found = await host.resources?.sweep?.(dir, recorded, signal);
			for (const { message, hint } of found ?? [])
				warnings.push({ say: () => message, hint });
		} catch (error) {
			const message = `host '${host.name}' could not free what no concert uses: ${messageOf(error)}`;
			warnings.push({ say: () => message });
		}
	}
	return warnings;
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

async function erased(
	stored: Stored,
	id: string,
): Promise<Failure | undefined> {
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
}

// A failed deletion may have freed a part, so it records the size that is left while the claim keeps others out.
async function deleted(
	stored: Stored,
	concert: ConcertRecord,
	unmeasurable?: Unmeasurable,
): Promise<Failure | undefined> {
	let gone = false;
	try {
		const kept = await erased(stored, concert.id);
		gone = kept === undefined;
		return kept;
	} finally {
		if (!gone) await remeasured(stored, concert, unmeasurable);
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
		return deleted(stored, row);
	});

// Must match what `confirm` in `maestro.ts` prints after a question.
const ANSWERS = " [y/N] ";

// `freed` is undefined when not even a least size is known.
type Freed = { freed: DiskUse | undefined };

type Outcome = Freed & {
	pruned: string[];
	failures: Failure[];
	marked?: number;
	unmet?: readonly Limit[];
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

const outcomeDoc = (outcome: Outcome) => ({
	...outcome,
	freed: outcome.freed && wholeBytes(outcome.freed),
	failures: outcome.failures.map(({ id, reason }) => ({ id, reason })),
});

function report({ session: { deps }, json }: Stored, outcome: Outcome) {
	if (json) return deps.stdout(jsonOf(outcomeDoc(outcome), deps));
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

// How a message writes a concert's id.
type Named = (id: string, color: boolean) => string;

const whole: Named = (id) => id;

// Read before a prune, as a deleted id leaves the record and takes its unique prefix with it.
function namedOnStderr({ session, store, values }: Stored): Named {
	if (stderrLook(session.deps, values).columns === 0) return whole;
	return shortIds(store.ids()).label;
}

const concertsWord = (count: number) =>
	`${count} concert${count === 1 ? "" : "s"}`;

const targetRows = (
	targets: readonly Sized[],
	color: boolean,
	named: Named = whole,
) =>
	targets.map(({ concert, size }) => [
		named(concert.id, color),
		stateWord(concert.status, color),
		duration(elapsedOf(concert)),
		sizeText(size),
	]);

function rehearsed(
	{ session: { deps }, values, json }: Stored,
	targets: readonly Sized[],
	total: DiskUse | undefined,
	more: { marked?: number; unmet?: readonly Limit[] } = {},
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
					...more,
				},
				deps,
			),
		);
	else {
		if (targets.length > 0)
			deps.stdout(table(targetRows(targets, colorOf(deps, values).out)));
		const closing =
			total === undefined
				? `would delete the working copies of ${concertsWord(targets.length)}`
				: `would prune ${concertsWord(targets.length)}, freeing ${sizeText(total)}`;
		deps.stderr(hung(closing, stderrLook(deps, values).columns));
	}
	return EXIT.ok;
}

type Question = {
	count: number;
	text: string;
	marked?: number;
	/** Printed above the question, and only where it can be asked. */
	listing?: string;
};

async function declinedPrune(
	{ session: { deps }, values, json }: Stored,
	{ count, text, marked, listing }: Question,
): Promise<number | undefined> {
	if (count === 0) return undefined;
	if (listing !== undefined && deps.confirm) deps.stderr(listing);
	const { columns } = stderrLook(deps, values);
	const room = columns && Math.max(1, columns - ANSWERS.length);
	return declinedExit(deps, values, {
		text: hung(text, room),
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

// With `--json` too, as the document has no field for a folder that stays.
async function sweptByHand(stored: Stored) {
	const { deps } = stored.session;
	const look = stderrLook(deps, stored.values);
	for (const warning of await swept(stored))
		deps.stderr(warningText(warning, look, whole));
}

async function prunedWhole(stored: Stored, { concerts, marked }: Chosen) {
	if (marked && !stored.json)
		stored.session.deps.stderr(
			`left out ${concertsWord(marked)} marked to keep`,
		);
	const targets = await sizedBy(concerts, (c) => diskOf(stored, c));
	const total = totalOf(targets.map(({ size }) => size));
	if (isSet(stored.values, "dry-run"))
		return rehearsed(stored, targets, total, { marked });
	const question = `Prune ${concertsWord(targets.length)}, freeing ${sizeText(total)}?`;
	const declined = await declinedPrune(stored, {
		count: targets.length,
		text: question,
		marked,
	});
	if (declined !== undefined) return declined;
	const step: Step = async ({ concert, size }) =>
		(await pruneOne(stored, concert)) ?? { freed: size };
	const outcome = await pruneAll(targets, step);
	if (outcome.pruned.length > 0) await sweptByHand(stored);
	return finished(stored, { ...outcome, marked });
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
	const declined = await declinedPrune(stored, {
		count: targets.length,
		text: question,
	});
	if (declined !== undefined) return declined;
	const lean: Step = (target) => leanOne(stored, target);
	return finished(stored, await pruneAll(targets, lean));
}

type Warning = {
	say: (idOf: (id: string) => string) => string;
	hint?: string;
};

// What a retention rule did in one pass.
type Pass = {
	pruned: string[];
	sizes: DiskUse[];
	failures: Failure[];
	/** The limits that do not hold after it. */
	unmet: readonly Limit[];
	warnings: Warning[];
	/** Whether it stopped with work left, other than by a signal. */
	cut: boolean;
};

type Ruling = {
	rule: Rule;
	/** A limit as the user set it, in the config or as a flag. */
	named: (limit: Limit) => string;
	/** The concerts the user confirmed. Every one the rule chooses when absent. */
	shown?: ReadonlySet<string>;
};

const newPass = (): Pass => ({
	pruned: [],
	sizes: [],
	failures: [],
	unmet: [],
	warnings: [],
	cut: false,
});

const warnIn =
	({ warnings }: Pass): Unmeasurable =>
	(id, failure) =>
		void warnings.push({ say: (idOf) => unmeasuredText(idOf(id), failure) });

type Weighed = Candidate & { concert: ConcertRecord; size?: DiskUse };

const sizedAs = (size: DiskUse | undefined) => ({
	size,
	bytes: size?.bytes ?? 0,
	partly: !size || wholeBytes(size) === undefined,
});

const unreadableWarning = (id: string, error: unknown): Warning => {
	const reason =
		error instanceof UnreadableConcert ? error.reason : messageOf(error);
	return {
		say: (idOf) =>
			`concert ${idOf(id)} kept, as its open approvals cannot be read: ${reason}`,
		hint: "Prune it by its id to delete it",
	};
};

// A signal ends the measuring, which leaves the size unknown.
async function weigh(
	stored: Stored,
	concert: ConcertRecord,
	{ maxSize }: Rule,
	pass: Pass,
	signal?: AbortSignal,
): Promise<Weighed> {
	const { id, settledAt, tour, encoreOf, diskUse } = concert;
	const counts = maxSize !== undefined && settledAt !== undefined;
	const skipped = signal?.aborted && diskUse === undefined;
	const size =
		counts && !skipped
			? await diskOf(stored, concert, warnIn(pass))
			: undefined;
	const spared = stored.store.spares(
		id,
		(error) => void pass.warnings.push(unreadableWarning(id, error)),
	);
	return {
		id,
		settledAt,
		tour,
		encoreOf,
		spared,
		concert,
		...sizedAs(size),
	};
}

// Every concert in the record as the rule sees it. One of `known` that has not settled since keeps what was found.
async function weighed(
	stored: Stored,
	rule: Rule,
	pass: Pass,
	signal?: AbortSignal,
	known: Iterable<Weighed> = [],
): Promise<Weighed[]> {
	const before = new Map([...known].map((c) => [c.id, c]));
	const found: Weighed[] = [];
	for (const concert of stored.store.concerts()) {
		const same = before.get(concert.id);
		found.push(
			same && same.settledAt === concert.settledAt
				? { ...same, tour: concert.tour }
				: await weigh(stored, concert, rule, pass, signal),
		);
	}
	return found;
}

async function expired(
	stored: Stored,
	{ id, concert }: Weighed,
	pass: Pass,
	tourTime: number,
): Promise<"spared" | "taken" | "renewed" | Failure | undefined> {
	try {
		const done = await stored.store.expiring(
			id,
			() => deleted(stored, concert, warnIn(pass)),
			tourTime,
		);
		return typeof done === "string" ? done : done.result;
	} catch (error) {
		return { id, reason: messageOf(error) };
	}
}

const keptWarning = ({ id, reason }: Failure): Warning => ({
	say: (idOf) => `concert ${idOf(id)} kept: ${reason}`,
	hint: "Fix that, and the next rule deletes it",
});

const sizeIn = async (
	stored: Stored,
	{ concert, size }: Weighed,
	pass: Pass,
): Promise<DiskUse> => size ?? diskOf(stored, concert, warnIn(pass));

function stopAt(id: string, pass: Pass) {
	pass.cut = true;
	pass.warnings.push({
		say: (idOf) =>
			`another prune took concert ${idOf(id)}, so the retention rule stopped`,
	});
}

type Passing = {
	stored: Stored;
	rule: Rule;
	pass: Pass;
	/** Every concert in the record as the rule last saw it. */
	left: Set<Weighed>;
	signal: AbortSignal;
};

function keepFailed(
	{ stored, pass }: Passing,
	target: Weighed,
	failed: Failure,
) {
	target.failed = true;
	const bytes = stored.store.find(target.id)?.diskUse;
	const size = bytes === undefined ? undefined : { bytes, failures: [] };
	Object.assign(target, sizedAs(size));
	pass.failures.push(failed);
	pass.warnings.push(keptWarning(failed));
}

async function renew({ stored, rule, pass, left, signal }: Passing) {
	const found = await weighed(stored, rule, pass, signal, left);
	const ids = new Set(found.map(({ id }) => id));
	// One that is gone stays in `left`, for `dropGone` to find.
	for (const concert of left) if (ids.has(concert.id)) left.delete(concert);
	for (const concert of found) left.add(concert);
}

// True when `target` stays, so the rule must choose again.
async function deleteOne(passing: Passing, target: Weighed): Promise<boolean> {
	const { stored, pass, left } = passing;
	const { id } = target;
	const size = await sizeIn(stored, target, pass);
	const done = await expired(stored, target, pass, tourTimes(left)(target));
	if (done === undefined) {
		left.delete(target);
		pass.pruned.push(id);
		pass.sizes.push(size);
		return false;
	}
	if (done === "taken") stopAt(id, pass);
	else if (done === "spared") target.spared = true;
	else if (done === "renewed") await renew(passing);
	else keepFailed(passing, target, done);
	return true;
}

const UNMET = {
	protected: {
		why: "without a marked or protected concert, so none goes for it",
		hint: "Raise the limit, or take marks off with 'maestro keep --clear <concert>...'",
	},
	unmeasured: {
		why: "for certain, as the size of a concert is not known, so none goes for it",
		hint: "The next rule measures it again",
	},
	untried: {
		why: "without a concert that was not shown, so that one stays",
		hint: "Prune again to see what goes now",
	},
} as const;

const limitsOf = (unmet: readonly Short[]) =>
	LIMIT_NAMES.filter((name) => unmet.some(({ limit }) => limit === name));

function unmetWarning(short: Short, named: Ruling["named"]): Warning {
	const unmet = `cannot meet ${named(short.limit)}`;
	if (short.reason === "failed")
		return {
			say: (idOf) =>
				`${unmet} without ${short.failed.map(idOf).join(", ")}, which the rule could not delete`,
		};
	const { why, hint } = UNMET[short.reason];
	return { say: () => `${unmet} ${why}`, hint };
}

// Takes from `left` the concerts that another prune has deleted. One that it only holds stays.
function dropGone({ store }: Stored, left: Set<Weighed>): Weighed[] {
	const recorded = new Set(store.ids());
	const gone = [...left].filter(({ id }) => !recorded.has(id));
	for (const concert of gone) left.delete(concert);
	return gone;
}

async function passOver(
	stored: Stored,
	{ rule, named, shown }: Ruling,
	pass: Pass,
	signal: AbortSignal,
) {
	const left = new Set(await weighed(stored, rule, pass, signal));
	const passing = { stored, rule, pass, left, signal };
	dropGone(stored, left);
	const now = Date.now();
	const chosen = () =>
		shown
			? chooseShown(rule, [...left], now, shown)
			: choose(rule, [...left], now).concerts;
	let [target, ...rest] = chosen();
	while (target && !signal.aborted && !pass.cut) {
		const stays = await deleteOne(passing, target);
		const gone = dropGone(stored, left);
		const taken = rest.find(({ id }) => gone.some((c) => c.id === id));
		if (taken) stopAt(taken.id, pass);
		// The choice counted a concert that is gone, or kept another fresh by it.
		[target, ...rest] = stays || gone.length > 0 ? chosen() : rest;
	}
	const shorts = shortsOf(rule, [...left], now);
	pass.unmet = limitsOf(shorts);
	const ended = signal.aborted || pass.cut;
	pass.warnings.push(
		...shorts
			.filter(({ reason }) => !(ended && reason === "untried"))
			.map((short) => unmetWarning(short, named)),
	);
}

const ruleFailed = (error: unknown): Warning => {
	const [first] = error instanceof ConfigError ? error.diagnostics : [];
	if (!first)
		return { say: () => `the retention rule failed: ${messageOf(error)}` };
	const at = first.source ? `${first.source.file}:${first.source.line}: ` : "";
	return {
		say: () => `the retention rule was not applied: ${at}${first.message}`,
		hint: first.hint,
	};
};

const RULE_LOCK = "retention.lock";
const RULE_REPORT = "retention-report.txt";

// `result` is absent when another process applies a rule. The first signal ends the pass after the concert it deletes.
const applied = (stored: Stored, ruling: Ruling) =>
	stoppable(["SIGINT", "SIGTERM"], async (signal) => {
		const free = takeLock(join(stored.session.dataPaths.root, RULE_LOCK));
		if (!free) return undefined;
		const pass = newPass();
		const named = namedOnStderr(stored);
		try {
			await passOver(stored, ruling, pass, signal).catch((error) => {
				pass.cut = true;
				pass.warnings.push(ruleFailed(error));
			});
			if (pass.pruned.length > 0)
				pass.warnings.push(...(await swept(stored, signal)));
		} finally {
			await publish(stored, pass, named);
			free();
		}
		return pass;
	});

// The ids get their color after the wrap, which would count its codes as cells.
function warningText({ say, hint }: Warning, look: Look, named: Named) {
	const said: string[] = [];
	const message = say((id) => {
		said.push(id);
		return named(id, false);
	});
	return said.reduce(
		(text, id) => text.replace(named(id, false), () => named(id, look.color)),
		renderWarning(message, look, { hint }),
	);
}

function passText(
	{ pruned, sizes, warnings }: Pass,
	look: Look,
	named: Named,
): string[] {
	const done =
		pruned.length === 0
			? []
			: [
					hung(
						`the retention rule deleted ${concertsWord(pruned.length)}, freed ${sizeText(totalOf(sizes))}`,
						look.columns,
					),
					...pruned.map((id) => `  ${named(id, look.color)}`),
				];
	return [
		...done,
		...warnings.map((warning) => warningText(warning, look, named)),
	];
}

// A detached run loses its stderr, so the last report is also a file.
async function publish({ session, values }: Stored, pass: Pass, named: Named) {
	const { deps, dataPaths } = session;
	const look = stderrLook(deps, values);
	for (const line of passText(pass, look, named)) deps.stderr(line);
	const plain = passText(pass, { color: false, columns: 0 }, whole);
	if (plain.length === 0) return;
	const file = join(dataPaths.root, RULE_REPORT);
	const next = `${file}.${process.pid}`;
	try {
		await Bun.write(next, `${plain.join("\n")}\n`);
		await rename(next, file);
	} catch (error) {
		const message = `cannot write ${file}: ${messageOf(error)}`;
		deps.stderr(renderWarning(message, look));
	}
}

/** Applies the rule the user config holds now. It never throws, as the concert before it has settled. */
export async function applyUserRule(stored: Stored): Promise<void> {
	try {
		const rule = await userRule(stored.session.deps.env);
		const named = (limit: Limit) => `${RETENTION}.${limit}`;
		if (rule) await applied(stored, { rule, named });
	} catch (error) {
		await publish(
			stored,
			{ ...newPass(), warnings: [ruleFailed(error)] },
			whole,
		);
	}
}

async function previewed(stored: Stored, rule: Rule) {
	const pass = newPass();
	const candidates = await weighed(stored, rule, pass);
	const { concerts, unmet } = choose(rule, candidates, Date.now());
	const targets = await Promise.all(
		concerts.map(async (target) => ({
			concert: target.concert,
			size: await sizeIn(stored, target, pass),
		})),
	);
	const total = totalOf(targets.map(({ size }) => size));
	pass.warnings.push(...unmet.map((short) => unmetWarning(short, flagNamed)));
	return { pass, targets, total, unmet };
}

async function rehearsedRule(stored: Stored, rule: Rule) {
	const { pass, targets, total, unmet } = await previewed(stored, rule);
	const { deps } = stored.session;
	const look = stderrLook(deps, stored.values);
	for (const line of passText(pass, look, namedOnStderr(stored)))
		deps.stderr(line);
	rehearsed(stored, targets, total, { unmet: limitsOf(unmet) });
	return unmet.length > 0 ? EXIT.failed : EXIT.ok;
}

// The least width of a column that gives way.
const LISTED_FLOOR = 4;

const LISTED = ["id", "status", "time", "disk"];

const GIVING = ["time", "disk"].map((name) => ({
	column: LISTED.indexOf(name),
	floor: LISTED_FLOOR,
}));

function listingOf(stored: Stored, targets: readonly Sized[]) {
	const { values } = stored;
	const { color, columns } = stderrLook(stored.session.deps, values);
	const limits = LIMIT_NAMES.flatMap((limit) => {
		const text = textOf(values, LIMITS[limit].flag);
		return text === undefined ? [] : [flagNamed(limit), text];
	});
	return fittedTable(
		[LISTED, ...targetRows(targets, color, namedOnStderr(stored))],
		color,
		giving(columns, GIVING),
		`Full values: maestro prune ${limits.join(" ")} -n`,
	);
}

// Asked before the lock is taken, so an open question blocks no settle. A number is the exit code of a no.
async function confirmedRule(
	stored: Stored,
	rule: Rule,
): Promise<Ruling | number> {
	const ruling = { rule, named: flagNamed };
	if (isSet(stored.values, "yes")) return ruling;
	const { targets, total } = await previewed(stored, rule);
	const declined = await declinedPrune(stored, {
		count: targets.length,
		text: `Prune ${concertsWord(targets.length)}, freeing ${sizeText(total)}?`,
		listing: listingOf(stored, targets),
	});
	const shown = new Set(targets.map(({ concert }) => concert.id));
	return declined ?? { ...ruling, shown };
}

async function prunedByRule(stored: Stored, rule: Rule): Promise<number> {
	if (isSet(stored.values, "dry-run")) return rehearsedRule(stored, rule);
	const ruling = await confirmedRule(stored, rule);
	if (typeof ruling === "number") return ruling;
	const { result: pass, stopped } = await applied(stored, ruling);
	if (!pass)
		throw failure(
			"another process applies a retention rule, so nothing was pruned",
			"Wait for it to end, then prune again",
		);
	const { pruned, sizes, failures, unmet, cut } = pass;
	const { deps } = stored.session;
	if (stored.json)
		deps.stdout(
			jsonOf(
				outcomeDoc({
					pruned,
					freed: totalOf(sizes),
					failures,
					unmet,
				}),
				deps,
			),
		);
	else for (const id of pruned) deps.stdout(id);
	const short = cut || failures.length > 0 || unmet.length > 0;
	return stopped ?? (short ? EXIT.failed : EXIT.ok);
}

function pruned(stored: Stored, selection: Selection) {
	if ("rule" in selection) return prunedByRule(stored, selection.rule);
	const chosen = selected(stored, selection);
	return isSet(stored.values, "work")
		? prunedWork(stored, chosen.concerts)
		: prunedWhole(stored, chosen);
}

export const prune: Command = {
	usage: "prune <concert>... | <filter>... | --all | <limit>... [flags]",
	arguments: [["<concert>", "A settled concert, as 'maestro ls' lists it"]],
	options: PRUNE_OPTIONS,
	examples: [
		[
			"See what pruning week-old concerts would free",
			"maestro prune --before 7d -n",
		],
		["Prune them", "maestro prune --before 7d"],
		[
			"See what a retention rule would delete",
			"maestro prune --max-size 50GiB --max-age 90d -n",
		],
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
