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
import { matchesAny, type Section, tieredOf } from "./code";
import { earlierOf, requestOf, reviewReads, tally } from "./moves";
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

/** The checklist sections, by the half of the review that rules on them, each with the paths that pull it in, none for always. */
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

/** `SECTIONS` without the tests section. */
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

/**
 * The class of a changed `path` as the selector reads it by default: none when an ignore glob matches, else a test
 * when a test glob matches, else source when a source glob matches, else none.
 */
export function classOf(path: string): "test" | "source" | undefined {
	if (matchesAny(IGNORE, path)) return undefined;
	if (matchesAny(TESTS, path)) return "test";
	return matchesAny(SOURCE, path) ? "source" : undefined;
}

/** The selector's output of each seat: its own name when it sits, else nothing. */
const SEAT_LISTS = Object.fromEntries(
	SEATS.map((seat) => [seat, List(Text())]),
) as Record<SeatKey, Type<string[]>>;

/**
 * A review whose lenses and checklist follow the change: one `changeset` node feeds the selector, which counts the
 * changed lines, picks the seats of that tier and assembles each half of the checklist from the paths touched.
 * - Each tier seats a behaviour lens and, on the same profile, a standards lens, each ruling on its half of
 *   `SECTIONS`. A standards lens sits only when its half picked a section.
 * - Above tiny, a consolidator rules on what they held and on the sightings given and the lenses', on files the whole
 *   change touched, and the tally rejects while a finding is upheld, or when no behaviour lens
 *   delivered a review: a standards lens's findings count, its delivering does not.
 * - A tiny change seats `lens` alone, on both halves, and no consolidator: every held finding stands, and no sighting, with a
 *   `review` of the held findings and a `verdict` of no criteria.
 * - The session carried is `session`, else the consolidator's, else, in a tiny change, the lens's.
 * - `tier` is the tier the change measured.
 * - With `tests` false, no lens's checklist holds the tests section, whatever paths the change touches.
 * - Given `since`, a lane version `change` extends, the patches the lenses read hold only what `change` added after it;
 *   the tier, the seats and the checklist still follow the whole change.
 * @throws BuildError `CFG.param` unless `tiny` < `small` < `medium` < `large`.
 */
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
			tiny: atLeastOne(20, "The most changed lines of a tiny change"),
			small: atLeastOne(200, "The most changed lines of a small change"),
			medium: Int({
				default: 800,
				description: "The most changed lines of a medium change",
			}),
			large: Int({
				default: 2000,
				description:
					"The most changed lines of a large change; a bigger one is xlarge",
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
		if (!(tiny < small && small < medium && medium < large))
			throw new BuildError({
				code: "CFG.param",
				message: `classics.tiered_review.tiny, small, medium and large must rise, got ${tiny}, ${small}, ${medium} and ${large}`,
				hint: "Set classics.tiered_review.tiny below small, small below medium and medium below large",
			});
		// A review with no gate has no output to show, so its seats are told of none.
		const shown = evidence.length ? output : undefined;
		const named = shown ? evidence : [];
		// What every lens reads: the change, its patches, spec and check output, and what it relays.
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
		const { attached, relay } = reads;
		// The selector reads the whole change's patches and returns the tier, the seats it fills and each half's checklist.
		const lead = lensLead(TIERED, {
			earlier: earlier !== undefined,
			since: since !== undefined,
			gated,
			evidence: named,
		});
		const selected = code(tieredOf, {
			in: {
				changeset: reads.wholePatches,
				ignore,
				tiny,
				small,
				medium,
				large,
				floor,
				sections: tests ? SECTIONS : UNTESTED,
				leads: { behaviour: lead, standards: task(lead, STANDARDS) },
				close: grounds ? task(CHECKLIST, grounds) : CHECKLIST,
			},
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
		});
		// A seat's lens rules on its half's checklist. The selector gives each seat a list of its own name
		// when it sits and an empty one when not, so mapping over that list runs the lens once or not at all.
		const seat = (key: SeatKey, call: typeof lens) => {
			const { name, half } = SEAT_TIERS[key];
			const lenses = iter.parMap(
				selected.out[key],
				() =>
					call({
						label: "lens",
						task: selected.out[half],
						lane: read(change),
						checks: gated ? [] : checks,
						relay,
						attachments: attached,
					}),
				{ max: 1, onError: "continue", label: name },
			);
			return {
				results: lenses.out.results,
				names: selected.out[key],
				// Only a behaviour lens delivering makes the review delivered.
				counts: half === "behaviour",
			};
		};
		// The tally holds what the lenses found, has the consolidator rule on it unless the tier is tiny, and settles the review.
		const first = seat("lens", lens);
		return tally(
			reads,
			{
				lens: first,
				lensStandards: seat("lensStandards", lensStandards),
				deepLens: seat("deepLens", deepLens),
				deepLensStandards: seat("deepLensStandards", deepLensStandards),
				topLens: seat("topLens", topLens),
				topLensStandards: seat("topLensStandards", topLensStandards),
				crossLens: seat("crossLens", crossLens),
			},
			{
				consolidator: TASKS.consolidator(
					false,
					grounds || undefined,
					earlier !== undefined,
					named,
				),
				session,
				checklist: selected.out.checklist,
				consolidators: selected.out.consolidators,
				lensed: first.results,
				tier: selected.out.tier,
			},
		);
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
