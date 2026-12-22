import { toMarkdown } from "@maestro/classics";
import {
	type changeset,
	check,
	fork,
	read,
	seat,
} from "@maestro/host-repo-sdk";
import { code, Markdown, type Ref } from "@maestro/sdk";
import GROUNDS from "./prompts/_grounds.md" with { type: "text" };
import PLAIN from "./prompts/_plain.md" with { type: "text" };
import TEST_GROUNDS from "./prompts/_test-grounds.md" with { type: "text" };
import PROVER from "./prompts/prover.md" with { type: "text" };

export const task = (...parts: string[]) => parts.join("\n\n");

/** The calling composition must export `toMarkdown` (ADR 0008). */
export const markdownOf = (text: Ref<string> | string, label: string) =>
	code(toMarkdown, {
		in: { text },
		out: { file: Markdown() },
		label,
	}).out.file;

/** The consolidator rules a finding by every ground, whatever lens found it. */
export const JUDGED = task(GROUNDS, TEST_GROUNDS);

type Lane = Parameters<typeof read>[0];

export type Base = { word: string; env?: Record<string, string> };

export const LANE_BASE: Base = { word: '"$MAESTRO_LANE_BASE"' };

/** The check tolerates a rejection; `command` is given the shell word for `base`. */
export const onBase = (
	lane: Lane,
	base: Base,
	command: (base: string) => string,
	label: string,
) =>
	check(
		read(lane),
		{
			run: command(base.word),
			timeout: "10m",
			...(base.env && { env: base.env }),
		},
		{ label, tolerate: "rejected" },
	);

export const recipe = (name: string) => (base: string) =>
	`just ${name} "$MAESTRO_CHECK_OUTPUT" ${base}`;

// Shell, not a recipe: the lane under proof must not hold its own harness, and one cut before the recipe existed is
// proved too. One line, as each line of a check runs in its own shell.
export const proving = (base: string) =>
	[
		'tree="$(mktemp -d)"',
		`git archive ${base} | tar -x -C "$tree"`,
		'(cd "$tree" && bun install --frozen-lockfile >/dev/null)',
		'sh .proof/prove.sh "$tree" "$PWD" "$MAESTRO_CHECK_OUTPUT"',
		'mkdir "$MAESTRO_CHECK_OUTPUT/scripts"',
		'find .proof -maxdepth 1 -type f -exec cp {} "$MAESTRO_CHECK_OUTPUT/scripts/" \\;',
	].join(" && ");

const prover = seat("prover");

/** Forked from `lane` so `.proof/` never enters a changeset taken from it; `start`'s `base` file names the commit the prover builds the base tree from. */
export const proverOn = (
	lane: Lane,
	claims: string,
	start: ReturnType<typeof changeset>["out"]["changeset"],
) =>
	prover({
		label: "prover",
		task: task(PROVER, PLAIN, `## claims\n\n${claims}`),
		lane: fork(lane),
		attachments: {
			changes: {
				artifact: start,
				hint: "for its `base` file: the commit the change starts from",
			},
		},
		tolerate: "rejected",
	});
