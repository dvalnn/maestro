import {
	CORE_TYPES,
	type Diagnostic,
	escapeSegment,
	type GraphIndex,
	type HostNode,
	IMPLICIT_OUT,
	type Ir,
	type IrEdge,
	type IrNode,
	isGroup,
	type JsonSchema,
	MAESTRO_TYPE,
	mapWorkers,
	messageOf,
	type Ports,
	type Scope,
	schemaMarkers,
	unreachableMarkers,
	type Validator,
	violations,
	type WorkerRef,
} from "@maestro/ir";
import {
	type Composed,
	configDiagnostic,
	type KeyPath,
	schemaErrors,
	sourceOf,
	valueAt,
} from "../config";
import type { Host, NodeKind } from "../host";
import type { LoadCode } from "../node";
import { type HostKind, isRecord, loadFunction } from "../shared";
import type { ComposeInput } from "./index";

type Lookup = (kind: string) => HostKind | undefined;

// A did-you-mean hint allows one edit per this many characters of the typed key, and at most `MAX_TYPOS`.
const CHARS_PER_TYPO = 3;
const MAX_TYPOS = 2;
// The pack of a scope that names none; no pack id contains `*`.
const ANY_PACK = "*";

const at = (rows: number[][], i: number, j: number) => rows[i]?.[j] ?? 0;

function distance(a: string, b: string): number {
	const [x, y] = [[...a], [...b]];
	const rows = [Array.from({ length: y.length + 1 }, (_, j) => j)];
	for (const [i, ca] of x.entries()) {
		const next = [i + 1];
		rows.push(next);
		for (const [j, cb] of y.entries()) {
			const edits = [
				at(rows, i, j + 1) + 1,
				at(rows, i + 1, j) + 1,
				at(rows, i, j) + (ca === cb ? 0 : 1),
			];
			if (ca === y[j - 1] && cb === x[i - 1])
				edits.push(at(rows, i - 1, j - 1) + 1);
			next.push(Math.min(...edits));
		}
	}
	return at(rows, x.length, y.length);
}

export function closest(word: string, candidates: readonly string[]) {
	const allowed = Math.min(MAX_TYPOS, Math.floor(word.length / CHARS_PER_TYPO));
	const ranked = candidates
		.map((c) => ({ c, d: distance(word, c) }))
		.filter(({ d }) => d <= allowed)
		.toSorted((x, y) => x.d - y.d || x.c.localeCompare(y.c));
	return ranked[0]?.c;
}

// An unclaimed key at `path`: `what` says what lacks it, `claimed` holds its siblings that are claimed, and `remedy`
// follows removing it in the hint when no sibling is near.
function unclaimed(
	config: Composed,
	path: KeyPath,
	what: string,
	claimed: readonly string[],
	remedy = "install what claims it",
): Diagnostic {
	const key = path.join(".");
	const near = closest(path.at(-1) ?? "", claimed);
	const fix = near && [...path.slice(0, -1), near].join(".");
	return configDiagnostic(
		"CFG.unclaimed",
		sourceOf(config, path),
		`config key '${key}' is claimed by ${what}`,
		fix
			? `Did you mean '${fix}'? Rename '${key}' to '${fix}'`
			: `Remove '${key}' from the config, or ${remedy}`,
	);
}

function notMapping(config: Composed, path: KeyPath, of: string): Diagnostic {
	const key = path.join(".");
	return configDiagnostic(
		"CFG.schema",
		sourceOf(config, path),
		`config '${key}' must be a mapping of ${of}`,
		`Set '${key}' to a mapping of ${of}, or remove it`,
	);
}

function packErrors(
	config: Composed,
	pack: string,
	compositions: Readonly<Record<string, readonly string[]>>,
): Diagnostic[] {
	const value = config.values[pack];
	if (!isRecord(value)) return [notMapping(config, [pack], "its compositions")];
	return Object.entries(value).flatMap(([id, params]) => {
		const names = Object.hasOwn(compositions, id)
			? compositions[id]
			: undefined;
		const path = [pack, id];
		if (!names)
			return [
				unclaimed(
					config,
					path,
					`no composition of pack '${pack}'`,
					Object.keys(compositions),
				),
			];
		if (!isRecord(params)) return [notMapping(config, path, "its params")];
		return Object.keys(params)
			.filter((param) => !names.includes(param))
			.map((param) =>
				unclaimed(
					config,
					[...path, param],
					`no param of composition '${pack}.${id}'`,
					names,
				),
			);
	});
}

function unreached(
	config: Composed,
	pack: string,
	compositions: Readonly<Record<string, readonly string[]>>,
	ir: Ir,
): Diagnostic[] {
	const reached = new Set([
		`${ir.composition.pack}.${ir.composition.id}`,
		...ir.scopes.map((s) => `${s.pack ?? ANY_PACK}.${s.composition}`),
	]);
	const value = config.values[pack];
	if (!isRecord(value)) return [];
	return Object.entries(value)
		.filter(
			([id, params]) =>
				Object.hasOwn(compositions, id) &&
				!reached.has(`${pack}.${id}`) &&
				!reached.has(`${ANY_PACK}.${id}`) &&
				isRecord(params),
		)
		.flatMap(([id, params]) =>
			Object.keys(params as Record<string, unknown>)
				.map((param) => sourceOf(config, [pack, id, param]))
				.filter((source) => source?.flag !== undefined)
				.map((source) =>
					configDiagnostic(
						"CFG.unreached",
						source,
						`config key '${pack}.${id}' reaches no composition of this concert`,
						`Drop the -c, or perform a composition that uses '${id}'`,
					),
				),
		);
}

// The composition that uses the scope: the nearest enclosing scope's, or the root's.
function userOf(ir: Ir, id: string): string {
	const outer = ir.scopes
		.filter((s) => id.startsWith(`${s.id}/`))
		.reduce<Scope | undefined>(
			(near, s) => (near && near.id.length > s.id.length ? near : s),
			undefined,
		);
	if (!outer) return `${ir.composition.pack}.${ir.composition.id}`;
	return outer.pack === undefined
		? outer.composition
		: `${outer.pack}.${outer.composition}`;
}

// Each param of `pack` that a `use` sets, by its config key, with the compositions whose uses set it.
function fixedParams(ir: Ir, pack: string) {
	const fixed = new Map<string, { path: KeyPath; users: Set<string> }>();
	for (const scope of ir.scopes.filter((s) => (s.pack ?? pack) === pack))
		for (const param of scope.fixed ?? []) {
			const path = [pack, scope.composition, param];
			const key = path.join(".");
			const { users } = fixed.get(key) ?? { users: new Set<string>() };
			fixed.set(key, { path, users: users.add(userOf(ir, scope.id)) });
		}
	return [...fixed].map(([key, entry]) => ({ key, ...entry }));
}

function fixedByUse(config: Composed, pack: string, ir: Ir): Diagnostic[] {
	return fixedParams(ir, pack)
		.filter(({ path }) => valueAt(config.values, path) !== undefined)
		.map((param) => ({ ...param, source: sourceOf(config, param.path) }))
		.filter(({ source }) => source?.flag !== undefined)
		.map(({ key, path, users, source }) => {
			const by = [...users].toSorted().join(", ");
			const hint = source?.concert
				? `Drop it with -c ${key}=!delete, unless another use needs it`
				: "Drop the -c, unless another use needs it";
			return {
				...configDiagnostic(
					"CFG.fixed",
					source,
					`config key '${key}' does nothing where ${by} sets that param in its use of '${path[1]}'`,
					hint,
				),
				severity: "warning",
				// A recorded key's own fix says to set it, which does nothing here.
				hint,
			};
		});
}

function collisions(
	core: ComposeInput["core"],
	hosts: readonly Host[],
	packs: ComposeInput["packs"],
): Diagnostic[] {
	const owners = [
		...Object.keys(core).map((ns) => [ns, "core"]),
		...hosts.flatMap((h) =>
			Object.keys(h.config).map((ns) => [ns, `host '${h.name}'`]),
		),
	];
	return owners
		.filter(([ns = ""]) => Object.hasOwn(packs, ns))
		.map(([ns, owner]) =>
			configDiagnostic(
				"CFG.claim",
				undefined,
				`config namespace '${ns}' is claimed by both ${owner} and pack '${ns}'`,
				`Rename pack '${ns}', or uninstall it`,
			),
		);
}

/**
 * A key nothing claims is an error (CFG-02). Under a composition the concert does not use, a `-c` key is an error but a
 * file or preset key is ignored, as is any key only an unused host claims (D-24).
 */
export function checkConfig(
	ajv: Validator,
	{ ir, core, hosts, packs, config }: ComposeInput,
	lookup: Lookup,
): Diagnostic[] {
	const used = new Set(ir.nodes.map((n) => lookup(n.kind)?.host));
	const claimed = [core, packs, ...hosts.map((h) => h.config)].flatMap((o) =>
		Object.keys(o),
	);
	return [
		...collisions(core, hosts, packs),
		...Object.keys(config.values).flatMap((key) => {
			if (!claimed.includes(key))
				return [
					unclaimed(
						config,
						[key],
						"no installed host, pack or core",
						claimed,
						"install the pack or host that claims it. To configure a composition file, make it a pack",
					),
				];
			const compositions = packs[key];
			return compositions
				? [
						...packErrors(config, key, compositions),
						...unreached(config, key, compositions, ir),
						...fixedByUse(config, key, ir),
					]
				: [];
		}),
		...[core, ...hosts.filter((h) => used.has(h)).map((h) => h.config)].flatMap(
			(schemas) => schemaErrors(ajv, schemas, config),
		),
	];
}

function schemasOf(ir: Ir): [string, JsonSchema][] {
	const ports = (at: string, p: Ports | undefined): [string, JsonSchema][] =>
		Object.entries(p ?? {}).map(([name, s]) => [
			`${at}/${escapeSegment(name)}`,
			s,
		]);
	return [
		...ir.scopes.flatMap((s, i) => ports(`/scopes/${i}/ports`, s.ports)),
		...ir.nodes.flatMap((n, i) => [
			...ports(`/nodes/${i}/in`, n.in),
			...ports(`/nodes/${i}/out`, n.out),
			...ports(`/nodes/${i}/inner`, isGroup(n) ? n.inner : undefined),
		]),
	];
}

function markerErrors(ir: Ir): Diagnostic[] {
	return schemasOf(ir).flatMap(([at, schema]) =>
		unreachableMarkers(schema).map(
			(pointer): Diagnostic => ({
				code: "TYPE.marker",
				severity: "error",
				path: at + pointer,
				message: `the ${MAESTRO_TYPE} at ${at + pointer} is out of reach of the artifact walker`,
				hint: "Move the marker under properties, additionalProperties, items or prefixItems, out of combinators such as anyOf",
			}),
		),
	);
}

function ownerErrors(ir: Ir, hosts: readonly Host[]): Diagnostic[] {
	const owned = new Set<string>([
		...Object.values(CORE_TYPES),
		...hosts.flatMap((h) => h.types),
	]);
	return schemasOf(ir)
		.flatMap(([at, schema]) =>
			schemaMarkers(schema).map((m) => ({ ...m, path: at + m.pointer })),
		)
		.filter(({ type }) => !owned.has(type))
		.map(
			({ path, type }): Diagnostic => ({
				code: "TYPE.owner",
				severity: "error",
				path,
				message: `the ${MAESTRO_TYPE} '${type}' at ${path} is owned by neither core nor an installed host`,
				hint: `Install the host that owns '${type}', or name a type core or an installed host owns`,
			}),
		);
}

const GUARD: JsonSchema = { type: "boolean" };

type SchemaObject = Exclude<JsonSchema, boolean>;
type Mismatch = { at: string; from: SchemaObject; to: SchemaObject };

const isSchema = (v: unknown): v is JsonSchema =>
	isRecord(v) || typeof v === "boolean";

// The schema of the port an edge leaves: a group's inner port seen from its body, else an output.
function sourceSchema(e: IrEdge, graph: GraphIndex): JsonSchema | undefined {
	const node = graph.nodes.get(e.from.node);
	if (!node || e.from.port === undefined) return undefined;
	const inner = isGroup(node) && graph.groupsOf(e.to.node).includes(node.id);
	const ports: Ports = inner ? node.inner : { ...IMPLICIT_OUT, ...node.out };
	return ports[e.from.port];
}

function targetSchema(e: IrEdge, graph: GraphIndex): JsonSchema | undefined {
	if (e.kind === "control") return GUARD;
	const node: IrNode | undefined = graph.nodes.get(e.to.node);
	const schema = node?.in?.[e.to.port];
	const fanin = e.kind === "data" && node?.kind === "code" && node.fanin;
	if (!fanin) return schema;
	const properties = isRecord(schema) ? schema.properties : undefined;
	return isRecord(properties) && isSchema(properties.value)
		? properties.value
		: undefined;
}

const declares = (s: SchemaObject) =>
	s.type !== undefined || s[MAESTRO_TYPE] !== undefined;

const typesOf = (s: SchemaObject) => [s.type].flat().map(String);

function typesFit(from: SchemaObject, to: SchemaObject): boolean {
	if (from.type === undefined || to.type === undefined) return true;
	const target = typesOf(to);
	return typesOf(from).every(
		(t) => target.includes(t) || (t === "integer" && target.includes("number")),
	);
}

// Enums, `required`, extra properties and annotations are not compared. A marked subschema describes content, which
// only a `core.json-file` compares (ADR 0007).
function mismatch(
	from: JsonSchema,
	to: JsonSchema,
	at: string,
): Mismatch | undefined {
	if (!isRecord(from) || !isRecord(to)) return undefined;
	const marker = from[MAESTRO_TYPE];
	if (marker !== to[MAESTRO_TYPE])
		return declares(from) && declares(to) ? { at, from, to } : undefined;
	if (marker !== undefined && marker !== CORE_TYPES.jsonFile) return undefined;
	if (!typesFit(from, to)) return { at, from, to };
	return childMismatch(from, to, at);
}

function childMismatch(
	from: SchemaObject,
	to: SchemaObject,
	at: string,
): Mismatch | undefined {
	const items =
		isSchema(from.items) && isSchema(to.items)
			? mismatch(from.items, to.items, `${at}/items`)
			: undefined;
	return items ?? propertyMismatch(from, to, at);
}

function propertyMismatch(
	from: SchemaObject,
	to: SchemaObject,
	at: string,
): Mismatch | undefined {
	const fromProps = isRecord(from.properties) ? from.properties : {};
	const toProps = isRecord(to.properties) ? to.properties : {};
	for (const [key, sub] of Object.entries(fromProps)) {
		const other = toProps[key];
		if (!isSchema(sub) || !isSchema(other)) continue;
		const found = mismatch(
			sub,
			other,
			`${at}/properties/${escapeSegment(key)}`,
		);
		if (found) return found;
	}
	return undefined;
}

const describe = (s: SchemaObject) =>
	String(s[MAESTRO_TYPE] ?? typesOf(s).join(" or "));

function edgeError(e: IrEdge, path: string, m: Mismatch): Diagnostic {
	const from = `${e.from.node}.${e.from.port}`;
	const to =
		e.kind === "control"
			? `the guard of ${e.to.node}`
			: `${e.to.node}.${e.to.port}`;
	const where = m.at ? ` at ${m.at}` : "";
	return {
		code: "TYPE.edge",
		severity: "error",
		node: e.to.node,
		path,
		message: `edge from '${from}' to '${to}' carries ${describe(m.from)} where ${describe(m.to)} is expected${where}`,
		hint: `Make the schemas of '${from}' and '${to}' agree, or convert the value in a code node between them`,
	};
}

function edgeErrors(ir: Ir, graph: GraphIndex): Diagnostic[] {
	return ir.edges.flatMap((e, i) => {
		const from = sourceSchema(e, graph);
		const to = targetSchema(e, graph);
		const found = from && to ? mismatch(from, to, "") : undefined;
		return found ? [edgeError(e, `/edges/${i}`, found)] : [];
	});
}

export function checkTypes(
	ir: Ir,
	graph: GraphIndex,
	hosts: readonly Host[],
): Diagnostic[] {
	return [
		...edgeErrors(ir, graph),
		...markerErrors(ir),
		...ownerErrors(ir, hosts),
	];
}

const isHostNode = (n: IrNode): n is HostNode => n.kind.includes(".");

export function checkHosts(
	ajv: Validator,
	ir: Ir,
	lookup: Lookup,
): Diagnostic[] {
	return ir.nodes.flatMap((n, i) => {
		if (!isHostNode(n)) return [];
		const found = lookup(n.kind);
		if (!found) return [kindError(n, i)];
		const config = configErrors(ajv, n, i, found.kind);
		return config.length ? config : portErrors(n, i, found);
	});
}

function kindError(node: HostNode, i: number): Diagnostic {
	return {
		code: "HOST.kind",
		severity: "error",
		node: node.id,
		path: `/nodes/${i}/kind`,
		message: `no installed host registers node kind '${node.kind}' of node '${node.id}'`,
		hint: `Install the host that registers '${node.kind}', or change the kind of '${node.id}'`,
	};
}

function configErrors(
	ajv: Validator,
	node: HostNode,
	i: number,
	kind: NodeKind,
): Diagnostic[] {
	const subject = (segments: string[]) =>
		`config${segments.length ? ` '${segments.join(".")}'` : ""} of node '${node.id}'`;
	return violations(ajv, kind.config, node.config ?? {}, subject).map(
		(message): Diagnostic => ({
			code: "HOST.config",
			severity: "error",
			node: node.id,
			path: `/nodes/${i}/config`,
			message,
			hint: `Change the config of '${node.id}' to match the config schema of kind '${node.kind}'`,
		}),
	);
}

const SIDES = ["in", "out"] as const;

type Side = (typeof SIDES)[number];

function portErrors(
	node: HostNode,
	i: number,
	{ host, kind }: HostKind,
): Diagnostic[] {
	let ports: { in: Ports; out: Ports };
	try {
		ports = kind.ports(node);
	} catch (e) {
		return [
			{
				code: "HOST.ports",
				severity: "error",
				node: node.id,
				path: `/nodes/${i}`,
				message: `host '${host.name}' failed in ports() of node '${node.id}': ${messageOf(e)}`,
				hint: `Check the setup of host '${host.name}', or uninstall it`,
			},
		];
	}
	return SIDES.flatMap((side) =>
		Object.keys({ ...node[side], ...ports[side] }).flatMap((port) => {
			const message = portProblem(node, side, port, ports[side]);
			return message
				? [portError(node, `/nodes/${i}/${side}`, side, message)]
				: [];
		}),
	);
}

function portProblem(
	node: HostNode,
	side: Side,
	port: string,
	declared: Ports,
): string | undefined {
	const ir = node[side]?.[port];
	const own = declared[port];
	const kind = `kind '${node.kind}'`;
	if (ir === undefined)
		return `node '${node.id}' lacks ${side} port '${port}', which ${kind} gives it`;
	if (own === undefined)
		return `node '${node.id}' has ${side} port '${port}', which ${kind} does not give it`;
	// Values flow from the IR's inputs into the kind, and from the kind's outputs into the IR.
	const found = side === "in" ? mismatch(ir, own, "") : mismatch(own, ir, "");
	if (!found) return undefined;
	const [inIr, inKind] =
		side === "in" ? [found.from, found.to] : [found.to, found.from];
	const where = found.at ? ` at ${found.at}` : "";
	return `${side} port '${port}' of node '${node.id}' is ${describe(inIr)} where ${kind} gives ${describe(inKind)}${where}`;
}

function portError(
	node: HostNode,
	path: string,
	side: Side,
	message: string,
): Diagnostic {
	return {
		code: "HOST.ports",
		severity: "error",
		node: node.id,
		path,
		message,
		hint: `Declare the ${side} ports of '${node.id}' as kind '${node.kind}' gives them for its config, or rebuild the IR`,
	};
}

/** A load error's message after its first line is the fix. */
export async function checkWorkers(
	ir: Ir,
	loadCode: LoadCode,
): Promise<Diagnostic[]> {
	const named = new Map<string, { ref: WorkerRef; node: string }>();
	mapWorkers(ir, (ref, node) => {
		const key = JSON.stringify([ref.runtime, ref.module, ref.export]);
		if (!named.has(key)) named.set(key, { ref, node });
		return ref;
	});
	const diagnostics: Diagnostic[] = [];
	for (const { ref, node } of named.values())
		try {
			await loadFunction(loadCode, ref);
		} catch (e) {
			const [why, fix] = messageOf(e).split("\n", 2);
			diagnostics.push({
				code: "SCOPE.export",
				severity: "error",
				node,
				message: `compose cannot load '${ref.export}' from '${ref.module}' for '${node}': ${why}`,
				hint:
					fix ??
					`Export '${ref.export}' from '${ref.module}', or fix the worker reference of '${node}'`,
			});
		}
	return diagnostics;
}
