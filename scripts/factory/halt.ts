// The halt that stops the tour manager (docs/agents/factory.md, Rules, Policy: Halt). Imports no package, directly or
// through a module it loads, so the failing-ticks hook files it without the repo's dependencies installed.
import type { Forge } from "../../.maestro/forge";
import { fenced } from "./text";

export const HALT = "maestro-tm:halt";

export type Halting = {
	forge: Pick<Forge, "open" | "file">;
	say: (line: string) => void;
};

export async function openHalt(forge: Halting["forge"]) {
	const halts = await forge.open({ label: HALT });
	return halts.some((i) => i.labels.includes(HALT));
}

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
