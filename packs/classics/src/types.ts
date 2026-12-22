import { Lane, Session } from "@maestro/host-repo-sdk";
import {
	Bool,
	Enum,
	Int,
	Json,
	List,
	Struct,
	Text,
	type Type,
	type ValueOf,
} from "@maestro/sdk";

/** The pack id its compositions declare, which their config keys sit under. */
export const PACK = "classics";

export const atLeastOne = (value: number, description: string) =>
	Json<number>(
		{ type: "integer", minimum: 1 },
		{ default: value, description: `${description}, at least 1` },
	);

export const testsParam = Bool({
	default: true,
	description:
		"Whether the target has a test suite; false seats a builder with no test-driven text, and no tester even under testFirst, and a review rules on no tests",
});

const FINDING = {
	id: Text(),
	where: Text({ description: "file:line of the defect" }),
	issue: Text({ description: "the failure the defect causes" }),
	cites: Text({
		description:
			"the guideline it breaks, as its source prints it, or source and heading for an unnamed rule; a checklist item, an attached doc or a repo standard",
	}),
};

/** Numbered `F1` on per lens and round; every finding rejects the lens. */
export const Finding = Struct(FINDING);

export const Findings = List(Finding);

const Unpinned = List(Struct({ requirement: Text(), why: Text() }));
export const TestMap = Struct({
	pinned: List(
		Struct({
			requirement: Text(),
			file: Text(),
			test: Text(),
			misses: Text({
				description: "what the test leaves uncovered",
			}),
		}),
	),
	deferred: Unpinned,
	untestable: Unpinned,
});

/** Something a seat saw outside its task's scope, as its report gives it. */
export const Sighting = Struct({
	path: Text(),
	text: Text(),
	cites: Text(),
});

export const Sightings = List(Sighting);

/** A sighting under a concert id no other finding of the concert holds. */
export const Passed = Struct({
	id: Text(),
	path: Text(),
	text: Text(),
	cites: Text(),
});

export const Brief = Struct({ summary: Text(), gaps: List(Text()) });

export const Overrule = Struct({
	test: Text({ description: "the test, as <file>: <name>" }),
	why: Text({ description: "the spec line or interface it contradicts" }),
});

export const Overrules = List(Overrule);

export const FixAnswer = Struct({
	finding: Text({ description: "the finding's id under ## upheld" }),
	answer: Enum(["fixed", "declined", "out-of-reach"]),
	why: Text({
		description:
			"for declined, the reason, such as a spec line the finding contradicts; for out-of-reach, what is needed, such as the owner's ruling or a tool the run lacks; for fixed, what changed",
	}),
});

export const FixAnswers = List(FixAnswer);

/** A finding the fix seat could not act on, or declined with no consolidator to rule on it, and what it needs, held for the owner. */
export const Owed = Struct({ finding: Text(), needs: Text() });

export const Excused = Struct({ finding: Text(), why: Text() });

export const Rulings = List(
	Struct({
		id: Text({ description: "the finding's id as ## findings shows it" }),
		holds: Bool(),
		why: Text(),
	}),
);

const Persisting = Struct({
	id: Text(),
	class: Enum(["persists"]),
	raises: Text({
		description:
			"the concert id of the earlier round's finding it raises again",
	}),
});
const Fresh = Struct({
	id: Text(),
	class: Enum(["new on fix", "new on original"]),
});

export const Verdict = Struct({
	criteria: List(
		Struct({
			id: Text(),
			state: Enum(["met", "not met", "not checked"]),
			evidence: Text({
				description:
					"what shows the ruling; for not checked, why the criterion could not be judged",
			}),
			shownBy: List(Text(), {
				description:
					"the ids of the upheld findings that already show this failure; [] unless the criterion is not met and an upheld finding shows it",
			}),
		}),
	),
	upholds: List(
		Json<ValueOf<typeof Persisting> | ValueOf<typeof Fresh>>(
			{ oneOf: [Persisting.schema, Fresh.schema] },
			{ description: "each finding upheld, by id, with its class" },
		),
	),
	duplicates: List(Struct({ finding: Text(), of: Text() }), {
		description:
			"each finding that names the same defect at the same place as an upheld one, as its id and the id of the upheld finding it duplicates; [] when none",
	}),
	declines: List(Struct({ finding: Text(), accepted: Bool(), why: Text() }), {
		description:
			"one entry per finding the fix seat declined, by id, whether its reason holds and why; [] when none",
	}),
});

/** The criteria a verdict could not judge; they never reject the review. */
export const Unchecked = List(Struct({ id: Text(), evidence: Text() }));

const HELD = { ...FINDING, lens: Text(), why: Text() };
const heldSchema = (
	extra: Record<string, Type<unknown>>,
	required: string[],
) => ({
	type: "object",
	properties: Object.fromEntries(
		Object.entries({ ...HELD, ...extra }).map(([name, type]) => [
			name,
			type.schema,
		]),
	),
	required: [...Object.keys(FINDING), "lens", ...required],
	additionalProperties: false,
});

/**
 * A finding a review held, under its concert id. `why` is absent when no skeptic ruled, `class` when no verdict
 * classed it, and `raises` goes with `persists` alone.
 */
export const Upheld = Json<
	ValueOf<typeof Finding> & { lens: string; why?: string } & (
			| { class?: undefined }
			| { class: "new on fix" | "new on original" | "declined" }
			| { class: "persists"; raises: string }
		)
>({
	oneOf: [
		heldSchema({}, []),
		heldSchema({ class: Enum(["new on fix", "new on original", "declined"]) }, [
			"class",
		]),
		heldSchema({ class: Enum(["persists"]), raises: Text() }, [
			"class",
			"raises",
		]),
	],
});

/**
 * The ports a review settles to. `owner` holds the findings a fix seat answered out-of-reach, or declined with no
 * consolidator to rule; `fixable` is whether a fix round can still act: no lens delivered, or a finding is upheld.
 */
export const Tally = {
	lane: Lane,
	session: Session,
	upheld: List(Upheld),
	delivered: Int(),
	round: Int(),
	owner: List(Owed),
	excused: List(Excused),
	fixable: Bool(),
};

const Entry = { question: Text(), answer: Text() };
const Grounded = Struct({ ...Entry, state: Enum(["grounded"]) });
const Unsure = Struct({
	...Entry,
	state: Enum(["unsure"]),
	missing: Json<string>({ type: "string", minLength: 1 }),
});

export const Answers = List(
	Json<ValueOf<typeof Grounded> | ValueOf<typeof Unsure>>({
		oneOf: [Grounded.schema, Unsure.schema],
	}),
);

export const TIERS = ["tiny", "small", "medium", "large", "xlarge"] as const;
export type Tier = (typeof TIERS)[number];

export type Half = "behaviour" | "standards";

/** In `tiny`, `lens` rules on both halves, whatever its `half`. */
export const SEAT_TIERS = {
	lens: { name: "lens", tiers: ["tiny", "small"], half: "behaviour" },
	lensStandards: {
		name: "lens-standards",
		tiers: ["small"],
		half: "standards",
	},
	deepLens: { name: "deep-lens", tiers: ["medium"], half: "behaviour" },
	deepLensStandards: {
		name: "deep-lens-standards",
		tiers: ["medium"],
		half: "standards",
	},
	topLens: { name: "top-lens", tiers: ["large", "xlarge"], half: "behaviour" },
	topLensStandards: {
		name: "top-lens-standards",
		tiers: ["large", "xlarge"],
		half: "standards",
	},
	crossLens: { name: "cross-lens", tiers: ["xlarge"], half: "behaviour" },
} as const satisfies Record<
	string,
	{ name: string; tiers: readonly Tier[]; half: Half }
>;

export type SeatKey = keyof typeof SEAT_TIERS;
export const SEATS = Object.keys(SEAT_TIERS) as SeatKey[];
