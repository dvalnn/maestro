import {
	type ApprovalNode,
	ARTIFACT_TYPES,
	canonicalJson,
	findMarked,
	formatExpansion,
	type GraphIndex,
	type GroupNode,
	type Ir,
	type IrEdge,
	type IrNode,
	indexGraph,
	isGroup,
	parseExpansion,
	showsInputs,
} from "@maestro/ir";
import type { Inputs } from "../node";
import { isRecord, sha256Hex } from "../shared";
import type { InstanceRecord } from "./record";

export type Leaf = Exclude<IrNode, GroupNode>;

/**
 * What an approval's ruling counts for (ADR 0021), `prompt` as the operator sees it. Each input artifact stands for its
 * content hash, and object keys are in order.
 */
export function resumeKey(
	node: ApprovalNode,
	inputs: Inputs,
	prompt: string,
): string {
	const hashes = new Map<unknown, unknown>();
	for (const [port, schema] of Object.entries(node.in ?? {}))
		for (const { type, value } of findMarked(schema, inputs[port]))
			if (ARTIFACT_TYPES.has(type) && isRecord(value))
				hashes.set(value, value.contentHash);
	const text = canonicalJson({ node, inputs, prompt }, (value) =>
		hashes.has(value) ? hashes.get(value) : value,
	);
	return sha256Hex(text);
}

/** A node or scope, and the keys of its first enclosing groups: every instance under it. */
export type Step = { node: string; keys: readonly string[] };

/** The attempt a resume goes on from: its graph and its records. */
export type Attempt = { ir: Ir; instances: readonly InstanceRecord[] };

/**
 * The recorded leaf instances a resume with `ir` keeps (architecture 7). The others perform again: each with no result
 * `ir` can use, each under `from`, and each that reads from one of those.
 */
export function keptOf(
	ir: Ir,
	{ ir: before, instances }: Attempt,
	from?: Step,
): InstanceRecord[] {
	const index = indexGraph(ir);
	const old = indexGraph(before);
	const leaves = instances.filter((i) => {
		const node = index.nodes.get(i.node);
		return node !== undefined && !isGroup(node);
	});
	const { edges, round, resultOf } = readsOf(index, old, leaves);
	const reads = memo((i: InstanceRecord) => [...edges(i), ...round(i)]);
	// Not left over from before an earlier resume, whose later attempts did not read it.
	const live = memo(
		(i: InstanceRecord): boolean =>
			!i.stale || (i.status === "skipped" && reads(i).every(live)),
	);
	const liveOf = (i: InstanceRecord, read: readonly InstanceRecord[]) =>
		read.filter((s) => i.stale || live(s));
	const sources = new Map(leaves.map((i) => [i, liveOf(i, reads(i))]));
	const seeds = leaves.filter(
		(i) =>
			// A skip is worked out again for free, so no reader of it performs again for that.
			i.status !== "skipped" && (i.stale || unusable(index, old, i.node)),
	);
	const rerun = spread(new Set([UNREAD, ...seeds, ...under(leaves, from)]), {
		sources,
		ended: new Set(resultOf(ir.result.node, [])),
		isFree: (i) =>
			i.status === "skipped" ||
			["code", "assert"].includes(index.nodes.get(i.node)?.kind ?? ""),
	});
	return leaves.filter((i) => !rerun.has(i) && i.status !== "skipped");
}

// Stands for a result the recorded attempt could not give, so whatever reads it performs again.
const UNREAD: InstanceRecord = {
	node: "",
	expansion: "",
	status: "running",
	stale: false,
	metrics: {},
	artifacts: [],
};

// Whether an edit leaves the results of `id` unfit for the new graph: another step had them, or it has other outputs,
// approves something else, or is in a group of other items.
function unusable(index: GraphIndex, old: GraphIndex, id: string): boolean {
	const changed = (of: (index: GraphIndex) => unknown) =>
		differs(of(index), of(old));
	return (
		isNew(index, old, id) ||
		changed((g) => g.nodes.get(id)?.out) ||
		(index.nodes.get(id)?.kind === "approval" &&
			changed((g) => [g.nodes.get(id), readsAs(g, id), edgesInto(g, id)])) ||
		index.groupsOf(id).some((group) => changed((g) => itemsOf(g, group)))
	);
}

// Whether the prompt of `id` shows input values: the same prompt reads otherwise from IR 1.7.
function readsAs(index: GraphIndex, id: string): boolean {
	const node = index.nodes.get(id);
	return node?.kind === "approval" && showsInputs(index.irVersion, node.prompt);
}

// Whether `old` has no such step, or no such group reading the same.
function isNew(index: GraphIndex, old: GraphIndex, id: string): boolean {
	const [node, was] = [index.nodes.get(id), old.nodes.get(id)];
	return isGroup(node)
		? differs(
				[withoutCode(node), edgesInto(index, id)],
				[withoutCode(was), edgesInto(old, id)],
			)
		: was === undefined ||
				isGroup(was) ||
				differs(index.groupsOf(id), old.groupsOf(id));
}

function itemsOf(index: GraphIndex, id: string): unknown {
	const group = index.nodes.get(id);
	return isGroup(group) && group.kind !== "loop"
		? [
				group.items,
				edgesInto(index, id).filter((e) => portOf(e) === "items"),
				"key" in group && group.key?.export,
			]
		: undefined;
}

// Ordered by port, as the order an author lists inputs in changes nothing.
const edgesInto = (index: GraphIndex, id: string) =>
	index.edgesInto(id).toSorted((a, b) => portOf(a).localeCompare(portOf(b)));

const portOf = ({ to }: IrEdge) => ("port" in to && to.port) || "";

/** Whether an edit changed what `node` is or reads. Its code is left out, as one hash covers a whole module. */
export function edited(
	index: GraphIndex,
	old: GraphIndex,
	node: string,
): boolean {
	const definition = (g: GraphIndex) => [
		withoutCode(g.nodes.get(node)),
		[node, ...g.groupsOf(node)].map((id) => edgesInto(g, id)),
	];
	return differs(definition(index), definition(old));
}

function withoutCode(node: IrNode | undefined): unknown {
	if (node?.kind === "code") return { ...node, worker: node.worker.export };
	return node && "key" in node ? { ...node, key: node.key?.export } : node;
}

const differs = (a: unknown, b: unknown) =>
	canonicalJson(a ?? null) !== canonicalJson(b ?? null);

function memo<K, V>(of: (key: K) => V): (key: K) => V {
	const known = new Map<K, V>();
	return (key) => {
		const value = known.has(key) ? (known.get(key) as V) : of(key);
		known.set(key, value);
		return value;
	};
}

type Instances = ReadonlySet<InstanceRecord>;
type Reads = {
	sources: ReadonlyMap<InstanceRecord, readonly InstanceRecord[]>;
	/** What gave the concert its result. */
	ended: Instances;
	/** Whether it costs nothing, so it went on from what it read only when another went on from it. */
	isFree: (i: InstanceRecord) => boolean;
};

// Adds each reader of `rerun`, and what nothing went on from: a failure with no kept reader, a rejection with no started
// one. A rejection that nothing read yet stays, unless it is the result.
function spread(
	rerun: Set<InstanceRecord>,
	{ sources, ended, isFree }: Reads,
): Instances {
	const readers = Map.groupBy(
		[...sources].flatMap(([reader, read]) =>
			read.map((source) => ({ source, reader })),
		),
		(r) => r.source,
	);
	const wentOnFrom = (status: "failed" | "rejected") => {
		const lost = (r: InstanceRecord) =>
			rerun.has(r) && (status === "failed" || r.stale);
		const used = memo((i: InstanceRecord): boolean => {
			const by = readers.get(i);
			if (!by) return status === "rejected" && !ended.has(i);
			return by.some(({ reader: r }) => !lost(r) && (!isFree(r) || used(r)));
		});
		return used;
	};
	for (let size = -1; size !== rerun.size; ) {
		size = rerun.size;
		const used = {
			failed: wentOnFrom("failed"),
			rejected: wentOnFrom("rejected"),
		};
		const stopped = (i: InstanceRecord) =>
			(i.status === "failed" || i.status === "rejected") && !used[i.status](i);
		for (const [i, read] of sources)
			if (read.some((s) => rerun.has(s)) || stopped(i)) rerun.add(i);
	}
	return rerun;
}

/** The instances `step` stands for. */
export const under = (instances: readonly InstanceRecord[], step?: Step) =>
	instances.filter(
		(i) =>
			step &&
			(i.node === step.node || i.node.startsWith(`${step.node}/`)) &&
			i.expansion.startsWith(formatExpansion(step.keys)),
	);

// The leaf instances each leaf instance read: over its own edges, and as a group's body, what its `round` started on. A
// group stands for what settled each of its rounds, and what it started on.
function readsOf(
	index: GraphIndex,
	old: GraphIndex,
	leaves: readonly InstanceRecord[],
) {
	const rows = Map.groupBy(leaves, (i) => i.node);

	const resultOf = (
		id: string,
		prefix: readonly string[],
	): InstanceRecord[] => {
		const node = index.nodes.get(id);
		const at = formatExpansion(prefix);
		const unread = isNew(index, old, id) ? [UNREAD] : [];
		if (!isGroup(node))
			return [
				...unread,
				...(rows.get(id) ?? []).filter((i) => i.expansion.startsWith(at)),
			];
		const delivered = settlersOf(node).flatMap((s) => resultOf(s, prefix));
		// What it started on too: it may have started nothing, or hold only what an earlier attempt left.
		return [...unread, ...delivered, ...startOf(id, prefix)];
	};

	const edgesOf = (id: string, keys: readonly string[]): InstanceRecord[] => {
		const groups = index.groupsOf(id);
		return index
			.edgesInto(id)
			.map((e) => e.from.node)
			.filter((from) => !groups.includes(from))
			.flatMap((from) =>
				resultOf(from, keys.slice(0, index.groupsOf(from).length)),
			);
	};

	const roundOf = (id: string, keys: readonly string[]): InstanceRecord[] => {
		const group = index.nodes.get(index.groupsOf(id).at(-1) ?? "");
		// Fewer keys stand for every round, which each hold what they started on.
		if (!isGroup(group) || keys.length < index.groupsOf(id).length) return [];
		const outer = keys.slice(0, -1);
		const round = Number(keys.at(-1));
		return inRounds(group) && round > 0
			? settlersOf(group).flatMap((s) =>
					resultOf(s, [...outer, String(round - 1)]),
				)
			: startOf(group.id, outer);
	};

	const startOf = (id: string, keys: readonly string[]) => [
		...edgesOf(id, keys),
		...roundOf(id, keys),
	];
	const keysOf = (i: InstanceRecord) => parseExpansion(i.expansion) ?? [];
	return {
		resultOf,
		edges: (i: InstanceRecord) => edgesOf(i.node, keysOf(i)),
		round: (i: InstanceRecord) => roundOf(i.node, keysOf(i)),
	};
}

// A group whose rounds each start on the one before.
const inRounds = (group: GroupNode) =>
	group.kind === "loop" || group.kind === "fold" || group.kind === "find";

// The body nodes that settle a round: its members, and the node its test or condition reads. A loop's test may read the
// loop's own state, which its members give.
const settlersOf = (group: GroupNode) =>
	[
		...Object.values(group.members),
		...(group.kind === "loop" ? [group.test.port.node] : []),
		...("cond" in group ? [group.cond.node] : []),
	].filter((id) => id !== group.id);
