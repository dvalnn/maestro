import type { Comment, Issue, Pull } from "../../.maestro/forge";
import { RISKS, type Risk } from "../../.maestro/triage/risk";
import {
	askOf,
	type Data,
	isAsked,
	lastSpecLines,
	QUESTION,
	type Triage,
} from "./route";
import { INTAKE, STATES, type State } from "./transitions";

const STARTED_STATES: readonly State[] = ["in-progress", "in-review"];

export const hasStarted = (state: State) => STARTED_STATES.includes(state);

export const stateOf = (issue: Issue): State | undefined =>
	STATES.find((s) => issue.labels.includes(`state/${s}`));

export const isIntake = (issue: Issue) => {
	const state = stateOf(issue);
	return state !== undefined && INTAKE.includes(state);
};

const pinnedFirst = (pinned: readonly number[]) => {
	const rank = (n: number) => {
		const at = pinned.indexOf(n);
		return at < 0 ? pinned.length : at;
	};
	return (a: number, b: number) => rank(a) - rank(b) || a - b;
};

export async function pick(
	issues: readonly Issue[],
	pinned: readonly number[],
	isFree: (issue: number) => Promise<boolean>,
): Promise<Issue | undefined> {
	const ordered = issues
		.filter(isIntake)
		.sort((a, b) => pinnedFirst(pinned)(a.number, b.number));
	for (const issue of ordered) if (await isFree(issue.number)) return issue;
	return undefined;
}

export const riskOf = (issue: Issue, triaged: Risk) =>
	RISKS.find((r) => issue.labels.includes(`risk/${r}`)) ?? triaged;

export const areaOf = (issue: Issue) =>
	issue.labels.find((l) => l.startsWith("area/"))?.slice("area/".length);

export const isEpic = (issue: Issue) => issue.labels.includes("kind/epic");

/** Leaves the forge dependencies to the caller. */
export const buildable = <T extends { issue: Issue; data: Data }>(
	entries: readonly T[],
	pinned: readonly number[] = [],
): T[] =>
	entries
		.filter(
			({ issue, data }) =>
				stateOf(issue) === "ready-for-agent" &&
				!data.pending &&
				data.result?.spec !== undefined &&
				data.result.children === undefined &&
				!isEpic(issue),
		)
		.sort((a, b) => pinnedFirst(pinned)(a.issue.number, b.issue.number));

const fed = (comment: Comment, login: string) =>
	isAsked(comment, login)
		? ["## Question by the tour manager", comment.body.replace(QUESTION, "")]
		: [`## Reply by ${comment.author}`, comment.body];

export const issueText = (
	issue: Issue,
	replies: readonly Comment[],
	login: string,
	last?: Triage,
	approved = false,
	filed: readonly number[] = [],
) =>
	[
		`#${issue.number} ${issue.title}`,
		"",
		askOf(issue.body),
		...(last && (last.spec || last.children)
			? ["", ...lastSpecLines(last, approved, filed)]
			: []),
		...replies.flatMap((r) => {
			const [heading, body] = fed(r, login);
			return ["", heading, "", body?.trim()];
		}),
	].join("\n");

const closes = (pull: Pull, issue: number) =>
	new RegExp(`\\bCloses #${issue}\\b`, "i").test(pull.body);

function openEntry(issue: Issue, pulls: readonly Pull[]): string[] {
	const state = stateOf(issue);
	const pull =
		state && hasStarted(state)
			? pulls.find((p) => closes(p, issue.number))
			: undefined;
	return [
		`### #${issue.number} ${issue.title}`,
		"",
		`State: \`${state ?? "none"}\``,
		...(pull
			? [
					`PR #${pull.number}: +${pull.additions} -${pull.deletions} in ${pull.files} files`,
				]
			: []),
		"",
		askOf(issue.body),
		"",
	];
}

// An issue reference `#N`, not an HTML entity such as `&#39;`.
const CITE = /(?<![&\w])#(\d+)\b/g;

export const citedIn = (text: string) => [
	...new Set(Array.from(text.matchAll(CITE), (m) => Number(m[1]))),
];

export function snapshot(
	milestone: string,
	issue: number | undefined,
	open: readonly Issue[],
	closed: readonly Issue[],
	pulls: readonly Pull[],
	cited: readonly Issue[] = [],
): string {
	return [
		`# Backlog of ${milestone}`,
		"",
		"## Open",
		"",
		...open
			.filter((i) => i.number !== issue)
			.flatMap((i) => openEntry(i, pulls)),
		"## Recently closed",
		"",
		...closed.map((i) => `- #${i.number} ${i.title}`),
		"",
		...(cited.length
			? [
					"## Cited",
					"",
					...cited.flatMap((i) => [
						`### #${i.number} ${i.title}`,
						"",
						askOf(i.body),
						"",
					]),
				]
			: []),
	].join("\n");
}
