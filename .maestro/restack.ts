import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { builder } from "@maestro/classics";
import {
	apply,
	changeset,
	commits,
	extend,
	fresh,
	type LaneInput,
} from "@maestro/host-repo-sdk";
import {
	type ArtifactRef,
	type CodeContext,
	code,
	composition,
	Dir,
	firstOk,
	iter,
	List,
	not,
	type Ref,
	Text,
} from "@maestro/sdk";
import RESOLVER from "./restack/prompts/resolver.md" with { type: "text" };
import { markdownOf, task } from "./shared";

// ADR 0008: a code node's function must be exported by its composition file.
export { toMarkdown } from "@maestro/classics/code";

/** The most commits a restack replays: a fold's bound is known at compose time. */
const MAX_COMMITS = 30;

const BASE_FILE = "base";
const PATCH_EXT = ".patch";

/** The changeset at `stack`, one directory of its own per patch, oldest first, each with the same `base`. */
export function stepsOf({ stack }: { stack: ArtifactRef }, ctx: CodeContext) {
	const dir = ctx.path(stack);
	const base = readFileSync(join(dir, BASE_FILE), "utf8");
	const patches = readdirSync(dir)
		.filter((f) => f.endsWith(PATCH_EXT))
		.sort();
	const steps = patches.map((name, i) => {
		const own = join(ctx.scratch, `step-${i}`);
		mkdirSync(own, { recursive: true });
		writeFileSync(join(own, BASE_FILE), base);
		writeFileSync(join(own, name), readFileSync(join(dir, name), "utf8"));
		return own;
	});
	return { steps };
}

export const restack = composition(
	"restack",
	{
		doc: "Replay a range of target commits onto target.base one at a time, a resolver fixing the conflicts of each commit that conflicts. Leaves the commits as a changeset, which the factory re-creates as the same commits in a line.",
		params: {
			request: Text({ description: "What the commits must do together" }),
			revs: Text({
				description:
					"Git revisions of the target: A..B, C^!, or B from target.base",
			}),
		},
		examples: [{ request: "Make greet.sh greet by name.", revs: "HEAD^!" }],
	},
	({ request, revs }) => {
		const stack = changeset(commits(revs).out.lane, { label: "stack" });
		const steps = code(stepsOf, {
			in: { stack: stack.out.changeset },
			out: { steps: List(Dir()) },
			label: "steps",
		});
		const intent = markdownOf(request, "request");
		const replay = (
			lane: LaneInput<"fresh" | "extend">,
			change: Ref<ArtifactRef>,
		) => {
			const applied = apply(lane, change, { label: "apply" });
			const resolved = builder({
				label: "resolve",
				task: task(RESOLVER),
				lane: extend(applied.out.lane),
				relay: { conflicts: applied.reason },
				attachments: {
					request: { artifact: intent, hint: "what the whole stack is for" },
					change: { artifact: change, hint: "what this commit did on its own" },
				},
				when: not(applied.ok),
				tolerate: "rejected",
			});
			return firstOk([resolved.out.lane, applied.out.lane]);
		};
		const replayed = iter.fold(steps.out.steps, {
			first: (step) => replay(fresh(), step),
			step: (acc, step) => replay(extend(acc.out.value), step),
			max: MAX_COMMITS,
		});
		return changeset(replayed.out.value, { label: "result" });
	},
);
