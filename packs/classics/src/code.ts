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
	type Findings,
	type Half,
	type Overrules,
	type Tally as Ports,
	type Rulings,
	SEAT_TIERS,
	SEATS,
	type SeatKey,
	type TestMap,
	TIERS,
	type Tier,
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

/** What one member of a review panel delivers: its lens's findings, with its skeptic's rulings when it has a skeptic. */
export type Member =
	| {
			lens: { findings: Found };
			skeptic: { rulings: ValueOf<typeof Rulings> };
	  }
	| { findings: Found };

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
		if (result.outcome === "skipped") {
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
 * - A skipped member holds none and counts as delivered. `patches`, `spec`, `upheld` and `builder` are unread, there so
 *   the node does not run while any input its lenses read is unavailable.
 * - One that delivered nothing, a failed skeptic included, is `unreviewed` with its reason: its whole lens is.
 * @throws Error when a member is named outside its group's `gKnown`, when given.
 */
export function heldOf(inputs: {
	patches: ArtifactRef;
	spec: ArtifactRef;
	upheld?: Held[];
	builder?: ValueOf<typeof Brief>;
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
};

/** Rejects with `reason`, naming `upheld` by default, and `outputs` as the rejection's outputs. */
const rejection = <O>(
	upheld: Held[],
	outputs: O,
	reason = `${upheld.length} upheld: ${upheld.map((f) => `${f.lens}/${f.id}`).join(", ")}`,
): Required<Rejection<O>> => ({ ...reject(reason, outputs), outputs });

/** The reason a review rejects when no lens that counts delivered one. */
const NO_REVIEW = "no lens that counts delivered a review";

/** The consolidator's name on the criteria it rules not met, held beside the lenses' findings. */
const CONSOLIDATOR = "consolidator";

type Criterion = ValueOf<typeof Verdict>["criteria"][number];

/** The `<lens>/<id>` of `finding`. */
const keyOf = (finding: Held) => `${finding.lens}/${finding.id}`;

/** Whether `criterion` names, as showing it, a finding of `kept`, the keys of the held findings upheld. */
const isShown = (criterion: Criterion, kept: ReadonlySet<string>) =>
	criterion.shownBy.some((id) => kept.has(id));

/** Each criterion of `verdict` ruled not met and shown by no upheld finding, as a finding of the consolidator citing the spec. */
const unmetOf = (
	verdict: ValueOf<typeof Verdict>,
	kept: ReadonlySet<string>,
): Held[] =>
	verdict.criteria
		.filter((c) => !c.met && !isShown(c, kept))
		.map((c) => ({
			lens: CONSOLIDATOR,
			id: c.id,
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

/** The review of `verdict` as Markdown: the `upheld` findings, the findings merged into them, the criteria an upheld finding shows, then those it rules met. Empty sections are left out. */
function reviewOf(
	upheld: Held[],
	held: Held[],
	verdict: ValueOf<typeof Verdict>,
	kept: ReadonlySet<string>,
	ctx: CodeContext,
): string {
	const met = verdict.criteria
		.filter((c) => c.met)
		.map((c) => `- **${c.id}**: ${c.evidence}`);
	const shown = verdict.criteria
		.filter((c) => !c.met && isShown(c, kept))
		.map(
			(c) => `- **${c.id}**: ${c.evidence} (shown by ${c.shownBy.join(", ")})`,
		);
	const sections = (
		[
			["Upheld", upheldItems(upheld)],
			["Duplicates", duplicateItems(held, verdict)],
			["Not met", shown],
			["Met", met],
		] as const
	).flatMap(([title, items]) =>
		items.length ? [`## ${title}\n\n${items.join("\n")}`] : [],
	);
	const file = join(ctx.scratch, "review.md");
	writeFileSync(file, `${sections.join("\n\n")}\n`);
	return file;
}

/** The verdict of a review that rules on no criterion. */
const NO_CRITERIA: ValueOf<typeof Verdict> = {
	criteria: [],
	upholds: [],
	duplicates: [],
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

/**
 * The review round's tally: the lane and session it carries, and the findings upheld.
 * - Without a `verdict`, given or in the `ruled` consolidator's result, every held finding.
 * - With one, those held findings whose `<lens>/<id>` its `upholds` names, less each that `duplicates` merges into an
 *   upheld one, then each criterion it rules not met that no upheld finding it names in `shownBy` shows, a `review`
 *   rendered from it and the `verdict` itself.
 * - Given `ruled` with no ruling in it, every held finding stands and the `verdict` has no criteria.
 *
 * The session carried is `session`, else the consolidator's, else the lens's, else empty. The `brief` and `tier` given ride
 * beside them. Rejects, with the tally as its outputs, while a finding is
 * upheld, and, whatever the verdict, when `delivered` is 0.
 */
export function tallyOf(
	{ lane, held, ruled, lensed, tier, brief, delivered, ...given }: Args,
	ctx: CodeContext,
): Tally | Required<Rejection<Tally>> {
	const { verdict, session } = carriedOf(given, ruled, lensed);
	const merged = (key: string) =>
		verdict?.duplicates.some(
			(d) => d.finding === key && verdict.upholds.includes(d.of),
		);
	const stands = verdict
		? held.filter(
				(f) => verdict.upholds.includes(keyOf(f)) && !merged(keyOf(f)),
			)
		: held;
	const kept = new Set(stands.map(keyOf));
	const upheld = verdict ? [...stands, ...unmetOf(verdict, kept)] : held;
	const shown = verdict ?? (ruled && NO_CRITERIA);
	const tally = {
		lane,
		session,
		upheld,
		...(shown && {
			review: reviewOf(upheld, held, shown, kept, ctx),
			verdict: shown,
		}),
		...(brief && { brief }),
		...(tier && { tier }),
		delivered,
	};
	if (delivered === 0) return rejection(upheld, tally, NO_REVIEW);
	if (upheld.length) return rejection(upheld, tally);
	return tally;
}

/**
 * The change's patch series and the findings still upheld on it.
 * Rejects, with both as outputs, while a finding is upheld, and when the last review's `delivered` is 0.
 */
export function resultOf({
	changeset,
	upheld,
	delivered,
}: {
	changeset: ArtifactRef;
	upheld: Held[];
	delivered: number;
}): Result | Required<Rejection<Result>> {
	const result = { changeset, upheld };
	if (delivered === 0) return rejection(upheld, result, NO_REVIEW);
	return upheld.length ? rejection(upheld, result) : result;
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
