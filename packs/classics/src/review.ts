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
import {
	challenged,
	earlierOf,
	type Reads,
	requestOf,
	reviewReads,
	tally,
} from "./moves";
import { fill, task } from "./prompt";
import AGENT_DOC from "./prompts/_agent-doc.md" with { type: "text" };
import CORRECTNESS from "./prompts/_correctness.md" with { type: "text" };
import DESIGN from "./prompts/_design.md" with { type: "text" };
import DOCS from "./prompts/_docs.md" with { type: "text" };
import EVIDENCE from "./prompts/_evidence.md" with { type: "text" };
import RAN from "./prompts/_ran.md" with { type: "text" };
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

export const CHECKLISTS = {
	correctness: CORRECTNESS,
	spec: SPEC,
	tests: TESTS,
	design: DESIGN,
	smells: SMELLS,
	docs: DOCS,
	"agent-doc": AGENT_DOC,
};

const PANEL = {
	correctness: {
		role: LENS_CORRECTNESS,
		sections: ["correctness", "design", "smells"],
	},
	spec: { role: LENS_SPEC, sections: ["spec"] },
	tests: { role: LENS_TESTS, sections: ["tests"] },
} as const;

export const ROLES = {
	correctness: PANEL.correctness.role,
	spec: PANEL.spec.role,
	tests: PANEL.tests.role,
};

export const LENS_CHECKLISTS = Object.fromEntries(
	Object.entries(PANEL).map(([name, { sections }]) => [
		name,
		sections.map((s) => sectionOf(s, CHECKLISTS[s])).join("\n\n"),
	]),
) as Record<keyof typeof PANEL, string>;

const lensTask = (role: string, checklist: string) =>
	task(role, checklist, CHECKLIST);

export const only = (table: Record<string, string>, names: readonly string[]) =>
	Object.fromEntries(names.map((name) => [name, table[name] as string]));

const NO_CHECKLIST = "This lens rules on no checklist.";

const evidenceParts = (checks: readonly string[]) =>
	checks.length
		? [fill(EVIDENCE, { checks: checks.map((c) => `\`${c}\``).join(", ") })]
		: [];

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

export const gated = Bool({
	default: false,
	description:
		"Whether the target's checks already passed on the change: its lenses then run none and are told so",
});

export const lensLead = (
	own: string,
	{
		earlier,
		since,
		gated,
		ran,
		evidence = [],
	}: {
		earlier?: boolean;
		since?: boolean;
		gated?: boolean;
		ran?: string;
		evidence?: readonly string[];
	},
) =>
	task(
		...(earlier ? [AGAIN] : []),
		...(since ? [LENS_SINCE] : []),
		own,
		...(gated ? [GATED] : []),
		...(ran ? [fill(RAN, { ran })] : []),
		...evidenceParts(evidence),
	);

export const LENSES = TASKS.lens;

const LENS_NAMES = ["correctness", "spec", "tests"] as const;
type LensName = (typeof LENS_NAMES)[number];

type Named = Record<string, string>;

const ruledBy = (lenses: Named, checklists: Named): Named =>
	Object.fromEntries(
		Object.keys(lenses).flatMap((name) =>
			Object.hasOwn(checklists, name)
				? [[name, checklists[name] as string]]
				: [],
		),
	);

const tasksOf = (
	lenses: Named,
	ruled: Named,
	told: Parameters<typeof lensLead>[1],
): Named =>
	Object.fromEntries(
		Object.entries(lenses).map(([name, role]) => {
			const own =
				ruled[name] === undefined ? role : lensTask(role, ruled[name]);
			return [name, lensLead(own, told)];
		}),
	);

function checklistsUnderNames(ruled: Named) {
	const sections = Object.entries(ruled).map(([name, text]) =>
		sectionOf(name, text.replaceAll(/^### /gm, "#### ")),
	);
	return sections.length ? literal(sections.join("\n\n"), Text()) : undefined;
}

function settlesOf({
	consolidator,
	session,
	checklist,
}: {
	consolidator?: string;
	session?: Ref<string>;
	checklist?: Ref<string>;
}) {
	if (consolidator !== undefined) return { consolidator, session, checklist };
	if (session) return { session };
	throw new BuildError({
		code: "CFG.param",
		message: "classics.panel needs a session or consolidate",
		hint: "Feed the session port, or leave the consolidate param true",
	});
}

function memberOf(
	{ change, attached, relay, common, earlier }: Reads,
	{
		tasks,
		checks,
		skeptics,
		grounds,
		ruled,
	}: {
		tasks: Named;
		checks: string[];
		skeptics: boolean;
		grounds?: string;
		ruled: Named;
	},
) {
	const checklists = Object.fromEntries(
		Object.keys(tasks).map((name) => [name, ruled[name] ?? NO_CHECKLIST]),
	);
	const anyRuled = Object.keys(ruled).length > 0;
	return (name: Ref<string>) => {
		const found = lens({
			label: "lens",
			task: lookup(tasks, name, { label: "task" }),
			lane: read(change),
			checks,
			relay,
			attachments: attached,
		});
		if (!skeptics) return found;
		return challenged(found, {
			lens: name,
			earlierRound: earlier?.round,
			change,
			attached,
			grounds,
			relay: common,
			checklist: anyRuled
				? lookup(checklists, name, { label: "checklist" })
				: undefined,
		});
	};
}

/**
 * Rejects while a finding is upheld or `owed`, or when no lens delivered a review. Throws when it has neither a
 * `session` to carry nor a consolidator's.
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
		const again = earlier !== undefined;
		const ruled = ruledBy(lenses, checklists);
		const settles = settlesOf({
			consolidator: consolidate
				? TASKS.consolidator(skeptics, ground, again)
				: undefined,
			session,
			checklist: checklistsUnderNames(ruled),
		});
		const reads = reviewReads({
			change,
			spec,
			earlier: earlierOf("panel", { earlier, earlierRound, owed, excused }),
			brief,
			sightings,
		});
		const items = names ?? Object.keys(lenses);
		const member = memberOf(reads, {
			tasks: tasksOf(lenses, ruled, { earlier: again, gated }),
			checks: gated ? [] : checks,
			skeptics,
			grounds: ground,
			ruled,
		});
		const { results } = iter.parMap(items, member, {
			onError: "continue",
			label: "lenses",
			...(names && { max: Object.keys(lenses).length }),
		}).out;
		return tally(
			reads,
			{ lenses: { results, names: items, known: Object.keys(lenses) } },
			settles,
		);
	},
);

export const SUBJECT = {
	change: Optional(Lane),
	revs: Optional(
		Text({
			description:
				"Git revisions of the target: A..B, C^!, or B from target.base",
		}),
	),
};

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
