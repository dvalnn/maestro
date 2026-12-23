import type { Enrichment, Ir } from "@maestro/ir";
import type { Host, HostText } from "../host";
import type { EnrichedInstance } from "./record";

/** The text of the host that performs a node, by the node's id. */
export type TextLookup = (node: string) => HostText | undefined;

export function hostTextOf(hosts: readonly Host[], ir: Ir): TextLookup {
	const kinds = new Map(ir.nodes.map((n) => [n.id, n.kind]));
	return (node) => {
		const kind = kinds.get(node) ?? "";
		const namespace = kind.slice(0, Math.max(0, kind.indexOf(".")));
		return hosts.find((h) => h.name === namespace)?.text;
	};
}

export const notesOf = (
	enrichment: Enrichment | undefined,
	node: string,
	hostText: TextLookup,
): Record<string, string[]> =>
	(enrichment && hostText(node)?.notes?.(enrichment)) ?? {};

/** How many notes the instances of a concert of `ir` left, by heading. */
export function noteCounts(
	hosts: readonly Host[],
	ir: Ir,
	instances: readonly EnrichedInstance[],
): Record<string, number> {
	const hostText = hostTextOf(hosts, ir);
	const counts: Record<string, number> = {};
	for (const { node, enrichment } of instances)
		for (const [heading, entries] of Object.entries(
			notesOf(enrichment, node, hostText),
		))
			counts[heading] = (counts[heading] ?? 0) + entries.length;
	return counts;
}
