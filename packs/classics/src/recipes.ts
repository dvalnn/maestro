import {
	extend,
	fresh,
	Lane,
	MarkdownOut,
	read,
	seat,
} from "@maestro/host-repo-sdk";
import {
	allSettled,
	approval,
	code,
	composition,
	Int,
	iter,
	List,
	literal,
	Markdown,
	type Rejection,
	reject,
	type Settled,
	Text,
	use,
	type ValueOf,
} from "@maestro/sdk";
import {
	Brief,
	briefOf,
	builder,
	Call,
	callMarkdown,
	callText,
	challenge,
	challengeConcerted,
	Excused,
	Finding,
	type Findings,
	fixUntilClean,
	gated,
	inConcert,
	LENS_CHECKLISTS,
	LENSES,
	lens,
	lensLead,
	Owed,
	panel,
	planner,
	ROLES,
	Rulings,
	repairUntilGreen,
	reviewReads,
	Sightings,
	sealedBase,
	tally,
	toMarkdown,
	Upheld,
} from "./index";
import { task } from "./prompt";
import PLAN from "./prompts/plan.md" with { type: "text" };

type Held = ValueOf<typeof Upheld>;
type Owner = ValueOf<typeof Owed>;
type Pardon = ValueOf<typeof Excused>;

const REQUEST = "Add a greet function";

function built() {
	const spec = code(toMarkdown, {
		in: { text: REQUEST },
		out: { file: Markdown() },
	}).out.file;
	const build = builder({ label: "build", task: REQUEST, lane: fresh() });
	const { brief, sightings } = code(briefOf, {
		in: { report: build.out.report },
		out: { brief: Brief, sightings: Sightings },
	}).out;
	return { spec, build, brief, sightings };
}

const strongBuilder = seat("builder_strong", { profile: "classics/builder" });

const STRONG_TASK =
	"Fix each finding upheld under `## upheld`, keeping to what the spec asks.";

const LENS = "correctness";

export const fixLadder = composition(
	"fix_ladder",
	{
		doc: "Climb from a cheap builder seat to a strong one, which fixes only what the cheap rounds left upheld and reviews with the findings they held for the owner and the declines they accepted, and end in the last tally that ran, failing when the strong rung fails; the strong rung is its own seat call because fix takes no seat.",
		examples: [{}],
	},
	() => {
		const { spec, build, brief, sightings } = built();
		const cheap = use(
			fixUntilClean,
			{
				lane: build.out.lane,
				session: build.out.session,
				spec,
				brief,
				sightings,
			},
			{ params: { maxFixes: 1 }, label: "cheap" },
		);
		const strong = strongBuilder({
			label: "strong",
			task: STRONG_TASK,
			lane: extend(cheap.out.lane),
			relay: { upheld: cheap.out.upheld },
			attachments: {
				spec: { artifact: spec, hint: "for what the change must do" },
			},
			// A round no lens delivered climbs; one that leaves only findings for the owner stops.
			when: cheap.out.fixable,
			tolerate: "rejected",
		});
		const next = code(briefOf, {
			in: { report: strong.out.report },
			out: { brief: Brief, sightings: Sightings },
			label: "strong_brief",
		}).out;
		const gate = use(
			repairUntilGreen,
			{
				lane: strong.out.lane,
				session: strong.out.session,
				spec,
				sightings: next.sightings,
			},
			{ label: "strong_gate" },
		).out;
		// The lenses read no rejected upstream, and the cheap rounds reject while they leave findings upheld.
		const earlier = code(carried, {
			in: {
				upheld: cheap.out.upheld,
				round: cheap.out.round,
				owner: cheap.out.owner,
				excused: cheap.out.excused,
			},
			out: {
				upheld: List(Upheld),
				round: Int(),
				owner: List(Owed),
				excused: List(Excused),
			},
			tolerate: "rejected",
		}).out;
		const again = use(
			panel,
			{
				change: gate.lane,
				spec,
				session: strong.out.session,
				earlier: earlier.upheld,
				earlierRound: earlier.round,
				owed: earlier.owner,
				excused: earlier.excused,
				brief: next.brief,
				sightings: gate.sightings,
			},
			{ label: "again" },
		);
		// Only the strong builder's own outcome tells a guard skip from a failure: the strong tally skips upstream in both.
		const rungs = allSettled([cheap.out.lane, strong.out.lane, again.out.lane]);
		return code(lastRan, {
			in: { rungs },
			out: { lane: Lane },
			label: "outcome",
		});
	},
);

export function carried(held: {
	upheld: Held[];
	round: number;
	owner: Owner[];
	excused: Pardon[];
}): { upheld: Held[]; round: number; owner: Owner[]; excused: Pardon[] } {
	return held;
}

/**
 * The cheap tally's lane when the strong builder skipped, else the strong tally's; rejects with a rejected tally's reason.
 * Throws when the strong builder failed, or the tally it ends in failed or skipped.
 */
export function lastRan({
	rungs: [cheap, strong, again],
}: {
	rungs: Settled<string>[];
}): { lane: string } | Rejection<{ lane: string }> {
	if (strong?.outcome === "failed") throw new Error(strong.reason);
	const last = strong?.outcome === "skipped" ? cheap : again;
	if (last?.outcome === "ok") return { lane: last.value };
	if (last?.outcome === "rejected") return reject(last.reason);
	throw new Error(last?.reason ?? "the fix ladder's last tally did not run");
}

export const lensFusion = composition(
	"lens_fusion",
	{
		doc: "Rule through the same lens on two harness families, each under a skeptic, and join what they held in one tally.",
		params: { gated },
		examples: [{}],
	},
	({ gated }) => {
		const { spec, build } = built();
		const change = build.out.lane;
		const reads = reviewReads({ change, spec });
		const { attached } = reads;
		const checklist = literal(LENS_CHECKLISTS[LENS], Text());
		const group = (family: string) => {
			const onFamily = seat(`lens_${family}`, {
				profile: "classics/lens",
				verdict: true,
				reply: { findings: List(Finding) },
			});
			return {
				results: iter.parMap(
					[family],
					() => {
						const found = onFamily({
							label: "lens",
							task: lensLead(LENSES[LENS], { gated }),
							lane: read(change),
							attachments: attached,
						});
						return {
							lens: found,
							skeptic: challenge(found, {
								lens: family,
								change,
								attached,
								checklist,
							}),
						};
					},
					{ onError: "continue", label: `${family}_lenses` },
				).out.results,
				names: [family],
			};
		};
		return tally(
			reads,
			{ a: group("a"), b: group("b") },
			{ session: build.out.session },
		);
	},
);

const VOTERS = ["a", "b", "c"];

/** Held when most voters hold it, each counting once, with the holders' whys joined. */
export function majority({
	findings,
	votes,
}: {
	findings: ValueOf<typeof Findings>;
	votes: Settled<{ rulings: ValueOf<typeof Rulings> }>[];
}): { rulings: ValueOf<typeof Rulings> } {
	const needed = Math.floor(votes.length / 2) + 1;
	return {
		rulings: findings.map(({ id }) => {
			const holders = votes.flatMap((v) => {
				if (v.outcome === "failed") return [];
				const held = v.value?.rulings.find((r) => r.id === id && r.holds);
				return held ? [held] : [];
			});
			return {
				id,
				holds: holders.length >= needed,
				why: holders.map((r) => r.why).join("; "),
			};
		}),
	};
}

export const rulingVote = composition(
	"ruling_vote",
	{
		doc: "Have three skeptics rule on a lens's findings and hold each finding that most of them hold.",
		examples: [{}],
	},
	() => {
		const { spec, build } = built();
		const change = build.out.lane;
		const reads = reviewReads({ change, spec });
		const { attached } = reads;
		const checklist = literal(LENS_CHECKLISTS[LENS], Text());
		return tally(
			reads,
			{
				lens: {
					results: iter.parMap(
						[LENS],
						() => {
							const found = lens({
								label: "lens",
								task: LENSES[LENS],
								lane: read(change),
								attachments: attached,
							});
							// The voters rule on the findings under their concert ids, which the majority counts by.
							const concerted = inConcert(found, { lens: LENS });
							const votes = iter.parMap(
								VOTERS,
								() =>
									challengeConcerted(concerted, {
										change,
										attached,
										checklist,
									}),
								{ onError: "continue", label: "voters" },
							);
							return {
								lens: found,
								skeptic: code(majority, {
									in: {
										findings: concerted.findings,
										votes: votes.out.results,
									},
									out: { rulings: Rulings },
									tolerate: "rejected",
								}),
							};
						},
						{ onError: "continue", label: "lenses" },
					).out.results,
					names: [LENS],
				},
			},
			{ session: build.out.session },
		);
	},
);

const AREAS = ["src", "docs"];

export const auditSweep = composition(
	"audit_sweep",
	{
		doc: "Audit the target's base, plus any target.seed, with a lens per area, and report the findings upheld.",
		examples: [{}],
	},
	() => {
		const spec = code(toMarkdown, {
			in: { text: "Audit the target for defects" },
			out: { file: Markdown() },
		}).out.file;
		return use(
			panel,
			{ change: sealedBase(), spec },
			{
				params: {
					lenses: Object.fromEntries(
						AREAS.map((area) => [
							area,
							`${ROLES[LENS]}\n\nRule only on what is under ${area}/.`,
						]),
					),
					checklists: Object.fromEntries(
						AREAS.map((area) => [area, LENS_CHECKLISTS[LENS]]),
					),
				},
			},
		);
	},
);

const PLAN_LENS =
	"Rule on the plan in spec.md alone: whether it would build what the request asks, and what it leaves out. The change is the unbuilt base.";

export const planReview = composition(
	"plan_review",
	{
		doc: "Have a planner write a plan, then rule on it by panel over a sealed base.",
		examples: [{}],
	},
	() => {
		const base = sealedBase();
		const planned = planner({
			label: "plan",
			task: task(REQUEST, PLAN),
			lane: read(base),
			out: { plan: MarkdownOut("plan.md") },
		});
		return use(
			panel,
			{ change: base, spec: planned.out.plan },
			{ params: { lenses: { plan: PLAN_LENS } } },
		);
	},
);

const decider = seat("decider", {
	profile: "classics/planner",
	reply: { call: Call },
});

export const askOwner = composition(
	"ask_owner",
	{
		doc: "Have a seat reply with a call, hold at an approval drawn from it, and give the Markdown of the same call for a forge comment.",
		examples: [{}],
	},
	() => {
		const { call } = decider({
			label: "decide",
			task: "Reply with the one decision the owner must make before the next release.",
			lane: read(sealedBase()),
		}).out;
		code(callMarkdown, {
			label: "comment",
			in: { call },
			out: { markdown: Text() },
		});
		const { text, labels } = code(callText, {
			label: "drawn",
			in: { call },
			out: { text: Text(), labels: List(Text()) },
		}).out;
		return approval("{call}", {
			label: "ask",
			in: { call: text },
			answer: labels,
		});
	},
);
