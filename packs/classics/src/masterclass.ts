import { read } from "@maestro/host-repo-sdk";
import {
	code,
	composition,
	Json,
	List,
	Markdown,
	Optional,
	Struct,
	Text,
	type ValueOf,
} from "@maestro/sdk";
import { proposalsOf, settle } from "./code";
import { fileOf, sealedBase } from "./moves";
import MASTERCLASS from "./prompts/masterclass.md" with { type: "text" };
import { planner } from "./seats";
import { PACK } from "./types";

/** A proposal's kinds, each the `kind/<kind>` label the tick files it under. */
export const KINDS = ["bug", "enhancement"] as const;

/** What a promotion changes: a repo-relative path that neither starts with `/` nor holds `..`, `docs/adr/` for a new ADR. */
export const TARGET = String.raw`^(?!/)(?!.*\.\.).+$`;

const texts = (minItems = 0) => ({
	type: "array",
	items: Text().schema,
	minItems,
});

/**
 * A proposal: `kind` and `reports` may be absent in an older output, which reads as an enhancement merging no reports;
 * it merges at least one lesson or one report. `after` holds the numbers of the open issues whose work it needs.
 */
export const Promotion = Json<{
	target: string;
	title: string;
	body: string;
	kind?: (typeof KINDS)[number];
	lessons: string[];
	reports?: string[];
	concerts: string[];
	after: number[];
}>({
	type: "object",
	properties: {
		target: { type: "string", pattern: TARGET },
		title: Text().schema,
		body: Text().schema,
		kind: { type: "string", enum: [...KINDS] },
		lessons: texts(),
		reports: texts(),
		concerts: texts(),
		after: { type: "array", items: { type: "integer", minimum: 1 } },
	},
	required: ["target", "title", "body", "lessons", "concerts", "after"],
	additionalProperties: false,
	anyOf: [
		{ properties: { lessons: texts(1) } },
		{ required: ["reports"], properties: { reports: texts(1) } },
	],
});
export type Promotion = ValueOf<typeof Promotion>;

export const Masterclass = Struct({ proposals: List(Promotion) });
export type Masterclass = ValueOf<typeof Masterclass>;

export const masterclass = composition(
	"masterclass",
	{
		pack: PACK,
		doc: [
			"Merge many concerts' lessons, obstacles and sightings into proposals, read-only, leaving no changeset. A",
			"planner clusters them, drops what the project or the backlog already covers, and proposes a kind, target,",
			"title and wording for each. Gives one Markdown file per kept proposal and the proposals as a masterclass.",
		].join("\n"),
		params: {
			lessons: Markdown({
				description:
					"The lessons to merge: one `## <concert id> · <tour>` heading per concert, oldest first, with one bullet per lesson; ` · read` ends the heading of a concert an earlier masterclass read",
			}),
			reports: Optional(
				Markdown({
					description:
						"The obstacles and sightings to merge, under the same concert headings as `lessons`, one bullet each; a sighting reads `path · cites · text`",
				}),
			),
			backlog: Optional(
				Markdown({
					description:
						"The project's open work, to drop a proposal it already covers",
				}),
			),
		},
		examples: [{}],
	},
	({ lessons, reports, backlog }) => {
		const planned = planner({
			label: "planner",
			task: MASTERCLASS,
			lane: read(sealedBase()),
			attachments: {
				lessons: {
					artifact: fileOf(lessons, "lessons"),
					hint: "first, for the lessons to merge, one heading per concert, oldest first, a heading ending in `· read` marking a concert an earlier masterclass read",
				},
				...(reports && {
					reports: {
						artifact: fileOf(reports, "reports"),
						hint: "for the obstacles and sightings to merge, under the lessons' concert headings",
					},
				}),
				...(backlog && {
					backlog: {
						artifact: fileOf(backlog, "backlog"),
						hint: "for the project's open work, to drop a proposal it already covers",
					},
				}),
			},
			reply: { masterclass: Masterclass },
		});
		const settled = code(settle, {
			in: { masterclass: planned.out.masterclass, lessons, reports },
			out: { masterclass: Masterclass },
			label: "settle",
		});
		return code(proposalsOf, {
			in: { masterclass: settled.out.masterclass },
			out: { files: List(Markdown()), masterclass: Masterclass },
			label: "proposals",
		});
	},
);
