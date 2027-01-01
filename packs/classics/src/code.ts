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
import type { Day, Reply } from "./digest";
import { isWordable } from "./digest-lay";
import { pageOf } from "./digest-page";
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

export { callMarkdown, callText } from "./call";

export function toMarkdown(
	{ text }: { text: string },
	ctx: CodeContext,
): { file: string } {
	const file = join(ctx.scratch, "request.md");
	writeFileSync(file, `${text}\n`);
	return { file };
}

/** Copied into scratch so a run records what the file held. */
export function copyMarkdown(
	{ file }: { file: ArtifactRef },
	ctx: CodeContext,
): { file: string } {
	const source = ctx.path(file);
	const copy = join(ctx.scratch, basename(source));
	copyFileSync(source, copy);
	return { file: copy };
}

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

// The longest file name, in UTF-8 bytes, most file systems hold in one path component.
const NAME_BYTES = 255;

function cutTo(text: string, bytes: number) {
	let cut = "";
	for (const char of text) {
		if (Buffer.byteLength(cut + char) > bytes) break;
		cut += char;
	}
	return cut;
}

function proposalName(position: number, width: number, target: string) {
	const prefix = `${String(position).padStart(width, "0")}-`;
	const stem = target.replace(/\/+$/, "").replace(/[/\0]/g, "-");
	const room = NAME_BYTES - Buffer.byteLength(`${prefix}.md`);
	return `${prefix}${cutTo(stem, room)}.md`;
}

const bullets = (texts: readonly string[] = []) =>
	texts.length ? texts.map((t) => `- ${t}`).join("\n") : "-";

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

/** `after` is emptied on every proposal, as no forge files them. */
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

const namesNoDay = (date: string) => {
	// A day past its month's end, such as 31 February, rolls over instead of failing.
	const at = new Date(date);
	return Number.isNaN(at.getTime()) || at.toISOString().slice(0, 10) !== date;
};

const timeFaults = (name: string, time: string | null) =>
	time !== null && namesNoDay(time.slice(0, "2026-12-25".length))
		? [`${name} ${time} is on no day`]
		: [];

function faultsOf({ date, asOf, items }: Day): string[] {
	const seen = new Set<string>();
	const faults = [
		...(namesNoDay(date) ? [`'date' ${date} is no day`] : []),
		...timeFaults("'asOf'", asOf),
	];
	items.forEach((item, i) => {
		const name = `'items.${i}' ('${item.id}')`;
		if (seen.has(item.id))
			faults.push(`${name} repeats the id of an earlier item`);
		seen.add(item.id);
		faults.push(...timeFaults(`${name} 'at'`, item.at));
		if (!item.sources.some((s) => s.url))
			faults.push(`${name} 'sources' has no 'url'; link one of them`);
		if (item.kind !== "waits" || !item.recommend) return;
		const { label } = item.recommend;
		if (!item.options.some((o) => o.label === label))
			faults.push(
				`${name} recommends '${label}', which is none of its options`,
			);
	});
	return faults;
}

type Checked = { day: Day; busy: boolean };

/** The day as read, with whether it has anything for an agent to word. Rejects a day its schema cannot fault. */
export function checkDay({ day }: { day: Day }): Checked | Rejection<Checked> {
	const faults = faultsOf(day);
	if (faults.length) return reject(`the day file: ${faults.join("; ")}`);
	return { day, busy: isWordable(day) };
}

// An empty reply words nothing and, unlike a missing one, reports no loss.
const UNASKED: Settled<Reply> = { outcome: "ok", value: { topics: [] } };

/** The day's page as one file, or none for a quiet day. `words` holds the agent's settled reply, if one was asked. */
export function digestOf(
	{ day, words = [UNASKED] }: { day: Day; words?: Settled<Reply>[] },
	ctx: CodeContext,
): { page: string[] } {
	const [reply] = words;
	const html = pageOf(day, reply?.outcome === "ok" ? reply.value : undefined);
	if (html === undefined) return { page: [] };
	const file = join(ctx.scratch, `digest-${day.date}.html`);
	writeFileSync(file, html);
	return { page: [file] };
}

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

const sightingsIn = (report?: Report): Sighting[] => report?.sightings ?? [];

/**
 * The review brief from the builder's report. `sightings`, the tester's then the builder's, go to the consolidator
 * alone.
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

export type Member =
	| {
			lens: { findings: Found; report?: Report };
			skeptic: { rulings: ValueOf<typeof Rulings>; sightings?: Sighting[] };
	  }
	| { findings: Found; report?: Report };

const roundAfter = (earlierRound?: number) => (earlierRound ?? 0) + 1;

// `<lens>/<id>`, `id` behind `R<n>-` from round 2 on: lenses number from `F1` each round, so the prefix keeps ids apart.
const concertId = (lens: string, id: string, round: number) =>
	`${lens}/${round > 1 ? `R${round}-` : ""}${id}`;

/** The `findings` `lens` raised, each under its concert id, numbered by position whatever id the lens gave it. */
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

function requireKnown(names: readonly string[], known?: readonly string[]) {
	const unknown = known && names.find((name) => !known.includes(name));
	if (unknown !== undefined)
		throw new Error(
			`no lens named '${unknown}'\nName one of ${known?.join(", ")}`,
		);
}

type Unreviewed = { lens: string; reason: string };

// Skipped with its lens reviewed: by its own guard, as a skeptic stands down, or with no cause, as before IR 1.5
// (ADR 0023). Every other skip had an input unavailable or never ran.
const stoodDown = (result: Settled<unknown>) =>
	result.outcome === "skipped" &&
	(result.cause === undefined || result.cause === "guard");

const whyUndelivered = (result: Settled<unknown>) =>
	("reason" in result && result.reason) || result.outcome;

type Ruling = { rulings: ValueOf<typeof Rulings>; sightings: Sighting[] };

/**
 * A skeptic's rulings and sightings as its lens's member reads them: none when it stood down. Throws its reason when
 * it was cut off or delivered no rulings otherwise, so its member fails and leaves the lens unreviewed.
 */
export function ruledOf({
	rulings: [rulings],
	report: [report],
}: {
	rulings: Settled<ValueOf<typeof Rulings>>[];
	report: Settled<Report>[];
}): Ruling {
	if (!rulings || stoodDown(rulings)) return { rulings: [], sightings: [] };
	if (rulings.outcome === "failed" || rulings.value === undefined)
		throw new Error(whyUndelivered(rulings));
	return { rulings: rulings.value, sightings: sightingsIn(report?.value) };
}

// A failed member under a skeptic had its lens or its skeptic cut off, so no full ruling covers its findings.
const readable = ({ outcome, value }: Settled<Member>) =>
	outcome === "failed" && value && "lens" in value ? undefined : value;

type HeldIn = {
	held: Held[];
	unreviewed: Unreviewed[];
	delivered: number;
	sightings: Sighting[];
};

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
		const member = readable(result);
		if (member === undefined || result.outcome === "failed")
			unreviewed.push({ lens, reason: whyUndelivered(result) });
		else delivered++;
		if (member === undefined) return;
		const by = heldBy(lens, member, result.outcome === "ok", earlierRound);
		held.push(...by.held);
		sightings.push(...by.sightings);
	});
	return { held, unreviewed, delivered, sightings };
}

/** A group of lenses, as fixed when the graph is built. */
export type LensGroup = {
	name: string;
	/** The lens names allowed; any, when absent. */
	known?: string[];
	/** Whether its members add to `delivered`; their findings count either way. */
	counts: boolean;
};

type ResultsPort = `${string}Results`;
type NamesPort = `${string}Names`;

export const groupPorts = (group: string) => ({
	resultsPort: `${group}Results` satisfies ResultsPort,
	namesPort: `${group}Names` satisfies NamesPort,
});

/**
 * One node reads every group, as a node per group would add instances to each review, which its bounds count.
 * @throws on a lens name the group does not allow, or a ruling that matches no finding.
 */
export function heldOf(inputs: {
	earlierRound?: number;
	groups: LensGroup[];
	[results: ResultsPort]: Settled<Member>[];
	[names: NamesPort]: string[];
}): HeldIn {
	const per = inputs.groups.map(({ name, known, counts }) => {
		const { resultsPort, namesPort } = groupPorts(name);
		const results = inputs[resultsPort] ?? [];
		const names = inputs[namesPort] ?? [];
		return { counts, ...heldIn(results, names, inputs.earlierRound, known) };
	});
	const delivered = per
		.filter((p) => p.counts)
		.reduce((sum, p) => sum + p.delivered, 0);
	return {
		held: per.flatMap((p) => p.held),
		unreviewed: per.flatMap((p) => p.unreviewed),
		sightings: per.flatMap((p) => p.sightings),
		delivered,
	};
}

const SIGHTING = "sighting";

type Passed = ValueOf<typeof Pass>;

/** The sightings for the consolidator: `before`, then `held`, less those on a path the whole change's `changeset` does not touch. Their concert ids are `sighting/S<n>`, with `R<n>-` before the `S` from round two on. */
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
export type Ruled = { verdict: ValueOf<typeof Verdict>; session: string };
type Args = {
	lane: string;
	session?: string;
	held: Held[];
	verdict?: ValueOf<typeof Verdict>;
	ruled?: Settled<Ruled>[];
	/** The lenses' settled results, for their session when no other is carried. */
	lensed?: Settled<{ session: string }>[];
	tier?: Tier;
	brief?: ValueOf<typeof Brief>;
	delivered: number;
	/** The findings the previous round upheld, which `answers` and the verdict's declines name. */
	earlier?: Held[];
	earlierRound?: number;
	/** The fix seat's answers to the `earlier` findings; one that names none is ignored. */
	answers?: Answer[];
	owed?: Owed[];
	excused?: Excused[];
	/** The sightings passed to the consolidator, which only a verdict upholds. */
	sightings?: Passed[];
};

const classCounts = (upheld: Held[]) => {
	const counts = new Map<string, number>();
	for (const { class: c } of upheld)
		if (c) counts.set(c, (counts.get(c) ?? 0) + 1);
	return [...counts].map(([c, n]) => `${n} ${c}`).join(", ");
};

const upheldCount = (upheld: Held[]) => {
	const classes = classCounts(upheld);
	return `${upheld.length} upheld${classes && ` (${classes})`}`;
};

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

const NO_REVIEW = "no lens that counts delivered a review";

const CONSOLIDATOR = "consolidator";

type Criterion = ValueOf<typeof Verdict>["criteria"][number];

type Answer = ValueOf<typeof FixAnswers>[number];

type Decline = {
	finding: string;
	accepted: boolean;
	why: string;
	reason: string;
};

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

const isShown = (criterion: Criterion, shows: ReadonlySet<string>) =>
	criterion.shownBy.some((id) => shows.has(id));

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

// `concertId` adds the round prefix itself.
const ROUND_PREFIXED = /^R\d+-/;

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

const upheldItems = (upheld: Held[]): string[] =>
	upheld.map(
		(f) =>
			`- **${f.id}** at \`${f.where}\`: ${f.issue}${f.class ? `\n  - Class: ${f.class}${f.class === "persists" ? `, raises ${f.raises}` : ""}` : ""}\n  - Cites: ${f.cites}${f.why ? `\n  - Why: ${f.why}` : ""}`,
	);

const duplicateItems = (merged: Merged[]) =>
	merged.map(
		({ finding: f, of }) =>
			`- **${f.id}** at \`${f.where}\`: ${f.issue}\n  - Duplicate of: ${of}`,
	);

const declinedItems = (declines: Decline[]) =>
	declines.map(
		(d) =>
			`- **${d.finding}**: ${d.reason}\n  - ${d.accepted ? "Accepted" : "Rejected"}: ${d.why}`,
	);

const ownerItems = (owner: Owed[]) =>
	owner.map((o) => `- **${o.finding}**: ${o.needs}`);

type Review = {
	upheld: Held[];
	merged: Merged[];
	verdict: ValueOf<typeof Verdict>;
	/** The ids of the findings upheld or held for the owner, which show a criterion. */
	shows: ReadonlySet<string>;
	declines: Decline[];
	owner: Owed[];
};

const criterionItems = (
	verdict: ValueOf<typeof Verdict>,
	state: Criterion["state"],
) =>
	verdict.criteria
		.filter((c) => c.state === state)
		.map((c) => `- **${c.id}**: ${c.evidence}`);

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

const stopped = (text: string) =>
	/[.!?]$/.test(text.trim()) ? text.trim() : `${text.trim()}.`;

const unruledNeeds = (f: Held, reason: string) =>
	`a ruling on the fix seat's decline of the finding at \`${f.where}\`: ${stopped(f.issue)} The fix seat's reason: ${reason}`;

type Asked = { answer: Answer; finding: Held };

const firstAnswersTo = (earlier: Held[], answers: Answer[]): Asked[] =>
	answers.flatMap((answer, i) => {
		const finding = earlier.find((f) => f.id === answer.finding);
		const first = answers.findIndex((o) => o.finding === answer.finding) === i;
		return finding && first ? [{ answer, finding }] : [];
	});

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

const uncheckedOf = (
	verdict: ValueOf<typeof Verdict>,
): ValueOf<typeof Unchecked> =>
	verdict.criteria
		.filter((c) => c.state === "not checked")
		.map(({ id, evidence }) => ({ id, evidence }));

const NO_CRITERIA: ValueOf<typeof Verdict> = {
	criteria: [],
	upholds: [],
	duplicates: [],
	declines: [],
};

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

function settled(
	tally: Tally,
	owner: Owed[],
): Tally | Required<Rejection<Tally>> {
	const { upheld, delivered } = tally;
	return delivered === 0 || upheld.length || owner.length
		? rejection(upheld, tally, owner, delivered)
		: tally;
}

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

type Merged = { finding: Held; of: string };

// Which held findings stand or merge; the README's account of concert ids has the cases.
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

type MaybeRuled = Omit<Review, "verdict"> & { verdict?: Review["verdict"] };

function tallyFrom(
	{ verdict, ...review }: MaybeRuled,
	{
		lane,
		session,
		brief,
		tier,
		delivered,
		round,
		excused,
	}: Omit<Tally, "upheld" | "owner" | "fixable">,
	ctx: CodeContext,
): Tally {
	const { upheld, owner, declines } = review;
	const accepted = declines
		.filter((d) => d.accepted)
		.map((d) => ({ finding: d.finding, why: d.why }));
	return {
		lane,
		session,
		upheld,
		...(verdict && {
			review: reviewOf({ ...review, verdict }, ctx),
			verdict,
			unchecked: uncheckedOf(verdict),
		}),
		...(brief && { brief }),
		...(tier && { tier }),
		delivered,
		round,
		owner,
		excused: [...excused, ...accepted],
		fixable: delivered === 0 || upheld.length > 0,
	};
}

/** Rejects, with the tally as its outputs, while a finding is upheld or needs the owner, and when `delivered` is 0. Throws when two findings share a concert id, or a criterion id begins with `R<n>-`. */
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
	const asked = firstAnswersTo(previous, answers);
	const declines = declinesOf(
		asked.map((k) => k.answer),
		verdict,
	);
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
	const tally = tallyFrom(
		{
			upheld,
			merged,
			verdict: verdict ?? (ruled && NO_CRITERIA),
			shows,
			declines,
			owner,
		},
		{ lane, session, brief, tier, delivered, round, excused },
		ctx,
	);
	return settled(tally, owner);
}

/** The change's patch series and the findings still upheld on it. Rejects, with both, as `tallyOf` does. */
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
 * A check's `lane`, `logs` and `output`, with the sightings carried `before` it and those of the repair's `report`.
 * Rejects with them as outputs while the check, as `status` holds it, rejected.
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

export const sectionOf = (name: string, text: string) =>
	`### ${name}\n\n${text}`;

export type Section = {
	/** The paths that pull the section in; none, it is always in. */
	globs?: string[];
	text: string;
};

/** The most changed lines of each tier but the last. */
export type Limits = Record<Exclude<Tier, "xlarge">, number>;

const tierOf = (lines: number, limits: Limits, floor: Tier = "tiny"): Tier =>
	TIERS.slice(TIERS.indexOf(floor)).find(
		(t) => t !== "xlarge" && lines <= limits[t],
	) ?? "xlarge";

type Picked = { name: string; section: string };

const pickedOf = (
	sections: Record<string, Section>,
	paths: string[],
): Picked[] =>
	Object.entries(sections)
		.filter(
			([, { globs }]) =>
				!globs || paths.some((path) => matchesAny(globs, path)),
		)
		.map(([name, { text }]) => ({ name, section: sectionOf(name, text) }));

const checklistOf = (lead: string, picked: Picked[], close: string) =>
	picked.length ? task(lead, ...picked.map((p) => p.section), close) : "";

const seatsOf = (tier: Tier, checklists: Record<Half, string>) =>
	Object.fromEntries(
		SEATS.map((seat) => {
			const { name, tiers, half } = SEAT_TIERS[seat];
			const sits =
				(tiers as readonly Tier[]).includes(tier) && checklists[half] !== "";
			return [seat, sits ? [name] : []];
		}),
	) as Record<SeatKey, string[]>;

/**
 * A tiered review's tier, the checklist of each half and its seats, from its changeset. In tier `tiny` one lens rules on
 * both halves' picked sections and no standards seat sits.
 */
export function tieredOf(
	{
		changeset,
		ignore,
		floor,
		sections,
		leads,
		close,
		...limits
	}: Limits & {
		changeset: ArtifactRef;
		ignore: string[];
		floor?: Tier;
		sections: Record<Half, Record<string, Section>>;
		leads: Record<Half, string>;
		close: string;
	},
	ctx: CodeContext,
) {
	const counted = [...linesOf(ctx.path(changeset))].filter(
		([path]) => !matchesAny(ignore, path),
	);
	const lines = counted.reduce(
		(sum, [, { added, removed }]) => sum + added + removed,
		0,
	);
	const tier = tierOf(lines, limits, floor);
	const paths = counted.map(([path]) => path);
	const behaviour = pickedOf(sections.behaviour, paths);
	const standards = pickedOf(sections.standards, paths);
	const every = [...behaviour, ...standards];
	const names = every.map((p) => p.name);
	const checklist = every.map((p) => p.section).join("\n\n");
	const checklists = {
		// A tiny change's one lens rules on every picked section, under the lead that adds the standards.
		behaviour:
			tier === "tiny"
				? checklistOf(leads.standards, every, close)
				: checklistOf(leads.behaviour, behaviour, close),
		standards: checklistOf(leads.standards, standards, close),
	};
	ctx.log(`${lines} changed lines, tier ${tier}, sections ${names.join(", ")}`);
	return {
		lines,
		tier,
		sections: names,
		...checklists,
		checklist,
		consolidators: tier === "tiny" ? [] : ["consolidator"],
		...seatsOf(tier, checklists),
	};
}
