import { readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
	Brief,
	buildChange,
	fixUntilClean,
	linesOf,
	type Owed,
	type Upheld,
} from "@maestro/classics";
import { changeset, commits } from "@maestro/host-repo-sdk";
import {
	type ArtifactRef,
	Bool,
	type CodeContext,
	code,
	composition,
	Dir,
	Int,
	List,
	Markdown,
	reject,
	Text,
	use,
	type ValueOf,
} from "@maestro/sdk";
import { JUDGED, markdownOf } from "./shared";

// ADR 0008: a code node's function must be exported by its composition file.
export * from "@maestro/classics/code";

const PATCH_EXT = ".patch";
const NOTHING_CHANGED = "the slice changed nothing";

/** A finding a round upheld. */
type Held = ValueOf<typeof Upheld>;

/** A finding held for the owner. */
type Owner = ValueOf<typeof Owed>;

const NO_FINDINGS = "None.";

/** `upheld` as Markdown, a `### <cites>` section per cite, each finding followed by an `Upheld:` line when it carries a why. */
function upheldMarkdown(upheld: Held[]): string {
	const cited = Map.groupBy(upheld, (f) => f.cites);
	const sections = [...cited].flatMap(([cites, findings]) => [
		`### ${cites}`,
		"",
		...findings.map(
			(f) =>
				`- ${f.id}, ${f.where}: ${f.issue}${f.why === undefined ? "" : `\n  Upheld: ${f.why}`}`,
		),
		"",
	]);
	return [
		"# Upheld findings",
		"",
		...(upheld.length ? sections : [NO_FINDINGS, ""]),
	].join("\n");
}

/** The paths the owner holds: a change to one opens its PR as a draft. */
const HELD_PATHS = ["docs/rulings.md", "docs/adr/"];

const patchesOf = (dir: string) =>
	readdirSync(dir).filter((f) => f.endsWith(PATCH_EXT));

const isHeld = (path: string) =>
	HELD_PATHS.some((h) => (h.endsWith("/") ? path.startsWith(h) : path === h));

const NO_REVIEW_NOTICE = "Draft: no lens delivered a review of this change.";

/**
 * The draft notice's line for each reason `upheld`, `held` or an `unreviewed` change gives, then `owner`'s findings as
 * a list, last so no line after it joins its last item; none when no reason holds.
 */
const noticeLines = (
	upheld: number,
	owner: Owner[],
	held: string[],
	unreviewed: boolean,
) => [
	...(unreviewed ? [NO_REVIEW_NOTICE] : []),
	...(upheld
		? [
				`Draft: ${upheld} ${upheld === 1 ? "finding remains" : "findings remain"} upheld after the last fix round; see Findings.`,
			]
		: []),
	...(held.length
		? [
				`Draft: this change edits ${held.map((p) => `\`${p}\``).join(", ")}, which the owner holds.`,
			]
		: []),
	...(owner.length
		? [
				`Draft: the owner must rule on ${owner.length} ${owner.length === 1 ? "finding" : "findings"}:`,
				"",
				...owner.map((o) => `- **${o.finding}**: ${o.needs}`),
			]
		: []),
];

/**
 * The changeset, the last round's upheld findings as `upheld.md`, whether the PR is a draft with its notice, the
 * `delivered` count, the last review's `tier`, the last `review`, as `review` is when none was given, and the `spec`
 * and `brief` the publish reads, when the changeset holds a patch; at tiny the review holds the held findings, with no
 * criteria. `touched`
 * holds each path the patches touch, those of the PR `revised` included, sorted.
 * A rejection when the changeset holds no patch, so the slice settles `rejected`.
 * - `draft` is true when the last review's `delivered` is 0, findings remain upheld or need the `owner`, or the patches, or those
 *   of the PR `revised`, touch `docs/rulings.md` or `docs/adr/`.
 * - `notice` holds a line per reason, the owner's findings last as a list, empty when `draft` is false.
 */
export function requirePatch(
	{
		changeset,
		revised,
		upheld,
		owner,
		delivered,
		review,
		tier,
		spec,
		brief,
	}: {
		changeset: ArtifactRef;
		revised?: ArtifactRef;
		upheld: Held[];
		owner: Owner[];
		delivered: number;
		review?: ArtifactRef;
		tier?: string;
		spec: ArtifactRef;
		brief?: ValueOf<typeof Brief>;
	},
	ctx: CodeContext,
) {
	const dir = ctx.path(changeset);
	const patches = patchesOf(dir);
	if (!patches.length) return reject(NOTHING_CHANGED);
	const revisedDir = revised && ctx.path(revised);
	const touched = [
		...new Set([
			...linesOf(dir).keys(),
			...(revisedDir ? linesOf(revisedDir).keys() : []),
		]),
	].sort();
	const held = touched.filter(isHeld);
	const lines = noticeLines(upheld.length, owner, held, delivered === 0);
	const file = join(ctx.scratch, "upheld.md");
	writeFileSync(file, upheldMarkdown(upheld));
	const notice = join(ctx.scratch, "notice.md");
	writeFileSync(notice, lines.length ? `${lines.join("\n")}\n` : "");
	const draft = lines.length > 0;
	const unruled = join(ctx.scratch, "review.md");
	if (!review) writeFileSync(unruled, "");
	return {
		changeset,
		spec,
		upheld: file,
		draft,
		notice,
		delivered,
		review: review ?? unruled,
		...(tier && { tier }),
		touched,
		...(brief && { brief }),
	};
}

/** The patches of the PR held by the target revisions `revises`. */
const prPatches = (revises: string) =>
	changeset(commits(revises, { label: "revised" }).out.lane, { label: "pr" })
		.out.changeset;

export const slice = composition(
	"slice",
	{
		doc: [
			"Build a request, review it at the depth its size and the preset's risk call for, and fix what the review upholds.",
			"Leaves the changeset with the review's findings, and the spec and brief that `.maestro/publish.ts` reads to write the PR.",
			"Fails when the changeset holds no patch.",
		].join("\n"),
		params: {
			request: Text({ description: "The brief: what to build" }),
			revises: Text({
				default: "",
				description:
					"Git revisions of the target holding the PR this build revises, such as C^!; empty for a fresh build",
			}),
		},
		examples: [
			{
				request: "Make greet.sh greet the name given as its first argument.",
			},
		],
	},
	({ request, revises }) => {
		const built = use(
			buildChange,
			{ spec: markdownOf(request, "request") },
			{ params: { request } },
		);
		const reviewed = use(fixUntilClean, built, {
			params: { grounds: JUDGED },
		});
		const { brief, review, tier } = reviewed.out;
		const changes = changeset(reviewed.out.lane, {
			label: "changes",
			tolerate: "rejected",
		}).out.changeset;
		return code(requirePatch, {
			in: {
				changeset: changes,
				revised: revises ? prPatches(revises) : undefined,
				upheld: reviewed.out.upheld,
				owner: reviewed.out.owner,
				delivered: reviewed.out.delivered,
				review,
				tier,
				spec: built.spec,
				brief,
			},
			out: {
				changeset: Dir(),
				spec: Markdown(),
				upheld: Markdown(),
				draft: Bool(),
				notice: Markdown(),
				delivered: Int(),
				review: Markdown(),
				touched: List(Text()),
				...(tier && { tier: Text() }),
				...(brief && { brief: Brief }),
			},
			label: "result",
			tolerate: "rejected",
		});
	},
);
