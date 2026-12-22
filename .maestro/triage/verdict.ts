import type { Settled } from "@maestro/sdk";
import { earsFindings } from "./ears";
import { classify, type Risk, scopeOf } from "./risk";
import type {
	Checked,
	Child,
	Proposal,
	Question,
	Ruled,
	Ruling,
	Triage,
	Verdict,
} from "./schemas";
import { childFindings } from "./spec-body";

const NO_TOUCHES = "Which paths does the change create or edit?";
const outsideRepo = (paths: string[]) =>
	`Which repo-relative paths does the change touch in place of ${paths.join(", ")}?`;

/** A `direct` ruling on a `respec` hands on too, so the planner revises the last proposal rather than a brief dropping it. */
export const plansOf = (respec: boolean): Record<Ruled, boolean> => ({
	direct: respec,
	plan: true,
	duplicate: false,
	"needs-info": false,
});

const orderGaps = ({ title, dependsOn }: Child, index: number) =>
	dependsOn
		.filter((d) => d >= index)
		.map(
			(d) =>
				`Child ${index + 1} ("${title}") depends on ${d + 1}, which is not an earlier child: which child does it need?`,
		);

function scopeGaps(touches: string[]): string[] {
	const { paths, outside } = scopeOf(touches);
	if (outside.length) return [outsideRepo(outside)];
	return paths.length ? [] : [NO_TOUCHES];
}

function gapsOf(proposal: Proposal): string[] {
	if (proposal.verdict === "split")
		return (proposal.children ?? []).flatMap((c, i) => [
			...orderGaps(c, i),
			...childFindings(c, i + 1),
		]);
	if (proposal.verdict !== "ready-for-agent") return [];
	return scopeGaps(proposal.touches);
}

function verdictOf(
	proposed: Verdict,
	risk: Risk,
	questions: Question[],
): Verdict {
	if (questions.length) return "needs-info";
	if (proposed === "ready-for-agent" && risk === "high")
		return "needs-approval";
	return proposed;
}

const relatedOf = (related?: number[]) => (related?.length ? { related } : {});

const askAlone = (ask: string): Question => ({ ask, options: [], context: [] });

// A ready proposal's spec stays in the result whatever the verdict, for a re-triage to continue; a split's children stay for the owner to see.
function proposed(proposal: Proposal, unrun: string[]): Triage {
	const { touches, spec, children, related } = proposal;
	const contract = proposal.contract.trim();
	const classified = classify(touches, contract);
	const questions = [
		...gapsOf(proposal).map(askAlone),
		...(proposal.questions ?? []),
		...unrun.map(askAlone),
	];
	const verdict = verdictOf(proposal.verdict, classified.risk, questions);
	return {
		verdict,
		...classified,
		questions,
		...(proposal.verdict === "ready-for-agent" &&
			spec && {
				spec: {
					touches: scopeOf(touches).paths,
					...spec,
				},
			}),
		...(children && { children }),
		...relatedOf(related),
		...(contract && { contract }),
		...(proposal.kept && spec && !questions.length && { kept: true }),
	};
}

const directSpec = ({
	files,
	what = "",
	requirements = [],
	proof,
	subject = "",
}: Ruling) => ({
	touches: scopeOf(files).paths,
	what,
	requirements,
	...(proof?.length && { proof }),
	decisions: [],
	excluded: [],
	subject,
	brief: true,
});

function ruled(ruling: Ruling, ruledAs: Exclude<Ruled, "plan">): Triage {
	const { files, questions, duplicateOf, related, ahead } = ruling;
	const direct = ruledAs === "direct";
	const classified = classify(files, "");
	const verdict = verdictOf(
		direct ? "ready-for-agent" : ruledAs,
		classified.risk,
		questions,
	);
	return {
		verdict,
		...classified,
		questions,
		...(direct && { spec: directSpec(ruling) }),
		...(verdict === "duplicate" && { duplicateOf }),
		...relatedOf(related),
		...(verdict === "needs-info" && ahead && { ahead }),
	};
}

// The schema cannot express that a recommendation names one of the options.
function recommendable({ recommend, ...question }: Question): Question {
	const named = question.options.some((o) => o.label === recommend?.label);
	return named ? { ...question, recommend } : question;
}

export function findingsOf({
	proposal: [planned],
	check: [checked],
}: {
	proposal: Settled<Proposal>[];
	check: Settled<Checked>[];
}): string[] {
	return [
		...(checked?.outcome === "ok" ? checked.value.findings : []),
		...(planned?.outcome === "ok"
			? [
					...earsFindings(planned.value.spec?.requirements ?? []),
					...(planned.value.children ?? []).flatMap((c, i) =>
						childFindings(c, i + 1),
					),
				]
			: []),
	];
}

function unrunOf(step: string, [settled]: Settled<unknown>[]): string[] {
	if (!settled || settled.outcome === "ok" || settled.outcome === "skipped")
		return [];
	return [`The ${step} did not run: ${settled.reason}.`];
}

type Planned = {
	proposal: Settled<Proposal>[];
	check: Settled<Checked>[];
	revision: Settled<Proposal>[];
};

function triageOf(
	ruling: Ruling,
	respec: boolean,
	{ proposal, check, revision }: Planned,
) {
	const { verdict } = ruling;
	if (verdict !== "plan" && !plansOf(respec)[verdict])
		return ruled(ruling, verdict);
	const [planned] = proposal;
	if (planned?.outcome !== "ok")
		throw new Error("the planner gave no proposal");
	const [revised] = revision;
	const final = revised?.outcome === "ok" ? revised.value : planned.value;
	const unrun = [
		...unrunOf("spec check", check),
		...unrunOf("planner's revision", revision),
	];
	return proposed(final, unrun);
}

/**
 * Only ever downgrades or gates a ruling or proposal, never upgrades. `respec` is true when the last triage proposed a
 * split or a spec that is not a brief.
 */
export function settle({
	ruling,
	respec,
	...planned
}: { ruling: Ruling; respec: boolean } & Planned): {
	triage: Triage;
} {
	const triage = triageOf(ruling, respec, planned);
	return {
		triage: { ...triage, questions: triage.questions.map(recommendable) },
	};
}
