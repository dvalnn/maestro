import type { Host, HostText } from "@maestro/core/host";
import type { ConcertEvent, Enrichment, Ir } from "@maestro/ir";
import type { Annotated } from "@maestro/render-text/live";
import { withArtifactPaths } from "./output";

export function hostTextOf(
	hosts: readonly Host[],
	ir: Ir,
): (node: string) => HostText | undefined {
	const kinds = new Map(ir.nodes.map((n) => [n.id, n.kind]));
	return (node) => {
		const kind = kinds.get(node) ?? "";
		const namespace = kind.slice(0, Math.max(0, kind.indexOf(".")));
		return hosts.find((h) => h.name === namespace)?.text;
	};
}

export function annotated(
	events: readonly ConcertEvent[],
	hostText: ReturnType<typeof hostTextOf>,
): Annotated[] {
	return events.map((e) => {
		if (e.type !== "progress") return e;
		const text = hostText(e.node);
		const wording = text?.progress?.(e.event);
		const actor = text?.actor?.(e.event);
		return {
			...e,
			...(wording !== undefined && { wording }),
			...(actor !== undefined && { actor }),
		};
	});
}

export const notesOf = (
	enrichment: Enrichment | undefined,
	node: string,
	hostText: ReturnType<typeof hostTextOf>,
): Record<string, string[]> =>
	(enrichment && hostText(node)?.notes?.(enrichment)) ?? {};

export const reportOf = (
	enrichment: Enrichment | undefined,
	node: string,
	hostText: ReturnType<typeof hostTextOf>,
): Record<string, unknown> | undefined =>
	enrichment && hostText(node)?.report?.(enrichment);

export const actorOf = (
	enrichment: Enrichment | undefined,
	node: string,
	hostText: ReturnType<typeof hostTextOf>,
): string | undefined => enrichment && hostText(node)?.actor?.(enrichment);

export const summaryOf = (
	enrichment: Enrichment | undefined,
	node: string,
	hostText: ReturnType<typeof hostTextOf>,
): string | undefined => enrichment && hostText(node)?.summary?.(enrichment);

export const actorFieldsOf = (
	enrichment: Enrichment | undefined,
	node: string,
	hostText: ReturnType<typeof hostTextOf>,
): Record<string, string> | undefined =>
	enrichment && hostText(node)?.actorFields?.(enrichment);

export const detailsOf = (
	enrichment: Enrichment | undefined,
	node: string,
	hostText: ReturnType<typeof hostTextOf>,
): Record<string, unknown> =>
	(enrichment && hostText(node)?.details?.(enrichment)) ?? {};

/** Each artifact as its path relative to the concert's artifact area; undefined when no output is left. */
export function valuesOf(
	ir: Ir,
	node: string,
	outputs: Readonly<Record<string, unknown>> | undefined,
	hostText: ReturnType<typeof hostTextOf>,
): Record<string, unknown> | undefined {
	const skipped = new Set(hostText(node)?.bookkeeping ?? []);
	const kept = Object.entries(outputs ?? {}).filter(
		([port]) => !skipped.has(port),
	);
	if (kept.length === 0) return undefined;
	const out = ir.nodes.find((n) => n.id === node)?.out ?? {};
	return withArtifactPaths(out, Object.fromEntries(kept));
}
