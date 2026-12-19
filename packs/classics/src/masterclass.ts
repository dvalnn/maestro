import { readFileSync } from "node:fs";
import {
	type ArtifactRef,
	type CodeContext,
	Json,
	List,
	Struct,
	Text,
	type ValueOf,
} from "@maestro/sdk";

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

/** The concerts `files` have a heading for, and those an earlier masterclass read. */
function concertsIn(files: readonly string[]) {
	const headings = files.flatMap((f) => [...f.matchAll(/^## (.+?) · (.*)$/gm)]);
	const idsOf = (matches: RegExpMatchArray[]) =>
		new Set(matches.map((m) => m[1]));
	const named = idsOf(headings);
	const alreadyRead = idsOf(headings.filter((m) => m[2]?.endsWith(" · read")));
	return { named, alreadyRead };
}

/**
 * The planner's proposals, each citing only concerts `lessons` or `reports` names, less any that cites no concert but
 * those an earlier masterclass read.
 */
export function settle(
	{
		masterclass,
		lessons,
		reports,
	}: {
		masterclass: Masterclass;
		lessons: ArtifactRef;
		reports?: ArtifactRef;
	},
	ctx: CodeContext,
): {
	masterclass: Masterclass;
} {
	const { named, alreadyRead } = concertsIn(
		[lessons, reports].flatMap((f) =>
			f ? [readFileSync(ctx.path(f), "utf8")] : [],
		),
	);
	const proposals = masterclass.proposals
		.map((p) => {
			const concerts = [...new Set(p.concerts)].filter((id) => named.has(id));
			return { ...p, concerts };
		})
		// Dropped, not refused: docs/agents/factory.md#masterclass.
		.filter((p) => p.concerts.some((id) => !alreadyRead.has(id)));
	return { masterclass: { proposals } };
}
