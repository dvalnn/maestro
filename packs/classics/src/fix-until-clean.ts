import { Lane, Session } from "@maestro/host-repo-sdk";
import {
	code,
	composition,
	loop,
	Markdown,
	Optional,
	Text,
	use,
} from "@maestro/sdk";
import { briefOf } from "./code";
import { fix, type Reads } from "./moves";
import { repairUntilGreen } from "./repair";
import { tieredReview } from "./tiered-review";
import { atLeastOne, Brief, PACK } from "./types";

export const maxFixes = atLeastOne(
	2,
	"The most fix rounds after a review upholds findings",
);

export const fixUntilClean = composition(
	"fix_until_clean",
	{
		pack: PACK,
		doc: "Repair a lane until the target's checks pass, then review it by tiered review; while the review upholds findings, fix them in the builder's session and gate and review again, up to maxFixes times, and stop once only findings the fix seat answered out-of-reach remain. Ends in the last review's Tally.",
		ports: {
			lane: Lane,
			session: Session,
			spec: Markdown(),
			brief: Brief,
		},
		params: {
			maxFixes,
			checks: repairUntilGreen.params.checks,
			grounds: Optional(Text()),
		},
	},
	({ maxFixes, checks, grounds }, { lane, session, spec, brief }) => {
		/** Repair `from` until green, then review it in `carried`, given what the round `before` it settled. */
		const gateAndReview = (
			from: typeof lane,
			carried: typeof session,
			given: typeof brief,
			before?: Required<
				Pick<Reads, "earlier" | "answers" | "owed" | "excused">
			> & { reviewed: typeof lane },
		) => {
			const green = use(
				repairUntilGreen,
				{ lane: from, session: carried, spec },
				{
					params: { checks },
					label: "gate",
				},
			).out.lane;
			return use(
				tieredReview,
				{
					change: green,
					spec,
					session: carried,
					brief: given,
					...(before && {
						earlier: before.earlier.upheld,
						earlierRound: before.earlier.round,
						answers: before.answers,
						owed: before.owed,
						excused: before.excused,
						since: before.reviewed,
					}),
				},
				{ params: { gated: true, ...(grounds !== undefined && { grounds }) } },
			);
		};
		return loop.while((s) => s.out.fixable, {
			init: gateAndReview(lane, session, brief),
			step: (s) => {
				const fixed = fix(s.out, spec, { checks });
				const { brief: next } = code(briefOf, {
					in: { report: fixed.out.report },
					out: { brief: Brief },
					label: "brief",
				}).out;
				return gateAndReview(fixed.out.lane, fixed.out.session, next, {
					earlier: { upheld: s.out.upheld, round: s.out.round },
					answers: fixed.out.answers,
					owed: s.out.owner,
					excused: s.out.excused,
					reviewed: s.out.lane,
				});
			},
			max: maxFixes,
			label: "fixes",
			tolerate: "rejected",
		});
	},
);
