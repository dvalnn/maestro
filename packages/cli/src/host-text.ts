import { instanceKey } from "@maestro/core";
import type { Host, HostSetup, Metrics } from "@maestro/core/host";
import type { InstanceRecord, TextLookup } from "@maestro/core/perform";
import type { ConcertEvent, Enrichment, Ir } from "@maestro/ir";
import {
	type Annotated,
	type InstanceState,
	seen,
} from "@maestro/render-text/live";
import { withArtifactPaths } from "./output";

export function annotated(
	events: readonly ConcertEvent[],
	hostText: TextLookup,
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

export const reportOf = (
	enrichment: Enrichment | undefined,
	node: string,
	hostText: TextLookup,
): Record<string, unknown> | undefined =>
	enrichment && hostText(node)?.report?.(enrichment);

export const actorOf = (
	enrichment: Enrichment | undefined,
	node: string,
	hostText: TextLookup,
): string | undefined => enrichment && hostText(node)?.actor?.(enrichment);

export const summaryOf = (
	enrichment: Enrichment | undefined,
	node: string,
	hostText: TextLookup,
): string | undefined => enrichment && hostText(node)?.summary?.(enrichment);

export const actorFieldsOf = (
	enrichment: Enrichment | undefined,
	node: string,
	hostText: TextLookup,
): Record<string, string> | undefined =>
	enrichment && hostText(node)?.actorFields?.(enrichment);

export const detailsOf = (
	enrichment: Enrichment | undefined,
	node: string,
	hostText: TextLookup,
): Record<string, unknown> =>
	(enrichment && hostText(node)?.details?.(enrichment)) ?? {};

export const detailLinesOf = (
	enrichment: Enrichment | undefined,
	node: string,
	hostText: TextLookup,
): Record<string, string> =>
	(enrichment && hostText(node)?.detailLines?.(enrichment)) ?? {};

/** Each artifact as its path relative to the concert's artifact area; undefined when no output is left. */
export function valuesOf(
	ir: Ir,
	node: string,
	outputs: Readonly<Record<string, unknown>> | undefined,
	hostText: TextLookup,
): Record<string, unknown> | undefined {
	const skipped = new Set(hostText(node)?.bookkeeping ?? []);
	const kept = Object.entries(outputs ?? {}).filter(
		([port]) => !skipped.has(port),
	);
	if (kept.length === 0) return undefined;
	const out = ir.nodes.find((n) => n.id === node)?.out ?? {};
	return withArtifactPaths(out, Object.fromEntries(kept));
}

/** What a running instance's current attempt has done so far. */
export type Activity = {
	usage: Metrics;
	limits: { timeoutMs?: number; tokens?: number };
	repeats: { count: number; text: string } | null;
	fields: Record<string, unknown>;
	/** The hosts' own fields, a plain line each. */
	lines: string[];
	agent?: string;
	recent: InstanceState["recent"];
};

type Running = InstanceRecord & { name: string };

function attemptOf(events: readonly ConcertEvent[], instance: Running) {
	const key = instanceKey(instance);
	const own = events.filter((e) => instanceKey(e) === key);
	const [first, ...rest] = own.slice(
		own.findLastIndex((e) => e.type === "running"),
	);
	if (first?.type !== "running")
		throw new Error(`the record holds no start of '${instance.name}'`);
	return [first, ...rest] as const;
}

type Asked = {
	concert: string;
	events: readonly ConcertEvent[];
	hosts: readonly Host[];
	hostText: TextLookup;
	setupOf: (host: Host) => HostSetup;
	signal: AbortSignal;
};

export async function activityOf(
	instance: Running,
	{ concert, events, hosts, hostText, setupOf, signal }: Asked,
): Promise<Activity> {
	const attempt = attemptOf(events, instance);
	const [state] = seen(new Map(), annotated(attempt, hostText)).values();
	const reads = await Promise.all(
		hosts.map((host) =>
			host.running?.(
				{ concert, id: instance.name, events: attempt },
				setupOf(host),
				signal,
			),
		),
	);
	const given = reads.filter((read) => read !== undefined);
	return {
		usage: given.find((read) => read.usage)?.usage ?? {},
		limits: given.find((read) => read.limits)?.limits ?? {},
		repeats: given.find((read) => read.repeats)?.repeats ?? null,
		fields: Object.assign({}, ...given.map((read) => read.fields)),
		lines: given.flatMap((read) => read.text ?? []),
		agent: state?.agent,
		recent: state?.recent ?? [],
	};
}
