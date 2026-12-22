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

type Held = ValueOf<typeof Upheld>;

type Owner = ValueOf<typeof Owed>;

const NO_FINDINGS = "None.";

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

const HELD_PATHS = ["docs/rulings.md", "docs/adr/"];

const patchesOf = (dir: string) =>
	readdirSync(dir).filter((f) => f.endsWith(PATCH_EXT));

const isHeld = (path: string) =>
	HELD_PATHS.some((h) => (h.endsWith("/") ? path.startsWith(h) : path === h));

const NO_REVIEW_NOTICE = "Draft: no lens delivered a review of this change.";

// `owner`'s findings come last as a list, so no line after it joins its last item.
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
 * A rejection when the changeset holds no patch, so the slice settles `rejected`. `draft` is true when the last review
 * delivered nothing, a finding is upheld or the owner's, or a patch touches a held path.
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
