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

/** An integer param of at least 1, `value` by default. */
export const atLeastOne = (value: number, description: string) =>
	Json<number>(
		{ type: "integer", minimum: 1 },
		{ default: value, description: `${description}, at least 1` },
	);

/** The `tests` param: whether the target has a test suite, which picks the builder seat, drops the tester and leaves the tests checklist and lens out of a review. */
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

/** A defect a lens found, numbered `F1` on per lens and round; `cites` names the guideline it breaks, and every finding rejects the lens. */
export const Finding = Struct(FINDING);

/** What a lens found, none when its work is clean. */
export const Findings = List(Finding);

const Unpinned = List(Struct({ requirement: Text(), why: Text() }));
/** The tester's map: each requirement in one list, a pinned one with its test by file and name, and what the test misses. */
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

/** The sightings of the seats before a review, none when they reported none. */
export const Sightings = List(Sighting);

/** A sighting a review passes to its consolidator, under a concert id no other finding of the concert holds. */
export const Passed = Struct({
	id: Text(),
	path: Text(),
	text: Text(),
	cites: Text(),
});

/** What a builder reports to the review seats: its summary and the gaps it left. */
export const Brief = Struct({ summary: Text(), gaps: List(Text()) });

/** A tester's test a builder overrules, and why. */
export const Overrule = Struct({
	test: Text({ description: "the test, as <file>: <name>" }),
	why: Text({ description: "the spec line or interface it contradicts" }),
});

/** The tests a builder overruled, none when it kept them all. */
export const Overrules = List(Overrule);

/** A fix seat's answer to one upheld finding. */
export const FixAnswer = Struct({
	finding: Text({ description: "the finding's id under ## upheld" }),
	answer: Enum(["fixed", "declined", "out-of-reach"]),
	why: Text({
		description:
			"for declined, the reason, such as a spec line the finding contradicts; for out-of-reach, what is needed, such as the owner's ruling or a tool the run lacks; for fixed, what changed",
	}),
});

/** A fix seat's answers, one per finding upheld. */
export const FixAnswers = List(FixAnswer);

/** A finding the fix seat could not act on, or declined with no consolidator to rule on it, and what it needs, held for the owner. */
export const Owed = Struct({ finding: Text(), needs: Text() });

/** A finding whose decline a consolidator accepted, and its why. */
export const Excused = Struct({ finding: Text(), why: Text() });

/** A skeptic's ruling on each finding of its lens, by the finding's concert id. */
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

/** A consolidator's ruling: one entry per criterion in one `state`, the findings it upholds by id, each in one class, those it merges and its rulings on the fix seat's declines. */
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

/** The criteria a verdict rules not checked, by id with the evidence of why; none when it judged them all. */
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
 * A finding a review held, under its concert id, `<lens>/<id>` with `id` behind the round's `R<n>-` from round 2 on,
 * with its lens and the skeptic's `why`, absent when no skeptic ruled on it. `class` is absent when no verdict classed
 * it, and `raises`, the earlier finding a `persists` one raises again, goes with `persists` alone. `declined` is an
 * earlier finding a rejected decline upholds again.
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
 * The ports a review settles to: the lane and the builder's session it carries, the findings upheld, `delivered`, how
 * many lenses delivered a review, `round`, the review's round, 1 for the first, `owner`, every finding a fix seat answered out-of-reach, or declined with no consolidator to rule on it, in this round or an earlier
 * one, `excused`, every decline a consolidator accepted in this round or an earlier one, with its why, and
 * `fixable`, whether a fix round can still act: no lens delivered, or a finding is upheld.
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

/**
 * A scout's answers, one entry per question in order: `grounded`, or `unsure` with `missing` naming the evidence it
 * could not get.
 */
export const Answers = List(
	Json<ValueOf<typeof Grounded> | ValueOf<typeof Unsure>>({
		oneOf: [Grounded.schema, Unsure.schema],
	}),
);

/** The review tiers, smallest first. */
export const TIERS = ["tiny", "small", "medium", "large", "xlarge"] as const;
export type Tier = (typeof TIERS)[number];

/** The half of a tiered review's checklist a section belongs to, and so the lens that rules on it. */
export type Half = "behaviour" | "standards";

/**
 * Each seat a tiered review can rule through, by the key of its selector port: its seat name, the tiers it rules in and
 * the half of the checklist it rules on. A tier seats a behaviour lens and, on the same profile, its standards twin, except `tiny`, whose lens rules on both halves.
 */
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
