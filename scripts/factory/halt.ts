// The halt that stops the tour manager (docs/agents/factory.md, Rules, Policy: Halt). It imports no package, directly
// or through a module it loads, so the failing-ticks hook counts and files even when the repo's dependencies are not
// installed.
import type { Forge } from "../../.maestro/forge";

export const HALT = "maestro-tm:halt";

export type Halting = {
	forge: Pick<Forge, "open" | "file">;
	say: (line: string) => void;
};

export const message = (error: unknown) =>
	error instanceof Error ? error.message : String(error);

/** `text` in a code block of `language` whose fence no backtick run inside it can close. */
export const fenced = (text: string, language = "text") => {
	const runs = [...text.matchAll(/`+/g)].map((m) => m[0].length + 1);
	const fence = "`".repeat(Math.max(3, ...runs));
	return `${fence}${language}\n${text}\n${fence}`;
};

/** The number of an open halt issue, undefined when none is open. */
export async function openHalt(forge: Halting["forge"]) {
	const halts = await forge.open({ label: HALT });
	return halts.find((i) => i.labels.includes(HALT))?.number;
}

/** Files the halt issue: `lead`, then `detail` verbatim in a code block, then what to do next. */
export async function halt(
	{ forge, say }: Halting,
	title: string,
	lead: string,
	detail: string,
	next?: string,
) {
	const halted = await forge.file({
		title: `Tour manager halted: ${title}`,
		body: [lead, fenced(detail), next, "Close this issue to lift the halt."]
			.filter(Boolean)
			.join("\n\n"),
		labels: [HALT],
	});
	say(`halted on #${halted}: ${title}`);
}
