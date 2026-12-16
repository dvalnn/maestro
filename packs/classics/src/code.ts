/// <reference path="./md.d.ts" />
import { copyFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import type { Report } from "@maestro/host-repo-sdk";
import { yamlOf } from "@maestro/host-repo-sdk/yaml";
import {
	type ArtifactRef,
	type CodeContext,
	type CodeOutputs,
	type Rejection,
	reject,
	type Settled,
	type ValueOf,
} from "@maestro/sdk";
import { linesOf } from "./patch";
import { task } from "./prompt";
import {
	type Brief,
	type Owed as Debt,
	type Findings,
	type FixAnswers,
	type Half,
	type Overrules,
	type Excused as Pardon,
	type Tally as Ports,
	type Rulings,
	SEAT_TIERS,
	SEATS,
	type SeatKey,
	type TestMap,
	TIERS,
	type Tier,
	type Unchecked,
	type Upheld,
	type Verdict,
} from "./types";

/** `text` as a Markdown file. */
export function toMarkdown(
	{ text }: { text: string },
	ctx: CodeContext,
): { file: string } {
	const file = join(ctx.scratch, "request.md");
	writeFileSync(file, `${text}\n`);
	return { file };
}

/** The Markdown file `file`, unchanged, under its base name in scratch, so a run records what it held. */
export function copyMarkdown(
	{ file }: { file: ArtifactRef },
	ctx: CodeContext,
): { file: string } {
	const source = ctx.path(file);
	const copy = join(ctx.scratch, basename(source));
	copyFileSync(source, copy);
	return { file: copy };
}

/** The request as a Markdown file, then `## map` and `## overrules` as YAML for each one given. */
export function specOf(
	{
		request,
		map,
		overrules,
	}: {
		request: string;
		map?: ValueOf<typeof TestMap>;
		overrules?: ValueOf<typeof Overrules>;
	},
	ctx: CodeContext,
): { file: string } {
	const sections = Object.entries({ map, overrules }).flatMap(([name, v]) =>
		v === undefined
			? []
			: [`## ${name}\n\n\`\`\`yaml\n${yamlOf(v).trimEnd()}\n\`\`\``],
	);
	const file = join(ctx.scratch, "spec.md");
	writeFileSync(file, `${[request, ...sections].join("\n\n")}\n`);
	return { file };
}

/** The builder's report as the brief its review seats read: its summary and gaps, `[]` when it left none. */
export function briefOf({ report }: { report: Report }): {
	brief: ValueOf<typeof Brief>;
} {
	return { brief: { summary: report.summary, gaps: report.gaps ?? [] } };
}

type Found = ValueOf<typeof Findings>;
type Held = ValueOf<typeof Upheld>;
type Owed = ValueOf<typeof Debt>;
type Excused = ValueOf<typeof Pardon>;

/** What one member of a review panel delivers: its lens's findings, with its skeptic's rulings when it has a skeptic. */
export type Member =
	| {
			lens: { findings: Found };
			skeptic: { rulings: ValueOf<typeof Rulings> };
	  }
	| { findings: Found };

/**
 * The id prefix of the round that reviews after `earlier`, the findings the round before upheld: none without
 * `earlier`, else `R<n>-`, one round past the highest `R<n>-` an earlier id, an `owed` key or an `excused` key carries, a
 * plain id being round 1.
 * Lenses number from `F1` each round, so the prefix keeps this round's `<lens>/<id>` apart from every earlier one.
 */
const roundPrefix = (
	earlier?: Held[],
	owed: Owed[] = [],
	excused: Excused[] = [],
) =>
	earlier === undefined
		? ""
		: `R${
				Math.max(
					1,
					...earlier.map((f) => Number(/^R(\d+)-/.exec(f.id)?.[1] ?? 1)),
					...[...owed, ...excused].map((o) =>
						Number(/\/R(\d+)-/.exec(o.finding)?.[1] ?? 1),
					),
				) + 1
			}-`;

/** The findings of `member`, each held by `lens` with its skeptic's why, or every one without a why when no skeptic ruled. */
function heldBy(lens: string, member: Member, ok: boolean): Held[] {
	if (!("lens" in member))
		return ok ? [] : member.findings.map((f) => ({ ...f, lens }));
	return member.lens.findings.flatMap((f) => {
		const ruling = member.skeptic.rulings.find((r) => r.id === f.id && r.holds);
		return ruling ? [{ ...f, lens, why: ruling.why }] : [];
	});
}

/**
 * The `held` findings of a round, each id behind the round's prefix `R<n>-` when `upheld`, the previous round's
 * findings, is given, so its `<lens>/<id>` never equals one of an earlier round. The `owed` and `excused` keys also set
 * the round.
 */
export function roundOf(inputs: {
	held: Held[];
	upheld?: Held[];
	owed?: Owed[];
	excused?: Excused[];
}): { held: Held[] } {
	const prefix = roundPrefix(inputs.upheld, inputs.owed, inputs.excused);
	return { held: inputs.held.map((f) => ({ ...f, id: prefix + f.id })) };
}

/**
 * Refuses a member named outside `known`, when given.
 * @throws Error naming the first such name and the known ones.
 */
function requireKnown(names: readonly string[], known?: readonly string[]) {
	const unknown = known && names.find((name) => !known.includes(name));
	if (unknown !== undefined)
		throw new Error(
			`no lens named '${unknown}'\nName one of ${known?.join(", ")}`,
		);
}

type Unreviewed = { lens: string; reason: string };

/**
 * Whether `result` skipped with its lens reviewed: by its own guard, as a skeptic stands down, or with no cause, as
 * before IR 1.5 (ADR 0023). Every other skip had an input unavailable or never ran.
 */
const stoodDown = (result: Settled<Member>) =>
	result.outcome === "skipped" &&
	(result.cause === undefined || result.cause === "guard");

/** What one group of members held: its findings, the lenses that never delivered, and how many members delivered. */
function heldIn(
	results: Settled<Member>[],
	names: readonly string[],
	known?: readonly string[],
): { held: Held[]; unreviewed: Unreviewed[]; delivered: number } {
	const held: Held[] = [];
	const unreviewed: Unreviewed[] = [];
	let delivered = 0;
	requireKnown(names, known);
	results.forEach((result, i) => {
		const lens = names[i] ?? `item ${i + 1}`;
		if (stoodDown(result)) {
			delivered++;
			return;
		}
		if (result.value !== undefined) {
			delivered++;
			held.push(...heldBy(lens, result.value, result.outcome === "ok"));
		} else
			unreviewed.push({
				lens,
				reason: ("reason" in result && result.reason) || result.outcome,
			});
	});
	return { held, unreviewed, delivered };
}

/**
 * The findings the members of every group held, in `groups` order, the lenses that never delivered theirs, and
 * `delivered`, the count of members that delivered a value, over all groups but those in `uncounted`.
 * - A group `g` brings its members as `gResults`, their lens names, in that order, as `gNames`, and, when given, the
 *   names a member may take as `gKnown`.
 * - A member with a skeptic holds the findings its skeptic's rulings hold, each with that `why`; one without holds every
 *   finding, with no `why`, unless its lens settled ok.
 * - A member skipped by its own guard, or with no cause, holds none and counts as delivered.
 * - One that delivered nothing, a failed skeptic or a member skipped by an unavailable input included, is `unreviewed`
 *   with its reason: its whole lens is.
 * @throws Error when a member is named outside its group's `gKnown`, when given.
 */
export function heldOf(inputs: {
	groups: string[];
	uncounted?: string[];
	[results: `${string}Results`]: Settled<Member>[];
	[names: `${string}Names`]: string[];
	[known: `${string}Known`]: string[];
}): { held: Held[]; unreviewed: Unreviewed[]; delivered: number } {
	const per = inputs.groups.map((g) => ({
		group: g,
		...heldIn(
			inputs[`${g}Results`] ?? [],
			inputs[`${g}Names`] ?? [],
			inputs[`${g}Known`],
		),
	}));
	return {
		held: per.flatMap((p) => p.held),
		unreviewed: per.flatMap((p) => p.unreviewed),
		delivered: per
			.filter((p) => !inputs.uncounted?.includes(p.group))
			.reduce((sum, p) => sum + p.delivered, 0),
	};
}

type Result = { changeset: ArtifactRef; upheld: Held[] };

type Tally = CodeOutputs<typeof Ports> & {
	review?: string;
	verdict?: ValueOf<typeof Verdict>;
	unchecked?: ValueOf<typeof Unchecked>;
	brief?: ValueOf<typeof Brief>;
	tier?: Tier;
};
/** What a settled consolidator delivers. */
export type Ruled = { verdict: ValueOf<typeof Verdict>; session: string };
type Args = {
	lane: string;
	session?: string;
	held: Held[];
	verdict?: ValueOf<typeof Verdict>;
	/** The consolidator's settled result, none when it did not rule. */
	ruled?: Settled<Ruled>[];
	/** The lenses' settled results, for their session when no other is carried. */
	lensed?: Settled<{ session: string }>[];
	tier?: Tier;
	brief?: ValueOf<typeof Brief>;
	delivered: number;
	/** The findings the previous round upheld, which `answers` and the verdict's declines name. */
	earlier?: Held[];
	/** The fix seat's answers to the `earlier` findings; one that names none is ignored. */
	answers?: Answer[];
	/** The findings the previous round's tally held for the owner. */
	owed?: Owed[];
	/** The declines an earlier round's consolidator accepted, each with its why, which the tally carries forward. */
	excused?: Excused[];
};

/** The reason a review rejects: the `upheld` findings, then the `owner` ones, each part left out when none. */
const reasonOf = (upheld: Held[], owner: Owed[]) =>
	[
		upheld.length &&
			`${upheld.length} upheld: ${upheld.map((f) => `${f.lens}/${f.id}`).join(", ")}`,
		owner.length &&
			`needs the owner: ${owner.map((o) => o.finding).join(", ")}`,
	]
		.filter(Boolean)
		.join("; ");

/** Rejects with `reason`, naming `upheld` and `owner` by default, and `outputs` as the rejection's outputs. */
const rejection = <O>(
	upheld: Held[],
	outputs: O,
	owner: Owed[] = [],
	reason = reasonOf(upheld, owner),
): Required<Rejection<O>> => ({ ...reject(reason, outputs), outputs });

/** The reason a review rejects when no lens that counts delivered one. */
const NO_REVIEW = "no lens that counts delivered a review";

/** The consolidator's name on the criteria it rules not met, held beside the lenses' findings. */
const CONSOLIDATOR = "consolidator";

type Criterion = ValueOf<typeof Verdict>["criteria"][number];

/** The `<lens>/<id>` of `finding`. */
const keyOf = (finding: Held) => `${finding.lens}/${finding.id}`;

type Answer = ValueOf<typeof FixAnswers>[number];

/** A consolidator's ruling on a decline, with the reason the fix seat gave. */
type Decline = {
	finding: string;
	accepted: boolean;
	why: string;
	reason: string;
};

/** The declines `answers` holds, each with `rulings`' ruling on it, rejected when it has none. */
const declinesOf = (
	answers: Answer[],
	rulings?: ValueOf<typeof Verdict>["declines"],
): Decline[] =>
	answers
		.filter((a) => a.answer === "declined")
		.map((a) => {
			const ruling = rulings?.find((d) => d.finding === a.finding);
			return {
				finding: a.finding,
				accepted: ruling?.accepted ?? false,
				why:
					ruling?.why ??
					(rulings
						? "the consolidator ruled nothing on it"
						: "no consolidator ruled on it"),
				reason: a.why,
			};
		});

/** Whether `criterion` names, as showing it, a finding of `shows`, the keys of the findings upheld or held for the owner. */
const isShown = (criterion: Criterion, shows: ReadonlySet<string>) =>
	criterion.shownBy.some((id) => shows.has(id));

/** Each criterion of `verdict` ruled not met and shown by no upheld finding nor one held for the owner, as a finding of the consolidator citing the spec, its id behind `prefix`. */
const unmetOf = (
	verdict: ValueOf<typeof Verdict>,
	shows: ReadonlySet<string>,
	prefix: string,
): Held[] =>
	verdict.criteria
		.filter((c) => c.state === "not met" && !isShown(c, shows))
		.map((c) => ({
			lens: CONSOLIDATOR,
			id: prefix + c.id,
			where: `spec ${c.id}`,
			issue: c.evidence,
			cites: `spec ${c.id}`,
		}));

/** Each of `upheld` as a list item: its issue at its `where`, then its cites and why. */
const upheldItems = (upheld: Held[]): string[] =>
	upheld.map(
		(f) =>
			`- **${f.lens}/${f.id}** at \`${f.where}\`: ${f.issue}\n  - Cites: ${f.cites}${f.why ? `\n  - Why: ${f.why}` : ""}`,
	);

/** Each of `held` that `verdict` merges into an upheld finding, as a list item: its issue at its `where`, and the finding it duplicates. */
const duplicateItems = (held: Held[], verdict: ValueOf<typeof Verdict>) =>
	verdict.duplicates.flatMap(({ finding, of }) => {
		const f = held.find((h) => keyOf(h) === finding);
		return f
			? [
					`- **${finding}** at \`${f.where}\`: ${f.issue}\n  - Duplicate of: ${of}`,
				]
			: [];
	});

/** Each of `declines` as a list item: the fixer's reason, then the consolidator's why, as accepted or rejected. */
const declinedItems = (declines: Decline[]) =>
	declines.map(
		(d) =>
			`- **${d.finding}**: ${d.reason}\n  - ${d.accepted ? "Accepted" : "Rejected"}: ${d.why}`,
	);

/** Each of `owner` as a list item: what it needs. */
const ownerItems = (owner: Owed[]) =>
	owner.map((o) => `- **${o.finding}**: ${o.needs}`);

/** What a review's Markdown is rendered from. */
type Review = {
	upheld: Held[];
	held: Held[];
	verdict: ValueOf<typeof Verdict>;
	/** The keys of the findings upheld or held for the owner, which show a criterion. */
	shows: ReadonlySet<string>;
	declines: Decline[];
	owner: Owed[];
};

/** Each criterion of `verdict` in `state`, as a list item of its id and evidence. */
const criterionItems = (
	verdict: ValueOf<typeof Verdict>,
	state: Criterion["state"],
) =>
	verdict.criteria
		.filter((c) => c.state === state)
		.map((c) => `- **${c.id}**: ${c.evidence}`);

/** The review as Markdown: the `upheld` findings, the declines ruled on, the findings merged into upheld ones, the findings that need the owner, the criteria an upheld or owner finding shows, those it could not check, then those it rules met. Empty sections are left out. */
function reviewOf(
	{ upheld, held, verdict, shows, declines, owner }: Review,
	ctx: CodeContext,
): string {
	const shown = verdict.criteria
		.filter((c) => c.state === "not met" && isShown(c, shows))
		.map(
			(c) => `- **${c.id}**: ${c.evidence} (shown by ${c.shownBy.join(", ")})`,
		);
	const sections = (
		[
			["Upheld", upheldItems(upheld)],
			["Declined", declinedItems(declines)],
			["Duplicates", duplicateItems(held, verdict)],
			["Needs the owner", ownerItems(owner)],
			["Not met", shown],
			["Not checked", criterionItems(verdict, "not checked")],
			["Met", criterionItems(verdict, "met")],
		] as const
	).flatMap(([title, items]) =>
		items.length ? [`## ${title}\n\n${items.join("\n")}`] : [],
	);
	const file = join(ctx.scratch, "review.md");
	writeFileSync(file, `${sections.join("\n\n")}\n`);
	return file;
}

/** `owed`, then each of `answers` that is out-of-reach and that it does not already hold. */
const ownerOf = (owed: Owed[], answers: Answer[]): Owed[] => [
	...owed,
	...answers
		.filter(
			(a) =>
				a.answer === "out-of-reach" &&
				!owed.some((o) => o.finding === a.finding),
		)
		.map((a) => ({ finding: a.finding, needs: a.why })),
];

/** Each criterion of `verdict` ruled not checked, by its id and evidence. */
const uncheckedOf = (
	verdict: ValueOf<typeof Verdict>,
): ValueOf<typeof Unchecked> =>
	verdict.criteria
		.filter((c) => c.state === "not checked")
		.map(({ id, evidence }) => ({ id, evidence }));

/** The verdict of a review that rules on no criterion. */
const NO_CRITERIA: ValueOf<typeof Verdict> = {
	criteria: [],
	upholds: [],
	duplicates: [],
	declines: [],
};

/** The verdict and session of a tally: those given, else the consolidator's in `ruled`, else, for the session, the lens's in `lensed`, else empty. */
function carriedOf(
	given: Pick<Args, "verdict" | "session">,
	ruled: Args["ruled"],
	lensed: Args["lensed"] = [],
) {
	const ruling = ruled?.[0]?.value;
	return {
		verdict: given.verdict ?? ruling?.verdict,
		session:
			given.session ?? ruling?.session ?? lensed[0]?.value?.session ?? "",
	};
}

/** `tally`, rejected when no lens delivered, or a finding is upheld or needs the `owner`. */
function settled(
	tally: Tally,
	owner: Owed[],
): Tally | Required<Rejection<Tally>> {
	const { upheld, delivered } = tally;
	if (delivered === 0) return rejection(upheld, tally, owner, NO_REVIEW);
	if (upheld.length || owner.length) return rejection(upheld, tally, owner);
	return tally;
}

/** The `earlier` finding of each of `declines` the consolidator rejects: it stands again under its earlier key, its why the rejection's. */
const revivedOf = (declines: Decline[], earlier: Held[]): Held[] =>
	declines.flatMap((d) => {
		const f = earlier.find((e) => keyOf(e) === d.finding);
		return !d.accepted && f
			? [{ ...f, why: `Decline rejected: ${d.why}` }]
			: [];
	});

/** The `revived` findings, then the `held` findings `verdict` upholds, less those it merges into an upheld one or a revived one. */
function standingOf(
	held: Held[],
	verdict: ValueOf<typeof Verdict>,
	revived: Held[],
): Held[] {
	const revivedKeys = revived.map(keyOf);
	const merged = (key: string) =>
		verdict.duplicates.some(
			(d) =>
				d.finding === key &&
				(verdict.upholds.includes(d.of) || revivedKeys.includes(d.of)),
		);
	return [
		...revived,
		...held.filter((f) => {
			const key = keyOf(f);
			return verdict.upholds.includes(key) && !merged(key);
		}),
	];
}

/**
 * The review round's tally: the lane and session it carries, the findings upheld, and the findings held for the owner.
 * - Without a `verdict`, given or in the `ruled` consolidator's result, every held finding.
 * - With one, those held findings whose `<lens>/<id>` its `upholds` names, less each that `duplicates` merges into an
 *   upheld one, then each criterion it rules not met that no upheld finding it names in `shownBy` shows, a `review`
 *   rendered from it, the `verdict` itself and the criteria it rules not checked as `unchecked`, which never reject. Its ids take the round's prefix, as the held findings' do.
 * - A finding is never dropped for its key: the consolidator alone rules on a decline and on a re-raise.
 * - Each finding `answers` has declined that the verdict rejects or rules nothing on, or that has no verdict, upholds
 *   the `earlier` finding under its earlier key; a held finding that `duplicates` names a duplicate of it is merged into it, so it counts once.
 * - Given `ruled` with no ruling in it, every held finding stands, the `verdict` has no criteria and `unchecked` is empty.
 * - An answer whose `finding` is no key of `earlier` is ignored.
 * - Each finding is answered once, by the first answer `answers` gives it.
 * - A revived finding's `why` is the consolidator's reason for rejecting its decline.
 * - `owner` is `owed` and each finding `answers` gives out-of-reach, once. The `review` lists them under
 *   `## Needs the owner`, and the declines it rules on under `## Declined`. A criterion an `owner` finding shows is not
 *   raised as the consolidator's own.
 * - `excused` is the `excused` given and each decline the verdict accepts, once. Seats are told not to raise or uphold
 *   them again.
 *
 * The session carried is `session`, else the consolidator's, else the lens's, else empty. The `brief` and `tier` given ride
 * beside them. `fixable` is true when `delivered` is 0 or a finding is upheld. Rejects, with the tally as its outputs,
 * while a finding is upheld or needs the owner, and, whatever the verdict, when `delivered` is 0.
 */
export function tallyOf(
	{
		lane,
		held,
		ruled,
		lensed,
		tier,
		brief,
		delivered,
		earlier,
		answers = [],
		owed = [],
		excused = [],
		...given
	}: Args,
	ctx: CodeContext,
): Tally | Required<Rejection<Tally>> {
	const { verdict, session } = carriedOf(given, ruled, lensed);
	const previous = earlier ?? [];
	const known = answers.filter(
		(a, i) =>
			previous.some((f) => keyOf(f) === a.finding) &&
			answers.findIndex((o) => o.finding === a.finding) === i,
	);
	const declines = declinesOf(known, verdict?.declines);
	const revived = revivedOf(declines, previous);
	const stands = verdict
		? standingOf(held, verdict, revived)
		: [...revived, ...held];
	const owner = ownerOf(owed, known);
	const shows = new Set([...stands.map(keyOf), ...owner.map((o) => o.finding)]);
	const upheld = verdict
		? [
				...stands,
				...unmetOf(verdict, shows, roundPrefix(earlier, owed, excused)),
			]
		: stands;
	const shown = verdict ?? (ruled && NO_CRITERIA);
	const tally = {
		lane,
		session,
		upheld,
		...(shown && {
			review: reviewOf(
				{ upheld, held, verdict: shown, shows, declines, owner },
				ctx,
			),
			verdict: shown,
			unchecked: uncheckedOf(shown),
		}),
		...(brief && { brief }),
		...(tier && { tier }),
		delivered,
		owner,
		excused: [
			...excused,
			...declines
				.filter(
					(d) => d.accepted && !excused.some((e) => e.finding === d.finding),
				)
				.map((d) => ({ finding: d.finding, why: d.why })),
		],
		fixable: delivered === 0 || upheld.length > 0,
	};
	return settled(tally, owner);
}

/**
 * The change's patch series and the findings still upheld on it.
 * Rejects, with both as outputs, while a finding is upheld or needs the `owner`, and when the last review's `delivered`
 * is 0.
 */
export function resultOf({
	changeset,
	upheld,
	owner,
	delivered,
}: {
	changeset: ArtifactRef;
	upheld: Held[];
	owner: Owed[];
	delivered: number;
}): Result | Required<Rejection<Result>> {
	const result = { changeset, upheld };
	if (delivered === 0) return rejection(upheld, result, owner, NO_REVIEW);
	return upheld.length || owner.length
		? rejection(upheld, result, owner)
		: result;
}

/** The agent's `changeset` and its Markdown `reply`, unchanged, as one result. */
export function answerOf({
	changeset,
	reply,
}: {
	changeset: ArtifactRef;
	reply: ArtifactRef;
}): { changeset: ArtifactRef; reply: ArtifactRef } {
	return { changeset, reply };
}

export const matchesAny = (globs: readonly string[], path: string) =>
	globs.some((g) => new Bun.Glob(g).match(path));

/** A checklist section's `text` under `### <name>`. */
export const sectionOf = (name: string, text: string) =>
	`### ${name}\n\n${text}`;

export type Section = {
	/** The paths that pull the section in; none, it is always in. */
	globs?: string[];
	text: string;
};

/**
 * A tiered review's tier, the checklist of each half and its seats, from its changeset.
 * - `lines` is the added plus removed lines inside the hunks of the `*.patch` files, over paths matching no `ignore` glob.
 *   A rename's old path counts no line and is still a touched path; its hunks count against the new path.
 * - `tier` is the first of tiny, small, medium and large whose threshold `lines` does not pass, else xlarge, raised to
 *   `floor`.
 * - `sections` are the names of each section, half by half in the order given, that has no `globs` or whose globs match
 *   a touched path outside `ignore`.
 * - Each half's checklist is its lead from `leads`, each picked section's text under `### <name>`, then `close`; it is
 *   empty when the half picked none.
 * - In tier `tiny` the behaviour checklist holds both halves' picked sections under the standards lead, so its one lens
 *   rules on all of them and no standards seat sits; it is empty when no section is picked.
 * - `checklist` is each picked section's text under `### <name>`, both halves in order, without leads or `close`.
 * - `consolidators` is empty in tier `tiny`, which has no consolidator, else the one name `consolidator`.
 * - Each seat's output is a one-item list of its seat name when it rules in `tier` and its half's checklist is not
 *   empty, else empty.
 */
export function tieredOf(
	{
		changeset,
		ignore,
		tiny,
		small,
		medium,
		large,
		floor,
		sections,
		leads,
		close,
	}: {
		changeset: ArtifactRef;
		ignore: string[];
		tiny: number;
		small: number;
		medium: number;
		large: number;
		floor?: Tier;
		sections: Record<Half, Record<string, Section>>;
		leads: Record<Half, string>;
		close: string;
	},
	ctx: CodeContext,
) {
	const counted = [...linesOf(ctx.path(changeset))]
		.map(([path, { added, removed }]) => [path, added + removed] as const)
		.filter(([path]) => !matchesAny(ignore, path));
	const lines = counted.reduce((sum, [, n]) => sum + n, 0);
	const limits = {
		tiny,
		small,
		medium,
		large,
		xlarge: Number.POSITIVE_INFINITY,
	};
	const tier =
		TIERS.slice(floor ? TIERS.indexOf(floor) : 0).find(
			(t) => lines <= limits[t],
		) ?? "xlarge";
	const halfOf = (half: Half) => {
		const picked = Object.entries(sections[half]).filter(
			([, { globs }]) =>
				!globs || counted.some(([path]) => matchesAny(globs, path)),
		);
		const checklist = picked.length
			? task(
					leads[half],
					...picked.map(([name, { text }]) => sectionOf(name, text)),
					close,
				)
			: "";
		return {
			names: picked.map(([name]) => name),
			checklist,
			sections: picked.map(([name, { text }]) => sectionOf(name, text)),
		};
	};
	const halves = {
		behaviour: halfOf("behaviour"),
		standards: halfOf("standards"),
	};
	const names = [...halves.behaviour.names, ...halves.standards.names];
	const every = [...halves.behaviour.sections, ...halves.standards.sections];
	// A tiny change's one lens rules on every picked section, under the lead that adds the standards.
	if (tier === "tiny" && every.length)
		halves.behaviour.checklist = task(leads.standards, ...every, close);
	const seats = Object.fromEntries(
		SEATS.map((seat) => {
			const { name, tiers, half } = SEAT_TIERS[seat];
			const sits =
				(tiers as readonly Tier[]).includes(tier) &&
				halves[half].checklist !== "";
			return [seat, sits ? [name] : []];
		}),
	) as Record<SeatKey, string[]>;
	ctx.log(`${lines} changed lines, tier ${tier}, sections ${names.join(", ")}`);
	return {
		lines,
		tier,
		sections: names,
		behaviour: halves.behaviour.checklist,
		standards: halves.standards.checklist,
		checklist: every.join("\n\n"),
		consolidators: tier === "tiny" ? [] : ["consolidator"],
		...seats,
	};
}
