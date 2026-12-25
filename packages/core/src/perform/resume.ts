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
	type NodeInstance,
	parseExpansion,
	showsInputs,
} from "@maestro/ir";
import type { Inputs } from "../node";
import { instanceKey, isRecord, sha256Hex } from "../shared";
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

/** An event that places an instance in the one order the record gives them. */
export type OrderedEvent = NodeInstance & {
	seq: number;
	type: "running" | "awaiting" | "settled" | "reused";
};

/** The attempt a resume goes on from: its graph and its records. */
export type Attempt = {
	ir: Ir;
	instances: readonly InstanceRecord[];
	/** The `instanceKey` of each instance the record holds an approval request of. */
	requests: ReadonlySet<string>;
	/** Of every attempt, oldest first. */
	events: readonly OrderedEvent[];
	/** The `seq` of the last event before the latest resume, 0 for none or where an older maestro did not record it. */
	resumedAfter: number;
};

export type Kept = {
	/** The leaf instances whose results stand. */
	instances: InstanceRecord[];
	/** The approvals that perform again on the request they have (ADR 0028). */
	holds: InstanceRecord[];
};

/**
 * What a resume with `ir` keeps (architecture 7). The other leaf instances perform again: each with no result `ir` can
 * use, each under `from`, and each that reads from one of those.
 */
export function keptOf(ir: Ir, attempt: Attempt, from?: Step): Kept {
	const { instances } = attempt;
	const index = indexGraph(ir);
	const old = indexGraph(attempt.ir);
	const lastOf = orderOf(attempt.events);
	// A hold keeps its request only when its approval would be kept, had it settled ok.
	const settled = new Map(
		openHoldsOf(attempt).map((i) => [
			i,
			{ ...i, status: "ok" as const, stale: false },
		]),
	);
	const holds = new Set<InstanceRecord>(settled.values());
	const leaves = leavesOf(index, instances).map((i) => settled.get(i) ?? i);
	const { reads, resultOf } = readsOf(index, old, leaves);
	// Not left over from before an earlier resume, whose later attempts did not read it.
	const live = memo(
		(i: InstanceRecord): boolean =>
			!i.stale || (i.status === "skipped" && reads(i).every(live)),
	);
	// Whether `s` was in the attempt that asked for hold `i`, and not left over from before it: a resume starts each
	// outermost group again.
	const wasRead = (i: InstanceRecord, s: InstanceRecord) => {
		const [outermost] = index.groupsOf(s.node);
		if (outermost === undefined) return true;
		const asked = lastOf(i, ["awaiting"]);
		const group = { node: outermost, expansion: "" };
		return (
			lastOf(s, ["settled", "reused"], asked) >
			lastOf(group, ["running"], asked)
		);
	};
	const sourcesOf = (i: InstanceRecord) =>
		reads(i).filter((s) => (holds.has(i) ? wasRead(i, s) : i.stale || live(s)));
	const seeds = leaves.filter(
		(i) =>
			// A skip is worked out again for free, so no reader of it performs again for that.
			i.status !== "skipped" && (i.stale || unusable(index, old, i.node)),
	);
	const reached: Reads = {
		sources: new Map(leaves.map((i) => [i, sourcesOf(i)])),
		ended: new Set(resultOf(ir.result.node, [])),
		isFree: (i) =>
			i.status === "skipped" ||
			["code", "assert"].includes(index.nodes.get(i.node)?.kind ?? ""),
		// A stale reader from before `source` settled read an older result.
		hasRead: (reader, source) =>
			!reader.stale ||
			lastOf(reader, [reader.status === "skipped" ? "settled" : "running"]) >
				lastOf(source, ["settled"]),
	};
	const first = [UNREAD, ...seeds, ...under(leaves, from)];
	const rerun = spread(new Set(first), reached);
	// A ruling must not pass what an edit changed: a hold also asks again when its own step, what a group around it starts
	// on, or a skipped step behind it was edited. That step may now perform.
	const unseen = leaves.filter(
		(i) =>
			(holds.has(i) || i.status === "skipped") && edited(index, old, i.node),
	);
	const asking = spread(new Set([...first, ...unseen]), reached);
	return {
		instances: leaves.filter(
			(i) => !rerun.has(i) && i.status !== "skipped" && !holds.has(i),
		),
		holds: leaves.filter((i) => holds.has(i) && !asking.has(i)),
	};
}

/**
 * The approvals of a settled concert that its end left on their request (ADR 0028): settled `failed`, with all they
 * read settled before they asked. They may have a ruling already.
 */
export function openHoldsOf({
	ir,
	instances,
	requests,
	events,
}: Attempt): InstanceRecord[] {
	const index = indexGraph(ir);
	const leaves = leavesOf(index, instances);
	const lastOf = orderOf(events);
	const { reads } = readsOf(index, index, leaves);
	// Each resume settles a skip again with nothing changed, so it counts by what it read.
	const settledAt = memo((i: InstanceRecord): number =>
		i.status === "skipped"
			? Math.max(NEVER, ...reads(i).map(settledAt))
			: lastOf(i, ["settled"]),
	);
	return leaves.filter(
		(i) =>
			i.status === "failed" &&
			requests.has(instanceKey(i)) &&
			reads(i).every((s) => settledAt(s) < lastOf(i, ["awaiting"])),
	);
}

function leavesOf(index: GraphIndex, instances: readonly InstanceRecord[]) {
	return instances.filter((i) => {
		const node = index.nodes.get(i.node);
		return node !== undefined && !isGroup(node);
	});
}

// Before the `seq` of every event.
const NEVER = 0;

/** The `seq` of the last event of an instance that is one of `types`, before event `before`; 0 for none. */
export function orderOf(events: readonly OrderedEvent[]) {
	const byInstance = Map.groupBy(events, instanceKey);
	return (
		i: NodeInstance,
		types: readonly OrderedEvent["type"][],
		before = Number.POSITIVE_INFINITY,
	): number =>
		byInstance
			.get(instanceKey(i))
			?.findLast((e) => types.includes(e.type) && e.seq < before)?.seq ?? NEVER;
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
				group.literals?.items,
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

export function memo<K, V>(of: (key: K) => V): (key: K) => V {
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
	/** Whether `reader` started on `source` as it is now. */
	hasRead: (reader: InstanceRecord, source: InstanceRecord) => boolean;
};

// Adds each reader of `rerun`, and what nothing went on from: a failure with no kept reader, a rejection with no started
// one. A rejection that nothing read yet stays, unless it is the result.
function spread(
	rerun: Set<InstanceRecord>,
	{ sources, ended, isFree, hasRead }: Reads,
): Instances {
	const readers = Map.groupBy(
		[...sources].flatMap(([reader, read]) =>
			read.map((source) => ({ source, reader })),
		),
		(r) => r.source,
	);
	const wentOnFrom = (status: "failed" | "rejected") => {
		const used = memo((i: InstanceRecord): boolean => {
			const by = (readers.get(i) ?? []).filter((r) => hasRead(r.reader, i));
			if (by.length === 0) return status === "rejected" && !ended.has(i);
			return by.some(
				({ reader: r }) =>
					!(status === "failed" && rerun.has(r)) && (!isFree(r) || used(r)),
			);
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

/**
 * Which of `instances` each instance read: over its own edges, and in a group's body, what its round started on. A group
 * stands for its own instances, what settled each of its rounds, and what it started on.
 */
export function readsOf(
	index: GraphIndex,
	old: GraphIndex,
	instances: readonly InstanceRecord[],
) {
	const rows = Map.groupBy(instances, (i) => i.node);

	const resultOf = (
		id: string,
		prefix: readonly string[],
	): InstanceRecord[] => {
		const node = index.nodes.get(id);
		const at = formatExpansion(prefix);
		const own = [
			...(isNew(index, old, id) ? [UNREAD] : []),
			...(rows.get(id) ?? []).filter((i) => i.expansion.startsWith(at)),
		];
		if (!isGroup(node)) return own;
		const delivered = settlersOf(node).flatMap((s) => resultOf(s, prefix));
		// What it started on too: it may have started nothing, or hold only what an earlier attempt left.
		return [...own, ...delivered, ...startOf(id, prefix)];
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
		reads: memo((i: InstanceRecord) => startOf(i.node, keysOf(i))),
	};
}

/** A group whose rounds each start on the one before. */
export const inRounds = (group: GroupNode) =>
	group.kind === "loop" || group.kind === "fold" || group.kind === "find";

// The body nodes that settle a round: its members, and the node its test or condition reads. A loop's test may read the
// loop's own state, which its members give.
const settlersOf = (group: GroupNode) =>
	[
		...Object.values(group.members),
		...(group.kind === "loop" ? [group.test.port.node] : []),
		...("cond" in group ? [group.cond.node] : []),
	].filter((id) => id !== group.id);
