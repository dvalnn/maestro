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

export const requestOf = (request: string) =>
	code(toMarkdown, {
		in: { text: request },
		out: { file: Markdown() },
		label: "request",
	}).out.file;

/**
 * A copy of the parameter file in a code node's scratch, so an agent's recorded inputs hold what it read. The composition
 * must export `copyMarkdown` (ADR 0008).
 */
export const fileOf = (path: ArtifactRef, label: string) =>
	code(copyMarkdown, {
		in: { file: literal(path, Markdown()) },
		out: { file: Markdown() },
		label,
	}).out.file;

/** The target at `base`, else as `fresh()` cuts it, sealed by a no-op check for a read-only seat. */
export const sealedBase = (base?: string) =>
	check(fresh(base), { run: "true" }, { label: "base" }).out.lane;

export type Held = Ref<ValueOf<typeof Upheld>[]>;

type Found = {
	ok: Ref<boolean>;
	out: { findings: Ref<ValueOf<typeof Findings>> };
};

export type Concerted = {
	unsettled: Ref<boolean>;
	findings: Ref<ValueOf<typeof Findings>>;
};

/** Never guarded, so a skeptic it feeds stands down by its own guard, which `heldOf` counts as delivered. */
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
	change: Ref<string> | string;
	attached: { patches: Attachment; spec: Attachment };
	grounds?: string;
	/** Relays the skeptic reads after the findings; a `findings` or `checklist` key is refused, as the move owns both. */
	relay?: Relays & { findings?: never; checklist?: never };
	checklist?: Ref<string>;
};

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

export function challenge(
	found: Found,
	{
		lens,
		earlierRound,
		...challenged
	}: Challenge & {
		lens: Ref<string> | string;
		earlierRound?: Ref<number>;
	},
) {
	return challengeConcerted(
		inConcert(found, { lens, earlierRound }),
		challenged,
	);
}

/** The skeptic's rulings go through a node that settles ok when it stands down, so the lens's report counts either way. */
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

type Carried = {
	answers?: Ref<ValueOf<typeof FixAnswers>>;
	owed?: Ref<ValueOf<typeof Owed>[]>;
	excused?: Ref<ValueOf<typeof Excused>[]>;
};

export type Earlier = { upheld: Held; round: Ref<number> } & Carried;

const fedOf = (carried: Carried) =>
	Object.entries(carried)
		.filter(([, value]) => value !== undefined)
		.map(([name]) => name);

export function earlierOf(
	id: string,
	{
		earlier,
		earlierRound,
		...carried
	}: { earlier?: Held; earlierRound?: Ref<number> } & Carried,
): Earlier | undefined {
	if (earlier === undefined && earlierRound === undefined) {
		const fed = fedOf(carried);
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

export type Reads = {
	change: Ref<string>;
	earlier?: Earlier;
	brief?: Ref<ValueOf<typeof Brief>>;
	/** Read by the consolidator alone, those on files the change touched. */
	sightings?: Ref<ValueOf<typeof Sightings>>;
	wholePatches: Ref<ArtifactRef>;
	attached: { patches: Attachment; spec: Attachment; evidence?: Attachment };
	/** For the lenses alone: the earlier round's findings and answers, and the brief. */
	relay: Relays;
	/** For every review seat, the skeptic and the consolidator included. */
	common: Relays;
};

type Misplaced = { [K in keyof Carried]?: never };

function refuseMisplaced(move: string, { answers, owed, excused }: Carried) {
	const fed = fedOf({ answers, owed, excused });
	if (!fed.length) return;
	const names = fed.join(" and ");
	throw new BuildError({
		code: "TYPE.ports",
		message: `classics.${move} takes ${names} only inside earlier`,
		hint: `Move ${names} into earlier, beside its upheld and round`,
	});
}

/** Given `since`, the attached patches are those after it alone, while `wholePatches` stays the whole change's. */
export function reviewReads(
	review: Misplaced & {
		change: Ref<string>;
		spec: Ref<ArtifactRef>;
		earlier?: Earlier;
		brief?: Ref<ValueOf<typeof Brief>>;
		sightings?: Ref<ValueOf<typeof Sightings>>;
		/** A lane version `change` extends: the patches are then those after it alone. */
		since?: Ref<string>;
		/** The output directory of the checks that ran on `change`. */
		evidence?: Ref<ArtifactRef>;
	},
): Reads {
	const { change, spec, earlier, brief, sightings, since, evidence } = review;
	refuseMisplaced("reviewReads", review);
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

export type Group = {
	results: Ref<Settled<Member>[]>;
	/** The lens name of each of `results`, in the same order. */
	names: Ref<string[]> | string[];
	known?: string[];
	/** Whether its members delivering counts toward the review being delivered; their findings count either way. */
	counts?: boolean;
};

type Settles =
	| {
			consolidator: string;
			/** At most one item; empty seats no consolidator. */
			consolidators?: Ref<string[]>;
			session?: Ref<string>;
	  }
	| { consolidator?: undefined; session: Ref<string> };

/** The tally of a review over the `groups` of lenses built from `reads`. Without a `consolidator`, or with `consolidators` empty, every held finding stands. */
export function tally(
	reads: Reads & Misplaced,
	groups: Record<string, Group>,
	settles: Settles & {
		label?: string;
		/** The checklists the lenses ruled on, relayed to the consolidator only. */
		checklist?: Ref<string>;
		lensed?: Ref<Settled<{ session: string }>[]>;
		tier?: Ref<Tier>;
	},
) {
	refuseMisplaced("tally", reads);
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
	if (settles.consolidator === undefined) return settle(settles.session);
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
