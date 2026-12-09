import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { buildChange, fixUntilClean, type Upheld } from "@maestro/classics";
import {
	changeset,
	commits,
	MarkdownOut,
	read,
	seat,
} from "@maestro/host-repo-sdk";
import {
	type ArtifactRef,
	allSettled,
	Bool,
	type CodeContext,
	code,
	composition,
	Dir,
	Int,
	List,
	Markdown,
	reject,
	type Settled,
	Text,
	use,
	type ValueOf,
} from "@maestro/sdk";
import FIGURES from "./prompts/_figures.md" with { type: "text" };
import PLAIN from "./prompts/_plain.md" with { type: "text" };
import {
	type Base,
	JUDGED,
	LANE_BASE,
	markdownOf,
	onBase,
	proverOn,
	proving,
	recipe,
	task,
} from "./shared";
import WRITER from "./slice/prompts/writer.md" with { type: "text" };

// ADR 0008: a code node's function must be exported by its composition file.
export * from "@maestro/classics/code";

const PATCH_EXT = ".patch";
const NOTHING_CHANGED = "the slice changed nothing";

const WRITER_TASK = task(WRITER, PLAIN, FIGURES);

/** A finding a round upheld. */
type Held = ValueOf<typeof Upheld>;

const NO_FINDINGS = "None.";

/** `upheld` as Markdown, a `### <cites>` section per cite, each finding followed by an `Upheld:` line when it carries a why. */
function upheldMarkdown(upheld: Held[]): string {
	const cited = Map.groupBy(upheld, (f) => f.cites);
	const sections = [...cited].flatMap(([cites, findings]) => [
		`### ${cites}`,
		"",
		...findings.map(
			(f) =>
				`- ${f.lens}/${f.id}, ${f.where}: ${f.issue}${f.why === undefined ? "" : `\n  Upheld: ${f.why}`}`,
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
// git quotes a path with non-ASCII bytes; the held prefixes are ASCII, so the raw quoted text is matched as it is.
const DIFF_HEADER = /^diff --git "?a\/(.+?)"? "?b\/(.+?)"?$/gm;

const patchesOf = (dir: string) =>
	readdirSync(dir).filter((f) => f.endsWith(PATCH_EXT));

/** The paths the patches in the changeset at `dir` touch, a rename's both. */
const touchedIn = (dir: string, patches: string[]) =>
	patches.flatMap((f) =>
		[...readFileSync(join(dir, f), "utf8").matchAll(DIFF_HEADER)].flatMap(
			([, from, to]) => [from, to] as string[],
		),
	);

const isHeld = (path: string) =>
	HELD_PATHS.some((h) => (h.endsWith("/") ? path.startsWith(h) : path === h));

const NO_REVIEW_NOTICE = "Draft: no lens delivered a review of this change.";

/** The draft notice's line for each reason `upheld`, `held` or an `unreviewed` change gives, none when none does. */
const noticeLines = (upheld: number, held: string[], unreviewed: boolean) => [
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
];

/**
 * The checks' outputs: the `seen` directory of transcript pictures, the `guards` directory holding `guards.json` and
 * the `proof` directory of the prover's results and script, each empty when its check did not settle ok or, for
 * `proof`, was not composed.
 */
export function checksOf(
	{
		seen,
		guarded,
		proved,
	}: {
		seen: Settled<ArtifactRef>[];
		guarded: Settled<ArtifactRef>[];
		proved?: Settled<ArtifactRef>[];
	},
	ctx: CodeContext,
) {
	const checked = (name: string, settled: Settled<ArtifactRef>[]) => {
		const result = settled[0];
		if (result?.outcome === "ok") return result.value;
		const nothing = join(ctx.scratch, name);
		mkdirSync(nothing, { recursive: true });
		return nothing;
	};
	return {
		seen: checked("seen", seen),
		guards: checked("guards", guarded),
		proof: checked("proof", proved ?? []),
	};
}

/**
 * The changeset, the last round's upheld findings as `upheld.md`, whether the PR is a draft with its notice, the
 * writer's PR body, unchanged, the `delivered` count, the last `review` and the checks' `seen`, `guards` and `proof`,
 * when the changeset holds a patch; the body is empty when the writer delivered none, as `review` is when none
 * was given; at tiny it holds the held findings, with no criteria. `touched` holds each path the patches touch, those of the PR `revised` included, sorted.
 * A rejection when the changeset holds no patch, so the slice settles `rejected`.
 * - `draft` is true when the last review's `delivered` is 0, findings remain upheld, or the patches, or those
 *   of the PR `revised`, touch `docs/rulings.md` or `docs/adr/`.
 * - `notice` holds a line per reason, empty when `draft` is false.
 */
export function requirePatch(
	{
		changeset,
		revised,
		upheld,
		delivered,
		review,
		written,
		seen,
		guards,
		proof,
	}: {
		changeset: ArtifactRef;
		revised?: ArtifactRef;
		upheld: Held[];
		delivered: number;
		review?: ArtifactRef;
		written: Settled<ArtifactRef>[];
		seen: ArtifactRef;
		guards: ArtifactRef;
		proof: ArtifactRef;
	},
	ctx: CodeContext,
) {
	const dir = ctx.path(changeset);
	const patches = patchesOf(dir);
	if (!patches.length) return reject(NOTHING_CHANGED);
	const revisedDir = revised && ctx.path(revised);
	const touched = [
		...new Set([
			...touchedIn(dir, patches),
			...(revisedDir ? touchedIn(revisedDir, patchesOf(revisedDir)) : []),
		]),
	].sort();
	const held = touched.filter(isHeld);
	const lines = noticeLines(upheld.length, held, delivered === 0);
	const file = join(ctx.scratch, "upheld.md");
	writeFileSync(file, upheldMarkdown(upheld));
	const notice = join(ctx.scratch, "notice.md");
	writeFileSync(notice, lines.length ? `${lines.join("\n")}\n` : "");
	const draft = lines.length > 0;
	const unruled = join(ctx.scratch, "review.md");
	if (!review) writeFileSync(unruled, "");
	const outputs = {
		changeset,
		seen,
		guards,
		proof,
		upheld: file,
		draft,
		notice,
		delivered,
		review: review ?? unruled,
		touched,
	};
	const body = written[0];
	if (body?.outcome === "ok") return { ...outputs, pr: body.value };
	const pr = join(ctx.scratch, "pr.md");
	writeFileSync(pr, "");
	return { ...outputs, pr };
}

/** The PR body's writer: a cheap seat that only reads the finished change. */
const writer = seat("writer");

/** The patches of the PR held by the target revisions `revises`. */
const prPatches = (revises: string) =>
	changeset(commits(revises, { label: "revised" }).out.lane, { label: "pr" })
		.out.changeset;

export const slice = composition(
	"slice",
	{
		doc: [
			"Build a request, review it at the depth its size and the preset's risk call for and fix what the review upholds.",
			"Under a preset that sets classics.build.testFirst, a tester writes the spec's tests first and the build starts from them.",
			"Each round repairs until the target's checks pass, then reviews; up to maxFixes fix rounds follow.",
			"Leaves the changeset, the findings the last review upheld, whether the PR is a draft with its notice, and a",
			"writer's PR body: over the PR it revises when given, empty when the writer failed, how many lenses the last",
			"review delivered, that review, the paths the change touches, the transcript pictures `just pictures` draws of the change in the review's sandbox, and the",
			"`guards.json` `just guards` writes of which of the change's tests fail on the base, each an empty directory when its check failed.",
			"When given claims, a prover writes a script that measures each on the base and on the change, and a check runs it:",
			"the `proof` directory holds the results and the script, empty when no claim was made or the run failed. Fails when the changeset holds no patch.",
			"When given a contract, the writer's Merge line names it as the one-way door.",
		].join("\n"),
		params: {
			request: Text({ description: "The brief: what to build" }),
			revises: Text({
				default: "",
				description:
					"Git revisions of the target holding the PR this build revises, such as C^!; empty for a fresh build",
			}),
			claims: Text({
				default: "",
				description:
					"What the change is for, one numbered claim per line, such as `P1 it shrinks`; empty for no proof",
			}),
			contract: Text({
				default: "",
				description:
					"The one-way door the planner named, which the writer's Merge line names; empty for none",
			}),
		},
		examples: [
			{
				request: "Make greet.sh greet the name given as its first argument.",
			},
		],
	},
	({ request, revises, claims, contract }) => {
		const built = use(
			buildChange,
			{ spec: markdownOf(request, "request") },
			{ params: { request } },
		);
		const reviewed = use(fixUntilClean, built, {
			params: { grounds: JUDGED },
		});
		const { brief, review } = reviewed.out;
		const changes = changeset(reviewed.out.lane, {
			label: "changes",
			tolerate: "rejected",
		}).out.changeset;
		const prior = revises ? prPatches(revises) : undefined;
		const base: Base = revises
			? {
					word: '"$(git rev-list --reverse "$REVISES" | head -n 1)^"',
					env: { REVISES: revises },
				}
			: LANE_BASE;
		const seen = onBase(reviewed.out.lane, base, recipe("pictures"), "seen");
		const guarded = onBase(
			reviewed.out.lane,
			base,
			recipe("guards"),
			"guarded",
		);
		// A revision's PR is proved from its own base: the revised PR's changeset names it.
		const proved = claims
			? onBase(
					proverOn(reviewed.out.lane, claims, prior ?? changes).out.lane,
					base,
					proving,
					"proved",
				)
			: undefined;
		const checks = code(checksOf, {
			in: {
				seen: allSettled([seen.out.output], { label: "seen_settled" }),
				guarded: allSettled([guarded.out.output], {
					label: "guarded_settled",
				}),
				proved:
					proved &&
					allSettled([proved.out.output], { label: "proved_settled" }),
			},
			out: { seen: Dir(), guards: Dir(), proof: Dir() },
			label: "checks",
		}).out;
		const written = writer({
			label: "writer",
			task: WRITER_TASK,
			lane: read(reviewed.out.lane),
			attachments: {
				spec: {
					artifact: built.spec,
					hint: "first, for what the change had to do",
				},
				patches: {
					artifact: changes,
					hint: "for what the change did, patch by patch",
				},
				...(review && {
					review: {
						artifact: review,
						hint: "for which requirements the last review found met, not met and upheld",
					},
				}),
				...(prior && {
					revised: {
						artifact: prior,
						hint: "for the PR the patches revise, which the body covers with them as one change",
					},
				}),
				...(proved && {
					proof: {
						artifact: checks.proof,
						hint: "before you say a claim, a count or a requirement holds, for what the proof runs measured",
					},
				}),
				guards: {
					artifact: checks.guards,
					hint: "before you say what a test pins, for which of the change's tests fail on the base",
				},
				seen: {
					artifact: checks.seen,
					hint: "the transcripts the change moved",
				},
			},
			relay: {
				upheld: reviewed.out.upheld,
				...(brief && { builder: brief }),
				...(contract && { door: markdownOf(contract, "door") }),
			},
			out: { pr: MarkdownOut("pr.md") },
			tolerate: "rejected",
		});
		return code(requirePatch, {
			in: {
				changeset: changes,
				revised: prior,
				upheld: reviewed.out.upheld,
				delivered: reviewed.out.delivered,
				review: reviewed.out.review,
				written: allSettled([written.out.pr], { label: "written" }),
				...checks,
			},
			out: {
				changeset: Dir(),
				upheld: Markdown(),
				draft: Bool(),
				notice: Markdown(),
				pr: Markdown(),
				delivered: Int(),
				review: Markdown(),
				touched: List(Text()),
				seen: Dir(),
				guards: Dir(),
				proof: Dir(),
			},
			label: "result",
			tolerate: "rejected",
		});
	},
);
