import { Lane, read, Session } from "@maestro/host-repo-sdk";
import {
	BuildError,
	code,
	composition,
	Dir,
	Enum,
	Int,
	iter,
	List,
	Markdown,
	Optional,
	Text,
	type Type,
	use,
} from "@maestro/sdk";
import { type Limits, matchesAny, type Section, tieredOf } from "./code";
import { earlierOf, type Reads, requestOf, reviewReads, tally } from "./moves";
import { task } from "./prompt";
import CHECKLIST from "./prompts/checklist.md" with { type: "text" };
import TIERED from "./prompts/tiered.md" with { type: "text" };
import STANDARDS from "./prompts/tiered-standards.md" with { type: "text" };
import { EXAMPLE_REQUEST } from "./repair";
import {
	CHECKLISTS,
	gated,
	lensLead,
	reviewed,
	SUBJECT,
	TASKS,
} from "./review";
import {
	crossLens,
	deepLens,
	deepLensStandards,
	lens,
	lensStandards,
	topLens,
	topLensStandards,
} from "./seats";
import {
	atLeastOne,
	Brief,
	Excused,
	FixAnswers,
	type Half,
	Owed,
	PACK,
	SEAT_TIERS,
	SEATS,
	type SeatKey,
	Sightings,
	TIERS,
	testsParam,
	Upheld,
} from "./types";

const SOURCE = ["**/*.{ts,tsx,js,jsx,mjs,cjs,py,go,rs,sh}"];
const TESTS = ["**/*.test.*", "**/*_test.*", "**/test/**", "**/tests/**"];

export const SECTIONS = {
	behaviour: {
		correctness: { text: CHECKLISTS.correctness },
		spec: { text: CHECKLISTS.spec },
		tests: {
			globs: TESTS,
			text: CHECKLISTS.tests,
		},
	},
	standards: {
		design: { globs: SOURCE, text: CHECKLISTS.design },
		smells: { globs: SOURCE, text: CHECKLISTS.smells },
		docs: { globs: ["**/*.md"], text: CHECKLISTS.docs },
		"agent-doc": {
			globs: ["**/AGENTS.md", "**/CLAUDE.md", "**/SKILL.md"],
			text: CHECKLISTS["agent-doc"],
		},
	},
} satisfies Record<Half, Record<string, Section>>;

const { tests: _tests, ...untestedBehaviour } = SECTIONS.behaviour;

const UNTESTED = {
	behaviour: untestedBehaviour,
	standards: SECTIONS.standards,
} satisfies Record<Half, Record<string, Section>>;

const IGNORE = [
	"**/*.lock",
	"**/*.lockb",
	"**/package-lock.json",
	"**/pnpm-lock.yaml",
	"**/dist/**",
	"**/*.generated.*",
	"**/*.min.*",
];

export function classOf(path: string): "test" | "source" | undefined {
	if (matchesAny(IGNORE, path)) return undefined;
	if (matchesAny(TESTS, path)) return "test";
	return matchesAny(SOURCE, path) ? "source" : undefined;
}

const SEAT_LISTS = Object.fromEntries(
	SEATS.map((seat) => [seat, List(Text())]),
) as Record<SeatKey, Type<string[]>>;

function requireRising({ tiny, small, medium, large }: Limits) {
	if (tiny < small && small < medium && medium < large) return;
	throw new BuildError({
		code: "CFG.param",
		message: `classics.tiered_review.tiny, small, medium and large must rise, got ${tiny}, ${small}, ${medium} and ${large}`,
		hint: "Set classics.tiered_review.tiny below small, small below medium and medium below large",
	});
}

const tierFor = (
	{ wholePatches }: Reads,
	rules: Omit<Parameters<typeof tieredOf>[0], "changeset">,
) =>
	code(tieredOf, {
		in: { changeset: wholePatches, ...rules },
		out: {
			lines: Int(),
			tier: Enum(TIERS),
			consolidators: List(Text()),
			sections: List(Text()),
			behaviour: Text(),
			standards: Text(),
			checklist: Text(),
			...SEAT_LISTS,
		},
		label: "tier",
	}).out;

const LENS_SEATS = {
	lens,
	lensStandards,
	deepLens,
	deepLensStandards,
	topLens,
	topLensStandards,
	crossLens,
} satisfies Record<SeatKey, typeof lens>;

// Each seat's lens runs once or not at all: the selector lists a seat's own name when it sits, and nothing when not.
function seated(
	{ change, relay, attached }: Reads,
	selected: ReturnType<typeof tierFor>,
	checks: string[],
) {
	const group = (key: SeatKey) => {
		const { name, half } = SEAT_TIERS[key];
		const lenses = iter.parMap(
			selected[key],
			() =>
				LENS_SEATS[key]({
					label: "lens",
					task: selected[half],
					lane: read(change),
					checks,
					relay,
					attachments: attached,
				}),
			{ max: 1, onError: "continue", label: name },
		);
		return {
			results: lenses.out.results,
			names: selected[key],
			// Only a behaviour lens delivering makes the review delivered.
			counts: half === "behaviour",
		};
	};
	return Object.fromEntries(SEATS.map((key) => [key, group(key)])) as Record<
		SeatKey,
		ReturnType<typeof group>
	>;
}

/** Rejects while a finding is upheld or held for the owner, or when no behaviour lens delivered a review: a standards lens's findings count, its delivering does not. Throws `CFG.param` unless `tiny` < `small` < `medium` < `large`. */
export const tieredReview = composition(
	"tiered_review",
	{
		pack: PACK,
		doc: "Review a lane version through the behaviour and standards lenses its size picks, each ruling on its half of a checklist assembled from the paths it touches, then, above tiny, a consolidator, and a Tally.",
		ports: {
			change: Lane,
			spec: Markdown(),
			session: Optional(Session),
			earlier: Optional(List(Upheld)),
			earlierRound: Optional(Int()),
			answers: Optional(FixAnswers),
			owed: Optional(List(Owed)),
			excused: Optional(List(Excused)),
			brief: Optional(Brief),
			sightings: Optional(Sightings),
			since: Optional(Lane),
			output: Optional(Dir()),
		},
		params: {
			tiny: atLeastOne(
				20,
				"The most changed lines of a tiny change, below small",
			),
			small: atLeastOne(
				200,
				"The most changed lines of a small change, above tiny and below medium",
			),
			medium: Int({
				default: 800,
				description:
					"The most changed lines of a medium change, above small and below large",
			}),
			large: Int({
				default: 2000,
				description:
					"The most changed lines of a large change, above medium; a bigger one is xlarge",
			}),
			ignore: List(Text(), {
				default: IGNORE,
				description: "Globs of paths whose changed lines do not count",
			}),
			floor: Optional(
				Enum(TIERS, {
					description:
						"The tier a review is at least, however small the change",
				}),
			),
			grounds: Text({
				default: "",
				description:
					"The rules a finding must cite, held by the lenses and the consolidator; a tiny change's lens reads them too",
			}),
			checks: List(Text(), {
				default: [],
				description: "The target checks the lenses may run, by name",
			}),
			gated,
			ran: Optional(
				Text({
					description:
						"What else passed on the change, besides the target's checks: its lenses are told so",
				}),
			),
			tests: testsParam,
			evidence: List(Text(), {
				default: [],
				description:
					"The target checks whose output the lenses and the consolidator read instead of running them, by name; any name attaches the whole check output, when the review is given one",
			}),
		},
	},
	(
		{
			tiny,
			small,
			medium,
			large,
			ignore,
			floor,
			grounds,
			checks,
			gated,
			ran,
			tests,
			evidence,
		},
		{
			change,
			spec,
			session,
			earlier,
			earlierRound,
			answers,
			owed,
			excused,
			brief,
			sightings,
			since,
			output,
		},
	) => {
		requireRising({ tiny, small, medium, large });
		// A review with no gate has no output to show, so its seats are told of none.
		const shown = evidence.length ? output : undefined;
		const named = shown ? evidence : [];
		const reads = reviewReads({
			change,
			spec,
			earlier: earlierOf("tiered_review", {
				earlier,
				earlierRound,
				answers,
				owed,
				excused,
			}),
			brief,
			sightings,
			since,
			evidence: shown,
		});
		const lead = lensLead(TIERED, {
			earlier: earlier !== undefined,
			since: since !== undefined,
			gated,
			ran,
			evidence: named,
		});
		const selected = tierFor(reads, {
			ignore,
			tiny,
			small,
			medium,
			large,
			floor,
			sections: tests ? SECTIONS : UNTESTED,
			leads: { behaviour: lead, standards: task(lead, STANDARDS) },
			close: grounds ? task(CHECKLIST, grounds) : CHECKLIST,
		});
		const groups = seated(reads, selected, gated ? [] : checks);
		return tally(reads, groups, {
			consolidator: TASKS.consolidator(
				false,
				grounds || undefined,
				earlier !== undefined,
				named,
			),
			session,
			checklist: selected.checklist,
			consolidators: selected.consolidators,
			lensed: groups.lens.results,
			tier: selected.tier,
		});
	},
);

export const reviewChange = composition(
	"review_change",
	{
		pack: PACK,
		doc: "Review a lane version or target commits through the behaviour and standards lenses the change's size picks, a checklist from the paths it touches, then, above tiny, a consolidator and a tally that rejects while a finding is upheld, or when no behaviour lens delivered a review.",
		params: {
			request: Text({ description: "What the change must do" }),
			...SUBJECT,
		},
		examples: [{ request: EXAMPLE_REQUEST, revs: "HEAD^!" }],
	},
	({ request, change: given, revs }) =>
		use(tieredReview, {
			change: reviewed("review_change", given, revs),
			spec: requestOf(request),
		}),
);
