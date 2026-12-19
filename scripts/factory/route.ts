import { KINDS, type Promotion as Proposal } from "@maestro/classics";
import { tokensOf, validator } from "@maestro/ir";
import type { Comment } from "../../.maestro/forge";
import { isJson, type Json } from "../../.maestro/json";
import type { Risk } from "../../.maestro/triage/risk";
import {
	type Child,
	type HandRun,
	type Question,
	type Spec,
	Triage,
	type Verdict,
} from "../../.maestro/triage/schemas";
import { childBody } from "../../.maestro/triage/spec-body";
import type { Guards, Test } from "../guards";
import type { Reviewer, Spend } from "./maestro";
import { fenced } from "./text";
import {
	INTAKE,
	STATES,
	type State,
	TRANSITIONS,
	type Transition,
} from "./transitions";

export type { Proposal };
/** How many red slices a ticket spends before it goes to `needs-info`. */
export const ATTEMPTS = 2;
/** The stack fixes an epic spends on the findings of its stack reviews. */
export const STACK_FIXES = 2;

/** A decision or exclusion of a spec: `lead` titles it, each of `points` holds one fact. */
export type Point = { lead: string; points: string[] };
/** Each figure kind of `.maestro/prompts/_figures.md` and the fence its source is shown in. */
const FIGURE_FENCE = {
	seams: "mermaid",
	sequence: "mermaid",
	state: "mermaid",
	interface: "mermaid",
	contract: "mermaid",
	composition: "mermaid",
	"call-tree": "diff",
	"file-tree": "diff",
	pseudocode: "diff",
} as const;
export const FIGURES = Object.keys(FIGURE_FENCE) as FigureKind[];
type FigureKind = keyof typeof FIGURE_FENCE;
/** A figure of a spec: `notes` holds what each superscript in `source` points at, in order. */
export type Figure = {
	kind: FigureKind;
	caption: string;
	source: string;
	notes: string[];
};
export type { Child, Spec, Triage };
export type Option = Question["options"][number];

/**
 * How a fresh slice conflicted on landing: `head` is the commit of the slice cut at its own base, merged onto `main`,
 * the commit it was merged onto, and `deletedOnto` and `deletedInHead` the paths that merge holds with one side's
 * deletion. `batch` marks a merge onto a split's PR head, not onto `main`.
 */
export type LandingConflict = {
	main: string;
	head: string;
	batch?: true;
	deletedOnto: string[];
	deletedInHead: string[];
};

/**
 * The restack of a split's batch PR that conflicts with `main`: the PR's `head` and the `main` it replays onto, which
 * no other restack tries again, and its `concert` until it is routed. `fixed` holds the files a large fix changed in a
 * batch whose stack review had passed, until the review of just those fixes starts.
 */
export type Restack = {
	head: string;
	main: string;
	concert?: string;
	fixed?: string[];
};

/**
 * The stack fixes of an epic's batch PR: `attempts` of `STACK_FIXES` started, and the fix `running`, the PR head it is
 * cut at, recorded before its `concert` starts, and the `commit` it pushes, recorded before the push, until it is
 * routed. `routed` holds the slice concerts that are no running fix's: those of the fixes already routed, and any on the
 * tour when a fix started. `landed` is the fix commit that is the PR's head, which a
 * tip's encore revising it lands on top of; `true` is a flag written before the commit was recorded, which holds
 * until a fix or a child landing replaces it. `draft` holds once a landed fix was a draft, which keeps the PR a draft
 * for the owner.
 */
export type StackFix = {
	attempts: number;
	running?: { head: string; concert?: string; commit?: string };
	routed?: string[];
	landed?: string | true;
	draft?: true;
	/** Set once the findings were filed as issues for want of an open tip, so no fix starts for them. */
	filed?: true;
};

/**
 * The publish of a landed slice, until the PR it shows is routed: the `commit` the landing made, the build concert
 * `build` that made it, and the `concert` that publishes it once started.
 */
export type Publish = { commit: string; build: string; concert?: string };

/**
 * The tick's state for one issue (factory.md, Forge surfaces: Data): `concert` is the last settled concert it routed,
 * `triage` the last ok triage concert, which a re-triage continues, `read` the id of the newest comment a triage was
 * fed, `version` the spec's, counting routed triages, `specBase` the commit of `main` the last routed triage was cut
 * from, which its spec was written against, `approved` the spec version a stale bounce took off `ready-for-agent`,
 * `pending` marks a routed result whose labels are not yet set, `filed` holds an approved split's children,
 * `slice` the slice concert its last build started, `attempts` the red slices it spent, `failure` the reason its last
 * slice failed and `parked` a slice concert routed but not applied. `encore` is the slice concert a
 * build continues and `review` the id of the newest review requesting changes an encore was fed. `revisionBase` is the
 * commit a revision is cut at and lands on, until it lands: a PR's head, or its merge onto `main` when it conflicted, or
 * a fresh slice's on landing, and `conflicted` the paths that merge conflicted in. `conflict` is what the encore of a
 * fresh slice that conflicted on landing is told, until it lands. `checked` is the tail of the `just check` that failed
 * on a fresh slice's merge onto `main`, which that encore is told. Once fed it is empty, which still marks a ticket with no PR, until it lands. On an epic, `stackReview` is the stack review it
 * started and `reviewHead` the batch PR head it reads, and `findings` the rejected stack review a stack fix has yet to
 * answer. On an epic, `restack` is the last restack of its batch PR and `stackFix` its stack fixes. `unresolved` marks a landed slice whose review left findings upheld, which an
 * encore has yet to be fed. `publish` is a landed slice whose PR the tick has yet to open: its commit, its build concert
 * and the publish concert once started.
 */
export type Data = {
	concert?: string;
	triage?: string;
	read?: number;
	version?: number;
	specBase?: string;
	approved?: number;
	result?: Triage;
	pending?: true;
	filed?: number[];
	slice?: string;
	attempts?: number;
	failure?: string;
	parked?: string;
	encore?: string;
	review?: number;
	revisionBase?: string;
	conflicted?: string[];
	conflict?: LandingConflict;
	checked?: string;
	stackReview?: string;
	reviewHead?: string;
	findings?: string;
	restack?: Restack;
	stackFix?: StackFix;
	publish?: Publish;
	unresolved?: true;
};

export const VERDICT_STATE: Record<Verdict, State> = {
	"ready-for-agent": "ready-for-agent",
	"needs-approval": "needs-approval",
	"needs-info": "needs-info",
	split: "needs-approval",
	duplicate: "duplicate",
};

export const MARKER = "<!-- maestro-tm -->";
export const QUESTION = "<!-- maestro-tm-question -->";
const DATA_LINE = /^<!-- maestro-tm-data (.*) -->$/gm;
/** What separates the ask from the marker in a body the tick wrote. */
const SEPARATOR = "\n\n";

const isString = (v: unknown): v is string => typeof v === "string";
const isStrings = (v: unknown): v is string[] =>
	Array.isArray(v) && v.every(isString);
const isNumber = (v: unknown): v is number => Number.isInteger(v);
const isNumbers = (v: unknown): v is number[] =>
	Array.isArray(v) && v.every(isNumber);

function field<T>(
	o: Json,
	key: string,
	is: (v: unknown) => v is T,
	what: string,
): T {
	if (!is(o[key])) throw new Error(`${key} is not ${what}`);
	return o[key];
}

const isLandingConflict = (v: unknown): v is LandingConflict =>
	isJson(v) &&
	typeof v.main === "string" &&
	typeof v.head === "string" &&
	(v.batch === undefined || v.batch === true) &&
	isStrings(v.deletedOnto) &&
	isStrings(v.deletedInHead);

const isRestack = (v: unknown): v is Restack =>
	isJson(v) &&
	typeof v.head === "string" &&
	typeof v.main === "string" &&
	(v.concert === undefined || typeof v.concert === "string") &&
	(v.fixed === undefined || isStrings(v.fixed));

const isStackFix = (v: unknown): v is StackFix =>
	isJson(v) &&
	isNumber(v.attempts) &&
	(v.running === undefined ||
		(isJson(v.running) &&
			typeof v.running.head === "string" &&
			(v.running.concert === undefined ||
				typeof v.running.concert === "string") &&
			(v.running.commit === undefined ||
				typeof v.running.commit === "string"))) &&
	(v.routed === undefined || isStrings(v.routed)) &&
	(v.landed === undefined ||
		v.landed === true ||
		typeof v.landed === "string") &&
	(v.draft === undefined || v.draft === true) &&
	(v.filed === undefined || v.filed === true);

const isPublish = (v: unknown): v is Publish =>
	isJson(v) &&
	typeof v.commit === "string" &&
	typeof v.build === "string" &&
	(v.concert === undefined || typeof v.concert === "string");

function optional<T>(
	o: Json,
	key: string,
	is: (v: unknown) => v is T,
	what: string,
): T | undefined {
	return o[key] === undefined ? undefined : field(o, key, is, what);
}

/** A stored spec as the current shape has it: `steps` and `acceptance` dropped, absent `decisions` and `excluded` empty. */
function upgradeSpec(value: unknown): unknown {
	if (!isJson(value)) return value;
	const { steps: _steps, acceptance: _acceptance, ...rest } = value;
	return { decisions: [], excluded: [], ...rest };
}

/** A stored triage as the current shape has it: a bare-string question an ask alone, the spec upgraded. */
function upgrade(value: unknown): unknown {
	if (!isJson(value)) return value;
	return {
		...value,
		...(Array.isArray(value.questions) && {
			questions: value.questions.map((q) =>
				typeof q === "string" ? { ask: q, options: [], context: [] } : q,
			),
		}),
		...(value.spec !== undefined && { spec: upgradeSpec(value.spec) }),
	};
}

const isTriage = validator().compile(Triage.schema);

/**
 * `value` as a triage output, after the upgrade of what earlier ticks stored.
 * @throws Error naming what breaks the `Triage` schema, a recommendation naming no option, or a child depending on
 * itself or a later child.
 */
export function parseTriage(value: unknown): Triage {
	const upgraded = upgrade(value);
	if (!isTriage(upgraded))
		throw new Error(
			`the triage output breaks its schema: ${(isTriage.errors ?? [])
				.filter((e) => e.keyword !== "anyOf")
				.map((e) => `${e.instancePath || "/"} ${e.message}`)
				.join("; ")}`,
		);
	const triage = upgraded as Triage;
	for (const q of triage.questions) {
		const label = q.recommend?.label;
		if (label !== undefined && !q.options.some((o) => o.label === label))
			throw new Error(`recommend names ${label}, which is no option`);
	}
	// A needs-info split asks about its order, so its children may break it.
	if (triage.verdict !== "needs-info")
		triage.children?.forEach((c, i) => {
			if (c.dependsOn.some((d) => d >= i))
				throw new Error(`child ${i} depends on itself or a later child`);
		});
	return triage;
}

/** `labels` without any in `scopes`, plus `added`. */
export const relabelled = (
	labels: readonly string[],
	scopes: readonly string[],
	added: readonly string[],
) => [
	...labels.filter((l) => !scopes.some((s) => l.startsWith(`${s}/`))),
	...added,
];

/** `labels` as a settled triage leaves them: its state, its risk, its area when it has one and no other area. */
export const triaged = (labels: readonly string[], triage: Triage) =>
	relabelled(
		labels,
		["state", "risk", "area"],
		[
			`state/${VERDICT_STATE[triage.verdict]}`,
			`risk/${triage.risk}`,
			...(triage.area ? [`area/${triage.area}`] : []),
		],
	);

/** The ask as the owner wrote it: `body` above the marker, without the separator the tick put before it. */
function exactAsk(body: string) {
	const above = body.split(MARKER)[0] ?? "";
	return body.includes(MARKER) && above.endsWith(SEPARATOR)
		? above.slice(0, -SEPARATOR.length)
		: above;
}

/** The ask: the part of `body` above the marker. */
export const askOf = (body: string) => exactAsk(body).trimEnd();

const opensWith = (marker: string) => (comment: Comment) =>
	comment.body.split("\n")[0]?.trimEnd() === marker;
const isFactory = opensWith(MARKER);
const isQuestion = opensWith(QUESTION);

/** The spec comment among `comments`: the first whose first line is the marker. */
export const specCommentOf = (comments: readonly Comment[]) =>
	comments.find(isFactory);

/** The comments but the spec comment whose id is above `read`, in id order: those a triage considers. */
export const repliesOf = (comments: readonly Comment[], read = 0) =>
	comments
		.filter((c) => !isFactory(c) && c.id > read)
		.sort((a, b) => a.id - b.id);

/** Whether `comment` is a question comment `login` posted. */
export const isAsked = (comment: Comment, login: string) =>
	isQuestion(comment) && comment.author === login;

/** Whether `body` mentions `@login` as a whole word, in any case. */
const mentions = (body: string, login: string) =>
	new RegExp(
		`(?<![\\w@])@${login.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w-])`,
		"i",
	).test(body);

/** Whether a triage is fed `comment`: a question comment `login` posted, or any comment mentioning `@login`. */
export const isFed = (comment: Comment, login: string) =>
	isAsked(comment, login) || mentions(comment.body, login);

/** Whether `comment` is a reply to `login`: one mentioning `@login` that is no question comment `login` posted. */
export const isReply = (comment: Comment, login: string) =>
	!isAsked(comment, login) && mentions(comment.body, login);

/**
 * The tick's data in the spec comment `comment`, empty when it has none. The comment ends with its data line, so the
 * last match is the tick's.
 * @throws Error when the data line is not the JSON the tick wrote.
 */
export function dataOf(comment: string): Data {
	const matches = [...comment.matchAll(DATA_LINE)];
	const line = matches.at(-1)?.[1];
	if (line === undefined) return {};
	const data: unknown = JSON.parse(line);
	if (!isJson(data))
		throw new Error("the maestro-tm-data line is not an object");
	return {
		concert: optional(data, "concert", isString, "a concert id"),
		triage: optional(data, "triage", isString, "a concert id"),
		read: optional(data, "read", isNumber, "a comment id"),
		version: optional(data, "version", isNumber, "a count"),
		specBase: optional(data, "specBase", isString, "a commit"),
		approved: optional(data, "approved", isNumber, "a version"),
		result: data.result === undefined ? undefined : parseTriage(data.result),
		pending: data.pending === true || undefined,
		filed: optional(data, "filed", isNumbers, "a list of issue numbers"),
		slice: optional(data, "slice", isString, "a concert id"),
		attempts: optional(data, "attempts", isNumber, "a count"),
		failure: optional(data, "failure", isString, "a string"),
		parked: optional(data, "parked", isString, "a concert id"),
		encore: optional(data, "encore", isString, "a concert id"),
		review: optional(data, "review", isNumber, "a review id"),
		revisionBase: optional(data, "revisionBase", isString, "a commit"),
		conflicted: optional(data, "conflicted", isStrings, "a list of paths"),
		conflict: optional(
			data,
			"conflict",
			isLandingConflict,
			"a landing conflict",
		),
		checked: optional(data, "checked", isString, "a string"),
		stackReview: optional(data, "stackReview", isString, "a concert id"),
		reviewHead: optional(data, "reviewHead", isString, "a commit"),
		findings: optional(data, "findings", isString, "a concert id"),
		restack: optional(data, "restack", isRestack, "a restack"),
		stackFix: optional(data, "stackFix", isStackFix, "a stack fix"),
		publish: optional(data, "publish", isPublish, "a publish"),
		unresolved: data.unresolved === true || undefined,
	};
}

/**
 * `text` with each comment opener broken, so agent-written text opens no comment. A `-->` with none open is plain text,
 * and stays whole for Mermaid's edges.
 */
const inert = (text: string) => text.replaceAll("<!--", "<! --");

const list = (items: readonly string[]) => items.map((i) => `- ${i}`);
const refs = (numbers: readonly number[]) =>
	numbers.map((n) => `#${n}`).join(", ");

const section = (heading: string, lines: string[]) =>
	lines.length ? [`#### ${heading}`, "", ...lines, ""] : [];

/** Each of `items` as a bold lead, its points as sub-bullets. */
const pointLines = (items: readonly Point[]) =>
	items.flatMap(({ lead, points }) => [
		`- **${oneLine(lead)}**`,
		...points.map((p) => `  - ${continued(p, "    ")}`),
	]);

/** Whether `spec` is a direct ruling's brief: marked so, or with neither the mark nor requirements. */
export const isBrief = (spec: Spec) => spec.brief ?? !spec.requirements;

const contextSection = (spec: Spec) =>
	section(isBrief(spec) ? "Brief" : "Context", [
		spec.what,
		"",
		`Subject: \`${spec.subject}\``,
	]);

/** `items` as bullets led by their position, such as `**R1**`. */
const numberedLines = (tag: string, items: readonly string[]) =>
	items.map((item, i) => `- **${tag}${i + 1}** ${continued(item, "  ")}`);

/** A figure: its caption, its source fenced, then its notes numbered as its superscripts are. */
const figureLines = ({ kind, caption, source, notes }: Figure) => [
	...(caption ? [caption, ""] : []),
	fenced(source, FIGURE_FENCE[kind]),
	...(notes.length ? [""] : []),
	...notes.map((n, i) => `${i + 1}. ${continued(n, "   ")}`),
];

const shapeLines = (figures: readonly Figure[]) =>
	figures.flatMap((f, i) => [...(i ? [""] : []), ...figureLines(f)]);

/** The sections the owner approves a spec by, each it has: requirements, proof, by hand, shape, decisions, consequences, left out. */
const designSections = (spec: Spec) => [
	...section("Requirements", numberedLines("R", spec.requirements ?? [])),
	...section("Proof", numberedLines("P", spec.proof ?? [])),
	...section("By hand", numberedLines("H", (spec.byHand ?? []).map(handLine))),
	...section("Shape", shapeLines(spec.figures ?? [])),
	...section("Decisions", pointLines(spec.decisions)),
	...section("Consequences", spec.consequences ? [spec.consequences] : []),
	...section("Left out", pointLines(spec.excluded)),
];

const touchLines = (touches: readonly string[]) =>
	list(touches.map((t) => `\`${t}\``));

/** `lines` folded under a summary of `heading` and their `count`, left out when there are none. */
const folded = (heading: string, count: string, lines: string[]) =>
	lines.length
		? [
				`<details><summary><b>${heading}</b> · ${count}</summary>`,
				"",
				...lines,
				"",
				"</details>",
				"",
			]
		: [];

const files = (n: number) => `${n} ${n === 1 ? "file" : "files"}`;

/**
 * A spec as its comment shows it (factory.md, Forge surfaces: Spec comment): what the owner approves open, the rest
 * folded.
 */
const specLines = (spec: Spec) => [
	...contextSection(spec),
	...designSections(spec),
	...folded("Touches", files(spec.touches.length), touchLines(spec.touches)),
];

/** A spec as a build's request carries it: every section open, word for word. */
const requestedLines = (spec: Spec) => [
	...contextSection(spec),
	...designSections(spec),
	...section("Touches", touchLines(spec.touches)),
];

/** `result`, the last triage's, under a heading saying whether the owner approved its spec: the spec, then a split's children. */
export const lastSpecLines = (
	result: Triage,
	approved = false,
	filed: readonly number[] = [],
) => [
	...(approved
		? [
				"## The spec the owner approved",
				"",
				"Main changed one of its files since. When it still holds against current main as written, set `kept`: the tour manager builds it as approved, without the owner.",
			]
		: ["## The spec the last triage proposed"]),
	"",
	...(result.spec ? requestedLines(result.spec) : []),
	...(result.children ? childSpecs(result.children, filed) : []),
];

const childLine = (c: Child, i: number, filed: readonly number[]) => {
	const after = c.dependsOn.length
		? ` (after ${c.dependsOn.map((d) => filed[d] ?? d + 1).join(", ")})`
		: "";
	return `${i + 1}. ${filed[i] ? `#${filed[i]} ` : ""}${c.title}${after}`;
};

const childLines = (children: readonly Child[], filed: readonly number[]) =>
	children.map((c, i) => childLine(c, i, filed));

/** Each of `children` as its numbered line, then its spec in a fold indented under it by the line's number prefix. */
const childSpecs = (children: readonly Child[], filed: readonly number[]) =>
	children.flatMap((c, i) => {
		const indent = " ".repeat(`${i + 1}. `.length);
		const fold = [
			"<details><summary>Spec</summary>",
			"",
			...childBody(c).split("\n"),
			"",
			"</details>",
		];
		return [
			childLine(c, i, filed),
			"",
			...fold.map((l) => (l ? `${indent}${l}` : l)),
		];
	});

/** `text` as a quoted Mermaid label, its quotes as entities so no text breaks the parse. */
const mermaidLabel = (text: string) =>
	`"${oneLine(text).replaceAll('"', "#quot;")}"`;

/** The order of `children` drawn from each child to those that depend on it, none when no child depends on another. */
function splitGraph(children: readonly Child[]) {
	if (!children.some((c) => c.dependsOn.length)) return [];
	const nodes = children.map(
		(c, i) => `  c${i + 1}[${mermaidLabel(`${i + 1} · ${c.title}`)}]`,
	);
	const edges = children.flatMap((c, i) =>
		c.dependsOn.map((d) => `  c${d + 1} --> c${i + 1}`),
	);
	const graph = ["flowchart LR", ...nodes, ...edges].join("\n");
	return ["", fenced(graph, "mermaid")];
}

/** What a result proposes: a split's children and their order, a duplicate's original, else its spec. */
function proposalLines(result: Triage, filed: readonly number[]) {
	if (result.children)
		return section("Children", [
			...childSpecs(result.children, filed),
			...splitGraph(result.children),
		]);
	if (result.duplicateOf) return [`Duplicate of #${result.duplicateOf}`, ""];
	return result.spec ? specLines(result.spec) : [];
}

/** The reasons, related issues and last concert of `data`, each it has, on one line. */
function footLines({ result, concert }: Data) {
	const parts = [
		...(result?.reasons.length
			? [`Reasons: ${result.reasons.map(oneLine).join("; ")}`]
			: []),
		...(result?.related?.length ? [`Relates to ${refs(result.related)}`] : []),
		...(concert ? [`Last concert: \`${concert}\``] : []),
	];
	return parts.length ? [parts.join(" · "), ""] : [];
}

function buildLines({ attempts, failure, slice }: Data) {
	return [
		...(attempts ? [`- Attempts: ${attempts} of ${ATTEMPTS}`, ""] : []),
		...section("Last failure", failure ? [fenced(failure)] : []),
		...(slice ? [`Slice concert: \`${slice}\``, ""] : []),
	];
}

/** An epic's stack review: none, running (started, not yet routed) or settled (`stackReview` equals `concert`); `head` is the recorded `reviewHead`. */
export type StackReview =
	| { kind: "none" }
	| { kind: "running" | "settled"; concert: string; head: string | undefined };

/** Parses the flat `stackReview`, `reviewHead` and `concert` keys; an absent or empty `stackReview` is no review. */
export function stackReviewOf({
	stackReview,
	reviewHead,
	concert,
}: Pick<Data, "stackReview" | "reviewHead" | "concert">): StackReview {
	if (!stackReview) return { kind: "none" };
	return {
		kind: stackReview === concert ? "settled" : "running",
		concert: stackReview,
		head: reviewHead,
	};
}

/** What runs in `in-progress`: an epic's stack review until routed, else the children it builds, else its landed slice's publish, else its slice. */
function running({ slice, attempts, filed, publish, ...review }: Data) {
	const stack = stackReviewOf(review);
	if (stack.kind === "running")
		return `stack review \`${stack.concert}\` running`;
	if (publish)
		return `publish of \`${publish.commit.slice(0, 12)}\` ${publish.concert ? "running" : "queued"}`;
	return filed
		? `building the children ${refs(filed)}`
		: `slice \`${slice}\` running, attempt ${(attempts ?? 0) + 1} of ${ATTEMPTS}`;
}

/**
 * What the tick runs or queues next in `state`, one it owns, a queued build waiting on the open dependencies `waiting`.
 */
function tourMove(state: State, data: Data, waiting: readonly number[]) {
	if (INTAKE.includes(state)) return "triage queued";
	if (state === "ready-for-agent") {
		if (data.result?.children) return "filing the split's children";
		return waiting.length
			? `queued, waiting on ${refs(waiting)}`
			: "build queued";
	}
	if (state === "in-progress") return running(data);
	return "closing it";
}

/** Whether `data` leaves owner move `t` open: applying needs a parked concert, building again a spec to build. */
function allows(t: Transition, { parked, result }: Data) {
	if (t.event === "apply") return parked !== undefined;
	if (t.from !== "needs-info" || t.to !== "ready-for-agent") return true;
	if (result?.children !== undefined) return true;
	return result?.spec !== undefined && result.verdict !== "needs-info";
}

/** What waits on the maintainer in `state`, one where the owner moves. */
function waitsOn(state: State, data: Data) {
	if (state === "needs-approval")
		return data.result?.children
			? "the split awaits approval"
			: `${nameOf(data)} awaits approval`;
	if (state === "in-review") return "the PR awaits review";
	if (state === "needs-info") return "the question awaits an answer";
	if (state === "ready-for-human") return "the build by hand awaits";
	return "closing awaits";
}

const isState = (label: string) => STATES.some((s) => s === label);

const LABEL_HOW = "Label the issue with the choice.";

/**
 * How to take one of `moves`: on the forge, else by label, after a reply mentioning `@login` where a move follows one.
 */
const turnHow = (moves: readonly Option[], login: string) =>
	moves.every((m) => isState(m.label))
		? `${LABEL_HOW} Where it follows a reply, first reply \`@${login} …\` with the answer or a redirect.`
		: "Take the choice on the forge.";

/** The turn of `t` as `data` leaves it: a needs-info split's move to `ready-for-agent` files the children the comment shows. */
const turnOf = ({ from, to, turn }: Transition, data: Data): Option =>
	from === "needs-info" && to === "ready-for-agent" && data.result?.children
		? {
				label: "ready-for-agent",
				text: "file the split's children as shown, without answering the questions.",
			}
		: (turn as Option);

/**
 * Whose turn it is in `state`: the owner's moves `data` leaves open as bullets after a rule, closed by how to take
 * one, answered by mentioning `login`; else one bold line of the tick's move, a queued build waiting on the open
 * dependencies `waiting`.
 */
function turnLines(
	state: State,
	data: Data,
	login: string,
	waiting: readonly number[] = [],
) {
	const moves = TRANSITIONS.filter(
		(t) => t.from === state && t.actor === "owner" && allows(t, data),
	).flatMap((t) => (t.turn ? [turnOf(t, data)] : []));
	if (!moves.length)
		return [`**Tour manager's turn · ${tourMove(state, data, waiting)}**`, ""];
	return maintainerLines(waitsOn(state, data), moves, turnHow(moves, login));
}

/** The maintainer's turn after a rule: what `waits`, `moves` as bullets, then `how` to take one. */
const maintainerLines = (
	waits: string,
	moves: readonly Option[],
	how: string,
) => [
	RULE,
	"",
	`**Maintainer's turn · ${waits}**`,
	"",
	...moves.map(({ label, text }) =>
		optionLine({ label: `\`${label}\``, text }),
	),
	"",
	...closingLines(how),
	"",
];

/** The version of a spec no routed triage has written yet. */
const FIRST_VERSION = 1;
const versionOf = ({ version }: Data) => version ?? FIRST_VERSION;
/** What the spec comment calls `data`'s spec: a brief for a direct ruling's. */
const kindOf = ({ result }: Data) =>
	result?.spec && isBrief(result.spec) ? "Brief" : "Spec";
/** `data`'s spec by kind and version, as a sentence names it. */
const nameOf = (data: Data) =>
	`${kindOf(data).toLowerCase()} v${versionOf(data)}`;

/** The spec comment's heading: its kind and version, then the risk and any area of its result. */
function headingOf(data: Data) {
	const { result } = data;
	const labels = result
		? [`risk ${result.risk}`, ...(result.area ? [`area ${result.area}`] : [])]
		: [];
	return [`### ${kindOf(data)} v${versionOf(data)}`, ...labels].join(" · ");
}

/**
 * The spec comment for `data` in `state` (factory.md, Forge surfaces: Spec comment): the marker, then readable Markdown
 * ending in whose move it is, answered by mentioning `login`, then the one data line the tick reads back.
 */
export function commentOf(
	data: Data,
	state: State,
	login: string,
	waiting: readonly number[] = [],
): string {
	// JSON keeps `>` only inside strings, so escaping it keeps a `-->` in the data from closing the comment.
	const json = JSON.stringify(data).replaceAll(">", "\\u003e");
	const shown = [
		...(data.result ? proposalLines(data.result, data.filed ?? []) : []),
		...buildLines(data),
		...footLines(data),
	].map(inert);
	return [
		MARKER,
		"",
		headingOf(data),
		"",
		...shown,
		...turnLines(state, data, login, waiting),
		`<!-- maestro-tm-data ${json} -->`,
		"",
	].join("\n");
}

/** `body` as the ask the owner wrote, then the marker and the closing line linking spec comment `comment`. */
export const tracked = (body: string, comment: number, data: Data) =>
	`${exactAsk(body)}${SEPARATOR}${MARKER}\nTracked by Maestro Tour Manager · [${nameOf(data)}](#issuecomment-${comment})`;

const RULE = "---";

const asks = (count: number) =>
	`### Maestro asks · ${count} question${count === 1 ? "" : "s"}`;

/** `text` on one line, each run of whitespace one space, for a field set inside bold. */
const oneLine = (text: string) => text.replace(/\s+/g, " ").trim();

/** `text` continued under a list item or a quote opened by `prefix`. */
const continued = (text: string, prefix: string) =>
	text.replaceAll("\n", `\n${prefix}`);

const tipLines = ({ label, why }: NonNullable<Question["recommend"]>) => [
	"> [!TIP]",
	`> **Recommended: ${oneLine(label)}**, ${continued(why, "> ")}`,
	"",
];

const contextLines = (context: Question["context"]) => [
	"<details>",
	"<summary>Context</summary>",
	"",
	...context.map(
		(c) => `- **${oneLine(c.topic)}.** ${continued(c.text, "  ")}`,
	),
	"",
	"</details>",
	"",
];

/** Option `o` as a bullet: its label in bold, then its text. */
const optionLine = (o: Option) =>
	`- **${oneLine(o.label)}**: ${continued(o.text, "  ")}`;

/** The rule and the `<sub>` line saying `how` to answer, which close a question comment and the maintainer's turn. */
const closingLines = (how: string) => [RULE, "", `<sub>${how}</sub>`];

/** Question `q`, numbered `n`: its ask, then each of its lead, options, recommendation and context it has. */
const questionLines = (q: Question, n: number) => [
	`**Q${n} · ${oneLine(q.ask)}**`,
	"",
	...(q.lead ? [q.lead, ""] : []),
	...(q.options.length ? [...q.options.map(optionLine), ""] : []),
	...(q.recommend ? tipLines(q.recommend) : []),
	...(q.context.length ? contextLines(q.context) : []),
];

/**
 * A question comment (factory.md, Forge surfaces: Question comments): the marker, the heading, `questions` between
 * rules, `ahead` when given, then `how` to answer. Agent text in it is made inert.
 */
export const questionOf = (
	questions: readonly Question[],
	how: string,
	ahead?: string,
) =>
	[
		QUESTION,
		"",
		...[
			asks(questions.length),
			"",
			...questions.flatMap((q, i) => [RULE, "", ...questionLines(q, i + 1)]),
			...(ahead ? [ahead, ""] : []),
			...closingLines(how),
		].map(inert),
		"",
	].join("\n");

/** How to answer `questions`: a reply mentioning `@login` that names each, then `label`, re-triage's by default. */
export const replyHow = (
	questions: readonly Question[],
	login: string,
	label = "`needs-triage`",
) =>
	`Reply \`@${login} ${questions.map((_, i) => `Q${i + 1}: …`).join(", ")}\`, then label ${label}.`;

/** The line that frames the ask in a request: intent, which the spec overrides. */
export const ASK_LEAD =
	"The owner's original intent, as written before triage. Where the spec above disagrees with it, the spec holds.";

/** What `--request` takes: the number and title, the spec, then the ask under `ASK_LEAD`. */
export const requestOf = (
	{ number, title, body }: { number: number; title: string; body: string },
	spec: Spec,
) =>
	[
		`# #${number} ${title}`,
		"",
		...requestedLines(spec),
		"## The ask",
		"",
		ASK_LEAD,
		"",
		askOf(body),
		"",
	].join("\n");

/**
 * What a stack review's `--request` takes: the epic's number, title and ask, then its children, each child's commits
 * named by their `Refs: #N` line.
 */
export const reviewRequest = (
	{ number, title, body }: { number: number; title: string; body: string },
	children: readonly Child[],
	filed: readonly number[],
) =>
	[
		`# #${number} ${title}`,
		"",
		askOf(body),
		"",
		"## Children",
		"",
		...childLines(children, filed),
		"",
		// The epic's own number is a stack fix commit's.
		`The epic's commits end with ${[...filed, number].map((n) => `\`Refs: #${n}\``).join(", ")}. The range's other commits are other tickets', there as context only.`,
		"",
	].join("\n");

/** The comment recording stack review `id`'s `review` on its epic, then `outcome`, what became of its findings. */
export const reviewComment = (id: string, review: string, outcome: string) =>
	[`### Stack review · \`${id}\``, "", review.trim(), "", outcome, ""]
		.map(inert)
		.join("\n");

/** `request` with the files a restack's `fixed` of a batch reviewed at `head`, the only new work for the review to read. */
export const fixesRequest = (
	request: string,
	head: string,
	fixed: readonly string[],
) =>
	[
		request,
		"## Restack fixes",
		"",
		`This batch was already reviewed at ${head.slice(0, 12)}. It was restacked onto a newer main since, and only the conflict resolutions in these files are new; review those, and take the rest as context.`,
		"",
		...fixed.map((f) => `- ${f}`),
		"",
	].join("\n");

/**
 * The comment showing the `diff` restack `id` fixed conflicts with, which no review reads, posted before the push of
 * the batch at `head` onto `main`. Agent text in it is made inert.
 */
export const restackComment = (
	id: string,
	head: string,
	main: string,
	diff: string,
) =>
	[
		`### Restack fix · \`${id}\``,
		"",
		`Restacking ${head.slice(0, 12)} onto ${main.slice(0, 12)} resolved conflicts with this small fix, so the stack review does not run again. It is posted before the push, so a push that fails leaves it standing:`,
		"",
		fenced(diff.trim(), "diff"),
		"",
	]
		.map(inert)
		.join("\n");

/**
 * The comment saying stack fix `id` landed on the batch PR as `commit`, with the `notice` that holds its PR a draft when
 * it has one. Agent text in it is made inert.
 */
export const stackFixComment = (id: string, commit: string, notice?: string) =>
	[
		`### Stack fix · \`${id}\``,
		"",
		`Landed as ${commit.slice(0, 12)}, a new commit on the batch. The stack review reads the whole batch again.`,
		...(notice?.trim() ? ["", notice.trim()] : []),
		"",
	]
		.map(inert)
		.join("\n");

export type Change = { heading: string; body?: string };

/** `request` followed by each of `changes` under its `##` heading (factory.md, Rules, Build: Encore). */
export const encoreRequest = (request: string, changes: readonly Change[]) =>
	[
		request,
		...changes.map(({ heading, body }) =>
			body?.trim() ? `## ${heading}\n\n${body.trim()}\n` : `## ${heading}\n`,
		),
	].join("\n");

/**
 * A claim's measurement: a sentence, a row per case, the differences the script ignored as the change intends, and what
 * it did not cover.
 */
export type ProofRow = {
	what: string;
	before: string;
	after: string;
	/** What does not fit in a cell, such as why the row reads as it does: a footnote under the table. */
	note?: string;
};
export type ProofResult =
	| {
			result: string;
			rows: ProofRow[];
			ignored: string[];
			notCovered: string[];
	  }
	| { notMeasured: string };

/** What the slice's prover left. */
export type Proof = {
	/** Each claim's result, by the claim's number from 1; a claim the prover could not measure holds `notMeasured`. */
	results: Readonly<Record<number, ProofResult>>;
	/** The prover's script files, `prove.sh` first. */
	scripts: readonly { name: string; text: string }[];
};

/**
 * What a landed slice's PR says: `spend` holds each slice concert of the issue, oldest first, `upheld` the review's
 * upheld findings as a Markdown list, and `pr` the body the slice's writer wrote.
 */
export type Landed = {
	issue: number;
	spend: readonly Spend[];
	risk: Risk;
	upheld?: string;
	result: Triage;
	pr?: string;
	/** The draft notice, which opens the body. */
	notice?: string;
	/** Whether another attempt takes the upheld findings, which the body says under the notice. */
	interim?: boolean;
	/** Which of the change's tests fail on the base, when the concert ran the check. */
	guards?: Guards;
	/** What the slice's prover left, held against the spec's claims. */
	proof?: Proof;
	/** The transcripts the change moved, their pictures attached to the PR. */
	moved?: readonly Moved[];
	/** The paths the change touches, to hold against the spec's `touches`. */
	touched?: readonly string[];
	/** The agents of the last review round. */
	reviewers?: readonly Reviewer[];
	/** The issue's title, which a body the tick builds gives as what was asked. */
	title?: string;
	/** A tiny change in full, which stands in for the writer's account in the body the tick builds. */
	diff?: string;
};

const THOUSAND = 1_000;
const MILLION = 1_000_000;
const SIGNIFICANT = 3;
const MS_PER_SECOND = 1_000;
const SECONDS_PER_MINUTE = 60;
const MINUTES_PER_HOUR = 60;

const round = (n: number) => `${Number(n.toPrecision(SIGNIFICANT))}`;

/**
 * `n` tokens to three significant digits, as `999`, `1k`, `957k` or `1.37M`. `compact` of `@maestro/ir` rounds
 * otherwise.
 */
export function shorthand(n: number) {
	if (n < THOUSAND) return `${n}`;
	const thousands = round(n / THOUSAND);
	return Number(thousands) < THOUSAND
		? `${thousands}k`
		: `${round(n / MILLION)}M`;
}

/** `ms` as `45s`, `12m` or `1h5m`, rounded to the second, minute or minute. */
export function elapsed(ms: number) {
	const seconds = Math.round(ms / MS_PER_SECOND);
	if (seconds < SECONDS_PER_MINUTE) return `${seconds}s`;
	const minutes = Math.round(seconds / SECONDS_PER_MINUTE);
	return minutes < MINUTES_PER_HOUR
		? `${minutes}m`
		: `${Math.floor(minutes / MINUTES_PER_HOUR)}h${minutes % MINUTES_PER_HOUR}m`;
}

const sum = (rows: readonly Spend[], by: (s: Spend) => number) =>
	rows.reduce((total, s) => total + by(s), 0);
/** The token total of `rows`, weighed by price as the record weighs it: their summed kinds, rounded once. */
export const tokenTotal = (rows: readonly Spend[]) =>
	tokensOf({
		tokens_in: sum(rows, (s) => s.input),
		tokens_out: sum(rows, (s) => s.output),
		tokens_cache_read: sum(rows, (s) => s.cacheRead),
		tokens_cache_write: sum(rows, (s) => s.cacheWrite),
	});

const FINDING = /^- /gm;

/** The review's `upheld` findings as written, none when it left none: absent, or a `None.` body. */
export function unresolvedOf(upheld?: string) {
	const found = upheld?.trim();
	return found?.match(FINDING) ? found : undefined;
}

const reviewLine = ({ upheld }: Landed) =>
	`Review: ${unresolvedOf(upheld) === undefined ? "upheld none" : "findings upheld"}`;

const cell = (text: string) => oneLine(text).replaceAll("|", "\\|");

const paths = (found: readonly string[]) =>
	found.map((p) => `\`${p}\``).join(", ");

/** The end of a folded record on a PR: a blank line when open, since the forge draws none between two folds. */
const FOLD_END = ["<br>", "", "</details>", ""];

/**
 * A test file, a transcript a test writes, a `test-support.ts` file or a file under `fixtures/`: the tester's to
 * choose, so no spec plans it.
 */
export const isTest = (path: string) =>
	/\.test\.[a-z]+$|(^|\/)(transcripts|fixtures)\/|(^|\/)test-support\.ts$/.test(
		path,
	);

/**
 * The change held against the plan, folded: the paths the spec planned that it left alone, and those it touches that
 * the spec did not plan, tests apart. None when the spec planned no path or the concert's record names none touched.
 */
function planRecord({ result, touched }: Landed) {
	const planned = result.spec?.touches ?? [];
	if (!planned.length || !touched) return [];
	const left = planned.filter((p) => !touched.includes(p));
	const added = touched.filter((p) => !planned.includes(p) && !isTest(p));
	const kept = planned.length - left.length;
	return [
		`<details><summary>Plan: touches ${kept} of ${planned.length} planned ${planned.length === 1 ? "path" : "paths"}, ${added.length} unplanned</summary>`,
		"",
		`- Planned, not touched: ${left.length ? paths(left) : "none"}`,
		`- Touched, not planned: ${added.length ? paths(added) : "none"}`,
		"",
		...FOLD_END,
	];
}

/** The agents of the last review round, folded: a row per agent with how it settled. None when the record names none. */
function reviewRecord(landed: Landed) {
	const { reviewers = [] } = landed;
	if (!reviewers.length) return [];
	const rows = reviewers.map(
		(r) =>
			`| ${cell(r.name)} | ${cell(r.runtime)} | ${cell([r.status, r.reason].filter(Boolean).join(": "))} |`,
	);
	return [
		`<details><summary>${reviewLine(landed)}</summary>`,
		"",
		"The agents of the last review round. A lens that raises findings settles `rejected`; the consolidator, when one sat, rules on them.",
		"",
		"| Agent | Runtime | Settled |",
		"| --- | --- | --- |",
		...rows,
		"",
		...FOLD_END,
	];
}

/** The line an interim PR opens with, under its draft notice. */
const INTERIM =
	"Interim: the next attempt takes the upheld findings and rewrites this PR.";

/**
 * Whether a slice whose review left `upheld` findings is interim: one of the ticket's attempts is left to take them,
 * once this slice spends its own on top of the `attempts` already spent.
 */
export const isInterim = (upheld: string | undefined, attempts = 0) =>
	unresolvedOf(upheld) !== undefined && attempts + 1 < ATTEMPTS;

/** The findings the review left upheld after its last fix round, folded under their count; none when it left none. */
function findingsRecord({ upheld }: Landed) {
	const found = unresolvedOf(upheld);
	return found
		? [
				`<details><summary>Findings: ${found.match(FINDING)?.length} upheld</summary>`,
				"",
				found,
				"",
				...FOLD_END,
			]
		: [];
}

/** `text` as one code span: a backtick would end it, so it is swapped for a quote. */
const code = (text: string) => `\`${oneLine(text).replaceAll("`", "'")}\``;

/** `singular` when `n` is 1, else `plural`. */
const one = (n: number, singular: string, plural: string) =>
	n === 1 ? singular : plural;

/**
 * The visible line on the change's new or edited tests: how many fail on the base and pass here, how many new ones do
 * not load there, and how many new ones pass on both; the fold names them. None when the check found no test to sort.
 */
function testsLine({ guards }: Landed) {
	if (!guards) return [];
	const { red, unloaded, green } = guards;
	if (!red.length && !unloaded.length && !green.length) return [];
	const parts = [
		red.length
			? `${red.length} new or edited ${one(red.length, "test fails on the base and passes", "tests fail on the base and pass")} here.`
			: "No new or edited test fails on the base.",
		unloaded.length &&
			`${unloaded.length} ${one(unloaded.length, "does", "do")} not load on the base.`,
		green.length &&
			`${green.length} new ${one(green.length, "test passes", "tests pass")} on both.`,
	];
	return [`**Tests:** ${parts.filter(Boolean).join(" ")}`, ""];
}

/** The tests of `testsLine`, folded by group under the count that fail on the base; none when it shows no line. */
function testsRecord(landed: Landed) {
	if (!testsLine(landed).length || !landed.guards) return [];
	const group = (title: string, tests: Test[]) =>
		tests.length
			? [
					`${title}:`,
					"",
					...list(tests.map((t) => code(`${t.file}: ${t.name}`))),
					"",
				]
			: [];
	const { red, unloaded, green } = landed.guards;
	return [
		`<details><summary>Tests: ${red.length} ${one(red.length, "fails", "fail")} on the base</summary>`,
		"",
		...group("Fail on the base and pass here", red),
		...group("Do not load on the base, and are new", unloaded),
		...group("Pass on both, and are new", green),
		...FOLD_END,
	];
}

const PROOF_ROWS = 6;
const CELL_MAX = 60;
const SENTENCE_MAX = 200;
const NOTE_MARKS = ["¹", "²", "³", "⁴", "⁵", "⁶"];

/** `text` on one line, cut to `max` characters with an ellipsis. Sandbox text, so no line break or pipe survives. */
const clipped = (text: string, max: number) => {
	const one = oneLine(text);
	return one.length > max ? `${one.slice(0, max - 1)}…` : one;
};

const cells = (...texts: string[]) =>
	`| ${texts.map((t) => clipped(t, CELL_MAX).replaceAll("|", "\\|")).join(" | ")} |`;

/** Claim `n`'s measurement: its result in bold, a table of up to PROOF_ROWS rows, then the ignored and not covered lines. */
function resultBlock(n: number, measured: ProofResult) {
	if ("notMeasured" in measured)
		return [
			`**P${n}:** not measured`,
			"",
			clipped(measured.notMeasured, SENTENCE_MAX),
		];
	const { result, rows, ignored, notCovered } = measured;
	const shown = rows.slice(0, PROOF_ROWS);
	const noted = shown.filter((r) => r.note?.trim());
	// A noted row's label keeps room for its mark, so the cut never takes the mark.
	const what = (r: ProofRow) => {
		const i = noted.indexOf(r);
		return i < 0 ? r.what : `${clipped(r.what, CELL_MAX - 1)}${NOTE_MARKS[i]}`;
	};
	const listed = (lead: string, items: string[]) =>
		items.length
			? [
					"",
					`${lead}: ${items.map((i) => clipped(i, SENTENCE_MAX)).join("; ")}.`,
				]
			: [];
	return [
		`**P${n}: ${clipped(result, SENTENCE_MAX)}**`,
		...(rows.length
			? [
					"",
					"| | Before | After |",
					"| --- | --- | --- |",
					...shown.map((r) => cells(what(r), r.before, r.after)),
				]
			: []),
		...(noted.length ? [""] : []),
		...noted.map((r, i) => `${i + 1}. ${clipped(r.note ?? "", SENTENCE_MAX)}`),
		...listed("Ignored, as the change intends", ignored),
		...listed("Not covered", notCovered),
	];
}

/** Claim `n`'s result, or `not measured` when the prover left none. */
function claimBlock({ proof }: Landed, n: number) {
	const measured = proof?.results[n];
	return measured ? resultBlock(n, measured) : [`**P${n}:** not measured`];
}

/** The spec's claims the writer did not place, in order, each with its result. None when no claim is left to show. */
function leftClaims(landed: Landed, placed: ReadonlySet<string>) {
	return (landed.result.spec?.proof ?? [])
		.map((_, i) => i + 1)
		.filter((n) => !placed.has(claimKey(n)))
		.flatMap((n) => ["", ...claimBlock(landed, n)])
		.slice(1);
}

/** The spec's hand runs the writer did not place, as task items the owner ticks. */
function leftRuns(landed: Landed, placed: ReadonlySet<string>) {
	return (landed.result.spec?.byHand ?? [])
		.map((h, i) => [handKey(i + 1), h] as const)
		.filter(([key]) => !placed.has(key))
		.map(([key, h]) => handItem(key, h));
}

const SCRIPT_LANGUAGES = ["sh", "py", "ts", "js", "json"];

/** The scripts that made the proof, folded, each under its name; none when the spec has no claims or the prover left no script. */
function proofRecord({ result, proof }: Landed) {
	if (!result.spec?.proof?.length || !proof?.scripts.length) return [];
	return [
		"<details><summary>How it was measured</summary>",
		"",
		...proof.scripts.flatMap(({ name, text }) => {
			const extension = name.split(".").pop() ?? "";
			return [
				`\`${name}\``,
				"",
				fenced(text, SCRIPT_LANGUAGES.includes(extension) ? extension : "text"),
				"",
			];
		}),
		...FOLD_END,
	];
}

/** The most non-blank lines the writer's body shows outside its `<details>` blocks. */
const VISIBLE_MAX = 40;

/** How many `<details>` folds `line` opens and closes. */
const foldTags = (line: string): [number, number] => [
	(line.match(/<details/g) ?? []).length,
	(line.match(/<\/details>/g) ?? []).length,
];

type Section = { lines: string[]; visible: number };

/**
 * `pr` cut at its `## ` headings, each with its visible lines: the non-blank ones outside a `<details>` fold. A fence
 * hides its contents from the cut and from the folds: a heading or a tag inside one counts as text.
 */
function sectionsOf(pr: string) {
	const sections: Section[] = [{ lines: [], visible: 0 }];
	let fenced = false;
	let depth = 0;
	for (const line of pr.split("\n")) {
		const fence = line.trim().startsWith("```");
		const plain = !fenced && !fence;
		const [opens, closes] = plain ? foldTags(line) : [0, 0];
		const heading = plain && depth === 0 && line.startsWith("## ");
		if (heading) sections.push({ lines: [], visible: 0 });
		const section = sections.at(-1) as Section;
		section.lines.push(line);
		depth += opens;
		if (depth === 0 && line.trim()) section.visible++;
		depth -= closes;
		fenced = fenced !== fence;
	}
	return sections.filter((section) => section.lines.length);
}

/** The line that opens the fold of the writer's sections past the cap. */
const WRITER_FOLD = "<details><summary>More from the writer</summary>";

/**
 * The writer's `pr` within VISIBLE_MAX visible lines: its `## ` sections in order while they fit, the first always, the
 * rest folded after them under "More from the writer". A body within the cap is unchanged.
 */
function capped(pr: string) {
	const [first, ...rest] = sectionsOf(pr) as [Section, ...Section[]];
	const totals: number[] = [];
	let running = first.visible;
	for (const { visible } of rest) {
		running += visible;
		totals.push(running);
	}
	const over = totals.findIndex((total) => total > VISIBLE_MAX);
	if (over < 0) return pr;
	const trim = (sections: Section[]) =>
		sections.map((s) => s.lines.join("\n").trimEnd());
	const fold = [
		WRITER_FOLD,
		"",
		...trim(rest.slice(over)).flatMap((section) => [section, ""]),
		...FOLD_END,
	];
	return [...trim([first, ...rest.slice(0, over)]), fold.join("\n")]
		.join("\n\n")
		.trimEnd();
}

/** A writer's Merge line, its door and blast radius grouped: up to the full stop that ends them, or the line's end. */
const MERGE = /^(\*\*Merge:\*\*.*?)(?=\. |\.?$)/;

/** The index of the Merge line among `lines` that shows: outside a fence and above the writer's fold; -1 when none. */
function shownMerge(lines: readonly string[]) {
	let fenced = false;
	for (const [i, line] of lines.entries()) {
		if (line === WRITER_FOLD) return -1;
		const fence = line.trim().startsWith("```");
		if (!fenced && !fence && MERGE.test(line)) return i;
		fenced = fenced !== fence;
	}
	return -1;
}

/**
 * The risk when the writer shows no `merge` line to carry it, then the planner's contract as the one-way door unless
 * that line calls the door one-way: the plan's line shows only when they differ.
 */
function dangerLine({ risk, result }: Landed, merge?: string) {
	const door = merge?.startsWith("**Merge:** one-way door")
		? undefined
		: result.contract;
	return [
		...(merge === undefined ? [`**Risk:** ${risk}`, ""] : []),
		...(door ? [`**One-way door:** ${oneLine(door)}`, ""] : []),
	];
}

/** The spend table: a row per concert, a build or an encore as its record says, then the total. */
function spendLines(spend: readonly Spend[]) {
	const row = (cells: readonly string[]) => `| ${cells.join(" | ")} |`;
	return [
		row(["Concert", "Time", "Tokens", "In", "Cache r/w", "Out"]),
		row(["-------", "----", "------", "--", "---------", "---"]),
		...spend.map((s) =>
			row([
				`\`${s.short}\` ${s.encore ? "encore" : "build"}`,
				elapsed(s.elapsedMs),
				shorthand(tokenTotal([s])),
				shorthand(s.input),
				`${shorthand(s.cacheRead)} / ${shorthand(s.cacheWrite)}`,
				shorthand(s.output),
			]),
		),
		row([
			"**Total**",
			elapsed(sum(spend, (s) => s.elapsedMs)),
			shorthand(tokenTotal(spend)),
			"",
			"",
			"",
		]),
	];
}

const closing = ({ issue, result }: Landed) =>
	`Closes #${issue}${result.related?.length ? ` · relates to ${refs(result.related)}` : ""}`;

/** A marker line where the writer places a piece of evidence, by its key. */
const EVIDENCE = /^<!-- evidence: (.+?) -->$/;

/** The keys a marker names: a claim or hand run by its number, the tests line, a moved transcript by its name. */
const claimKey = (n: number) => `P${n}`;
const TESTS_KEY = "tests";
const handKey = (n: number) => `H${n}`;
const seenKey = (name: string) => `seen ${name}`;

/** A hand run as one line: the command, then what it shows. */
const handLine = ({ run, shows }: HandRun) =>
	`${run.replace(/\.$/, "")}. It shows: ${shows}`;

/** A hand run as a task item the owner ticks once it ran. */
const handItem = (key: string, h: HandRun) =>
	`- [ ] **${key}** ${continued(handLine(h), "  ")}`;

/** The evidence a writer may place, by its marker's key. */
function evidenceOf(landed: Landed) {
	const joined = (lines: readonly string[]) => lines.join("\n").trimEnd();
	const tests = testsLine(landed);
	return new Map<string, string>([
		...(landed.result.spec?.proof ?? []).map(
			(_, i) => [claimKey(i + 1), joined(claimBlock(landed, i + 1))] as const,
		),
		...(landed.result.spec?.byHand ?? []).map(
			(h, i) => [handKey(i + 1), handItem(handKey(i + 1), h)] as const,
		),
		...(tests.length ? [[TESTS_KEY, joined(tests)] as const] : []),
		...(landed.moved ?? []).map(
			(m) => [seenKey(m.name), joined(seenBlock(m))] as const,
		),
	]);
}

/**
 * `pr` with the first marker of each piece of `evidence` swapped for it, set apart by one blank line so a table renders,
 * and the keys placed. A marker naming no evidence, or evidence already placed, stays a comment the forge hides.
 */
function place(pr: string, evidence: ReadonlyMap<string, string>) {
	const placed = new Set<string>();
	const lines = pr.split("\n");
	const swaps = lines.map((line) => {
		const key = EVIDENCE.exec(line.trim())?.[1];
		const found = key === undefined ? undefined : evidence.get(key);
		if (key === undefined || found === undefined || placed.has(key))
			return undefined;
		placed.add(key);
		return found;
	});
	const blank = (i: number) =>
		swaps[i] === undefined && (lines[i] ?? "").trim() === "";
	// One blank line on each side: none added beside a blank line, and none after a block that the next one pads.
	const text = lines
		.map((line, i) => {
			const found = swaps[i];
			if (found === undefined) return line;
			const after = blank(i + 1) || swaps[i + 1] !== undefined;
			return `${blank(i - 1) ? "" : "\n"}${found}${after ? "" : "\n"}`;
		})
		.join("\n");
	return { text, placed };
}

type Placed = ReturnType<typeof place>;

/**
 * The writer's body, capped to VISIBLE_MAX lines, its evidence placed and the risk on the Merge line it shows; then the
 * tests line unless the writer placed it, `dangerLine`, then the folds: the tests, findings upheld, the plan, the review's agents and the spend under its total; the closing line last.
 */
function writtenBody(landed: Landed, { text, placed }: Placed) {
	const { spend } = landed;
	const total = `${elapsed(sum(spend, (s) => s.elapsedMs))}, ${shorthand(tokenTotal(spend))} tokens`;
	const lines = text.split("\n");
	const at = shownMerge(lines);
	const merge = lines[at];
	if (merge !== undefined)
		lines[at] = merge.replace(MERGE, `$1 · ${landed.risk} risk`);
	return [
		lines.join("\n"),
		"",
		...(placed.has(TESTS_KEY) ? [] : testsLine(landed)),
		...dangerLine(landed, merge),
		...leftOver(landed, placed),
		...proofRecord(landed),
		...testsRecord(landed),
		...findingsRecord(landed),
		...planRecord(landed),
		...reviewRecord(landed),
		`<details><summary>Spend: ${total}</summary>`,
		"",
		...spendLines(spend),
		"",
		...FOLD_END,
		closing(landed),
	].join("\n");
}

/**
 * The PR body of a landed slice (factory.md, Rules, Landing and PRs: PRs): the draft notice, then the writer's body
 * with the tick's lines and folds, those it did not place among them, else `builtBody`.
 */
export function pullBody(landed: Landed) {
	// The cap counts the writer's own lines: its evidence is placed after.
	const written = landed.pr
		? place(capped(landed.pr), evidenceOf(landed))
		: undefined;
	return [
		landed.notice,
		landed.interim && INTERIM,
		written ? writtenBody(landed, written) : builtBody(landed),
	]
		.filter(Boolean)
		.join("\n\n");
}

/** A landed child's part of its split's PR body: its `text`, and whether its own landing was a `draft`. */
export type ChildSection = { text: string; draft: boolean };

/** The marker line that opens a child's section of a split's PR body. */
const SECTION = /^<!-- batch #(\d+)( draft)? -->\n/m;

/** The sections of a split's PR `body`, by child. */
export function childSectionsOf(body: string) {
	const parts = body.split(new RegExp(SECTION.source, "gm"));
	const sections = new Map<number, ChildSection>();
	for (let i = 1; i < parts.length; i += 3)
		sections.set(Number(parts[i]), {
			draft: parts[i + 1] !== undefined,
			text: (parts[i + 2] ?? "").trim(),
		});
	return sections;
}

/** A split's PR body: each landed child of `filed` in that order, its section under its marker. */
export const batchBody = (
	sections: ReadonlyMap<number, ChildSection>,
	filed: readonly number[],
) =>
	filed
		.flatMap((n) => {
			const section = sections.get(n);
			return section
				? [
						`<!-- batch #${n}${section.draft ? " draft" : ""} -->\n${section.text}`,
					]
				: [];
		})
		.join("\n\n");

/**
 * A transcript the change moved: its text `diff` and its `picture`, each when the sandbox drew it. The picture is the
 * URL the forge serves it at, or why the forge refused it.
 */
export type Moved = {
	name: string;
	diff?: string;
	picture?: string | { refused: string };
};

const SEEN_DIFF_MAX = 200;

/** The details block of one moved transcript, or a line pointing to the Files tab when its diff is too long. */
function seenText({ name, diff }: Moved) {
	const text = diff?.trimEnd();
	// A change of color alone leaves an empty diff.
	if (!text) return [];
	if (text.split("\n").length > SEEN_DIFF_MAX)
		return [
			`${name} as text: over ${SEEN_DIFF_MAX} lines, see the transcript in the Files tab.`,
		];
	return [
		`<details><summary>${name} as text</summary>`,
		"",
		fenced(text, "diff"),
		"",
		"</details>",
	];
}

/** A moved transcript's picture, or the forge's reason where it refused it; none when the sandbox drew none. */
function pictureLines({ name, picture }: Moved) {
	if (!picture) return [];
	return typeof picture === "string"
		? [`![${name}](${picture})`, ""]
		: [
				`The forge refused the picture of ${name}: ${oneLine(picture.refused)}`,
				"",
			];
}

/** One moved transcript: its picture, then its text diff. */
const seenBlock = (m: Moved) => [...pictureLines(m), ...seenText(m)];

/**
 * The evidence the writer placed nowhere, each kind in a fold of its own: the claims, but on a tiny change whose diff
 * stands in for them, the hand runs and the moved transcripts.
 */
function leftOver(landed: Landed, placed: ReadonlySet<string>) {
	const runs = leftRuns(landed, placed);
	return [
		...fold(
			"Proof",
			landed.diff === undefined ? leftClaims(landed, placed) : [],
		),
		...fold(`By hand: ${runs.length} to run`, runs),
		...fold(
			"What the user sees",
			seenLines(
				(landed.moved ?? []).filter((m) => !placed.has(seenKey(m.name))),
			),
		),
	];
}

/** `lines` folded under `summary`, a blank line after it so their Markdown renders; none when there are none. */
const fold = (summary: string, lines: readonly string[]) =>
	lines.length
		? [`<details><summary>${summary}</summary>`, "", ...lines, "", ...FOLD_END]
		: [];

/** The `moved` transcripts, by name, each a picture then its text; none when none moved. */
function seenLines(moved: readonly Moved[]) {
	if (!moved.length) return [];
	const shown = [...moved].sort((a, b) => (a.name < b.name ? -1 : 1));
	const lines = [
		"The transcripts this change moved, the base's on the left, drawn in the concert's sandbox by `just pictures`.",
		...shown.flatMap((m) => ["", ...seenBlock(m)]),
	];
	return lines.slice(0, lines.findLastIndex((line) => line !== "") + 1);
}

/** The PR body built from the tick's data alone, in the writer's layout: what was asked, then a tiny change in full. */
function builtBody(landed: Landed) {
	const { result, title, diff } = landed;
	const text = [
		"## Verdict",
		"",
		`**Asked:** ${oneLine(title ?? result.spec?.subject ?? "")}`,
		...(diff === undefined
			? []
			: ["", fenced(diff, "diff"), "", "A tiny change runs no proof."]),
	].join("\n");
	return writtenBody(landed, { text, placed: new Set<string>() });
}

const FINGERPRINT_HEX = 12;
const TITLE_MAX = 80;

/**
 * The line that marks a filed report: the first 12 hex of SHA-256 over its text lower-cased, whitespace runs folded to
 * one space and trimmed.
 */
export function fingerprintLine(text: string) {
	const folded = text.toLowerCase().replace(/\s+/g, " ").trim();
	const hex = new Bun.CryptoHasher("sha256").update(folded).digest("hex");
	return `<!-- factory-fingerprint ${hex.slice(0, FINGERPRINT_HEX)} -->`;
}

/** The title and body of a report issue on `text`, found by the slice of issue `found`. */
export function reportIssue(text: string, found: number) {
	const first = text.trim().split("\n")[0] ?? "";
	const title =
		first.length > TITLE_MAX ? `${first.slice(0, TITLE_MAX - 1)}…` : first;
	const body = [
		`Found by #${found}`,
		"",
		text.trim(),
		"",
		fingerprintLine(text),
	];
	return { title, body: body.join("\n") };
}

/** A proposal as the tick reads it, `kind` and `reports` filled in where an older output leaves them out. */
export type Parsed = Required<Proposal>;
export type Masterclass = { proposals: Parsed[] };

const isProposals = (v: unknown): v is Parsed[] =>
	Array.isArray(v) &&
	v.every(
		(p) =>
			isJson(p) &&
			isString(p.target) &&
			isString(p.title) &&
			isString(p.body) &&
			KINDS.some((k) => k === p.kind) &&
			isStrings(p.lessons) &&
			isStrings(p.reports) &&
			isStrings(p.concerts) &&
			isNumbers(p.after),
	);

/** `p` with what an older masterclass output leaves out: no concerts, the `enhancement` kind, no reports, no `after`. */
const defaulted = (p: unknown) =>
	isJson(p)
		? {
				...p,
				after: p.after ?? [],
				concerts: p.concerts ?? [],
				kind: p.kind ?? "enhancement",
				reports: p.reports ?? [],
			}
		: p;

/**
 * `value` as a masterclass output.
 * @throws Error naming the field that is missing or malformed.
 */
export function parseMasterclass(value: unknown): Masterclass {
	if (!isJson(value))
		throw new Error("the masterclass output is not an object");
	return {
		proposals: field(
			{
				proposals: Array.isArray(value.proposals)
					? value.proposals.map(defaulted)
					: value.proposals,
			},
			"proposals",
			isProposals,
			"a list of proposals",
		),
	};
}

/** The line that marks a filed proposal, over its target, title and body. */
export const proposalLine = (p: Proposal) =>
	fingerprintLine(`${p.target}\n${p.title}\n${p.body}`);

const PROPOSAL_MOVES: readonly Option[] = [
	{ label: "needs-triage", text: "specify and build it." },
	{ label: "wontfix", text: "drop it." },
];

/**
 * The title and body of the issue proposal `p` is filed as: the ask, its agent text made inert and its fingerprint
 * last, then the marker and the maintainer's turn.
 */
export function proposalIssue(p: Omit<Proposal, "kind">) {
	const reports = p.reports ?? [];
	const ask = [
		`Target: \`${p.target}\``,
		"",
		p.body.trim(),
		"",
		`Concerts: ${p.concerts.length}${p.concerts.length ? ` (${p.concerts.join(", ")})` : ""}`,
		...(p.lessons.length
			? ["", "## Lessons", "", ...p.lessons.map((l) => `- ${l}`)]
			: []),
		...(reports.length
			? ["", "## Obstacles and sightings", "", ...reports.map((r) => `- ${r}`)]
			: []),
	].map(inert);
	const turn = maintainerLines(
		"the proposal awaits approval",
		PROPOSAL_MOVES,
		LABEL_HOW,
	);
	return {
		title: inert(p.title),
		body: [[...ask, "", proposalLine(p)].join("\n"), MARKER, turn.join("\n")]
			.join(SEPARATOR)
			.trimEnd(),
	};
}
