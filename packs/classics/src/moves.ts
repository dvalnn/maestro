import {
	type Attachment,
	changeset,
	check,
	extend,
	fresh,
	type Relays,
	read,
} from "@maestro/host-repo-sdk";
import {
	type ArtifactRef,
	allSettled,
	BuildError,
	code,
	Enum,
	Int,
	iter,
	List,
	literal,
	Markdown,
	not,
	type Ref,
	type Settled,
	Struct,
	Text,
	type ValueOf,
} from "@maestro/sdk";
import {
	concertOf,
	copyMarkdown,
	heldOf,
	type Member,
	passedOf,
	type Ruled,
	ruledOf,
	tallyOf,
	toMarkdown,
} from "./code";
import { task } from "./prompt";
import FIX from "./prompts/fix.md" with { type: "text" };
import SKEPTIC from "./prompts/skeptic.md" with { type: "text" };
import SKEPTIC_GROUNDS from "./prompts/skeptic-grounds.md" with {
	type: "text",
};
import { builderOf, consolidator, skeptic } from "./seats";
import {
	Brief,
	type Excused,
	Findings,
	FixAnswers,
	type Owed,
	Passed,
	Rulings,
	Sightings,
	Tally,
	TIERS,
	type Tier,
	Unchecked,
	Upheld,
	Verdict,
} from "./types";

/** The request as a Markdown file. */
export const requestOf = (request: string) =>
	code(toMarkdown, {
		in: { text: request },
		out: { file: Markdown() },
		label: "request",
	}).out.file;

/**
 * The parameter file at `path` as a copy in a code node's scratch, by a node labelled `label`, so an agent's recorded
 * inputs hold what it read; the calling composition must export `copyMarkdown` (ADR 0008).
 */
export const fileOf = (path: ArtifactRef, label: string) =>
	code(copyMarkdown, {
		in: { file: literal(path, Markdown()) },
		out: { file: Markdown() },
		label,
	}).out.file;

/** One version of the target at commit `base`, else at `target.base`, sealed by a no-op check, for a read-only seat to read. */
export const sealedBase = (base?: string) =>
	check(fresh(base), { run: "true" }, { label: "base" }).out.lane;

export type Held = Ref<ValueOf<typeof Upheld>[]>;

/** What a lens delivers that a skeptic rules on. */
type Found = {
	ok: Ref<boolean>;
	out: { findings: Ref<ValueOf<typeof Findings>> };
};

/** A lens's findings under their concert ids, and whether the lens left any to rule on. */
export type Concerted = {
	unsettled: Ref<boolean>;
	findings: Ref<ValueOf<typeof Findings>>;
};

/** The findings of `found` under their concert ids as lens `lens` in the round after `earlierRound`. Never guarded, so a skeptic it feeds stands down by its own guard, which `heldOf` counts as delivered. */
export function inConcert(
	found: Found,
	{
		lens,
		earlierRound,
	}: { lens: Ref<string> | string; earlierRound?: Ref<number> },
): Concerted {
	const unsettled = not(found.ok);
	const concert = code(concertOf, {
		in: { findings: found.out.findings, lens, earlierRound },
		out: { findings: Findings },
		label: "concert",
		tolerate: "rejected",
	});
	return { unsettled, findings: concert.out.findings };
}

type Challenge = {
	/** The lane version the skeptic reads. */
	change: Ref<string> | string;
	attached: { patches: Attachment; spec: Attachment };
	/** The rules a finding must cite. */
	grounds?: string;
	/** Relays the skeptic reads after the findings; a `findings` or `checklist` key is refused, as the move owns both. */
	relay?: Relays & { findings?: never; checklist?: never };
	/** The checklist the lens ruled on, relayed after `relay`. */
	checklist?: Ref<string>;
};

/** A skeptic over the `concerted` findings of a lens, skipped when the lens left none to rule on. */
export function challengeConcerted(
	concerted: Concerted,
	{ change, attached, grounds, relay, checklist }: Challenge,
) {
	return skeptic({
		label: "skeptic",
		task: grounds === undefined ? SKEPTIC : task(SKEPTIC_GROUNDS, grounds),
		lane: read(change),
		when: concerted.unsettled,
		tolerate: "rejected",
		relay: { findings: concerted.findings, ...relay, checklist },
		attachments: attached,
	});
}

/** A skeptic over the findings of `found`, under their concert ids as lens `lens` in the round after `earlierRound`, skipped when `found` settled ok. */
export function challenge(
	found: Found,
	{
		lens,
		earlierRound,
		...challenged
	}: Challenge & {
		/** The lens's name, which its concert ids begin with. */
		lens: Ref<string> | string;
		/** The previous round's number, none in the first round. */
		earlierRound?: Ref<number>;
	},
) {
	return challengeConcerted(
		inConcert(found, { lens, earlierRound }),
		challenged,
	);
}

/**
 * A lens and its skeptic as one member of a review: the lens, and the skeptic's rulings and sightings through a node
 * that settles ok when the skeptic stands down, so the lens's report counts either way.
 */
export function challenged<F extends Found>(
	found: F,
	opts: Parameters<typeof challenge>[1],
) {
	const skeptic = challenge(found, opts);
	return {
		lens: found,
		skeptic: code(ruledOf, {
			in: {
				rulings: allSettled([skeptic.out.rulings], { label: "rulings" }),
				report: allSettled([skeptic.out.report], { label: "skeptic_report" }),
			},
			out: { rulings: Rulings, sightings: Sightings },
			label: "ruled",
		}),
	};
}

/** A builder fixing the findings `round` upheld, in a lane extending its lane and continuing its session; it replies with its `answers`, one per finding. */
export function fix(
	round: { lane: Ref<string>; session: Ref<string>; upheld: Held },
	spec: Ref<ArtifactRef>,
	{
		checks,
		label = "fix",
		tests = true,
	}: { checks?: string[]; label?: string; tests?: boolean } = {},
) {
	return builderOf(tests)({
		label,
		task: FIX,
		lane: extend(round.lane),
		session: round.session,
		checks,
		relay: { upheld: round.upheld },
		reply: { answers: FixAnswers },
		attachments: {
			spec: { artifact: spec, hint: "for what the change must do" },
		},
	});
}

const PATCHES_HINT = "for what the change did, patch by patch";
const FIX_PATCHES_HINT = "for what the fix changed since the last review";
const SPEC_HINT = "for what the change must do";
const EVIDENCE_HINT = "for what the checks that ran on the change left";

/** The attachments every review seat reads: the change's `patches` and the `spec`. */
const attachmentsOf = (
	patches: Ref<ArtifactRef>,
	spec: Ref<ArtifactRef>,
	hint = PATCHES_HINT,
	evidence?: Ref<ArtifactRef>,
) => ({
	patches: { artifact: patches, hint },
	spec: { artifact: spec, hint: SPEC_HINT },
	...(evidence && {
		evidence: { artifact: evidence, hint: EVIDENCE_HINT },
	}),
});

/** What a review carries from the round before it, beside its findings. */
type Carried = {
	/** The fix seat's answers to the earlier findings, which the lenses and the consolidator read and the tally keys on. */
	answers?: Ref<ValueOf<typeof FixAnswers>>;
	/** The findings an earlier round's tally held for the owner, which the lenses and the consolidator read and the tally carries forward. */
	owed?: Ref<ValueOf<typeof Owed>[]>;
	/** The declines an earlier round's consolidator accepted, which the lenses and the consolidator read and the tally carries forward. */
	excused?: Ref<ValueOf<typeof Excused>[]>;
};

/** A previous round: the findings it upheld, its number, and what it carries. */
export type Earlier = { upheld: Held; round: Ref<number> } & Carried;

/**
 * The previous round a review composition was fed as its `earlier` and `earlierRound` ports, with the carried ports fed,
 * none when neither is.
 * @throws BuildError `TYPE.ports` naming composition `id` when one is fed without the other, or when a carried port is fed with neither.
 */
export function earlierOf(
	id: string,
	{
		earlier,
		earlierRound,
		...carried
	}: { earlier?: Held; earlierRound?: Ref<number> } & Carried,
): Earlier | undefined {
	if (earlier === undefined && earlierRound === undefined) {
		const fed = Object.keys(carried).filter(
			(port) => carried[port as keyof Carried] !== undefined,
		);
		if (fed.length)
			throw new BuildError({
				code: "TYPE.ports",
				message: `classics.${id} takes the ${fed.join(" and ")} port${fed.length > 1 ? "s" : ""} only with the earlier and earlierRound ports`,
				hint: `Feed earlier and earlierRound with the round that ${fed.join(" and ")} came from, or leave ${fed.join(" and ")} unfed`,
			});
		return undefined;
	}
	if (earlier === undefined || earlierRound === undefined)
		throw new BuildError({
			code: "TYPE.ports",
			message: `classics.${id} takes the earlier and earlierRound ports together`,
			hint: "Feed earlier with the previous round's upheld findings and earlierRound with its round, or neither",
		});
	return { upheld: earlier, round: earlierRound, ...carried };
}

/** What a review's lenses read, from `reviewReads`, and what its tally reads back. */
export type Reads = {
	/** The lane version under review. */
	change: Ref<string>;
	/** The previous round: its findings, which the lenses and the consolidator read and the tally keys on, its number, which numbers this round one past it, and what it carries. */
	earlier?: Earlier;
	brief?: Ref<ValueOf<typeof Brief>>;
	/** The sightings of the seats before the review, which the consolidator alone reads, of those on files the change touched. */
	sightings?: Ref<ValueOf<typeof Sightings>>;
	/** The patches of the whole change, which the selector of a tiered review counts and picks its checklist from, and the tally picks the sightings by. */
	wholePatches: Ref<ArtifactRef>;
	attached: { patches: Attachment; spec: Attachment; evidence?: Attachment };
	/** What a lens reads beside its lane: the `earlier` findings, its `answers`, `owed` and `excused`, and the `brief`, when given. */
	relay: Relays;
	/** What every review seat reads beside its lane: the `brief`, when given. */
	common: Relays;
};

/** What the lenses of a review of `change` against `spec` read: its patches, spec and any check `evidence` as attachments, and the relays. Given `since`, the attached patches are those after it alone, while `wholePatches` stays the whole change's. */
export function reviewReads(review: {
	change: Ref<string>;
	spec: Ref<ArtifactRef>;
	earlier?: Earlier;
	brief?: Ref<ValueOf<typeof Brief>>;
	sightings?: Ref<ValueOf<typeof Sightings>>;
	/** A lane version `change` extends: the patches are then those after it alone. */
	since?: Ref<string>;
	/** The output directory of the checks that ran on `change`. */
	evidence?: Ref<ArtifactRef>;
}): Reads {
	const { change, spec, earlier, brief, sightings, since, evidence } = review;
	const wholePatches = changeset(change, { label: "patches" }).out.changeset;
	const patches = since
		? changeset(change, { label: "fix-patches", since }).out.changeset
		: wholePatches;
	const common: Relays = brief ? { builder: brief } : {};
	return {
		change,
		earlier,
		brief,
		sightings,
		wholePatches,
		attached: attachmentsOf(
			patches,
			spec,
			since ? FIX_PATCHES_HINT : undefined,
			evidence,
		),
		relay: {
			upheld: earlier?.upheld,
			answers: earlier?.answers,
			owed: earlier?.owed,
			excused: earlier?.excused,
			...common,
		},
		common,
	};
}

/** One group of a review's members: their settled results and the lens name of each, in order. */
export type Group = {
	results: Ref<Settled<Member>[]>;
	names: Ref<string[]> | string[];
	/** The names a member may take. */
	known?: string[];
	/** Whether its members delivering counts toward the review being delivered; their findings count either way. */
	counts?: boolean;
};

/** How a review settles: through a consolidator's `task`, or on a `session` it carries, or both. */
type Settles =
	| {
			consolidator: string;
			/** The items that seat the consolidator: none, none rules. */
			consolidators?: Ref<string[]>;
			session?: Ref<string>;
	  }
	| { consolidator?: undefined; session: Ref<string> };

/**
 * The tally of a review over the `groups` of lenses built from `reads`.
 * - The held node waits on the groups and on `earlierRound`, and counts the members that delivered, outside groups that do not count,
 *   so a review none of whose counted lenses delivered rejects: one skipped by an unavailable input delivers none.
 * - The held findings take their concert ids in the round after `earlierRound`.
 * - With a `consolidator`, a consolidator ruling on the held findings and on the sightings of the seats before the review
 *   and of the lenses on files the whole change touched, which reads the `checklist` when given, and a
 *   `review` rendered from its verdict and the criteria it could not check as `unchecked`, then a tally of those it upholds; without, every held finding stands.
 * - The session carried is `session`, else the consolidator's.
 * - With `consolidators`, the consolidator rules once per item of that list and not at all when it is empty, then every
 *   held finding stands, with a `review` of the held findings, a `verdict` of no criteria and an empty `unchecked`. The session is, in turn,
 *   `session`, the consolidator's, the first of `lensed`, the lenses' results.
 * - A `tier` given is passed on.
 *
 * The `brief` read rides beside the tally.
 */
export function tally(
	reads: Reads,
	groups: Record<string, Group>,
	settles: Settles & {
		label?: string;
		/** The checklists the lenses ruled on, relayed to the consolidator only. */
		checklist?: Ref<string>;
		lensed?: Ref<Settled<{ session: string }>[]>;
		tier?: Ref<Tier>;
	},
) {
	const { change, brief, attached, common } = reads;
	const earlier = reads.earlier?.upheld;
	const earlierRound = reads.earlier?.round;
	const { answers, owed, excused } = reads.earlier ?? {};
	const { label = "upheld" } = settles;
	const uncounted = Object.keys(groups).filter(
		(g) => groups[g]?.counts === false,
	);
	const groupPorts = Object.fromEntries(
		Object.entries(groups).flatMap(([g, { results, names, known }]) => [
			[`${g}Results`, results],
			[`${g}Names`, names],
			...(known ? [[`${g}Known`, known]] : []),
		]),
	);
	// Hold: gather every group's findings and count the members that delivered, once all the lenses settled.
	const held = code(heldOf, {
		in: {
			earlierRound,
			groups: Object.keys(groups),
			...(uncounted.length && { uncounted }),
			...groupPorts,
		},
		out: {
			held: List(Upheld),
			unreviewed: List(Struct({ lens: Text(), reason: Text() })),
			delivered: Int(),
			sightings: Sightings,
		},
	});
	// Settle: tally the held findings, or the ones a verdict upholds, into the review's outcome.
	const settle = (
		session?: Ref<string>,
		consolidated: {
			verdict?: Ref<ValueOf<typeof Verdict>>;
			ruled?: Ref<Settled<Ruled>[]>;
			sightings?: Ref<ValueOf<typeof Passed>[]>;
		} = {},
	) =>
		code(tallyOf, {
			in: {
				lane: change,
				session,
				held: held.out.held,
				...consolidated,
				earlier,
				earlierRound,
				answers,
				owed,
				excused,
				lensed: settles.lensed,
				tier: settles.tier,
				brief,
				delivered: held.out.delivered,
			},
			out: {
				...Tally,
				...((consolidated.verdict || consolidated.ruled) && {
					review: Markdown(),
					verdict: Verdict,
					unchecked: Unchecked,
				}),
				...(brief && { brief: Brief }),
				...(settles.tier && { tier: Enum(TIERS) }),
			},
			label,
			tolerate: "rejected",
		});
	// Without a consolidator, every held finding stands.
	if (settles.consolidator === undefined) return settle(settles.session);
	// Pick: the sightings on files the whole change touched, which the consolidator alone rules on.
	const { sightings } = code(passedOf, {
		in: {
			changeset: reads.wholePatches,
			before: reads.sightings,
			held: held.out.sightings,
			earlierRound,
		},
		out: { sightings: List(Passed) },
		label: "sightings",
	}).out;
	// Consolidate: one seat rules on the held findings, the sightings and the lenses that never delivered.
	const ruling = settles.consolidator;
	const rule = () =>
		consolidator({
			label: "consolidator",
			task: ruling,
			lane: read(change),
			relay: {
				findings: held.out.held,
				sightings,
				unreviewed: held.out.unreviewed,
				upheld: earlier,
				answers,
				owed,
				excused,
				...common,
				checklist: settles.checklist,
			},
			attachments: attached,
		});
	if (settles.consolidators)
		return settle(settles.session, {
			ruled: iter.parMap(settles.consolidators, rule, {
				max: 1,
				onError: "stop",
				label: "consolidate",
			}).out.results,
			sightings,
		});
	const consolidated = rule();
	return settle(settles.session ?? consolidated.out.session, {
		verdict: consolidated.out.verdict,
		sightings,
	});
}
