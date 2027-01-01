import { MS_PER_UNIT } from "@maestro/ir";
import { BYTE_UNITS, BYTES_PER_UNIT } from "./output";

type Written = {
	pattern: RegExp;
	per: (unit: string) => number;
};

/** How each limit is written, in the user config and as a flag of `prune`. */
export const LIMITS = {
	maxSize: {
		flag: "max-size",
		pattern: /^(\d+)(KiB|MiB|GiB|TiB)$/,
		per: (unit) => BYTES_PER_UNIT ** BYTE_UNITS.indexOf(unit),
		takes: "a whole number above zero and KiB, MiB, GiB or TiB",
		example: "50GiB",
	},
	maxAge: {
		flag: "max-age",
		pattern: /^(\d+)(d)$/,
		per: () => MS_PER_UNIT.d,
		takes: "a whole number of days above zero",
		example: "90d",
	},
	maxCount: {
		flag: "max-count",
		pattern: /^(\d+)()$/,
		per: () => 1,
		takes: "a whole number above zero",
		example: "1000",
	},
} as const satisfies Record<
	string,
	Written & { flag: string; takes: string; example: string }
>;

export type Limit = keyof typeof LIMITS;

export const LIMIT_NAMES = Object.keys(LIMITS) as Limit[];

type Limits = Record<Limit, number>;

/** A retention rule, which sets one limit or more: `maxSize` in bytes, `maxAge` in milliseconds. */
export type Rule = {
	[L in Limit]: Pick<Limits, L> & Partial<Limits>;
}[Limit];

/** The rule of `limits`, or `undefined` when they set none. */
export function ruleFrom(limits: Partial<Limits>): Rule | undefined {
	const { maxSize, maxAge, maxCount } = limits;
	if (maxSize !== undefined) return { ...limits, maxSize };
	if (maxAge !== undefined) return { ...limits, maxAge };
	return maxCount === undefined ? undefined : { ...limits, maxCount };
}

/** `text` as the number a `Rule` holds, or `undefined` when it is not a valid `limit`. */
export function parseLimit(limit: Limit, text: string): number | undefined {
	const { pattern, per }: Written = LIMITS[limit];
	const [, amount, unit = ""] = pattern.exec(text) ?? [];
	const value = Number(amount) * per(unit);
	return Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

export type Candidate = {
	id: string;
	/** Absent while it runs. */
	settledAt?: number;
	tour?: string;
	encoreOf?: string;
	/** Its size on disk, 0 where the rule sets no `maxSize`. */
	bytes: number;
	/** Whether its whole size is not known, so it takes at least `bytes`. */
	partly: boolean;
	/** Whether the rule must leave it whole for its own sake. */
	spared: boolean;
	/** Whether this rule tried to delete it and could not. */
	failed?: boolean;
};

/**
 * Why a limit cannot be met: a concert the rule must leave whole, the `failed` ones it tried to delete, or a size that
 * is not known.
 */
export type Unmet =
	| { limit: Limit; reason: "protected" | "unmeasured" }
	| { limit: Limit; reason: "failed"; failed: string[] };

export type Choice<C extends Candidate = Candidate> = {
	/** In the order to delete them: oldest first, and an encore before the concert it builds on. */
	concerts: C[];
	unmet: Unmet[];
};

type Encores<C extends Candidate> = (concert: C) => readonly C[];

function memo<C, T>(of: (concert: C) => T): (concert: C) => T {
	const known = new Map<C, T>();
	return (concert) => {
		const found = known.get(concert);
		if (found !== undefined) return found;
		const value = of(concert);
		known.set(concert, value);
		return value;
	};
}

const settledTime = ({ settledAt }: Candidate) =>
	settledAt ?? Number.POSITIVE_INFINITY;

/** The newest settle on the tour of each of `concerts`, or its own off a tour. It is infinite while one runs. */
export function tourTimes(
	concerts: Iterable<Candidate>,
): (concert: Candidate) => number {
	const tours = new Map<string, number>();
	for (const c of concerts)
		if (c.tour !== undefined)
			tours.set(c.tour, Math.max(tours.get(c.tour) ?? 0, settledTime(c)));
	return (c) =>
		Math.max(
			settledTime(c),
			c.tour === undefined ? 0 : (tours.get(c.tour) ?? 0),
		);
}

// When each concert last counted as new: at the newest settle on its own tour or of an encore that builds on it.
function freshnessOf<C extends Candidate>(
	concerts: readonly C[],
	encoresOf: Encores<C>,
) {
	const tourTime = tourTimes(concerts);
	const freshness = memo((c: C): number =>
		Math.max(tourTime(c), ...encoresOf(c).map(freshness)),
	);
	return freshness;
}

// The settled concerts, oldest first, with each encore before the concert it builds on.
function oldestFirst<C extends Candidate>(
	concerts: readonly C[],
	encoresOf: Encores<C>,
	freshness: (concert: C) => number,
) {
	const sorted = concerts
		.filter((c) => c.settledAt !== undefined)
		.toSorted(
			(a, b) => freshness(a) - freshness(b) || settledTime(a) - settledTime(b),
		);
	const ordered = new Set<C>();
	const add = (c: C) => {
		if (ordered.has(c)) return;
		encoresOf(c).forEach(add);
		ordered.add(c);
	};
	sorted.forEach(add);
	// A running encore keeps its place above, so an encore of its own would still go before the concert below it.
	return [...ordered].filter((c) => c.settledAt !== undefined);
}

// What `limit` sums over the settled concerts.
const weightOf = (limit: "maxSize" | "maxCount", { bytes }: Candidate) =>
	limit === "maxSize" ? bytes : 1;

const totalOf = (
	limit: "maxSize" | "maxCount",
	concerts: readonly Candidate[],
) => concerts.reduce((sum, c) => sum + weightOf(limit, c), 0);

type Total = { limit: "maxSize" | "maxCount"; most: number };

// The concerts that stay when those of `stays` do, as an encore keeps what it builds on.
function keptBy<C extends Candidate>(
	settled: readonly C[],
	encoresOf: Encores<C>,
	stays: (concert: C) => boolean,
) {
	const kept = memo((c: C): boolean => stays(c) || encoresOf(c).some(kept));
	return settled.filter(kept);
}

const failedOf = (concerts: readonly Candidate[]) =>
	concerts.flatMap((c) => (c.failed ? [c.id] : []));

// Why `most` cannot hold. `spared` are the concerts that would stay had no deletion failed.
function unmetBy(
	{ limit, most }: Total,
	{
		settled,
		kept,
		spared,
	}: Record<"settled" | "kept" | "spared", readonly Candidate[]>,
): Unmet[] {
	if (totalOf(limit, spared) > most) return [{ limit, reason: "protected" }];
	if (totalOf(limit, kept) > most)
		return [{ limit, reason: "failed", failed: failedOf(kept) }];
	return limit === "maxSize" && settled.some((c) => c.partly)
		? [{ limit, reason: "unmeasured" }]
		: [];
}

// Its `unmet` counts what it chooses as staying, so it holds only where it chooses nothing.
function chosenOnce<C extends Candidate>(
	rule: Rule,
	concerts: readonly C[],
	now: number,
	forgone: ReadonlySet<C> = new Set(),
): Choice<C> {
	const byBase = Map.groupBy(concerts, (c) => c.encoreOf);
	const encoresOf: Encores<C> = ({ id }) => byBase.get(id) ?? [];
	const freshness = freshnessOf(concerts, encoresOf);
	const settled = oldestFirst(concerts, encoresOf, freshness);

	const spared = keptBy(settled, encoresOf, (c) => c.spared);
	const kept = keptBy(settled, encoresOf, (c) => c.spared || !!c.failed);
	const totals = (["maxSize", "maxCount"] as const).flatMap((limit) => {
		const most = rule[limit];
		return most === undefined ? [] : [{ limit, most }];
	});
	const unmet = totals.flatMap((total) =>
		unmetBy(total, { settled, kept, spared }),
	);
	const met = totals.filter(({ limit }) =>
		unmet.every((short) => short.limit !== limit),
	);

	const staying = new Set(kept);
	const open = settled.filter((c) => !staying.has(c) && !forgone.has(c));
	const oldest = now - (rule.maxAge ?? Number.POSITIVE_INFINITY);
	const tooOld = (c: C) => freshness(c) < oldest;
	const failed = failedOf(kept.filter(tooOld));
	if (failed.length > 0)
		unmet.push({ limit: "maxAge", reason: "failed", failed });
	const chosen = new Set(open.filter(tooOld));
	const left = met.map(({ limit, most }) => ({
		limit,
		over:
			totalOf(limit, settled) - totalOf(limit, [...chosen, ...forgone]) - most,
	}));
	for (const c of open) {
		if (left.every(({ over }) => over <= 0)) break;
		if (chosen.has(c)) continue;
		chosen.add(c);
		for (const total of left) total.over -= weightOf(total.limit, c);
	}
	return { concerts: open.filter((c) => chosen.has(c)), unmet };
}

/**
 * Chooses what `rule` deletes of `concerts`, which are all in the record, as the time is `now`. A `forgone` concert
 * stays, yet counts as deleted toward a limit, so no other goes in its place.
 */
export function choose<C extends Candidate>(
	rule: Rule,
	concerts: readonly C[],
	now: number,
	forgone?: ReadonlySet<C>,
): Choice<C> {
	const round = chosenOnce(rule, concerts, now, forgone);
	if (round.concerts.length === 0) return round;
	// An encore that goes for its size or the count no longer keeps its base fresh, so the base may now be too old.
	const gone = new Set(round.concerts);
	const rest = choose(
		rule,
		concerts.filter((c) => !gone.has(c)),
		now,
		forgone,
	);
	return {
		concerts: [...round.concerts, ...rest.concerts],
		unmet: rest.unmet,
	};
}

/** What `rule` deletes when it may delete only `shown` concerts, by id. */
export function chooseShown<C extends Candidate>(
	rule: Rule,
	concerts: readonly C[],
	now: number,
	shown: ReadonlySet<string>,
): C[] {
	const forgone = new Set<C>();
	const barred = ({ id }: C) =>
		!shown.has(id) || [...forgone].some((c) => c.encoreOf === id);
	for (;;) {
		const chosen = choose(rule, concerts, now, forgone).concerts;
		const first = chosen.find(barred);
		if (!first) return chosen;
		// One at a time, as the rule may choose the later ones only because this one goes.
		forgone.add(first);
	}
}

// The limits `concerts` exceed though `rule` may still delete enough of them.
const exceeded = (
	rule: Rule,
	concerts: readonly Candidate[],
	now: number,
): Limit[] =>
	LIMIT_NAMES.filter((limit) => {
		const alone = ruleFrom({ [limit]: rule[limit] });
		return alone && choose(alone, concerts, now).concerts.length > 0;
	});

/** A limit that does not hold: `untried` when the rule may still delete enough for it. */
export type Short = Unmet | { limit: Limit; reason: "untried" };

/** The limits of `rule` that do not hold, or may not, while all of `concerts` stay. */
export const shortsOf = (
	rule: Rule,
	concerts: readonly Candidate[],
	now: number,
): Short[] => [
	...chosenOnce(rule, concerts, now).unmet,
	...exceeded(rule, concerts, now).map(
		(limit): Short => ({ limit, reason: "untried" }),
	),
];
