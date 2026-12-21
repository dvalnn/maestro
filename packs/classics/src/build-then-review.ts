import { changeset } from "@maestro/host-repo-sdk";
import { code, composition, Dir, List, Text, use } from "@maestro/sdk";
import { resultOf } from "./code";
import { fixUntilClean, maxFixes } from "./fix-until-clean";
import { requestOf } from "./moves";
import { EXAMPLE_REQUEST } from "./repair";
import { buildChange } from "./test-first";
import { PACK, testsParam, Upheld } from "./types";

export const buildThenReview = composition(
	"build_then_review",
	{
		pack: PACK,
		doc: "Build the request in a fresh lane, with tests pinned first under classics.build.testFirst, then repair and review it by tiered review, fixing what the review upholds, and leave the change as a patch series. Rejects, with the series, while findings remain upheld or when the last review delivered nothing.",
		params: {
			request: Text({ description: "What to build" }),
			maxFixes,
			tests: testsParam,
		},
		examples: [{ request: EXAMPLE_REQUEST }],
	},
	({ request, maxFixes, tests }) => {
		const built = use(
			buildChange,
			{
				spec: requestOf(request),
			},
			{ params: { request, tests } },
		);
		const reviewed = use(fixUntilClean, built, { params: { maxFixes, tests } });
		return code(resultOf, {
			in: {
				changeset: changeset(reviewed.out.lane, {
					label: "result",
					tolerate: "rejected",
				}).out.changeset,
				upheld: reviewed.out.upheld,
				owner: reviewed.out.owner,
				delivered: reviewed.out.delivered,
			},
			out: { changeset: Dir(), upheld: List(Upheld) },
			label: "outcome",
			tolerate: "rejected",
		});
	},
);
