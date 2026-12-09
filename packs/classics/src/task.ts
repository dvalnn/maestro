import {
	changeset,
	commits,
	fresh,
	MarkdownOut,
	read,
} from "@maestro/host-repo-sdk";
import {
	type ArtifactRef,
	Bool,
	BuildError,
	code,
	composition,
	Dir,
	File,
	List,
	literal,
	Markdown,
	Optional,
	Text,
} from "@maestro/sdk";
import { answerOf } from "./code";
import { sealedBase } from "./moves";
import { SUBJECT } from "./review";
import { agent } from "./seats";
import { PACK } from "./types";

/** The prefix of each attached file's name; no shipped profile names an attachment with it. */
const ATTACHED = "attached_";

const OUT = { reply: MarkdownOut("reply.md") };

/** Each of `files`, which the root param staged, as an attachment named by its position from 1, in order. */
const attachmentsOf = (files: ArtifactRef[]) =>
	Object.fromEntries(
		files.map((file, i) => [
			`${ATTACHED}${i + 1}`,
			{
				artifact: literal(file, File()),
				hint: "a file the task was given with --attach",
			},
		]),
	);

/** @throws BuildError `CFG.param` when `revs` comes with `base` or with `write`. */
function refuseClashes(write: boolean, base?: string, revs?: string) {
	if (base !== undefined && revs !== undefined)
		throw new BuildError({
			code: "CFG.param",
			message: "classics.task takes --base or --revs, not both",
			hint: "Drop one of --base and --revs",
		});
	if (write && revs !== undefined)
		throw new BuildError({
			code: "CFG.param",
			message: "classics.task takes no --revs with --write",
			hint: "Cut the write lane at a commit with --base <rev>",
		});
}

export const agentTask = composition(
	"task",
	{
		pack: PACK,
		doc: "Run one agent on the prompt, with no gate, repair or review: in a read lane on the target's base, --base or --revs, replying in Markdown; or, with --write, in a fresh lane at --base, leaving its change as a changeset.",
		params: {
			prompt: Text({ description: "What the agent is to do" }),
			write: Bool({
				default: false,
				description:
					"Run the agent in a fresh lane and leave its change as a changeset",
			}),
			base: Optional(
				Text({ description: "The target commit to cut the agent's lane at" }),
			),
			revs: SUBJECT.revs,
			attach: List(File(), {
				default: [],
				description:
					"Files the agent reads, each mounted read-only as attached_<n>, in order",
			}),
			checks: List(Text(), {
				default: [],
				description:
					"The target checks the agent may run, by name in target.checks",
			}),
		},
		examples: [{ prompt: "Say hello" }],
	},
	({ prompt, write, base, revs, attach, checks }) => {
		refuseClashes(write, base, revs);
		const call = {
			label: "agent",
			task: prompt,
			checks,
			attachments: attachmentsOf(attach),
			out: OUT,
		};
		if (!write) {
			const version =
				revs === undefined ? sealedBase(base) : commits(revs).out.lane;
			return agent({ ...call, lane: read(version) });
		}
		const done = agent({ ...call, lane: fresh(base) });
		return code(answerOf, {
			in: {
				changeset: changeset(done.out.lane, { label: "result" }).out.changeset,
				reply: done.out.reply,
			},
			out: { changeset: Dir(), reply: Markdown() },
			label: "outcome",
		});
	},
);
