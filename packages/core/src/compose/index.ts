import {
	type Diagnostic,
	type GraphIndex,
	type Ir,
	indexGraph,
	type JsonSchema,
	messageOf,
	type Plan,
	validator,
} from "@maestro/ir";
import type { Composed } from "../config";
import { type Bounds, type Host, hostSetup, type Roots } from "../host";
import type { LoadCode } from "../node";
import { kindLookup } from "../shared";
import { boundsOf, capErrors, type ExpansionOf, unexpanded } from "./bounds";
import { checkConfig, checkHosts, checkTypes, checkWorkers } from "./checks";
import { expand } from "./expand";

export type ComposeInput = {
	ir: Ir;
	config: Composed;
	roots: Roots;
	/** The config schemas the engine owns, by top-level key (CFG-01). */
	core: Readonly<Record<string, JsonSchema>>;
	/** Each installed pack's claims: its id, then its compositions' ids, then each one's param names (D-17). */
	packs: Readonly<Record<string, Readonly<Record<string, readonly string[]>>>>;
	hosts: readonly Host[];
	loadCode: LoadCode;
	/** Caps by name: `instances` caps the node-instance total, any other name the total of a named count (D-23). */
	caps: Bounds;
};

export type ComposeResult =
	| { ok: true; plan: Plan }
	| { ok: false; diagnostics: Diagnostic[]; plan?: Plan };

const hasError = (diagnostics: readonly Diagnostic[]) =>
	diagnostics.some((d) => d.severity === "error");

const HOST = "HOST";

export function stampHost(d: Diagnostic): Diagnostic {
	return d.code === HOST || d.code.startsWith(`${HOST}.`)
		? d
		: { ...d, code: `${HOST}.${d.code}` };
}

async function validations(
	{ hosts, config, roots }: ComposeInput,
	graph: GraphIndex,
) {
	const results = await Promise.all(
		hosts.map(async (host): Promise<Diagnostic[]> => {
			try {
				return (await host.validate(graph, hostSetup(host, config, roots))).map(
					stampHost,
				);
			} catch (e) {
				return [
					{
						code: `${HOST}.validate`,
						severity: "error",
						message: `host '${host.name}' failed in validate(): ${messageOf(e)}`,
						hint: `Check the setup of host '${host.name}', or uninstall it`,
					},
				];
			}
		}),
	);
	return results.flat();
}

/** Calls no author code, writes nothing and starts no host node (NFR-02, ADR 0009). An error from expansion, a host's `validate` or the bounds comes with the plan so far; one from the checks or the loading comes with none. */
export async function compose(input: ComposeInput): Promise<ComposeResult> {
	const { ir, hosts } = input;
	const graph = indexGraph(ir);
	const lookup = kindLookup(hosts);
	const ajv = validator();
	const checked = [
		...checkTypes(ir, graph, hosts),
		...checkConfig(ajv, input, lookup),
		...checkHosts(ajv, ir, lookup),
	];
	if (hasError(checked)) return { ok: false, diagnostics: checked };
	const unloaded = await checkWorkers(ir, input.loadCode);
	if (hasError(unloaded))
		return { ok: false, diagnostics: [...checked, ...unloaded] };
	const capped = (expansionOf: ExpansionOf, reach?: string) =>
		capErrors(boundsOf(ir, graph, expansionOf, lookup), input.caps, reach);
	const limit = capped(unexpanded).length
		? (sofar: ExpansionOf) => capped(sofar, "may reach at least")
		: undefined;
	const expanded = expand(ir, graph, limit);
	const expansionOf: ExpansionOf = (group, path) =>
		expanded.expansion[group.id]?.[path] ?? unexpanded(group, path);
	const diagnostics = [
		...checked,
		...expanded.diagnostics,
		...(await validations(input, graph)),
	];
	const bounds = boundsOf(ir, graph, expansionOf, lookup);
	if (!hasError(diagnostics))
		diagnostics.push(...capErrors(bounds, input.caps));
	const plan: Plan = {
		ir,
		expansion: expanded.expansion,
		bounds,
		diagnostics,
	};
	return hasError(diagnostics)
		? { ok: false, diagnostics, plan }
		: { ok: true, plan };
}

/** A host's counts come from its `bounds` hook only for a kind every node of which holds against the kind as the running host registers it; any other kind counts none. */
export function recordedPlan(ir: Ir, hosts: readonly Host[]): Plan {
	const graph = indexGraph(ir);
	const { expansion } = expand(ir, graph);
	const expansionOf: ExpansionOf = (group, path) =>
		expansion[group.id]?.[path] ?? unexpanded(group, path);
	const lookup = kindLookup(hosts);
	const faulted = new Set<string | undefined>(
		checkHosts(validator(), ir, lookup).flatMap((d) =>
			d.node === undefined ? [] : [graph.nodes.get(d.node)?.kind],
		),
	);
	const checked = (kind: string) =>
		faulted.has(kind) ? undefined : lookup(kind);
	const bounds = boundsOf(ir, graph, expansionOf, checked);
	return { ir, expansion, bounds, diagnostics: [] };
}
