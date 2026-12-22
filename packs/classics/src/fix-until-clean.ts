import { Lane, Session, type Sighting } from "@maestro/host-repo-sdk";
import {
	BuildError,
	type Composition,
	code,
	composition,
	loop,
	Markdown,
	Optional,
	type PortValues,
	type Ref,
	Text,
	type Types,
	use,
} from "@maestro/sdk";
import { briefOf } from "./code";
import { type Earlier, fix } from "./moves";
import { repairUntilGreen } from "./repair";
import { tieredReview } from "./tiered-review";
import { atLeastOne, Brief, PACK, Sightings, testsParam } from "./types";

export const maxFixes = atLeastOne(
	2,
	"The most fix rounds after a review upholds findings",
);

type GatePorts = typeof repairUntilGreen.ports;

type SecondGate<P extends Types> = Composition<
	P,
	GatePorts,
	{ readonly out: { lane: Ref<string>; sightings: Ref<Sighting[]> } }
>;

function passSecond<P extends Types>(
	second: SecondGate<P>,
	ports: PortValues<GatePorts>,
) {
	// No type check runs on a bundled composition, so its build may return anything.
	const out = use(second, ports, { label: "second_gate" })?.out;
	const missing = (["lane", "sightings"] as const).filter(
		(name) => out?.[name] === undefined,
	);
	if (missing.length)
		throw new BuildError({
			code: "TYPE.ports",
			message: `the second gate '${second.name}' of classics.fix_until_clean gives no ${missing.join(" and no ")}`,
			hint: `Return a node from '${second.name}' whose outputs hold lane and sightings`,
		});
	return out;
}

/**
 * `second` must give a lane on which the target's checks and its own test both last ran green, or reject: the loop does
 * not check that.
 */
export const fixUntilCleanWith = <P extends Types>(second?: SecondGate<P>) =>
	composition(
		"fix_until_clean",
		{
			pack: PACK,
			doc: "Repair a lane until the target's checks pass, then review it by tiered review; while the review upholds findings, fix them in the builder's session and gate and review again, up to maxFixes times, and stop once only findings held for the owner remain: those the fix seat answered out-of-reach, and its declines no consolidator rules on. Each review's consolidator rules on the sightings of the seats since the review before it. Ends in the last review's Tally.",
			ports: {
				lane: Lane,
				session: Session,
				spec: Markdown(),
				brief: Brief,
				sightings: Optional(Sightings),
			},
			params: {
				maxFixes,
				tests: testsParam,
				checks: repairUntilGreen.params.checks,
				grounds: Optional(
					Text({
						description:
							"Forwarded to tiered_review when set: the rules a finding must cite",
					}),
				),
			},
		},
		(
			{ maxFixes, tests, checks, grounds },
			{ lane, session, spec, brief, sightings },
		) => {
			const gateAndReview = (
				from: typeof lane,
				carried: typeof session,
				given: typeof brief,
				seen: typeof sightings,
				before?: { earlier: Earlier; reviewed: typeof lane },
			) => {
				const gate = use(
					repairUntilGreen,
					{ lane: from, session: carried, spec, sightings: seen },
					{
						params: { checks, tests },
						label: "gate",
					},
				).out;
				const passed = second
					? passSecond(second, {
							lane: gate.lane,
							session: carried,
							spec,
							sightings: gate.sightings,
						})
					: gate;
				return use(
					tieredReview,
					{
						change: passed.lane,
						spec,
						session: carried,
						brief: given,
						sightings: passed.sightings,
						// The second gate may have changed the tree this output describes.
						output: second ? undefined : gate.output,
						...(before && {
							earlier: before.earlier.upheld,
							earlierRound: before.earlier.round,
							answers: before.earlier.answers,
							owed: before.earlier.owed,
							excused: before.earlier.excused,
							since: before.reviewed,
						}),
					},
					{
						params: {
							gated: true,
							checks: [],
							tests,
							...(second && { ran: second.doc ?? second.name }),
							...(grounds !== undefined && { grounds }),
						},
					},
				);
			};
			return loop.while((s) => s.out.fixable, {
				init: gateAndReview(lane, session, brief, sightings),
				step: (s) => {
					const fixed = fix(s.out, spec, { checks, tests });
					const next = code(briefOf, {
						in: { report: fixed.out.report },
						out: { brief: Brief, sightings: Sightings },
						label: "brief",
					}).out;
					// The review just settled already ruled on its own sightings, so only the fix's and the gates' go on.
					return gateAndReview(
						fixed.out.lane,
						fixed.out.session,
						next.brief,
						next.sightings,
						{
							earlier: {
								upheld: s.out.upheld,
								round: s.out.round,
								answers: fixed.out.answers,
								owed: s.out.owner,
								excused: s.out.excused,
							},
							reviewed: s.out.lane,
						},
					);
				},
				max: maxFixes,
				label: "fixes",
				tolerate: "rejected",
			});
		},
	);

export const fixUntilClean = fixUntilCleanWith();
