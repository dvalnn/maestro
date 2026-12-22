import { commits, Lane, read, Session } from "@maestro/host-repo-sdk";
import {
	Bool,
	BuildError,
	composition,
	Enum,
	Int,
	iter,
	Json,
	List,
	literal,
	lookup,
	Markdown,
	Optional,
	type Ref,
	Text,
	use,
} from "@maestro/sdk";
import { sectionOf } from "./code";
import { challenged, earlierOf, requestOf, reviewReads, tally } from "./moves";
import { fill, task } from "./prompt";
import AGENT_DOC from "./prompts/_agent-doc.md" with { type: "text" };
import CORRECTNESS from "./prompts/_correctness.md" with { type: "text" };
import DESIGN from "./prompts/_design.md" with { type: "text" };
import DOCS from "./prompts/_docs.md" with { type: "text" };
import EVIDENCE from "./prompts/_evidence.md" with { type: "text" };
import SMELLS from "./prompts/_smells.md" with { type: "text" };
import SPEC from "./prompts/_spec.md" with { type: "text" };
import TESTS from "./prompts/_tests.md" with { type: "text" };
import AGAIN from "./prompts/again.md" with { type: "text" };
import CHECKLIST from "./prompts/checklist.md" with { type: "text" };
import CONSOLIDATOR from "./prompts/consolidator.md" with { type: "text" };
import CONSOLIDATOR_AGAIN from "./prompts/consolidator-again.md" with {
	type: "text",
};
import CONSOLIDATOR_GROUNDS from "./prompts/consolidator-grounds.md" with {
	type: "text",
};
import CONSOLIDATOR_SKEPTICS from "./prompts/consolidator-skeptics.md" with {
	type: "text",
};
import GATED from "./prompts/gated.md" with { type: "text" };
import LENS_CORRECTNESS from "./prompts/lens-correctness.md" with {
	type: "text",
};
import LENS_SINCE from "./prompts/lens-since.md" with { type: "text" };
import LENS_SPEC from "./prompts/lens-spec.md" with { type: "text" };
import LENS_TESTS from "./prompts/lens-tests.md" with { type: "text" };
import { EXAMPLE_REQUEST } from "./repair";
import { lens } from "./seats";
import {
	Brief,
	Excused,
	Owed,
	PACK,
	Sightings,
	testsParam,
	Upheld,
} from "./types";

/** Every checklist section's text, by section name. */
export const CHECKLISTS = {
	correctness: CORRECTNESS,
	spec: SPEC,
	tests: TESTS,
	design: DESIGN,
	smells: SMELLS,
	docs: DOCS,
	"agent-doc": AGENT_DOC,
};

/** Each panel lens's role, and the checklist sections it rules on, in order. */
const PANEL = {
	correctness: {
		role: LENS_CORRECTNESS,
		sections: ["correctness", "design", "smells"],
	},
	spec: { role: LENS_SPEC, sections: ["spec"] },
	tests: { role: LENS_TESTS, sections: ["tests"] },
} as const;

/** Each panel lens's role, by lens name. */
export const ROLES = {
	correctness: PANEL.correctness.role,
	spec: PANEL.spec.role,
	tests: PANEL.tests.role,
};

/** Each panel lens's checklist, by lens name: each of its sections under `### <name>`. */
export const LENS_CHECKLISTS = Object.fromEntries(
	Object.entries(PANEL).map(([name, { sections }]) => [
		name,
		sections.map((s) => sectionOf(s, CHECKLISTS[s])).join("\n\n"),
	]),
) as Record<keyof typeof PANEL, string>;

/** A lens's task: its `role`, its `checklist`, then how it is done. */
const lensTask = (role: string, checklist: string) =>
	task(role, checklist, CHECKLIST);

/** `table` of the `names` alone. */
export const only = (table: Record<string, string>, names: readonly string[]) =>
	Object.fromEntries(names.map((name) => [name, table[name] as string]));

/** What a skeptic reads for a lens that rules on no checklist, when another lens of its panel has one. */
const NO_CHECKLIST = "This lens rules on no checklist.";

/** The fragment on the output of the `checks` a seat reads instead of running them, none when there are none. */
const evidenceParts = (checks: readonly string[]) =>
	checks.length
		? [fill(EVIDENCE, { checks: checks.map((c) => `\`${c}\``).join(", ") })]
		: [];

/** Each call's task: its own prompt file, then the fragments it rules by, which a flag or a param can add. */
export const TASKS = {
	lens: {
		correctness: lensTask(ROLES.correctness, LENS_CHECKLISTS.correctness),
		spec: lensTask(ROLES.spec, LENS_CHECKLISTS.spec),
		tests: lensTask(ROLES.tests, LENS_CHECKLISTS.tests),
	},
	consolidator: (
		skeptics: boolean,
		grounds?: string,
		earlier?: boolean,
		evidence: readonly string[] = [],
	) => {
		const own = skeptics ? CONSOLIDATOR_SKEPTICS : CONSOLIDATOR;
		return task(
			...(earlier ? [CONSOLIDATOR_AGAIN] : []),
			own,
			...evidenceParts(evidence),
			...(grounds === undefined ? [] : [CONSOLIDATOR_GROUNDS, grounds]),
		);
	},
};

/** The param saying the target's checks already passed on the change under review. */
export const gated = Bool({
	default: false,
	description:
		"Whether the target's checks already passed on the change: its lenses then run none and are told so",
});

/** A lens's task: `own`, after `AGAIN` on a re-review and `LENS_SINCE` when the patches are `since` only, then `GATED` when the change is `gated`, then `EVIDENCE` naming the `evidence` checks. */
export const lensLead = (
	own: string,
	{
		earlier,
		since,
		gated,
		evidence = [],
	}: {
		earlier?: boolean;
		since?: boolean;
		gated?: boolean;
		evidence?: readonly string[];
	},
) =>
	task(
		...(earlier ? [AGAIN] : []),
		...(since ? [LENS_SINCE] : []),
		own,
		...(gated ? [GATED] : []),
		...evidenceParts(evidence),
	);

/** Each lens a review can rule through, by name, as the task of its lens. */
export const LENSES = TASKS.lens;

const LENS_NAMES = ["correctness", "spec", "tests"] as const;
type LensName = (typeof LENS_NAMES)[number];

/**
 * A lens per lens name, a skeptic over each lens that rejected unless `skeptics` is false, the findings held, and, with
 * `consolidate`, a consolidator ruling on them and on the `sightings` given and the lenses' and skeptics' on files the
 * change touched. Given `owed`, the findings an earlier round held for the owner, or `excused`, the declines an earlier
 * round accepted, its lenses and consolidator read them and its tally carries them. Ends in the tally of the change, which rejects while a finding is upheld or `owed`, or when
 * no lens delivered a review, and, given a consolidator, a `review` rendered from its verdict.
 * @throws BuildError `CFG.param` when it has neither a `session` to carry nor a consolidator's.
 */
export const panel = composition(
	"panel",
	{
		pack: PACK,
		doc: "Review a lane version through a lens per name, a skeptic over each lens that found anything, and a consolidator, ending in a Tally.",
		ports: {
			change: Lane,
			spec: Markdown(),
			session: Optional(Session),
			earlier: Optional(List(Upheld)),
			earlierRound: Optional(Int()),
			owed: Optional(List(Owed)),
			excused: Optional(List(Excused)),
			names: Optional(List(Text())),
			brief: Optional(Brief),
			sightings: Optional(Sightings),
		},
		params: {
			lenses: Json<Record<string, string>>(
				{
					type: "object",
					additionalProperties: { type: "string" },
				},
				{
					default: ROLES,
					description:
						"The lenses to rule through, by name: a map of lens name to task text, as panel_review's but named by task text, not by lens name",
				},
			),
			checklists: Json<Record<string, string>>(
				{
					type: "object",
					additionalProperties: { type: "string" },
				},
				{
					default: LENS_CHECKLISTS,
					description:
						"The checklist each lens rules on, by lens name: its task is its role, then this, then the closing instructions; a name that is no lens is ignored",
				},
			),
			skeptics: Bool({
				default: true,
				description:
					"A skeptic rules on each lens's findings; false leaves the consolidator to rule on all of them unverified",
			}),
			consolidate: Bool({
				default: true,
				description:
					"A consolidator rules on the held findings; false needs a session",
			}),
			grounds: Text({
				default: "",
				description:
					"The rules a finding must cite, held by the skeptics and the consolidator",
			}),
			checks: List(Text(), {
				default: [],
				description: "The target checks the lenses may run, by name",
			}),
			gated,
		},
	},
	(
		{ lenses, checklists, skeptics, consolidate, grounds, checks, gated },
		{
			change,
			spec,
			session,
			earlier,
			earlierRound,
			owed,
			excused,
			names,
			brief,
			sightings,
		},
	) => {
		const ground = grounds || undefined;
		// The checklist of each lens that has one; a `checklists` name that is no lens is left out.
		const ruled = Object.fromEntries(
			Object.keys(lenses).flatMap((name) =>
				Object.hasOwn(checklists, name)
					? [[name, checklists[name] as string]]
					: [],
			),
		);
		const tasks = Object.fromEntries(
			Object.entries(lenses).map(([name, role]) => [
				name,
				lensLead(
					ruled[name] === undefined ? role : lensTask(role, ruled[name]),
					{
						earlier: earlier !== undefined,
						gated,
					},
				),
			]),
		);
		// A skeptic and the consolidator read the checklists the lenses ruled on, when any lens has one.
		const anyRuled = Object.keys(ruled).length > 0;
		const consolidated = anyRuled
			? literal(
					Object.entries(ruled)
						.map(
							([name, text]) =>
								`### ${name}\n\n${text.replaceAll(/^### /gm, "#### ")}`,
						)
						.join("\n\n"),
					Text(),
				)
			: undefined;
		const checklistOf = Object.fromEntries(
			Object.keys(lenses).map((name) => [name, ruled[name] ?? NO_CHECKLIST]),
		);
		const items = names ?? Object.keys(lenses);
		const settles = consolidate
			? {
					consolidator: TASKS.consolidator(
						skeptics,
						ground,
						earlier !== undefined,
					),
					session,
					checklist: consolidated,
				}
			: session && { session };
		if (!settles)
			throw new BuildError({
				code: "CFG.param",
				message: "classics.panel needs a session or consolidate",
				hint: "Feed the session port, or leave the consolidate param true",
			});
		const reads = reviewReads({
			change,
			spec,
			earlier: earlierOf("panel", { earlier, earlierRound, owed, excused }),
			brief,
			sightings,
		});
		const { attached, relay, common } = reads;
		const lensesOf = iter.parMap(
			items,
			(name) => {
				const found = lens({
					label: "lens",
					task: lookup(tasks, name),
					lane: read(change),
					checks: gated ? [] : checks,
					relay,
					attachments: attached,
				});
				if (!skeptics) return found;
				return challenged(found, {
					lens: name,
					earlierRound,
					change,
					attached,
					grounds: ground,
					relay: common,
					checklist: anyRuled
						? lookup(checklistOf, name, { label: "checklists" })
						: undefined,
				});
			},
			{
				onError: "continue",
				label: "lenses",
				...(names && { max: Object.keys(lenses).length }),
			},
		);
		return tally(
			reads,
			{
				lenses: {
					results: lensesOf.out.results,
					names: items,
					known: Object.keys(lenses),
				},
			},
			settles,
		);
	},
);

/** The params of an entry that reviews a lane version or target commits. */
export const SUBJECT = {
	change: Optional(Lane),
	revs: Optional(
		Text({
			description:
				"Git revisions of the target: A..B, C^!, or B from target.base",
		}),
	),
};

/**
 * The lane version `change` names, or the target commits `revs` names, or undefined when neither is given.
 * @throws BuildError `CFG.param` naming composition `id` when both are given.
 */
export function subjectOf(
	id: string,
	change: string | undefined,
	revs: string | undefined,
): Ref<string> | string | undefined {
	if (change !== undefined && revs !== undefined)
		throw new BuildError({
			code: "CFG.param",
			message: `classics.${id} takes --change or --revs, not both`,
			hint: "Drop one of --change and --revs",
		});
	if (change !== undefined) return change;
	if (revs !== undefined) return commits(revs).out.lane;
	return undefined;
}

/**
 * The lane version under review: `change`, or the target commits `revs` names.
 * @throws BuildError `CFG.param` naming composition `id` unless exactly one is given.
 */
export function reviewed(
	id: string,
	change: string | undefined,
	revs: string | undefined,
): Ref<string> | string {
	const subject = subjectOf(id, change, revs);
	if (subject !== undefined) return subject;
	throw new BuildError({
		code: "CFG.param",
		message: `classics.${id} needs --change or --revs`,
		hint: "Pass --revs main..feature, or --change <concert id>.<node instance id>",
	});
}

export const panelReview = composition(
	"panel_review",
	{
		pack: PACK,
		doc: "Review a lane version or target commits: a lens per lens name, a skeptic over each lens that found anything, then a consolidator and a tally that rejects while a finding is upheld.",
		params: {
			request: Text({ description: "What the change must do" }),
			...SUBJECT,
			lenses: Json<LensName[]>(
				{ type: "array", items: Enum(LENS_NAMES).schema, uniqueItems: true },
				{
					default: [...LENS_NAMES],
					description: "The lenses to rule through, each once",
				},
			),
			tests: testsParam,
		},
		examples: [
			{
				request: EXAMPLE_REQUEST,
				change: "c.repair_until_green/loop[1]/recheck",
			},
		],
	},
	({ request, change: given, revs, lenses: named, tests }) => {
		const change = reviewed("panel_review", given, revs);
		const lenses = tests ? named : named.filter((name) => name !== "tests");
		return use(
			panel,
			{ change, spec: requestOf(request) },
			{
				params: {
					lenses: only(ROLES, lenses),
					checklists: only(LENS_CHECKLISTS, lenses),
				},
			},
		);
	},
);
