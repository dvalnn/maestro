import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Brief } from "@maestro/classics";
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
	type CodeContext,
	code,
	composition,
	Dir,
	literal,
	Markdown,
	Optional,
	type Settled,
	Text,
} from "@maestro/sdk";
import FIGURES from "./prompts/_figures.md" with { type: "text" };
import PLAIN from "./prompts/_plain.md" with { type: "text" };
import WRITER from "./publish/prompts/writer.md" with { type: "text" };
import {
	fileOf,
	LANE_BASE,
	markdownOf,
	onBase,
	proverOn,
	proving,
	recipe,
	task,
} from "./shared";

// ADR 0008: a code node's function must be exported by its composition file.
export * from "@maestro/classics/code";

const WRITER_TASK = task(WRITER, PLAIN, FIGURES);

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
 * The writer's PR body, unchanged, with the checks' `seen`, `guards` and `proof`; the body is an empty file when the
 * writer delivered none.
 */
export function published(
	{
		written,
		seen,
		guards,
		proof,
	}: {
		written: Settled<ArtifactRef>[];
		seen: ArtifactRef;
		guards: ArtifactRef;
		proof: ArtifactRef;
	},
	ctx: CodeContext,
) {
	const body = written[0];
	if (body?.outcome === "ok") return { pr: body.value, seen, guards, proof };
	const pr = join(ctx.scratch, "pr.md");
	writeFileSync(pr, "");
	return { pr, seen, guards, proof };
}

/** The PR body's writer: a cheap seat that only reads the finished change. */
const writer = seat("writer");

export const publish = composition(
	"publish",
	{
		doc: [
			"Show a range of target commits as a PR: a writer reads the change, the spec it was built from and the last review, and writes the PR body.",
			"Runs the checks that give the body its transcripts, its guards and, when given claims, its proof.",
			"Leaves the body, empty when the writer failed, with the `seen`, `guards` and `proof` directories.",
		].join("\n"),
		params: {
			revs: Text({
				description: "Git revisions of the target: A..B or C^!",
			}),
			spec: Markdown({
				description: "The spec the builder worked from, a slice's `spec`",
			}),
			upheld: Markdown({
				description: "The findings the last review upheld, a slice's `upheld`",
			}),
			review: Optional(
				Markdown({
					description:
						"The last review, a slice's `review`; none when none ruled",
				}),
			),
			brief: Optional(Brief),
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
				revs: "HEAD^!",
				spec: "publish/spec.md",
				upheld: "publish/upheld.md",
			},
		],
	},
	({ revs, spec, upheld, review, brief, claims, contract }) => {
		const target = commits(revs).out.lane;
		const changes = changeset(target, { label: "changes" }).out.changeset;
		const seen = onBase(target, LANE_BASE, recipe("pictures"), "seen");
		const guarded = onBase(target, LANE_BASE, recipe("guards"), "guarded");
		const proved = claims
			? onBase(
					proverOn(target, claims, changes).out.lane,
					LANE_BASE,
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
			lane: read(target),
			attachments: {
				spec: {
					artifact: fileOf(spec, "spec"),
					hint: "first, for what the change had to do",
				},
				patches: {
					artifact: changes,
					hint: "for what the change did, patch by patch",
				},
				...(review && {
					review: {
						artifact: fileOf(review, "review"),
						hint: "for which requirements the last review found met, not met and upheld",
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
				upheld: fileOf(upheld, "upheld"),
				...(brief && { builder: literal(brief, Brief) }),
				...(contract && { door: markdownOf(contract, "door") }),
			},
			out: { pr: MarkdownOut("pr.md") },
			tolerate: "rejected",
		});
		return code(published, {
			in: {
				written: allSettled([written.out.pr], { label: "written" }),
				...checks,
			},
			out: { pr: Markdown(), seen: Dir(), guards: Dir(), proof: Dir() },
			label: "result",
		});
	},
);
