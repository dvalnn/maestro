/// <reference path="./md.d.ts" />
import { copyFileSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import type { Report, Sighting } from "@maestro/host-repo-sdk";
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
import type { Masterclass, Promotion } from "./masterclass";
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
	type Passed as Pass,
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

/** The concerts `files` have a heading for, and those an earlier masterclass read. */
function concertsIn(files: readonly string[]) {
	const headings = files.flatMap((f) => [...f.matchAll(/^## (.+?) · (.*)$/gm)]);
	const idsOf = (matches: RegExpMatchArray[]) =>
		new Set(matches.map((m) => m[1]));
	const named = idsOf(headings);
	const alreadyRead = idsOf(headings.filter((m) => m[2]?.endsWith(" · read")));
	return { named, alreadyRead };
}

/**
 * The planner's proposals, each citing only concerts `lessons` or `reports` names, less any that cites no concert but
 * those an earlier masterclass read.
 */
export function settle(
	{
		masterclass,
		lessons,
		reports,
	}: {
		masterclass: Masterclass;
		lessons: ArtifactRef;
		reports?: ArtifactRef;
	},
	ctx: CodeContext,
): {
	masterclass: Masterclass;
} {
	const { named, alreadyRead } = concertsIn(
		[lessons, reports].flatMap((f) =>
			f ? [readFileSync(ctx.path(f), "utf8")] : [],
		),
	);
	const proposals = masterclass.proposals
		.map((p) => {
			const concerts = [...new Set(p.concerts)].filter((id) => named.has(id));
			return { ...p, concerts };
		})
		// Dropped, not refused: docs/agents/factory.md#masterclass.
		.filter((p) => p.concerts.some((id) => !alreadyRead.has(id)));
	return { masterclass: { proposals } };
}

/** The longest file name, in UTF-8 bytes, most file systems hold in one path component. */
const NAME_BYTES = 255;

/** `text` cut to at most `bytes` UTF-8 bytes, before any character that would straddle the cut. */
function cutTo(text: string, bytes: number) {
	let cut = "";
	for (const char of text) {
		if (Buffer.byteLength(cut + char) > bytes) break;
		cut += char;
	}
	return cut;
}

/**
 * The file name of the proposal at `position` from 1 on `target`: the position padded to `width`, then the target
 * with each `/` and NUL as `-` and no trailing `/`, cut to fit {@link NAME_BYTES}, then `.md`.
 */
function proposalName(position: number, width: number, target: string) {
	const prefix = `${String(position).padStart(width, "0")}-`;
	const stem = target.replace(/\/+$/, "").replace(/[/\0]/g, "-");
	const room = NAME_BYTES - Buffer.byteLength(`${prefix}.md`);
	return `${prefix}${cutTo(stem, room)}.md`;
}

const bullets = (texts: readonly string[] = []) =>
	texts.length ? texts.map((t) => `- ${t}`).join("\n") : "-";

/** `proposal` as Markdown: its title as the heading, a field list, its body, then its merged lessons and reports. */
const proposalMarkdown = (p: Promotion) =>
	[
		`# ${p.title}`,
		[
			`- Kind: ${p.kind ?? "enhancement"}`,
			`- Target: \`${p.target}\``,
			`- Concerts: ${p.concerts.join(", ")}`,
			"- After: -",
		].join("\n"),
		p.body,
		`## Lessons\n\n${bullets(p.lessons)}`,
		`## Reports\n\n${bullets(p.reports)}`,
	].join("\n\n");

/**
 * The settled `masterclass` with `after` empty on every proposal, as no forge files them, and as one Markdown file
 * per proposal in its order, named by `proposalName`.
 */
export function proposalsOf(
	{ masterclass }: { masterclass: Masterclass },
	ctx: CodeContext,
): { files: string[]; masterclass: Masterclass } {
	const proposals = masterclass.proposals.map((p) => ({ ...p, after: [] }));
	const width = Math.max(2, String(proposals.length).length);
	const files = proposals.map((p, i) => {
		const file = join(ctx.scratch, proposalName(i + 1, width, p.target));
		writeFileSync(file, `${proposalMarkdown(p)}\n`);
		return file;
	});
	return { files, masterclass: { proposals } };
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

/** The sightings of `report`, `[]` when it gave none. */
const sightingsIn = (report?: Report): Sighting[] => report?.sightings ?? [];

/**
 * The builder's report as the brief its review seats read: its summary and gaps, `[]` when it left none, and the
 * sightings of the `tester`'s report, when given, then of the builder's, for the review's consolidator alone.
 */
export function briefOf({
	report,
	tester,
}: {
	report: Report;
	tester?: Report;
}): {
	brief: ValueOf<typeof Brief>;
	sightings: Sighting[];
} {
	const sightings = [...sightingsIn(tester), ...sightingsIn(report)];
	return {
		brief: { summary: report.summary, gaps: report.gaps ?? [] },
		sightings,
	};
}

type Found = ValueOf<typeof Findings>;
type Held = ValueOf<typeof Upheld>;
type Owed = ValueOf<typeof Debt>;
type Excused = ValueOf<typeof Pardon>;

/** What one member of a review panel delivers: its lens's findings and report, with its skeptic's rulings and sightings when it has a skeptic. */
export type Member =
	| {
			lens: { findings: Found; report?: Report };
			skeptic: { rulings: ValueOf<typeof Rulings>; sightings?: Sighting[] };
	  }
	| { findings: Found; report?: Report };

/** The number of the round after `earlierRound`, the earlier round's number: 1 without one. */
const roundAfter = (earlierRound?: number) => (earlierRound ?? 0) + 1;

/**
 * The concert id of the finding `lens` numbered `id` in round `round`: `<lens>/<id>`, `id` behind `R<n>-` from round 2
 * on. Lenses number from `F1` each round, so the prefix keeps a round's ids apart from every earlier one's.
 */
const concertId = (lens: string, id: string, round: number) =>
	`${lens}/${round > 1 ? `R${round}-` : ""}${id}`;

/** The `findings` `lens` raised in the round after `earlierRound`, each under its concert id, numbered by its position in the reply whatever id the lens gave it. */
export function concertOf({
	findings,
	lens,
	earlierRound,
}: {
	findings: Found;
	lens: string;
	earlierRound?: number;
}): { findings: Found } {
	const round = roundAfter(earlierRound);
	return {
		findings: findings.map((f, i) => ({
			...f,
			id: concertId(lens, `F${i + 1}`, round),
		})),
	};
}

/**
 * Refuses a skeptic's ruling on an id that is none of `findings`' concert ids, holding or not.
 * @throws Error naming the first such id and `lens`, and that the challenge's `lens` or `earlierRound` differs from the review's.
 */
function requireRulingsMatch(
	lens: string,
	findings: readonly { id: string }[],
	rulings: ValueOf<typeof Rulings>,
) {
	const stray = rulings.find((r) => !findings.some((f) => f.id === r.id));
	if (stray)
		throw new Error(
			`the skeptic of lens '${lens}' ruled on '${stray.id}', which is none of its findings' concert ids\nThe challenge's lens or earlierRound differs from the review's: give challenge the same ones`,
		);
}

type HeldBy = { held: Held[]; sightings: Sighting[] };

/**
 * What `member` holds: its findings, each held by `lens` under its concert id in the round after `earlierRound`, with
 * its skeptic's why, or every one without a why when no skeptic ruled; and its lens's sightings, then its skeptic's.
 */
function heldBy(
	lens: string,
	member: Member,
	ok: boolean,
	earlierRound?: number,
): HeldBy {
	if (!("lens" in member)) {
		const { findings } = concertOf({
			findings: ok ? [] : member.findings,
			lens,
			earlierRound,
		});
		const held = findings.map((f) => ({ ...f, lens }));
		return { held, sightings: sightingsIn(member.report) };
	}
	const { findings } = concertOf({
		findings: member.lens.findings,
		lens,
		earlierRound,
	});
	requireRulingsMatch(lens, findings, member.skeptic.rulings);
	const held = findings.flatMap((f) => {
		const ruling = member.skeptic.rulings.find((r) => r.id === f.id && r.holds);
		return ruling ? [{ ...f, lens, why: ruling.why }] : [];
	});
	const sightings = [
		...sightingsIn(member.lens.report),
		...(member.skeptic.sightings ?? []),
	];
	return { held, sightings };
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
const stoodDown = (result: Settled<unknown>) =>
	result.outcome === "skipped" &&
	(result.cause === undefined || result.cause === "guard");

/** Why `result` delivered no value: its reason, else its outcome. */
const whyUndelivered = (result: Settled<unknown>) =>
	("reason" in result && result.reason) || result.outcome;

type Ruling = { rulings: ValueOf<typeof Rulings>; sightings: Sighting[] };

/**
 * A skeptic's rulings and sightings, from its `rulings` and `report` as `Settled`, as its lens's member reads them:
 * none when it stood down, so the member still delivers its lens's report.
 * @throws Error with the skeptic's reason when it delivered no rulings otherwise, so the node fails and its member,
 * failed outranking the lens's rejection, leaves the lens unreviewed with that reason.
 */
export function ruledOf({
	rulings: [rulings],
	report: [report],
}: {
	rulings: Settled<ValueOf<typeof Rulings>>[];
	report: Settled<Report>[];
}): Ruling {
	if (!rulings || stoodDown(rulings)) return { rulings: [], sightings: [] };
	if (rulings.value === undefined) throw new Error(whyUndelivered(rulings));
	return { rulings: rulings.value, sightings: sightingsIn(report?.value) };
}

/** What a group of members, or every group, held. */
type HeldIn = {
	held: Held[];
	unreviewed: Unreviewed[];
	delivered: number;
	sightings: Sighting[];
};

/** What one group of members held: its findings, the lenses that never delivered, how many members delivered, and the sightings of those that delivered. */
function heldIn(
	results: Settled<Member>[],
	names: readonly string[],
	earlierRound?: number,
	known?: readonly string[],
): HeldIn {
	const held: Held[] = [];
	const unreviewed: Unreviewed[] = [];
	const sightings: Sighting[] = [];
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
			const by = heldBy(
				lens,
				result.value,
				result.outcome === "ok",
				earlierRound,
			);
			held.push(...by.held);
			sightings.push(...by.sightings);
		} else
			unreviewed.push({
				lens,
				reason: whyUndelivered(result),
			});
	});
	return { held, unreviewed, delivered, sightings };
}

/**
 * The findings the members of every group held, in `groups` order, the lenses that never delivered theirs, and
 * `delivered`, the count of members that delivered a value, over all groups but those in `uncounted`.
 * - A group `g` brings its members as `gResults`, their lens names, in that order, as `gNames`, and, when given, the
 *   names a member may take as `gKnown`.
 * - A member with a skeptic holds the findings its skeptic's rulings hold, each with that `why`; one without holds every
 *   finding, with no `why`, unless its lens settled ok.
 * - A member skipped by its own guard, or with no cause, holds none and counts as delivered.
 * - Each finding is held under its concert id in the round after `earlierRound`.
 * - One that delivered nothing, a failed skeptic or a member skipped by an unavailable input included, is `unreviewed`
 *   with its reason: its whole lens is.
 * - `sightings` are those of each member that delivered a value, its lens's then its skeptic's, in `groups` order.
 * @throws Error when a member is named outside its group's `gKnown`, when given.
 */
export function heldOf(inputs: {
	earlierRound?: number;
	groups: string[];
	uncounted?: string[];
	[results: `${string}Results`]: Settled<Member>[];
	[names: `${string}Names`]: string[];
	[known: `${string}Known`]: string[];
}): HeldIn {
	const per = inputs.groups.map((g) => ({
		group: g,
		...heldIn(
			inputs[`${g}Results`] ?? [],
			inputs[`${g}Names`] ?? [],
			inputs.earlierRound,
			inputs[`${g}Known`],
		),
	}));
	const delivered = per
		.filter((p) => !inputs.uncounted?.includes(p.group))
		.reduce((sum, p) => sum + p.delivered, 0);
	return {
		held: per.flatMap((p) => p.held),
		unreviewed: per.flatMap((p) => p.unreviewed),
		sightings: per.flatMap((p) => p.sightings),
		delivered,
	};
}

/** The lens name of a sighting a review passes to its consolidator, which its concert id begins with. */
const SIGHTING = "sighting";

type Passed = ValueOf<typeof Pass>;

/**
 * The sightings a review's consolidator rules on: those of the seats `before` the review, then the `held` ones of its
 * lenses and skeptics, each whose `path` the whole change's `changeset` touches. Each takes the concert id
 * `sighting/S<n>`, numbered in that order behind the round's prefix in the round after `earlierRound`, as a finding is.
 */
export function passedOf(
	{
		changeset,
		before = [],
		held,
		earlierRound,
	}: {
		changeset: ArtifactRef;
		before?: Sighting[];
		held: Sighting[];
		earlierRound?: number;
	},
	ctx: CodeContext,
): { sightings: Passed[] } {
	const touched = linesOf(ctx.path(changeset));
	const round = roundAfter(earlierRound);
	const sightings = [...before, ...held]
		.filter((s) => touched.has(s.path))
		.map((s, i) => ({
			id: concertId(SIGHTING, `S${i + 1}`, round),
			path: s.path,
			text: s.text,
			cites: s.cites,
		}));
	return { sightings };
}

/** Each of `passed` as a finding of the consolidator to rule on, held under its id. */
const candidatesOf = (passed: Passed[]): Held[] =>
	passed.map((s) => ({
		lens: SIGHTING,
		id: s.id,
		where: s.path,
		issue: s.text,
		cites: s.cites,
	}));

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
	/** The previous round's number, none in the first round. */
	earlierRound?: number;
	/** The fix seat's answers to the `earlier` findings; one that names none is ignored. */
	answers?: Answer[];
	/** The findings the previous round's tally held for the owner. */
	owed?: Owed[];
	/** The declines an earlier round's consolidator accepted, each with its why, which the tally carries forward. */
	excused?: Excused[];
	/** The sightings passed to the consolidator, which only a verdict upholds. */
	sightings?: Passed[];
};

/** The count of each class among `upheld`, as `2 persists, 1 declined`; an unclassed finding is left out. */
const classCounts = (upheld: Held[]) => {
	const counts = new Map<string, number>();
	for (const { class: c } of upheld)
		if (c) counts.set(c, (counts.get(c) ?? 0) + 1);
	return [...counts].map(([c, n]) => `${n} ${c}`).join(", ");
};

/** The upheld count and its class counts: `3 upheld (2 persists, 1 new on fix)`, without the parentheses when none is classed. */
const upheldCount = (upheld: Held[]) => {
	const classes = classCounts(upheld);
	return `${upheld.length} upheld${classes && ` (${classes})`}`;
};

/** The reason a review rejects: the upheld count with its classes and the `upheld` ids, then the count of `owner` findings and their ids; the ids of a part left out when none. */
const reasonOf = (upheld: Held[], owner: Owed[]) =>
	[
		upheld.length
			? `${upheldCount(upheld)}: ${upheld.map((f) => f.id).join(", ")}`
			: upheldCount(upheld),
		owner.length &&
			`${owner.length} need the owner: ${owner.map((o) => o.finding).join(", ")}`,
	]
		.filter(Boolean)
		.join("; ");

/** Rejects naming `upheld` and `owner`, then `NO_REVIEW` when no lens `delivered`, with `outputs` as the rejection's outputs. */
const rejection = <O>(
	upheld: Held[],
	outputs: O,
	owner: Owed[],
	delivered: number,
): Required<Rejection<O>> => {
	const reason = [
		upheld.length || owner.length ? reasonOf(upheld, owner) : "",
		delivered === 0 ? NO_REVIEW : "",
	]
		.filter(Boolean)
		.join("; ");
	return { ...reject(reason, outputs), outputs };
};

/** The reason a review rejects when no lens that counts delivered one. */
const NO_REVIEW = "no lens that counts delivered a review";

/** The consolidator's name on the criteria it rules not met, held beside the lenses' findings. */
const CONSOLIDATOR = "consolidator";

type Criterion = ValueOf<typeof Verdict>["criteria"][number];

type Answer = ValueOf<typeof FixAnswers>[number];

/** A consolidator's ruling on a decline, with the reason the fix seat gave. */
type Decline = {
	finding: string;
	accepted: boolean;
	why: string;
	reason: string;
};

/** The declines `answers` holds, each with `verdict`'s ruling on it, rejected when it has none; none without a `verdict`. */
const declinesOf = (
	answers: Answer[],
	verdict?: ValueOf<typeof Verdict>,
): Decline[] =>
	(verdict ? answers : [])
		.filter((a) => a.answer === "declined")
		.map((a) => {
			const ruling = verdict?.declines.find((d) => d.finding === a.finding);
			return {
				finding: a.finding,
				accepted: ruling?.accepted ?? false,
				why: ruling?.why ?? "the consolidator ruled nothing on it",
				reason: a.why,
			};
		});

/** Whether `criterion` names, as showing it, a finding of `shows`, the ids of the findings upheld or held for the owner. */
const isShown = (criterion: Criterion, shows: ReadonlySet<string>) =>
	criterion.shownBy.some((id) => shows.has(id));

/** Each criterion of `verdict` ruled not met and shown by no upheld finding nor one held for the owner, as a finding of the consolidator in `round` citing the spec. */
const unmetOf = (
	verdict: ValueOf<typeof Verdict>,
	shows: ReadonlySet<string>,
	round: number,
): Held[] =>
	verdict.criteria
		.filter((c) => c.state === "not met" && !isShown(c, shows))
		.map((c) => ({
			lens: CONSOLIDATOR,
			id: concertId(CONSOLIDATOR, c.id, round),
			where: `spec ${c.id}`,
			issue: c.evidence,
			cites: `spec ${c.id}`,
		}));

/** A criterion id that begins with a round prefix, `R<n>-`, which `concertId` adds itself. */
const ROUND_PREFIXED = /^R\d+-/;

/**
 * @throws Error naming the first concert id two of `ids` share, or the first criterion id of `verdict` that begins
 * with `R<n>-`, so no two findings of the tally share a concert id. `ids` are those of the earlier, owed, excused, held
 * and sighting findings; each criterion counts, whatever its state, as a finding of the consolidator in `round`.
 */
const assertOneIdEach = (
	ids: string[],
	verdict: ValueOf<typeof Verdict> | undefined,
	round: number,
) => {
	const criteria = verdict?.criteria ?? [];
	for (const { id } of criteria)
		if (ROUND_PREFIXED.test(id))
			throw new Error(
				`The consolidator's verdict gives a criterion the id ${id}, which begins with a round prefix. Give it an id without R<n>-.`,
			);
	const seen = new Set<string>();
	for (const id of [
		...ids,
		...criteria.map((c) => concertId(CONSOLIDATOR, c.id, round)),
	]) {
		if (seen.has(id))
			throw new Error(
				`Two findings share the concert id ${id}. Give each finding its own id.`,
			);
		seen.add(id);
	}
};

/** `f` with the class `upholding` gives it, and the earlier finding a persisting one raises again; on `round` 1 it is new on the original code, there being no earlier finding. */
const classed = (
	f: Held,
	upholding: ValueOf<typeof Verdict>["upholds"][number],
	round: number,
): Held =>
	round === 1
		? { ...f, class: "new on original" }
		: upholding.class === "persists"
			? { ...f, class: upholding.class, raises: upholding.raises }
			: { ...f, class: upholding.class };

/** Each of `upheld` as a list item: its issue at its `where`, then its cites and why. */
const upheldItems = (upheld: Held[]): string[] =>
	upheld.map(
		(f) =>
			`- **${f.id}** at \`${f.where}\`: ${f.issue}${f.class ? `\n  - Class: ${f.class}${f.class === "persists" ? `, raises ${f.raises}` : ""}` : ""}\n  - Cites: ${f.cites}${f.why ? `\n  - Why: ${f.why}` : ""}`,
	);

/** Each of `merged` as a list item: its issue at its `where`, and the finding it duplicates. */
const duplicateItems = (merged: Merged[]) =>
	merged.map(
		({ finding: f, of }) =>
			`- **${f.id}** at \`${f.where}\`: ${f.issue}\n  - Duplicate of: ${of}`,
	);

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
	merged: Merged[];
	verdict: ValueOf<typeof Verdict>;
	/** The ids of the findings upheld or held for the owner, which show a criterion. */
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
	{ upheld, merged, verdict, shows, declines, owner }: Review,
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
			["Duplicates", duplicateItems(merged)],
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

/** `text` trimmed, ending in a full stop unless it ends in a stop of its own. */
const stopped = (text: string) =>
	/[.!?]$/.test(text.trim()) ? text.trim() : `${text.trim()}.`;

/** What the owner is asked on a decline no consolidator rules on: the finding of `f` and the fix seat's `reason`. */
const unruledNeeds = (f: Held, reason: string) =>
	`a ruling on the fix seat's decline of the finding at \`${f.where}\`: ${stopped(f.issue)} The fix seat's reason: ${reason}`;

/** An answer with the `earlier` finding it names. */
type Asked = { answer: Answer; finding: Held };

/**
 * `owed`, then each of `asked` that is out-of-reach and, when no consolidator sits (`ruled` is false), each that is a
 * decline.
 */
const ownerOf = (owed: Owed[], asked: Asked[], ruled: boolean): Owed[] => [
	...owed,
	...asked.flatMap(({ answer: a, finding: f }) => {
		if (a.answer === "out-of-reach")
			return [{ finding: a.finding, needs: a.why }];
		return a.answer === "declined" && !ruled
			? [{ finding: a.finding, needs: unruledNeeds(f, a.why) }]
			: [];
	}),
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
	return delivered === 0 || upheld.length || owner.length
		? rejection(upheld, tally, owner, delivered)
		: tally;
}

/** The `earlier` finding of each of `declines` the consolidator rejects: it stands again under its earlier id, its why the rejection's. */
const revivedOf = (declines: Decline[], earlier: Held[]): Held[] =>
	declines.flatMap((d) => {
		const f = earlier.find((e) => e.id === d.finding);
		if (d.accepted || !f) return [];
		const {
			class: _class,
			raises: _raises,
			...finding
		} = f as Held & {
			raises?: string;
		};
		return [
			{
				...finding,
				class: "declined" as const,
				why: `Decline rejected: ${d.why}`,
			},
		];
	});

/** A held finding the verdict merges into `of`, the id of the finding that stands in its place. */
type Merged = { finding: Held; of: string };

/**
 * The `revived` findings and the `held` findings that stand, and the `held` findings the `verdict` merges into a revived
 * finding or into a held one it upholds and names a duplicate of nothing; the README's account of concert ids has the other cases.
 */
function standingOf(
	held: Held[],
	verdict: ValueOf<typeof Verdict>,
	revived: Held[],
	round: number,
): { stands: Held[]; merged: Merged[] } {
	const upholdingOf = (id: string) => verdict.upholds.find((u) => u.id === id);
	const duplicatesOf = (id: string) =>
		verdict.duplicates.filter((d) => d.finding === id);
	const holders = new Set([...revived, ...held].map((f) => f.id));
	const targets = new Set([
		...revived.map((f) => f.id),
		...held
			.filter((f) => upholdingOf(f.id) && !duplicatesOf(f.id).length)
			.map((f) => f.id),
	]);
	const stands: Held[] = [...revived];
	const merged: Merged[] = [];
	for (const f of held) {
		const target = duplicatesOf(f.id).find((d) => targets.has(d.of));
		const upholding =
			upholdingOf(f.id) ??
			duplicatesOf(f.id)
				.map((d) => upholdingOf(d.of))
				.find((u) => u && !holders.has(u.id));
		if (target) merged.push({ finding: f, of: target.of });
		else if (upholding) stands.push(classed(f, upholding, round));
	}
	return { stands, merged };
}

/**
 * The review round's tally: the lane and session it carries, the findings upheld, and the findings held for the owner.
 * - `round` is one past `earlierRound`, 1 without it. Every finding is named by its concert id.
 * - Without a `verdict`, given or in the `ruled` consolidator's result, every held finding.
 * - With one, those held findings whose id its `upholds` names, and each unupheld one it names a duplicate of an upheld id no held or
 *   revived finding holds, each with its class, less each that `duplicates` merges into an
 *   upheld one, then each criterion it rules not met that no upheld finding it names in `shownBy` shows, a `review`
 *   rendered from it, the `verdict` itself and the criteria it rules not checked as `unchecked`, which never reject. A criterion's finding is the consolidator's, under its concert id in `round`.
 * - A finding is never dropped for its id: the consolidator alone rules on a decline and on a re-raise.
 * - Each finding `answers` has declined that the verdict rejects or rules nothing on upholds
 *   the `earlier` finding under its earlier id; a held finding that `duplicates` names a duplicate of it is merged into it, so it counts once, when it is revived or a merge target.
 * - A verdict rules on each of `sightings` as on a held finding; without one, none stands.
 * - Given `ruled` with no ruling in it, every held finding stands, the `verdict` has no criteria and `unchecked` is empty.
 * - An answer whose `finding` is no id of `earlier` is ignored.
 * - Each finding is answered once, by the first answer `answers` gives it.
 * - A revived finding's `why` is the consolidator's reason for rejecting its decline.
 * - `owner` is `owed`, each finding `answers` gives out-of-reach and, with no verdict, each it declines, once, the decline's
 *   `needs` giving its location, issue and the fix seat's reason. The `review` lists them under
 *   `## Needs the owner`, and the declines it rules on under `## Declined`. A criterion an `owner` finding shows is not
 *   raised as the consolidator's own.
 * - `excused` is the `excused` given and each decline the verdict accepts, once. Seats are told not to raise or uphold
 *   them again.
 *
 * - Two findings among `earlier`, `owed`, `excused`, `held` and `sightings` that share a concert id, or a criterion
 *   whose concert id one of them has, in any state, throw and uphold nothing, as does a criterion id that begins with
 *   `R<n>-` and one that two criteria share.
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
		earlierRound,
		answers = [],
		owed = [],
		excused = [],
		sightings = [],
		...given
	}: Args,
	ctx: CodeContext,
): Tally | Required<Rejection<Tally>> {
	const { verdict, session } = carriedOf(given, ruled, lensed);
	const previous = earlier ?? [];
	const round = roundAfter(earlierRound);
	assertOneIdEach(
		[
			...previous.map((f) => f.id),
			...owed.map((o) => o.finding),
			...excused.map((e) => e.finding),
			...held.map((f) => f.id),
			...sightings.map((s) => s.id),
		],
		verdict,
		round,
	);
	const asked = answers.flatMap((answer, i) => {
		const finding = previous.find((f) => f.id === answer.finding);
		const first = answers.findIndex((o) => o.finding === answer.finding) === i;
		return finding && first ? [{ answer, finding }] : [];
	});
	const known = asked.map((k) => k.answer);
	const declines = declinesOf(known, verdict);
	const revived = revivedOf(declines, previous);
	const ruledOn = verdict ? [...held, ...candidatesOf(sightings)] : held;
	const { stands, merged } = verdict
		? standingOf(ruledOn, verdict, revived, round)
		: { stands: [...revived, ...held], merged: [] };
	const owner = ownerOf(owed, asked, verdict !== undefined);
	const shows = new Set([
		...stands.map((f) => f.id),
		...owner.map((o) => o.finding),
	]);
	const upheld = verdict
		? [...stands, ...unmetOf(verdict, shows, round)]
		: stands;
	const shown = verdict ?? (ruled && NO_CRITERIA);
	const tally = {
		lane,
		session,
		upheld,
		...(shown && {
			review: reviewOf(
				{ upheld, merged, verdict: shown, shows, declines, owner },
				ctx,
			),
			verdict: shown,
			unchecked: uncheckedOf(shown),
		}),
		...(brief && { brief }),
		...(tier && { tier }),
		delivered,
		round,
		owner,
		excused: [
			...excused,
			...declines
				.filter((d) => d.accepted)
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
	return delivered === 0 || upheld.length || owner.length
		? rejection(upheld, result, owner, delivered)
		: result;
}

type Gate = {
	lane: string;
	logs: ArtifactRef;
	output: ArtifactRef;
	sightings: Sighting[];
};

/**
 * A check's `lane`, `logs` and `output`, unchanged, with the sightings carried `before` it, then those of the repair's
 * `report` that it checks, when given. Rejects with them as outputs and the check's reason while the check, as
 * `status` holds it, rejected.
 */
export function gateOf({
	status,
	before = [],
	report,
	...checked
}: {
	lane: string;
	logs: ArtifactRef;
	output: ArtifactRef;
	status: Settled<string>[];
	before?: Sighting[];
	report?: Report;
}): Gate | Required<Rejection<Gate>> {
	const sightings = [...before, ...sightingsIn(report)];
	const gate = { ...checked, sightings };
	const red = status.find((s) => s.outcome !== "ok");
	return red ? { ...reject(whyUndelivered(red), gate), outputs: gate } : gate;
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
