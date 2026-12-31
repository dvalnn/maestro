import { PREVIOUS } from "@maestro/host-repo-sdk/call";
import { type JsonSchema, validator, violations } from "@maestro/ir";
import { OUTBOX, type Output, SESSION_DIR } from "../harness/index";
import { attachmentPath } from "../profile/index";

export const previousPath = (name: string) =>
	attachmentPath(`${PREVIOUS}/${name}`);

const LINE = { type: "string", minLength: 1 } as const;
const LINES = { type: "array", items: LINE } as const;
const SIGHTING = {
	type: "object",
	required: ["path", "text", "cites"],
	additionalProperties: false,
	properties: { path: LINE, text: LINE, cites: LINE },
} as const;

/** The schema of an agent's report, its `report` output. Equal to the SDK's `REPORT`. */
export const REPORT = {
	type: "object",
	required: ["summary"],
	additionalProperties: false,
	properties: {
		summary: LINE,
		gaps: LINES,
		obstacles: LINES,
		lessons: LINES,
		sightings: { type: "array", items: SIGHTING },
	},
} as const;

type Sighting = { path: string; text: string; cites: string };

const { sightings: _, ...BASE_PROPERTIES } = REPORT.properties;

// `REPORT` as it was before sightings, which a node whose own report schema lacks `sightings` still holds.
const REPORT_WITHOUT_SIGHTINGS = { ...REPORT, properties: BASE_PROPERTIES };

export const offersSightings = (out: Record<string, unknown> | undefined) =>
	Boolean(
		(out?.report as { properties?: Record<string, unknown> } | undefined)
			?.properties?.sightings,
	);

/** A one-line summary, then only what the record cannot show. A list is left out when empty. */
export type Report = {
	summary: string;
	gaps?: string[];
	obstacles?: string[];
	lessons?: string[];
	sightings?: Sighting[];
};

/**
 * An agent's final reply (GLOSSARY: Envelope). A work agent's has no `outcome`; a verdict agent's has an
 * `outcome` unless blocked. `fields` holds the typed fields its seat call declares, all of them unless blocked.
 */
export type Envelope = {
	report: Report;
	blocked?: string;
	outcome?: "ok" | "rejected";
	fields: Record<string, unknown>;
};

export type ReplyKind = {
	schema: JsonSchema;
	verdict: boolean;
	fields: string[];
	files: string;
	reply: string[];
};

const REPLY_LEAD =
	"Your final reply is only this JSON object, with no other text:";
const BLOCKED_BAR =
	"only when you cannot proceed, the cause is outside your reach, and nothing later in this run will change it.";
const LISTS = [
	"- Finish the task before you reply: work you could still do is never a gap.",
	"- Most reports are the summary alone: give a list only for an item that clears its bar.",
];

export const REPORT_FIELDS = {
	summary: "what the agent did, in one line",
	gaps: "something the task asked that you could not finish or verify after trying, which the reader would otherwise assume done",
	obstacles:
		"something outside the agent's reach that stopped or slowed it, such as a missing attachment or a tool not on the PATH; not a test that failed or a check that was red",
	lessons:
		"something that changes what the next agent in this repository should do, which the code and its docs do not already say",
	sightings:
		"a defect or smell in the target outside the task's scope that the agent saw and left unfixed; never something the task asked to be fixed",
} as const;

const SIGHTING_LINE = `    "sightings": [{ "path": "<the file it is in>", "text": "<${REPORT_FIELDS.sightings}>", "cites": "<the rule, doc or behaviour it breaches>" }]`;

const listed = (sightings: boolean) =>
	[
		...(["gaps", "obstacles", "lessons"] as const).map(
			(field) => `    "${field}": ["<${REPORT_FIELDS[field]}>"]`,
		),
		...(sightings ? [SIGHTING_LINE] : []),
	].join(",\n");

type Parts = {
	files: string;
	summary: string;
	members: string[];
	verdict: string[];
	leave: string;
	blocked: string;
	schema: Record<string, JsonSchema>;
};

const WORK_PARTS: Parts = {
	files: "Before your final reply, write every one of these files:",
	summary: "what you did, in one line",
	members: [],
	verdict: [],
	leave:
		"- Leave out what the run already records: your changes, the checks' results and the files you wrote.",
	blocked: `- Add \`"blocked": "<the cause>"\` ${BLOCKED_BAR}`,
	schema: {},
};

const VERDICT_PARTS: Parts = {
	files:
		"Before your final reply, write every one of these files, even when you reject:",
	summary: "your ruling, in one line",
	members: ['  "outcome": "ok"'],
	verdict: [
		"- `outcome`: `ok` when the work passes your ruling, `rejected` when it does not.",
	],
	leave:
		"- Leave out what the run already records: the checks' results and the files you wrote.",
	blocked: `- Give \`"blocked": "<the cause>"\` in place of \`outcome\` ${BLOCKED_BAR}`,
	schema: { outcome: { enum: ["ok", "rejected"] } },
};

const pretty = (schema: JsonSchema, indent: string) =>
	JSON.stringify(schema, null, 2).replaceAll("\n", `\n${indent}`);

const fieldLine = (name: string, schema: JsonSchema) =>
	`- \`${name}\`: JSON matching this JSON Schema, left out only with \`blocked\`:\n  \`\`\`json\n  ${pretty(schema, "  ")}\n  \`\`\``;

export function replyKind(
	verdict: boolean | undefined,
	fields: Record<string, JsonSchema> = {},
	sightings = true,
): ReplyKind {
	const parts = verdict ? VERDICT_PARTS : WORK_PARTS;
	const members = [
		`  "report": {\n    "summary": "<${parts.summary}>",\n${listed(sightings)}\n  }`,
		...Object.keys(fields).map(
			(name) => `  "${name}": <JSON value, as described below>`,
		),
		...parts.members,
	];
	return {
		schema: {
			type: "object",
			required: ["report"],
			additionalProperties: false,
			properties: {
				report: sightings ? REPORT : REPORT_WITHOUT_SIGHTINGS,
				blocked: LINE,
				...parts.schema,
				...fields,
			},
		},
		verdict: Boolean(verdict),
		fields: Object.keys(fields),
		files: parts.files,
		reply: [
			REPLY_LEAD,
			"",
			`\`\`\`json\n{\n${members.join(",\n")}\n}\n\`\`\``,
			"",
			...parts.verdict,
			...Object.entries(fields).map(([name, schema]) =>
				fieldLine(name, schema),
			),
			...LISTS,
			parts.leave,
			parts.blocked,
		],
	};
}

export const WORK = replyKind(false);

export const VERDICT = replyKind(true);

export type Run = {
	/** `write` for a lane the agent changes, `read` for one it reads; absent with no lane. */
	lane?: "write" | "read";
	checks: [name: string, hint: string][];
	/** The glob patterns of the paths it may change; any path when absent or empty. */
	writes?: string[];
	out: Output[];
	kind: ReplyKind;
	/** The most sessions a handoff policy allows it; absent without one. */
	sessions?: number;
};

const CHECKOUT =
	"The current directory is your working copy: a checkout of the repository your task is about. Look there for its code, tests and docs.";
const LANE_TEXT = {
	write:
		"Leave your changes uncommitted: the run records the working copy as a version when you finish. `git checkout -- <path>` restores a file to the lane's commit.",
	read: "The working copy is discarded when you finish: change files freely to try something, and restore one with `git checkout -- <path>`. Keep a draft you will revise in the working copy.",
};
const GIT =
	"Git works here, writes included, but the run records only your working copy: a commit or a staged change adds nothing to it. `/tmp` is empty again at the start of each turn: keep nothing there that a later turn needs.";
const SHELL =
	"Your shell is bash, already set up: call tools by their bare names. Judge a command by its exit status, never by words in its output.";
const CHECKS =
	"Run the target's checks with `check <name>`, and never write your own. Each prints the tail of its output, then ok, rejected or failed.";
const VERIFY =
	"While you work, run only the tests your change touches; run each check once, on your finished change.";

const section = (heading: string, paragraphs: string[]) =>
	paragraphs.length ? [`## ${heading}`, ...paragraphs] : [];

const workingCopy = (lane: Run["lane"]) =>
	section("Working copy", [
		...(lane ? [`${CHECKOUT} ${LANE_TEXT[lane]} ${GIT}`] : []),
		SHELL,
	]);

const WRITES =
	"Change only paths that match one of these patterns, relative to the repository root. A change to any other path fails your run and records no version, so restore such a file before you finish.";

function writeScope({ writes = [], lane }: Run) {
	if (lane !== "write" || !writes.length) return [];
	const lines = writes.map((pattern) => `- \`${pattern}\``);
	return section("Write scope", [[WRITES, ...lines].join("\n")]);
}

function checks({ checks, lane }: Run) {
	if (!checks.length) return [];
	const lead = lane === "write" ? `${CHECKS} ${VERIFY}` : CHECKS;
	const lines = checks.map(([name, hint]) => `- \`check ${name}\`: ${hint}`);
	return section("Checks", [[lead, ...lines].join("\n")]);
}

const contextSection = ({ sessions }: Run) =>
	sessions === undefined
		? []
		: section("Context", [
				`Your context is bounded. When it fills, this session stops, and in one more turn you write a handoff note for a fresh session that continues your task in this working copy. Work in steps that leave the working copy coherent, so a successor can pick up from it. This task allows up to ${sessions} sessions.`,
			]);

const fileLine = (o: Output) =>
	o.format === "json"
		? `- \`${OUTBOX}/${o.file}\`: JSON matching this JSON Schema:\n  \`\`\`json\n  ${pretty(o.schema, "  ")}\n  \`\`\``
		: `- \`${OUTBOX}/${o.file}\`: Markdown`;

export function reply({ out, kind }: Run): string[] {
	const files = out.length
		? [[kind.files, ...out.map(fileLine)].join("\n")]
		: [];
	return section("Reply", [...files, kind.reply.join("\n")]);
}

export const frame = (run: Run): string =>
	[
		"# Your run",
		...workingCopy(run.lane),
		...writeScope(run),
		...checks(run),
		...contextSection(run),
		...reply(run),
	].join("\n\n");

export const correction = (problem: string, kind: ReplyKind) =>
	[
		`Your final reply is not the JSON object asked for: ${problem}.`,
		...kind.reply,
	].join("\n");

export const fileCorrection = (problem: string, kind: ReplyKind) =>
	[
		`A file you declared is not valid: ${problem}.`,
		"Fix it, then give your final reply again.",
		...kind.reply,
	].join("\n");

export const CUT_OFF =
	"Your last turn was cut off by a provider error. Carry on from where you were.";

export const HANDOFF_NOTE = "handoff.md";

export const HANDOFF_TURN = `Your context budget is spent, so this session ends after this turn. Write a handoff note to ${SESSION_DIR}/${HANDOFF_NOTE} for the session that continues your task in this working copy. It reads your note as claims and checks them against the working copy, so state:
- what is done, and how you verified it;
- what remains, in the order you would do it;
- what you tried that failed, and why;
- what you learnt that the code does not show.
Change no other file. Your reply is not read.`;

export const LAST_TURN =
	"You have reached your limit, so this session ends after this turn. Start no new work: give your final reply now with what you have, writing first any declared file you still owe. This once, list under `gaps` whatever you did not reach.";

export const handoffMessage = (
	index: number,
	sessions: number,
	note: string,
	task: string,
) =>
	[
		"# Handoff",
		`You are session ${index} of up to ${sessions} on this task. The previous session ran out of context and left the note below. Its claims are unverified, and your working copy holds its uncommitted changes: check them with \`git status\` and \`git diff\` before you build on them.`,
		`<handoff-note>\n${note.trim()}\n</handoff-note>`,
		"# Task",
		task,
	].join("\n\n");

const FENCED = /^```(?:json)?\n([\s\S]*)\n```$/;

const compacted = (report: Report): Report =>
	Object.fromEntries(
		Object.entries(report).filter(([, v]) => !Array.isArray(v) || v.length),
	) as Report;

function inconsistency(
	envelope: Record<string, unknown> & Omit<Envelope, "fields">,
	kind: ReplyKind,
): string | undefined {
	if (envelope.blocked !== undefined && envelope.outcome !== undefined)
		return "reply.blocked excludes reply.outcome";
	if (kind.verdict && envelope.blocked === undefined && !envelope.outcome)
		return "reply.outcome is required unless reply.blocked is set";
	const missing =
		envelope.blocked === undefined
			? kind.fields.find((name) => !(name in envelope))
			: undefined;
	if (missing !== undefined)
		return `reply.${missing} is required unless reply.blocked is set`;
	return undefined;
}

/** The envelope of reply kind `kind` that `reply` holds, bare or in one fenced block, or what is wrong with it. */
export function envelopeOf(reply: string, kind: ReplyKind): Envelope | string {
	const trimmed = reply.trim();
	let value: unknown;
	try {
		value = JSON.parse(FENCED.exec(trimmed)?.[1] ?? trimmed);
	} catch {
		return "it is not a JSON object";
	}
	const found = violations(validator(), kind.schema, value, (at) =>
		["reply", ...at].join("."),
	);
	if (found.length) return found.join("; ");
	const envelope = value as Record<string, unknown> & Omit<Envelope, "fields">;
	const problem = inconsistency(envelope, kind);
	if (problem !== undefined) return problem;
	const { report, blocked, outcome } = envelope;
	const fields = Object.fromEntries(
		kind.fields.filter((name) => name in envelope).map((n) => [n, envelope[n]]),
	);
	return { report: compacted(report), blocked, outcome, fields };
}
