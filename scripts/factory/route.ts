import { KINDS, type Promotion as Proposal } from "@maestro/classics";
import { sha256Hex } from "@maestro/core";
import { tokensOf, validator } from "@maestro/ir";
import type { Comment } from "../../.maestro/forge";
import { isJson, type Json } from "../../.maestro/json";
import type { Risk } from "../../.maestro/triage/risk";
import {
	type Child,
	type OwnerCheck,
	type Question,
	type Spec,
	Triage,
	type Verdict,
} from "../../.maestro/triage/schemas";
import {
	childBody,
	fencedLines,
	withoutByHand,
} from "../../.maestro/triage/spec-body";
import type { Guards, Test } from "../guards";
import type { ExportDelta, Health } from "../shape";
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

export type Point = { lead: string; points: string[] };
// Each figure kind of `.maestro/prompts/_figures.md`, and the fence its source is shown in.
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
/** `notes` holds what each superscript in `source` points at, in order. */
export type Figure = {
	kind: FigureKind;
	caption: string;
	source: string;
	notes: string[];
};
export type { Child, Spec, Triage };
export type Option = Question["options"][number];

/**
 * `head` is the slice's commit, merged onto `main`; `deletedOnto` and `deletedInHead` are the paths that merge holds
 * with one side's deletion. `batch` marks a merge onto a split's PR head.
 */
export type LandingConflict = {
	main: string;
	head: string;
	batch?: true;
	deletedOnto: string[];
	deletedInHead: string[];
};

/**
 * `main` is the one the restack replays onto, which no other restack tries again. `fixed` holds the files a large fix
 * changed in a batch whose stack review had passed, until the review of just those fixes starts.
 */
export type Restack = {
	head: string;
	main: string;
	concert?: string;
	fixed?: string[];
};

/** `running.head` is recorded before the concert starts and `running.commit` before the push. */
export type StackFix = {
	attempts: number;
	running?: { head: string; concert?: string; commit?: string };
	routed?: string[];
	draft?: true;
	/** Set once the findings were filed as issues for want of an open tip, so no fix starts for them. */
	filed?: true;
};

/** `build` is the concert that made the landing's `commit`; `concert` publishes it once started. */
export type Publish = { commit: string; build: string; concert?: string };

type TriageData = {
	triage?: string;
	read?: number;
	version?: number;
	specBase?: string;
	approved?: number;
	/** `askHashOf` the body `result` was recorded with; absent on an older record. */
	askHash?: string;
	/** `askHashOf` the body the running triage was given. */
	triageAskHash?: string;
	result?: Triage;
	pending?: true;
	filed?: number[];
};

type BuildData = {
	slice?: string;
	attempts?: number;
	failure?: string;
	parked?: string;
	encore?: string;
	review?: number;
	/** The reviews and replies builds were told that no PR has taken yet, which a fresh slice is told again. */
	told?: Change[];
	revisionBase?: string;
	/** The batch PR head the last build stands on, which its push takes as its lease. */
	head?: string;
};

type LandingData = {
	conflicted?: string[];
	conflict?: LandingConflict;
	checked?: string;
	publish?: Publish;
	unresolved?: true;
};

type StackData = {
	stackReview?: string;
	reviewHead?: string;
	findings?: string;
	restack?: Restack;
	stackFix?: StackFix;
};

/** The tick's state for one issue, stored flat in its spec comment (factory.md, Forge surfaces: Data). */
export type Data = {
	concert?: string;
	/** What a build whose slice is starting will record, for a tick cut before it recorded it. */
	starting?: Data;
} & TriageData &
	BuildData &
	LandingData &
	StackData;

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

const isChanges = (v: unknown): v is Change[] =>
	Array.isArray(v) &&
	v.every(
		(c) =>
			isJson(c) &&
			isString(c.heading) &&
			(c.body === undefined || isString(c.body)),
	);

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

function upgradeSpec(value: unknown): unknown {
	if (!isJson(value)) return value;
	const { steps: _steps, acceptance: _acceptance, ...rest } = value;
	return { decisions: [], excluded: [], ...rest };
}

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
 * Upgrades what earlier ticks stored.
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

export const relabelled = (
	labels: readonly string[],
	scopes: readonly string[],
	added: readonly string[],
) => [
	...labels.filter((l) => !scopes.some((s) => l.startsWith(`${s}/`))),
	...added,
];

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

function exactAsk(body: string) {
	const above = body.split(MARKER)[0] ?? "";
	return body.includes(MARKER) && above.endsWith(SEPARATOR)
		? above.slice(0, -SEPARATOR.length)
		: above;
}

export const askOf = (body: string) => exactAsk(body).trimEnd();

export const askHashOf = (body: string) => sha256Hex(askOf(body));

const opensWith = (marker: string) => (comment: Pick<Comment, "body">) =>
	comment.body.split("\n")[0]?.trimEnd() === marker;
const isFactory = opensWith(MARKER);
const isQuestion = opensWith(QUESTION);

export const specCommentOf = <T extends Comment>(comments: readonly T[]) =>
	comments.find(isFactory);

export const repliesOf = (comments: readonly Comment[], read = 0) =>
	comments
		.filter((c) => !isFactory(c) && c.id > read)
		.sort((a, b) => a.id - b.id);

export const isAsked = (comment: Comment, login: string) =>
	isQuestion(comment) && comment.author === login;

const mentions = (body: string, login: string) =>
	new RegExp(
		`(?<![\\w@])@${login.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w-])`,
		"i",
	).test(body);

export const isFed = (comment: Comment, login: string) =>
	isAsked(comment, login) || mentions(comment.body, login);

export const isReply = (comment: Comment, login: string) =>
	!isAsked(comment, login) && mentions(comment.body, login);

const INDENTED = /^( {4}|\t)/;
const QUOTED = /^ {0,3}>/;

// `body`'s lines, each that Markdown shows as a quote or a code block left empty.
function proseLines(body: string) {
	let code = false;
	let blank = true;
	return fencedLines(body).map(({ text, fenced }) => {
		code = !fenced && INDENTED.test(text) && (blank || code);
		blank = !fenced && !text.trim();
		return fenced || code || QUOTED.test(text) ? "" : text;
	});
}

// A backslash escape, or a backtick run with its span when a run of the same length closes it.
const INLINE = /\\[\\`]|(`+)(?:[\s\S]*?(?<!`)\1(?!`))?/g;
// Where a blank line, a list item or a heading, empty or not, ends the block, which no code span crosses.
const BLOCK_END =
	/\n(?=[ \t]*\n| {0,3}(?:[-+*]|\d+[.)]|#{1,6})[ \t])|(?<=^ {0,3}#{1,6}(?![^ \t\n]).*)\n/m;

// A comment's text less its quotes and code.
const ownText = (body: string) =>
	proseLines(body)
		.join("\n")
		.split(BLOCK_END)
		.map((block) => block.replace(INLINE, ""))
		.join("\n");

const CLOSING_SUB = /<sub>[^\n]*<\/sub>\s*$/;
const ENDS_ASKING = /\?[*_~)\]"'”’]*$/;

/** Whether a comment asks: it lays out a question as the tour manager does, or its own text ends with a question mark. */
export function isAsking(body: string) {
	const own = ownText(body).trimEnd().replace(CLOSING_SUB, "").trimEnd();
	return proseLines(body).some((l) => HEADING.test(l)) || ENDS_ASKING.test(own);
}

/** The questions a comment answers by number, as `Q2:`. */
export const questionsNamed = (body: string) =>
	Array.from(ownText(body).matchAll(/\bQ(\d+):/g), (m) => Number(m[1]));

const DECISION = /^ {0,3}<!-- maestro-decision -->\s*$/;
const DECIDED = /^\*\*Decided:\*\*(.*)$/;
const UNDO = /^\*\*Undo:\*\*(.*)$/;

export type Marked = { title: string; undo: string } | { lacks: true };

function markedOf(decided = "", cost = ""): Marked {
	const title = DECIDED.exec(decided)?.[1]?.trim();
	const undo = UNDO.exec(cost)?.[1]?.trim();
	return title && undo ? { title, undo } : { lacks: true };
}

/** The decision markers of a comment (docs/agents/issue-tracker.md); one in a quote or a code block is none. */
export function decisionsOf(body: string) {
	const lines = proseLines(body);
	return lines.flatMap((line, i) =>
		DECISION.test(line) ? [markedOf(lines[i + 1], lines[i + 2])] : [],
	);
}

/**
 * The comment ends with its data line, so the last match is the tick's.
 * @throws Error when the data line is not the JSON the tick wrote.
 */
export function dataOf(comment: string): Data {
	const matches = [...comment.matchAll(DATA_LINE)];
	const line = matches.at(-1)?.[1];
	if (line === undefined) return {};
	const data: unknown = JSON.parse(line);
	return parseData(data);
}

function parseData(data: unknown): Data {
	if (!isJson(data))
		throw new Error("the maestro-tm-data line is not an object");
	return {
		concert: optional(data, "concert", isString, "a concert id"),
		triage: optional(data, "triage", isString, "a concert id"),
		read: optional(data, "read", isNumber, "a comment id"),
		version: optional(data, "version", isNumber, "a count"),
		specBase: optional(data, "specBase", isString, "a commit"),
		approved: optional(data, "approved", isNumber, "a version"),
		askHash: optional(data, "askHash", isString, "a hash"),
		triageAskHash: optional(data, "triageAskHash", isString, "a hash"),
		result: data.result === undefined ? undefined : parseTriage(data.result),
		pending: data.pending === true || undefined,
		filed: optional(data, "filed", isNumbers, "a list of issue numbers"),
		slice: optional(data, "slice", isString, "a concert id"),
		attempts: optional(data, "attempts", isNumber, "a count"),
		failure: optional(data, "failure", isString, "a string"),
		parked: optional(data, "parked", isString, "a concert id"),
		encore: optional(data, "encore", isString, "a concert id"),
		review: optional(data, "review", isNumber, "a review id"),
		told: optional(data, "told", isChanges, "a list of told changes"),
		revisionBase: optional(data, "revisionBase", isString, "a commit"),
		head: optional(data, "head", isString, "a commit"),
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
		starting:
			data.starting === undefined ? undefined : parseData(data.starting),
	};
}

// So agent-written text opens no comment. A `-->` with none open is plain text, and stays whole for Mermaid's edges.
export const inert = (text: string) => text.replaceAll("<!--", "<! --");

const list = (items: readonly string[]) => items.map((i) => `- ${i}`);
export const refs = (numbers: readonly number[]) =>
	numbers.map((n) => `#${n}`).join(", ");

export const section = (heading: string, lines: string[]) =>
	lines.length ? [`#### ${heading}`, "", ...lines, ""] : [];

const pointLines = (items: readonly Point[]) =>
	items.flatMap(({ lead, points }) => [
		`- **${oneLine(lead)}**`,
		...points.map((p) => `  - ${continued(p, "    ")}`),
	]);

export const isBrief = (spec: Spec) => spec.brief ?? !spec.requirements;

const contextSection = (spec: Spec) =>
	section(isBrief(spec) ? "Brief" : "Context", [
		spec.what,
		"",
		`Subject: \`${spec.subject}\``,
	]);

const numberedLines = (tag: string, items: readonly string[]) =>
	items.map((item, i) => `- **${tag}${i + 1}** ${continued(item, "  ")}`);

const figureLines = ({ kind, caption, source, notes }: Figure) => [
	...(caption ? [caption, ""] : []),
	fenced(source, FIGURE_FENCE[kind]),
	...(notes.length ? [""] : []),
	...notes.map((n, i) => `${i + 1}. ${continued(n, "   ")}`),
];

const shapeLines = (figures: readonly Figure[]) =>
	figures.flatMap((f, i) => [...(i ? [""] : []), ...figureLines(f)]);

const deltaText = ({
	added,
	removed,
}: Pick<ExportDelta, "added" | "removed">) =>
	[...added.map((n) => `+ \`${n}\``), ...removed.map((n) => `- \`${n}\``)].join(
		", ",
	) || "no change";

// The views the tick checks the PR against (scripts/shape.ts); none for a spec that states no target.
const targetSpecLines = ({ exports }: Spec) =>
	exports
		? [
				"- Files: only those under Touches.",
				...(exports.length
					? exports.map((d) => `- Exports of \`${d.package}\`: ${deltaText(d)}`)
					: ["- Exports: no change."]),
			]
		: [];

const designSections = (spec: Spec) => [
	...section("Requirements", numberedLines("R", spec.requirements ?? [])),
	...section("Proof", numberedLines("P", spec.proof ?? [])),
	...section("By hand", numberedLines("H", (spec.byHand ?? []).map(handLine))),
	...section("Shape", shapeLines(spec.figures ?? [])),
	...section("Target", targetSpecLines(spec)),
	...section("Decisions", pointLines(spec.decisions)),
	...section("Consequences", spec.consequences ? [spec.consequences] : []),
	...section("Left out", pointLines(spec.excluded)),
];

const touchLines = (touches: readonly string[]) =>
	list(touches.map((t) => `\`${t}\``));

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

// (factory.md, Forge surfaces: Spec comment): what the owner approves open, the rest folded.
const specLines = (spec: Spec) => [
	...contextSection(spec),
	...designSections(spec),
	...folded("Touches", files(spec.touches.length), touchLines(spec.touches)),
];

const FORECAST =
	"The files the planner expects this change to edit. Edit any other file that a requirement, a finding or a coding standard needs.";

// A Target's `Files` line limits the change to Touches, so only a spec without one calls the list a forecast.
const requestedTouches = (spec: Spec) =>
	spec.touches.length && !targetSpecLines(spec).length
		? [FORECAST, "", ...touchLines(spec.touches)]
		: touchLines(spec.touches);

const requestedLines = (spec: Spec) => [
	...contextSection(spec),
	...designSections(spec),
	...section("Touches", requestedTouches(spec)),
];

export const lastSpecLines = (
	result: Triage,
	approved = false,
	filed: readonly number[] = [],
) => [
	...(approved
		? [
				"## The spec the owner approved",
				"",
				"Main changed one of its files since.",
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

// Quotes as entities, so no text breaks the Mermaid parse.
const mermaidLabel = (text: string) =>
	`"${oneLine(text).replaceAll('"', "#quot;")}"`;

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

function proposalLines(result: Triage, filed: readonly number[]) {
	if (result.children)
		return section("Children", [
			...childSpecs(result.children, filed),
			...splitGraph(result.children),
		]);
	if (result.duplicateOf) return [`Duplicate of #${result.duplicateOf}`, ""];
	return result.spec ? specLines(result.spec) : [];
}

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

/** Running is started and not yet routed; settled is `stackReview` equal to `concert`. */
export type StackReview =
	| { kind: "none" }
	| { kind: "running" | "settled"; concert: string; head: string | undefined };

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

function allows(t: Transition, { parked, result }: Data) {
	if (t.event === "apply") return parked !== undefined;
	if (t.from !== "needs-info" || t.to !== "ready-for-agent") return true;
	if (result?.children !== undefined) return true;
	return result?.spec !== undefined && result.verdict !== "needs-info";
}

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

const turnHow = (moves: readonly Option[], login: string) =>
	moves.every((m) => isState(m.label))
		? `${LABEL_HOW} Where it follows a reply, first reply \`@${login} …\` with the answer or a redirect.`
		: "Take the choice on the forge.";

const turnOf = ({ from, to, turn }: Transition, data: Data): Option =>
	from === "needs-info" && to === "ready-for-agent" && data.result?.children
		? {
				label: "ready-for-agent",
				text: "file the split's children as shown, without answering the questions.",
			}
		: (turn as Option);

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

const maintainerLines = (
	waits: string,
	moves: readonly Option[],
	how: string,
) => [
	RULE,
	"",
	`${MAINTAINER_TURN}${waits}**`,
	"",
	...moves.map(({ label, text }) =>
		optionLine({ label: `\`${label}\``, text }),
	),
	"",
	...closingLines(how),
	"",
];

const MAINTAINER_TURN = "**Maintainer's turn · ";

/** The moves `text` shows the owner, as its maintainer's turn lists them. */
export function movesOf(text: string) {
	const lf = text.replaceAll("\r\n", "\n");
	const [, ...turns] = lf.split(`\n${MAINTAINER_TURN}`);
	const moves = turns.at(-1)?.split(/\n\n+/)[1] ?? "";
	return optionsOf(moves).map(({ label, text }) => ({
		label: label.replaceAll("`", ""),
		text,
	}));
}

const FIRST_VERSION = 1;
const versionOf = ({ version }: Data) => version ?? FIRST_VERSION;
const kindOf = ({ result }: Data) =>
	result?.spec && isBrief(result.spec) ? "Brief" : "Spec";
const nameOf = (data: Data) =>
	`${kindOf(data).toLowerCase()} v${versionOf(data)}`;

function headingOf(data: Data) {
	const { result } = data;
	const labels = result
		? [`risk ${result.risk}`, ...(result.area ? [`area ${result.area}`] : [])]
		: [];
	return [`### ${kindOf(data)} v${versionOf(data)}`, ...labels].join(" · ");
}

/** (factory.md, Forge surfaces: Spec comment). The one data line the tick reads back comes last. */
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

export const tracked = (body: string, comment: number, data: Data) =>
	`${exactAsk(body)}${SEPARATOR}${MARKER}\nTracked by Maestro Tour Manager · [${nameOf(data)}](#issuecomment-${comment})`;

const RULE = "---";

const asks = (count: number) =>
	`### Maestro asks · ${count} question${count === 1 ? "" : "s"}`;

const oneLine = (text: string) => text.replace(/\s+/g, " ").trim();

export const continued = (text: string, prefix: string) =>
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

const optionLine = (o: Option) =>
	[
		`- **${oneLine(o.label)}**: ${continued(o.text, "  ")}`,
		...(o.effect ? [`  - Effect: ${oneLine(o.effect)}`] : []),
	].join("\n");

const closingLines = (how: string) => [RULE, "", `<sub>${how}</sub>`];

// Hidden on the forge. Without it the reader takes a list in the lead of a question with no options for them.
const NO_OPTIONS = "<!-- maestro-tm-no-options -->";

const leadLines = ({ lead, options }: Question) => {
	if (!lead) return [];
	return [inert(lead), "", ...(options.length ? [] : [NO_OPTIONS, ""])];
};

const questionLines = (q: Question, n: number) => [
	inert(`**Q${n} · ${oneLine(q.ask)}**`),
	"",
	...leadLines(q),
	...[
		...(q.options.length ? [...q.options.map(optionLine), ""] : []),
		...(q.recommend ? tipLines(q.recommend) : []),
		...(q.context.length ? contextLines(q.context) : []),
	].map(inert),
];

// Hidden on the forge. Without it the reader takes `ahead` for the last question's lead.
const AHEAD = "<!-- maestro-tm-ahead -->";

/** (factory.md, Forge surfaces: Question comments). */
export const questionOf = (
	questions: readonly Question[],
	how: string,
	ahead?: string,
) =>
	[
		QUESTION,
		"",
		asks(questions.length),
		"",
		...questions.flatMap((q, i) => [RULE, "", ...questionLines(q, i + 1)]),
		...(ahead ? [AHEAD, inert(ahead), ""] : []),
		...closingLines(how).map(inert),
		"",
	].join("\n");

const NO_REPLY = "No reply needed";

/** A question comment that only tells: `then` says what happens without the owner. */
export const noticeOf = (text: string, then: string) =>
	questionOf([{ ask: text, options: [], context: [] }], `${NO_REPLY}: ${then}`);

const HEADING = /^\*\*Q(\d+) · (.*)\*\*$/;
const OPTION = /^- \*\*(.+?)\*\*: (.*)$/;
const EFFECT = /^ {2}- Effect: (.*)$/;
const TIP = /^> \*\*Recommended: (.+?)\*\*, (.*)$/;

export type AskedQuestion = {
	n: number;
	ask: string;
	lead?: string;
	options: Option[];
	recommend?: { label: string; why: string };
};

function optionOf(block: string): Option[] {
	const [first = "", ...rest] = block.split("\n");
	const [, label, head] = OPTION.exec(first) ?? [];
	if (label === undefined) return [];
	const effect = rest.map((l) => EFFECT.exec(l)?.[1]).find(Boolean);
	const more = rest
		.filter((l) => !EFFECT.test(l))
		.map((l) => l.replace(/^ {2}/, ""));
	return [{ label, text: [head, ...more].join("\n"), effect }];
}

const optionsOf = (group: string) =>
	group.split(/\n(?=- \*\*)/).flatMap(optionOf);

function recommendOf(lines: readonly string[]) {
	const at = lines.findIndex((l) => TIP.test(l));
	const [, label, why] = TIP.exec(lines[at] ?? "") ?? [];
	if (label === undefined) return undefined;
	const after = lines.slice(at + 1);
	const end = after.findIndex((l) => !l.startsWith("> "));
	const more = after.slice(0, end < 0 ? after.length : end);
	const wrapped = more.map((l) => l.slice(2));
	return { label, why: [why, ...wrapped].join("\n") };
}

// Lead and options stand before the recommendation and the context; the options are the last list there, unless the
// comment says it has none.
function askedOf(
	n: number,
	ask: string,
	lines: readonly string[],
): AskedQuestion {
	const leadEnd = lines.indexOf(NO_OPTIONS);
	const cuts = [
		leadEnd,
		lines.indexOf("> [!TIP]"),
		lines.indexOf("<summary>Context</summary>") - 1,
	].filter((i) => i >= 0);
	const groups = lines
		.slice(0, Math.min(lines.length, ...cuts))
		.join("\n")
		.trim()
		.split(/\n\n+/);
	const at =
		leadEnd < 0
			? groups.findLastIndex((g) => OPTION.test(g.split("\n")[0] ?? ""))
			: -1;
	const lead = groups.slice(0, at < 0 ? groups.length : at).join("\n\n");
	return {
		n,
		ask,
		lead: lead || undefined,
		options: optionsOf(groups[at] ?? ""),
		recommend: recommendOf(lines),
	};
}

/** A question comment as `questionOf` wrote it; none for any other comment. */
export function questionCommentOf(body: string) {
	if (!opensWith(QUESTION)({ body })) return undefined;
	const lines = body.split(/\r?\n/);
	const starts = lines.flatMap((line, i) =>
		HEADING.test(line) && lines[i - 2] === RULE ? [i] : [],
	);
	const ahead = lines.indexOf(AHEAD);
	const last = ahead < 0 ? lines.lastIndexOf(RULE) : ahead;
	const questions = starts.map((start, i) => {
		const next = starts[i + 1];
		const end = next === undefined ? last : next - 2;
		const [, n, ask = ""] = HEADING.exec(lines[start] ?? "") ?? [];
		return askedOf(Number(n), ask, lines.slice(start + 1, end));
	});
	const needsReply = !lines.some((l) => l.startsWith(`<sub>${NO_REPLY}`));
	return { needsReply, questions };
}

export const replyHow = (
	questions: readonly Question[],
	login: string,
	label = "`needs-triage`",
) =>
	`Reply \`@${login} ${questions.map((_, i) => `Q${i + 1}: …`).join(", ")}\`, then label ${label}.`;

export const ASK_LEAD =
	"The owner's original intent, as written before triage. Where the spec above disagrees with it, the spec holds.";

export const requestOf = (
	{ number, title, body }: { number: number; title: string; body: string },
	spec: Spec,
) =>
	[
		`# #${number} ${title}`,
		"",
		...requestedLines({ ...spec, byHand: undefined }),
		"## The ask",
		"",
		ASK_LEAD,
		"",
		withoutByHand(askOf(body)).trimEnd(),
		"",
	].join("\n");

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

export const reviewComment = (id: string, review: string, outcome: string) =>
	[`### Stack review · \`${id}\``, "", review.trim(), "", outcome, ""]
		.map(inert)
		.join("\n");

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

export const restackComment = (
	id: string,
	head: string,
	main: string,
	diff: string,
) =>
	[
		`### Restack fix · \`${id}\``,
		"",
		`Restacking ${head.slice(0, 12)} onto ${main.slice(0, 12)} resolved conflicts with this small fix, so the stack review does not run again:`,
		"",
		fenced(diff.trim(), "diff"),
		"",
	]
		.map(inert)
		.join("\n");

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

export const reviewHeading = (author: string) => `Review by ${author}`;

export const isReview = ({ heading }: Change) =>
	heading.startsWith(reviewHeading(""));

/** The encore's request (factory.md, Rules, Build: Encore). */
export const encoreRequest = (request: string, changes: readonly Change[]) =>
	[
		request,
		...changes.map(({ heading, body }) =>
			body?.trim() ? `## ${heading}\n\n${body.trim()}\n` : `## ${heading}\n`,
		),
	].join("\n");

export type ProofRow = {
	what: string;
	before: string;
	after: string;
	/** What does not fit in a cell: a footnote under the table. */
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

export type Proof = {
	/** Keyed by the claim's number from 1. */
	results: Readonly<Record<number, ProofResult>>;
	/** `prove.sh` first. */
	scripts: readonly { name: string; text: string }[];
};

/** `spend` is each slice concert of the issue, oldest first; `upheld` is a Markdown list. */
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
	guards?: Guards;
	/** The exports view of the landed commit against its base, for the Target; absent when it was not read. */
	exports?: readonly ExportDelta[];
	health?: Health;
	proof?: Proof;
	moved?: readonly Moved[];
	touched?: readonly string[];
	reviewers?: readonly Reviewer[];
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

/** Three significant digits, as `999`, `1k`, `957k` or `1.37M`; `compact` of `@maestro/ir` rounds otherwise. */
export function shorthand(n: number) {
	if (n < THOUSAND) return `${n}`;
	const thousands = round(n / THOUSAND);
	return Number(thousands) < THOUSAND
		? `${thousands}k`
		: `${round(n / MILLION)}M`;
}

/** As `45s`, `12m` or `1h5m`. */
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
/** Weighed by price as the record weighs it: the summed kinds, rounded once. */
export const tokenTotal = (rows: readonly Spend[]) =>
	tokensOf({
		tokens_in: sum(rows, (s) => s.input),
		tokens_out: sum(rows, (s) => s.output),
		tokens_cache_read: sum(rows, (s) => s.cacheRead),
		tokens_cache_write: sum(rows, (s) => s.cacheWrite),
	});

const FINDING = /^- /gm;

/** None when absent, or a `None.` body. */
export function unresolvedOf(upheld?: string) {
	const found = upheld?.trim();
	return found?.match(FINDING) ? found : undefined;
}

const reviewLine = ({ upheld }: Landed) =>
	`Review: ${unresolvedOf(upheld) === undefined ? "upheld none" : "findings upheld"}`;

const cell = (text: string) => oneLine(text).replaceAll("|", "\\|");

const paths = (found: readonly string[]) =>
	found.map((p) => `\`${p}\``).join(", ");

// A blank line when open, since the forge draws none between two folds.
const FOLD_END = ["<br>", "", "</details>", ""];

/** The tester's to choose, so no spec plans it. */
export const isTest = (path: string) =>
	/\.test\.[a-z]+$|(^|\/)(transcripts|fixtures)\/|(^|\/)test-support\.ts$/.test(
		path,
	);

const NO_DELTA = { added: [], removed: [] };

// By name, in any order: a type-only export's `type ` prefix is syntax, not design.
const sameNames = (a: readonly string[], b: readonly string[]) => {
	const names = (list: readonly string[]) =>
		[...new Set(list.map((n) => n.replace(/^type /, "")))].sort().join();
	return names(a) === names(b);
};

function exportRows(
	stated: readonly ExportDelta[],
	found: readonly ExportDelta[],
) {
	const packages = [...new Set([...stated, ...found].map((d) => d.package))];
	return packages.sort().flatMap((pkg) => {
		const expected = stated.find((d) => d.package === pkg) ?? NO_DELTA;
		const shown = found.find((d) => d.package === pkg) ?? NO_DELTA;
		return sameNames(expected.added, shown.added) &&
			sameNames(expected.removed, shown.removed)
			? []
			: [[`Exports of \`${pkg}\``, deltaText(expected), deltaText(shown)]];
	});
}

// Tests are the tester's to choose: no spec plans them.
const unplanned = (touches: readonly string[], touched: readonly string[]) =>
	touched.filter((p) => !touches.includes(p) && !isTest(p));

function fileRows(touches: readonly string[], touched: readonly string[]) {
	const extra = unplanned(touches, touched);
	return extra.length
		? [
				[
					"Files",
					"only the files under Touches",
					extra.map((p) => `+ \`${p}\``).join(", "),
				],
			]
		: [];
}

// (factory.md, Rules, Landing and PRs: PRs). A test's suppressions are the tester's, as Touches leaves tests out.
function healthLines({ health }: Landed) {
	if (!health) return [];
	const added = health.added.filter((s) => !isTest(s.path));
	const removed = health.removed.filter((s) => !isTest(s.path));
	const call = ", the owner's call";
	const moved = health.baselines.flatMap(({ name, before, after }) =>
		before === after
			? []
			: [
					`${name} ${before ?? "none"} → ${after ?? "none"}${(after ?? 0) > (before ?? 0) ? call : ""}`,
				],
	);
	const facts = [
		added.length
			? `${added.length} ${added.length === 1 ? "suppression" : "suppressions"} added${call}`
			: "no suppression added",
		...(removed.length ? [`${removed.length} removed`] : []),
		...(moved.length ? moved : ["baselines unchanged"]),
	];
	return [
		`**Health:** ${facts.join("; ")}.`,
		...added.map((s) => `- \`${s.path}:${s.line}\` \`${s.kind}\``),
		"",
	];
}

function targetLines({ result, touched, exports }: Landed) {
	const spec = result.spec;
	if (!spec?.exports) return [];
	if (!touched || !exports) return ["**Target:** not checked.", ""];
	const files = fileRows(spec.touches, touched);
	const named = exportRows(spec.exports, exports);
	const rows = [...files, ...named];
	if (!rows.length)
		return ["**Target held:** files and exports match the spec.", ""];
	const views = [files, named].filter((r) => r.length).length;
	return [
		`**Target:** ${views} of 2 views differ from the spec, the owner's call.`,
		"",
		"| View | Expected | Found |",
		"| --- | --- | --- |",
		...rows.map((r) => `| ${r.join(" | ")} |`),
		"",
	];
}

function planRecord({ result, touched }: Landed) {
	const planned = result.spec?.touches ?? [];
	if (!planned.length || !touched) return [];
	const left = planned.filter((p) => !touched.includes(p));
	const added = unplanned(planned, touched);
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

const INTERIM =
	"Interim: the next attempt takes the upheld findings and rewrites this PR.";

/** Interim when an attempt is left to take the findings, counting this slice's own on top of `attempts`. */
export const isInterim = (upheld: string | undefined, attempts = 0) =>
	unresolvedOf(upheld) !== undefined && attempts + 1 < ATTEMPTS;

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

// A backtick would end the span, so it is swapped for a quote.
const code = (text: string) => `\`${oneLine(text).replaceAll("`", "'")}\``;

const one = (n: number, singular: string, plural: string) =>
	n === 1 ? singular : plural;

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

// Sandbox text, so no line break or pipe survives. A cut falls between words unless that drops half the text.
const clipped = (text: string, max: number) => {
	const one = oneLine(text);
	if (one.length <= max) return one;
	const cut = one.slice(0, max - 1);
	const space = cut.lastIndexOf(" ");
	return `${space > max / 2 ? cut.slice(0, space) : cut}…`;
};

const cells = (...texts: string[]) =>
	`| ${texts.map((t) => clipped(t, CELL_MAX).replaceAll("|", "\\|")).join(" | ")} |`;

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

function claimBlock({ proof }: Landed, n: number) {
	const measured = proof?.results[n];
	return measured ? resultBlock(n, measured) : [`**P${n}:** not measured`];
}

function leftClaims(landed: Landed, placed: ReadonlySet<string>) {
	return (landed.result.spec?.proof ?? [])
		.map((_, i) => i + 1)
		.filter((n) => !placed.has(claimKey(n)))
		.flatMap((n) => ["", ...claimBlock(landed, n)])
		.slice(1);
}

function leftRuns(landed: Landed, placed: ReadonlySet<string>) {
	return (landed.result.spec?.byHand ?? [])
		.map((h, i) => [handKey(i + 1), h] as const)
		.filter(([key]) => !placed.has(key))
		.map(([key, h]) => handItem(key, h));
}

const SCRIPT_LANGUAGES = ["sh", "py", "ts", "js", "json"];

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

// The most non-blank lines the writer's body shows outside its `<details>` blocks.
const VISIBLE_MAX = 40;

const foldTags = (line: string): [number, number] => [
	(line.match(/<details/g) ?? []).length,
	(line.match(/<\/details>/g) ?? []).length,
];

type Section = { lines: string[]; visible: number };

// A fence hides its contents from the cut and from the folds: a heading or a tag inside one counts as text.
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

const WRITER_FOLD = "<details><summary>More from the writer</summary>";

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

// The writer's Merge line: its door and blast radius, up to the full stop that ends them or the line's end.
const MERGE = /^(\*\*Merge:\*\*.*?)(?=\. |\.?$)/;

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

// The plan's contract shows only when the writer's Merge line does not already call the door one-way.
function dangerLine({ risk, result }: Landed, merge?: string) {
	const door = merge?.startsWith("**Merge:** one-way door")
		? undefined
		: result.contract;
	return [
		...(merge === undefined ? [`**Risk:** ${risk}`, ""] : []),
		...(door ? [`**One-way door:** ${oneLine(door)}`, ""] : []),
	];
}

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

const EVIDENCE = /^<!-- evidence: (.+?) -->$/;

// The keys a marker names: a claim or hand run by its number, the tests line, a moved transcript by its name.
const claimKey = (n: number) => `P${n}`;
const TESTS_KEY = "tests";
const handKey = (n: number) => `H${n}`;
const seenKey = (name: string) => `seen ${name}`;

const handLine = ({ run, shows }: OwnerCheck) =>
	`${run.replace(/\.$/, "")}. It shows: ${shows}`;

/** One numbered line per hand run, as the publish takes them. */
export const runsOf = (result: Triage) =>
	(result.spec?.byHand ?? [])
		.map((h, i) => `${handKey(i + 1)} ${oneLine(handLine(h))}`)
		.join("\n");

const handItem = (key: string, h: OwnerCheck) =>
	`- [ ] **${key}** ${continued(handLine(h), "  ")}`;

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

// Set apart by one blank line so a table renders. A marker naming no evidence, or evidence already placed, stays a
// comment the forge hides.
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

function writtenBody(landed: Landed, { text, placed }: Placed) {
	const { spend } = landed;
	const total = `${elapsed(sum(spend, (s) => s.elapsedMs))}, ${shorthand(tokenTotal(spend))} tokens`;
	const lines = text.split("\n");
	const at = shownMerge(lines);
	const merge = lines[at];
	// The Verdict ends at the Merge line, so the tick's own verdict lines follow it, above any fold.
	const verdict = [...targetLines(landed), ...healthLines(landed)];
	if (merge !== undefined) {
		lines[at] = merge.replace(MERGE, `$1 · ${landed.risk} risk`);
		// Each verdict line ends blank; that blank goes when one already follows the Merge line.
		const tail = lines[at + 1]?.trim() ? verdict : verdict.slice(0, -1);
		if (verdict.length) lines.splice(at + 1, 0, "", ...tail);
	}
	return [
		lines.join("\n"),
		"",
		...(placed.has(TESTS_KEY) ? [] : testsLine(landed)),
		...dangerLine(landed, merge),
		...(merge === undefined ? verdict : []),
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

/** The PR body of a landed slice (factory.md, Rules, Landing and PRs: PRs). */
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

export type ChildSection = { text: string; draft: boolean };

const SECTION = /^<!-- batch #(\d+)( draft)? -->\n/m;

// A closed fenced block; an unclosed fence hides no marker, so a stray one cannot drop a section.
const FENCED =
	/^ {0,3}((`)\2{2,}(?=[^`\n]*$)|(~)\3{2,}(?!~)).*\n(?:.*\n)*? {0,3}\1\2*\3*[ \t]*$/gm;

/** A marker quoted in a fenced block starts no section. */
export function childSectionsOf(body: string) {
	const quoted = [...body.matchAll(FENCED)].map(
		(m) => [m.index, m.index + m[0].length] as const,
	);
	const markers = [...body.matchAll(new RegExp(SECTION.source, "gm"))].filter(
		({ index }) => !quoted.some(([from, to]) => index > from && index < to),
	);
	const sections = new Map<number, ChildSection>();
	for (const [i, marker] of markers.entries())
		sections.set(Number(marker[1]), {
			draft: marker[2] !== undefined,
			text: body
				.slice(marker.index + marker[0].length, markers[i + 1]?.index)
				.trim(),
		});
	return sections;
}

function headLine(n: number, { text, draft }: ChildSection) {
	const lines = text.split("\n");
	const subject = (lines[0] ?? "").replace(/^# #\d+ /, "");
	const merge = lines[shownMerge(lines)]
		?.match(MERGE)?.[1]
		?.slice("**Merge:** ".length);
	// The tick's Risk line follows all of the writer's text, which may hold one of its own.
	const risk = lines
		.findLast((l) => l.startsWith("**Risk:** "))
		?.slice("**Risk:** ".length);
	const danger = merge ?? (risk && `${risk} risk`);
	return `- #${n} ${subject}${draft ? " (draft)" : ""}${danger ? ` · ${danger}` : ""}`;
}

/** The PR body of a batch: a head listing its sections, when it has more than one, then each section in filed order. */
export const batchBody = (
	sections: ReadonlyMap<number, ChildSection>,
	filed: readonly number[],
) => {
	const shown = filed.flatMap((n) => {
		const section = sections.get(n);
		return section ? [[n, section] as const] : [];
	});
	const head =
		shown.length > 1
			? [
					[
						`**Batch:** ${shown.length} changes, merged as one. Each has its Verdict below.`,
						"",
						...shown.map(([n, section]) => headLine(n, section)),
					].join("\n"),
				]
			: [];
	return [
		...head,
		...shown.map(
			([n, { draft, text }]) =>
				`<!-- batch #${n}${draft ? " draft" : ""} -->\n${text}`,
		),
	].join("\n\n");
};

const ticketLines = (keyword: string) =>
	new RegExp(
		`^(?:${keyword})((?:[ \\t,]*(?:(?:and|closes)[ \\t]+)?#\\d+)+)`,
		"gim",
	);
const NAMING = ticketLines("Refs:|Closes:?");
const CLOSING = ticketLines("Closes:?");

function numbersOn(text: string, line: RegExp) {
	const lines = proseLines(text).join("\n").matchAll(line);
	const named = [...lines].flatMap(([, list = ""]) =>
		Array.from(list.matchAll(/#(\d+)/g), (m) => Number(m[1])),
	);
	return [...new Set(named)];
}

/** The tickets the `Refs:` and `Closes` lines of a commit message name, once each. */
export const ticketsOf = (message: string) => numbersOn(message, NAMING);

/** The tickets a PR's body closes, once each. */
export const closesOf = (body: string) => numbersOn(body, CLOSING);

export type BeforeAfter = { was: string; now: string };

// Each sentence may wrap, up to a blank line, a comment or the next bold label.
const PAIR =
	/^\*\*Before:\*\*(.*(?:\n(?!\*\*|<!--|$).*)*)\n+\*\*After:\*\*(.*(?:\n(?!\*\*|<!--|$).*)*)/gm;

const pairsOf = (text: string) =>
	Array.from(
		proseLines(text).join("\n").matchAll(PAIR),
		([, was = "", now = ""]) => ({ was: oneLine(was), now: oneLine(now) }),
	).filter(({ was, now }) => was && now);

/**
 * The Before and After pairs a PR's body gives one of its `commits` commits, which names `tickets`: those of its
 * tickets' sections in a batch, else the whole body's when the PR landed that commit alone.
 */
export function changesOf(
	body: string,
	tickets: readonly number[],
	commits: number,
): BeforeAfter[] {
	const sections = childSectionsOf(body);
	const own = tickets.flatMap((n) => sections.get(n)?.text ?? []);
	const alone = commits === 1 ? [body] : [];
	return (own.length ? own : alone).flatMap(pairsOf);
}

/** `picture` is the URL the forge serves it at, or why the forge refused it. */
export type Moved = {
	name: string;
	diff?: string;
	picture?: string | { refused: string };
};

const SEEN_DIFF_MAX = 200;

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

function pictureLines({ name, picture }: Moved) {
	if (!picture) return [];
	return typeof picture === "string"
		? [`![${name}](${picture})`, ""]
		: [
				`The forge refused the picture of ${name}: ${oneLine(picture.refused)}`,
				"",
			];
}

const seenBlock = (m: Moved) => [...pictureLines(m), ...seenText(m)];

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

const fold = (summary: string, lines: readonly string[]) =>
	lines.length
		? [`<details><summary>${summary}</summary>`, "", ...lines, "", ...FOLD_END]
		: [];

function seenLines(moved: readonly Moved[]) {
	if (!moved.length) return [];
	const shown = [...moved].sort((a, b) => (a.name < b.name ? -1 : 1));
	const lines = [
		"The transcripts this change moved, the base's on the left, drawn in the concert's sandbox by `just pictures`.",
		...shown.flatMap((m) => ["", ...seenBlock(m)]),
	];
	return lines.slice(0, lines.findLastIndex((line) => line !== "") + 1);
}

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

export function fingerprintLine(text: string) {
	const folded = text.toLowerCase().replace(/\s+/g, " ").trim();
	const hex = new Bun.CryptoHasher("sha256").update(folded).digest("hex");
	return `<!-- factory-fingerprint ${hex.slice(0, FINGERPRINT_HEX)} -->`;
}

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

/** `kind` and `reports` are filled in where an older output leaves them out. */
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

/** @throws Error naming the field that is missing or malformed. */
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

export const proposalLine = (p: Proposal) =>
	fingerprintLine(`${p.target}\n${p.title}\n${p.body}`);

const PROPOSAL_MOVES: readonly Option[] = [
	{ label: "needs-triage", text: "specify and build it." },
	{ label: "wontfix", text: "drop it." },
];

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
