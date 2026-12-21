import {
	changeset,
	check,
	extend,
	Lane,
	type Report,
	Session,
	type Sighting,
} from "@maestro/host-repo-sdk";
import {
	allSettled,
	code,
	composition,
	Dir,
	File,
	List,
	loop,
	Markdown,
	not,
	Optional,
	type Ref,
	Text,
	use,
} from "@maestro/sdk";
import { gateOf } from "./code";
import { requestOf } from "./moves";
import REPAIR from "./prompts/repair.md" with { type: "text" };
import { builderOf } from "./seats";
import { buildChange } from "./test-first";
import { atLeastOne, PACK, Sightings, testsParam } from "./types";

/** Each call's task: its prompt file. */
const TASKS = { repair: REPAIR };

export const EXAMPLE_REQUEST =
	"Make greet.sh greet the name given as its first argument, and the world when none is given.";

export const maxRepairs = atLeastOne(
	2,
	"The most repairs before the checks count as red",
);

export const repairUntilGreen = composition(
	"repair_until_green",
	{
		pack: PACK,
		doc: "Check a lane, then repair and check again in the session that built it while the target's checks are red, up to maxRepairs times. Gives the last check's lane, logs and output, and the sightings fed in, then those of each repair.",
		ports: {
			lane: Lane,
			session: Session,
			spec: Markdown(),
			sightings: Optional(Sightings),
		},
		params: {
			maxRepairs,
			tests: testsParam,
			checks: List(Text(), {
				default: [],
				description:
					"The target checks the repair agent may run on its repair, by name in target.checks",
			}),
			fix: Text({
				default: "",
				description:
					"The check in target.checks that runs before each check and recheck, to fix what a script can; empty runs none; judged by the check that follows, which runs it again",
			}),
		},
	},
	(params, { lane, session, spec, sightings }) => {
		// A failed fix goes on to the check, which runs every target check, the fix included, so the failure is red there.
		const fixed = (from: Ref<string>, label: string) =>
			params.fix ? check(extend(from), params.fix, { label }).out.lane : from;
		/** A check of `from`, as a gate carrying the sightings `before` it and the `report`'s of the repair it checks. */
		const verify = (
			from: Ref<string>,
			labels: { check: string; fix: string; gate: string },
			carried: { before?: Ref<Sighting[]>; report?: Ref<Report> },
		) => {
			const checked = check(extend(fixed(from, labels.fix)), undefined, {
				label: labels.check,
				tolerate: params.fix ? "rejected" : undefined,
			});
			return code(gateOf, {
				in: {
					...checked.out,
					status: allSettled([checked.out.lane], {
						label: `${labels.check}_settled`,
					}),
					...carried,
				},
				out: { lane: Lane, logs: File(), output: Dir(), sightings: Sightings },
				label: labels.gate,
				tolerate: "rejected",
			});
		};
		return loop.while((s) => not(s.ok), {
			init: verify(
				lane,
				{ check: "check", fix: "fix", gate: "checked" },
				{ before: sightings },
			),
			step: (s) => {
				const repair = builderOf(params.tests)({
					label: "repair",
					task: TASKS.repair,
					lane: extend(s.out.lane),
					session,
					checks: params.checks,
					attachments: {
						logs: { artifact: s.out.logs, hint: "first, to see what failed" },
						spec: { artifact: spec, hint: "for what the change must do" },
					},
				});
				return verify(
					repair.out.lane,
					{ check: "recheck", fix: "refix", gate: "rechecked" },
					{ before: s.out.sightings, report: repair.out.report },
				);
			},
			max: params.maxRepairs,
			tolerate: "rejected",
		});
	},
);

export const buildThenRepair = composition(
	"build_then_repair",
	{
		pack: PACK,
		doc: "Build the request in a fresh lane, repair it until the target's checks pass, and leave the change as a patch series.",
		params: {
			request: Text({ description: "What to build" }),
			maxRepairs,
			tests: testsParam,
		},
		examples: [{ request: EXAMPLE_REQUEST }],
	},
	({ request, maxRepairs, tests }) => {
		const built = use(
			buildChange,
			{
				spec: requestOf(request),
			},
			{ params: { request, tests } },
		);
		const fixed = use(
			repairUntilGreen,
			{ lane: built.lane, session: built.session, spec: built.spec },
			{ params: { maxRepairs, tests } },
		);
		return changeset(fixed.out.lane, { label: "result" });
	},
);
