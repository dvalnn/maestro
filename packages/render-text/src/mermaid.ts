/** `s` with the characters Mermaid reads as markup or entities escaped. */
export const escaped = (s: string) =>
	s
		.replaceAll("#", "#35;")
		.replaceAll('"', "#quot;")
		.replaceAll("<", "#lt;")
		.replaceAll(">", "#gt;");

export const label = (...lines: string[]) =>
	`"${lines.map(escaped).join("<br/>")}"`;

// `end` is a Mermaid keyword, so it cannot name a node.
export const START = "start";
export const STOP = "stop";
