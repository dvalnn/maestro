import { read } from "@maestro/host-repo-sdk";
import {
	allSettled,
	Bool,
	code,
	composition,
	File,
	Json,
	JsonFile,
	List,
	literal,
	readJson,
} from "@maestro/sdk";
import { checkDay, digestOf } from "./code";
import { sealedBase } from "./moves";
import WORDING from "./prompts/digest.md" with { type: "text" };
import { agent } from "./seats";
import { PACK } from "./types";

export type Source = { label: string; url?: string };
export type Option = { label: string; text: string; effect?: string };

type Common = {
	/** Unique in the file, and never on the page. */
	id: string;
	/** `null` when the source gives no time. */
	at: string | null;
	/** The tickets it belongs to; `[]` when no source states one. */
	about: string[];
	sources: [Source, ...Source[]];
	title: string;
	body?: string;
	group?: string;
};
export type Shipped = Common & { kind: "shipped"; was?: string; now?: string };
/** Worked on, and not landed. */
export type Moved = Common & { kind: "moved"; state: string };
export type Decided = Common & { kind: "decided"; undo?: string };
export type Waits = Common & {
	kind: "waits";
	/** What its ticket calls it, such as `Q2`. */
	name?: string;
	text?: string;
	options: Option[];
	recommend?: { label: string; why: string };
};
/** Waits on the owner with nothing to answer here. */
export type Pending = Common & { kind: "pending" };
type Note = Common & { kind: "note" };
export type Item = Shipped | Moved | Decided | Waits | Pending | Note;
export type Day = {
	project: string;
	date: string;
	/** When the facts were read. */
	asOf: string;
	/** Opens a copied text whose answers are all for one ticket. */
	mention?: string;
	items: Item[];
	foot?: string;
};

const text = { type: "string" };
const name = { type: "string", minLength: 1 };
const time = {
	type: "string",
	pattern: String.raw`^\d{4}-\d{2}-\d{2}T([01]\d|2[0-3]):[0-5]\d(:[0-5]\d(\.\d+)?)?(Z|[+-]([01]\d|2[0-3]):[0-5]\d)$`,
	"x-maestro-rule": "an ISO 8601 time with its offset",
};

const record = (
	required: Record<string, object>,
	optional: Record<string, object> = {},
) => ({
	type: "object",
	properties: { ...required, ...optional },
	required: Object.keys(required),
	additionalProperties: false,
});

const url = {
	type: "string",
	pattern: "^https?://",
	"x-maestro-rule": "an http or https URL",
};
const option = record({ label: name, text }, { effect: text });

type Fields = Parameters<typeof record>;
const KINDS: Record<Item["kind"], Fields> = {
	shipped: [{}, { was: text, now: text }],
	moved: [{ state: name }],
	decided: [{}, { undo: text }],
	waits: [
		{ options: { type: "array", items: option } },
		{ name, text, recommend: record({ label: name, why: text }) },
	],
	pending: [{}],
	note: [{}],
};

const itemOf = (kind: string, [required, optional]: Fields) =>
	record(
		{
			kind: { const: kind },
			id: name,
			at: { ...time, type: ["string", "null"] },
			about: { type: "array", items: name },
			sources: {
				type: "array",
				items: record({ label: name }, { url }),
				minItems: 1,
			},
			title: name,
			...required,
		},
		{ body: text, group: name, ...optional },
	);

// `if` per kind, not `oneOf`, so that a refusal names the faults of the item's own kind alone.
const item = {
	type: "object",
	properties: { kind: { enum: Object.keys(KINDS) } },
	required: ["kind"],
	allOf: Object.entries(KINDS).map(([kind, fields]) => ({
		if: { properties: { kind: { const: kind } }, required: ["kind"] },
		// biome-ignore lint/suspicious/noThenProperty: a JSON Schema keyword.
		then: itemOf(kind, fields),
	})),
};

const Day = Json<Day>(
	record(
		{
			project: name,
			date: {
				type: "string",
				pattern: String.raw`^\d{4}-\d{2}-\d{2}$`,
				"x-maestro-rule": "a date such as 2026-12-25",
			},
			asOf: time,
			items: { type: "array", items: item },
		},
		{ mention: name, foot: text },
	),
);

/** Words for one row of the page, over the items `of` names. A field left out keeps the source's words. */
export type Line = {
	of: string | string[];
	title?: string;
	text?: string;
	was?: string;
	now?: string;
	pairs?: [string, string][];
	/** Its first row is the header. */
	table?: string[][];
};
export type DecidedLine = Line & {
	/** Folds its decisions. */
	small?: boolean;
};
export type Reply = {
	/** A bare id in `has` keeps the source's words. */
	topics: {
		name: string;
		title: string;
		text: string;
		has: (string | Line)[];
	}[];
	decided?: DecidedLine[];
};

const texts = { type: "array", items: text };
const ids = { anyOf: [name, { type: "array", items: name, minItems: 1 }] };
const wording = {
	title: text,
	text,
	was: text,
	now: text,
	pairs: { type: "array", items: { ...texts, minItems: 2, maxItems: 2 } },
	table: { type: "array", items: texts },
};
const line = record({ of: ids }, wording);
const decidedLine = record(
	{ of: ids },
	{ ...wording, small: { type: "boolean" } },
);
const topic = record({
	name,
	title: name,
	text,
	has: { type: "array", items: { anyOf: [name, line] } },
});
const Reply = Json<Reply>(
	record(
		{ topics: { type: "array", items: topic } },
		{ decided: { type: "array", items: decidedLine } },
	),
);

export const digest = composition(
	"digest",
	{
		pack: PACK,
		doc: "Draw one HTML page of a day's changes, decisions and open questions from a JSON file of its facts. One read-only agent groups and words the changes and decisions, and the page takes no fact from it. With no change and no decision to word, no agent runs. Gives the page as a list of one file, or an empty list when the day holds nothing but notes. Rejects a file that breaks its form.",
		params: {
			day: JsonFile(Day, {
				description: "The day's facts, in the form the pack's README gives",
			}),
			words: Bool({
				default: true,
				description:
					"An agent groups and words the page; false runs no agent, and the page holds the facts alone",
			}),
		},
		examples: [{}],
	},
	({ day, words }) => {
		const file = literal(day, JsonFile(Day));
		const checked = code(checkDay, {
			in: { day: readJson(file, { label: "facts" }) },
			out: { day: Day, busy: Bool() },
			label: "checked",
		});
		const worded = words
			? agent({
					label: "agent",
					task: WORDING,
					lane: read(sealedBase()),
					when: checked.out.busy,
					attachments: {
						day: { artifact: file, hint: "first, for the day's items" },
					},
					reply: { words: Reply },
				})
			: undefined;
		return code(digestOf, {
			in: {
				day: checked.out.day,
				// Settled, so that a failed agent reaches the page as a fact and does not skip it.
				words: worded && allSettled([worded.out.words], { label: "words" }),
			},
			out: { page: List(File()) },
			label: "page",
		});
	},
);
