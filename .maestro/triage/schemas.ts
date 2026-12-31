import {
	Bool,
	Enum,
	Int,
	Json,
	List,
	Struct,
	Text,
	type Type,
	type Types,
	type ValueOf,
} from "@maestro/sdk";
import { AREAS, NARROW, RISKS } from "./risk";

// `plan` hands the issue on to the scouts and the planner; any other settles it early, but for `direct` in `plansOf`.
const RULED = ["direct", "plan", "duplicate", "needs-info"] as const;
export type Ruled = (typeof RULED)[number];
export const PROPOSED = ["ready-for-agent", "split"] as const;
export const VERDICTS = [
	"ready-for-agent",
	"needs-approval",
	"needs-info",
	"split",
	"duplicate",
] as const;
export type Verdict = (typeof VERDICTS)[number];

export const MAX_BRIEF_REQUIREMENTS = 3;
export const GROUP_SIZE = 3;

type Rule = Record<string, unknown>;

const forVerdict = (verdict: Verdict | Ruled, rule: Rule): Rule => ({
	anyOf: [{ properties: { verdict: { not: { const: verdict } } } }, rule],
});

const needs = (verdict: Verdict | Ruled, field: string) =>
	forVerdict(verdict, { required: [field] });

const omits = (verdict: Verdict | Ruled, field: string) =>
	forVerdict(verdict, { not: { required: [field] } });

const onlyOn = <V extends Verdict | Ruled>(
	all: readonly V[],
	only: V,
	field: string,
) => all.filter((v) => v !== only).map((v) => omits(v, field));

const ASKS = forVerdict("needs-info", {
	properties: { questions: { minItems: 1 } },
});

const NARROWS = forVerdict("direct", {
	properties: {
		files: { minItems: 1, maxItems: NARROW },
		requirements: { minItems: 1, maxItems: MAX_BRIEF_REQUIREMENTS },
	},
});

type Shaped<R extends Types, O extends Types> = {
	[K in keyof R]: ValueOf<R[K]>;
} & { [K in keyof O]?: ValueOf<O[K]> };

function shape<R extends Types, O extends Types>(
	required: R,
	optional: O,
	rules: Rule[] = [],
	description?: string,
): Type<Shaped<R, O>> {
	const properties = Object.fromEntries(
		Object.entries({ ...required, ...optional }).map(([k, t]) => [k, t.schema]),
	);
	return Json<Shaped<R, O>>({
		type: "object",
		properties,
		required: Object.keys(required),
		additionalProperties: false,
		...(description && { description }),
		// JSON Schema refuses an empty allOf.
		...(rules.length > 0 && { allOf: rules }),
	});
}

// `lead` only titles it; each of `points` holds one fact.
const Point = Struct({ lead: Text(), points: List(Text()) });
/** The figure kinds of `.maestro/prompts/_figures.md`: Mermaid templates, then `diff` sketches for a change no template fits. */
export const FIGURES = [
	"seams",
	"sequence",
	"state",
	"interface",
	"contract",
	"composition",
	"call-tree",
	"file-tree",
	"pseudocode",
] as const;
const MAX_FIGURES = 2;
// `caption` says what the styling means; `notes` what each superscript in `source` points at, in order.
const Figure = Struct({
	kind: Enum(FIGURES),
	caption: Text(),
	source: Text(),
	notes: List(Text()),
});
const Figures = Json<ValueOf<typeof Figure>[]>({
	type: "array",
	items: Figure.schema,
	maxItems: MAX_FIGURES,
});
export const MAX_PROOF = 3;
const Proof = Json<string[]>({
	type: "array",
	items: Text().schema,
	maxItems: MAX_PROOF,
});
const MAX_BY_HAND = 2;
const OwnerCheck = Struct({ run: Text(), shows: Text() });
const ByHand = Json<ValueOf<typeof OwnerCheck>[]>({
	type: "array",
	items: OwnerCheck.schema,
	maxItems: MAX_BY_HAND,
});
// The target's exports view: what the change means each package to add and remove (scripts/shape.ts).
const ExportTarget = Struct({
	package: Text(),
	added: List(Text()),
	removed: List(Text()),
});
const Exports = Json<ValueOf<typeof ExportTarget>[]>({
	type: "array",
	items: ExportTarget.schema,
	description:
		"The names each touched package's src/index.ts adds and removes, by its directory such as packs/classics; [] for none. A type is named plainly; a name behind `export *` is not seen. Leave it out when the change draws no Shape.",
});
const SPEC_FIELDS = {
	what: Text(),
	decisions: List(Point),
	excluded: List(Point),
	subject: Text(),
};
const SpecPart = shape(
	{ ...SPEC_FIELDS, requirements: List(Text()), consequences: Text() },
	{ figures: Figures, proof: Proof, byHand: ByHand, exports: Exports },
);
// A direct ruling's is marked `brief` and has no figures or consequences.
const Spec = shape(
	{ touches: List(Text()), ...SPEC_FIELDS },
	{
		requirements: List(Text()),
		figures: Figures,
		consequences: Text(),
		proof: Proof,
		byHand: ByHand,
		brief: Bool(),
		exports: Exports,
	},
);
export type Spec = ValueOf<typeof Spec>;
export type OwnerCheck = ValueOf<typeof OwnerCheck>;
const Child = Struct({
	title: Text(),
	what: Text(),
	subject: Text(),
	requirements: List(Text()),
	touches: List(Text()),
	dependsOn: List(Json<number>({ type: "integer", minimum: 0 })),
});
export type Child = ValueOf<typeof Child>;
const Children = Json<Child[]>({
	type: "array",
	items: Child.schema,
	minItems: 1,
});

const OPTION = {
	label: Text({ description: "The option's label, such as A." }),
	text: Text({ description: "The option, a line or two." }),
};
const EFFECT = {
	effect: Text({
		description:
			"One short sentence: what picking it builds, drops, delays or changes for a user.",
	}),
};
const OPTION_DOC = "One option: a label, its text and what picking it causes.";

const questionWith = <O>(option: Type<O>) =>
	shape(
		{
			ask: Text({ description: "The question, one line." }),
			options: List(option, {
				description:
					"Short options for the owner to pick from. An open answer gives an empty list.",
			}),
			context: List(
				Struct(
					{
						topic: Text({
							description:
								"A one- or two-word topic, such as Claiming, D-24 or Cost.",
						}),
						text: Text({
							description: "One point of evidence, with its file:line.",
						}),
					},
					{ description: "One point of evidence under a topic." },
				),
				{
					description:
						"The evidence, one point per item, so the options stay short.",
				},
			),
		},
		{
			lead: Text({
				description:
					"A sentence of background. Leave it out when the ask says it all.",
			}),
			recommend: Struct(
				{
					label: Text({
						description: "The label of one of the options.",
					}),
					why: Text({
						description: "The reason, read on from 'Recommended: <label>,'.",
					}),
				},
				{
					description:
						"The option you recommend. Give it only with a reason; leave it out otherwise.",
				},
			),
		},
		[],
		"A question for the owner, who reads it as a comment: keep the options short and put the evidence in context.",
	);

/** A question as an agent replies with it. */
export const AskedQuestion = questionWith(
	Struct({ ...OPTION, ...EFFECT }, { description: OPTION_DOC }),
);

/** A question as a triage stores it, where an option recorded by an older triage has no effect. */
export const Question = questionWith(shape(OPTION, EFFECT, [], OPTION_DOC));
export type Question = ValueOf<typeof Question>;

/** A revision adds the `questions` its spec check left for the owner. `kept` says the spec the owner approved still holds as written. */
export const Proposal = shape(
	{
		verdict: Enum(PROPOSED),
		touches: List(Text()),
		contract: Text(),
	},
	{
		spec: SpecPart,
		children: Children,
		related: List(Int()),
		questions: List(AskedQuestion),
		kept: Bool(),
	},
	[
		needs("ready-for-agent", "spec"),
		needs("split", "children"),
		omits("ready-for-agent", "children"),
		omits("split", "spec"),
		omits("split", "kept"),
	],
);
export type Proposal = ValueOf<typeof Proposal>;

export const Group = Struct({
	id: Text(),
	area: Text(),
	kind: Enum(["read", "diagnose"]),
	questions: Json<string[]>({
		type: "array",
		items: Text().schema,
		minItems: 1,
		maxItems: GROUP_SIZE,
	}),
});
export type Group = ValueOf<typeof Group>;

export const Checked = shape({ findings: List(Text()) }, {});
export type Checked = ValueOf<typeof Checked>;

export const Ruling = (maxGroups: number) =>
	shape(
		{
			verdict: Enum(RULED),
			files: List(Text()),
			groups: Json<Group[]>({
				type: "array",
				items: Group.schema,
				maxItems: maxGroups,
			}),
			questions: List(AskedQuestion),
		},
		{
			what: Text(),
			requirements: List(Text()),
			proof: Proof,
			subject: Text(),
			duplicateOf: Int(),
			related: List(Int()),
			ahead: Text(),
		},
		[
			needs("duplicate", "duplicateOf"),
			needs("direct", "what"),
			...onlyOn(RULED, "needs-info", "ahead"),
			needs("direct", "requirements"),
			needs("direct", "subject"),
			...onlyOn(RULED, "duplicate", "duplicateOf"),
			...["what", "requirements", "proof", "subject"].flatMap((f) =>
				onlyOn(RULED, "direct", f),
			),
			NARROWS,
			ASKS,
		],
	);
export type Ruling = ValueOf<ReturnType<typeof Ruling>>;

export const Triage = shape(
	{
		verdict: Enum(VERDICTS),
		risk: Enum(RISKS),
		reasons: List(Text()),
		questions: List(Question),
	},
	{
		area: Enum(AREAS),
		spec: Spec,
		children: Children,
		duplicateOf: Int(),
		related: List(Int()),
		contract: Text(),
		ahead: Text(),
		kept: Bool(),
	},
	[
		needs("ready-for-agent", "spec"),
		needs("needs-approval", "spec"),
		...onlyOn(VERDICTS, "needs-info", "ahead"),
		needs("split", "children"),
		needs("duplicate", "duplicateOf"),
		...onlyOn(VERDICTS, "duplicate", "duplicateOf"),
		...VERDICTS.filter((v) => v !== "split" && v !== "needs-info").map((v) =>
			omits(v, "children"),
		),
		ASKS,
	],
);
export type Triage = ValueOf<typeof Triage>;
