import {
	formatExpansion,
	type GraphIndex,
	type GroupNode,
	IMPLICIT_OUT,
	type IrEdge,
	type IrNode,
	indexGraph,
	isGroup,
	type PortRef,
	parseExpansion,
} from "@maestro/ir";
import type { Host, ResultBy } from "../host";
import { instanceKey, kindLookup } from "../shared";
import type { ConcertResult, InstanceRecord } from "./record";
import {
	type Attempt,
	inRounds,
	memo,
	type OrderedEvent,
	orderOf,
	readsOf,
	under,
} from "./resume";

/** On whose word a result stands: a tool's, an agent's or an operator's (ADR 0029). */
export type Basis = ResultBy["basis"] | "ruled";

export type TracedStep = InstanceRecord & { basis: Basis };

export type Trace = {
	/** In the order the record holds their settlements. */
	steps: TracedStep[];
	/** Whether a resume kept a step on the path, shown or not: an edit may have changed what that step reads. */
	kept: boolean;
};

/** The steps `result` rests on (ADR 0029), or `undefined` where it names no step to start at. */
export function traceOf(
	attempt: Attempt,
	result: ConcertResult | undefined,
	hosts: readonly Host[],
): Trace | undefined {
	const graph = indexGraph(attempt.ir);
	const rows = attempt.instances.filter((i) => !i.stale);
	const start = rows.find(
		(i) => i.node === result?.node && i.expansion === result.expansion,
	);
	if (!start) return undefined;
	const kindOf = kindLookup(hosts);
	const resultBy = (kind: string) => kindOf(kind)?.kind.resultBy;
	const settledAt = settledAtOf(attempt.events);
	const began = beganAfter(attempt, rows);
	const isKept = (i: InstanceRecord) => settledAt(i) <= began;
	const path = pathFrom(start, graph, rows);
	const basisOf = basesOf({ graph, rows, resultBy, isKept });
	// Each step is classed after what it read, so a long loop does not recurse through all its rounds.
	const steps = path
		.toSorted((a, b) => settledAt(a) - settledAt(b))
		.map((i) => ({ ...i, basis: basisOf(i), row: i }))
		.filter(
			({ row }) => row === start || isShown(row, { graph, rows, resultBy }),
		)
		.map(({ row, ...step }) => step);
	return { steps, kept: path.some(isKept) };
}

type Rows = readonly InstanceRecord[];
type Known = {
	graph: GraphIndex;
	rows: Rows;
	resultBy: (kind: string) => ResultBy | undefined;
};

function settledAtOf(events: readonly OrderedEvent[]) {
	const lastOf = orderOf(events);
	return (i: InstanceRecord) => lastOf(i, ["settled"]);
}

const keysOf = ({ expansion }: InstanceRecord) =>
	parseExpansion(expansion) ?? [];

function pathFrom(start: InstanceRecord, graph: GraphIndex, rows: Rows) {
	const { reads, resultOf } = readsOf(graph, graph, rows);
	const path = new Set([start]);
	// A set gives the members added while it is read, too.
	for (const i of path) {
		const read = isGroup(graph.nodes.get(i.node))
			? resultOf(i.node, keysOf(i))
			: reads(i);
		for (const source of read) path.add(source);
	}
	return [...path];
}

function isShown(i: InstanceRecord, { graph, rows, resultBy }: Known): boolean {
	const node = graph.nodes.get(i.node);
	if (isGroup(node)) return i.status === "failed" && !hasFailedInside(i, rows);
	if (i.status === "failed" || i.status === "rejected") return true;
	const isPlumbing = isDerived(node) || resultBy(node?.kind ?? "")?.plumbing;
	return i.status !== "skipped" && !isPlumbing;
}

// Its result is made from what it read alone.
const isDerived = (node: IrNode | undefined) =>
	node?.kind === "code" || node?.kind === "assert";

const hasFailedInside = (group: InstanceRecord, rows: Rows) =>
	under(rows, { node: group.node, keys: keysOf(group) }).some(
		(i) => i !== group && i.status === "failed",
	);

// The last event before the latest attempt, 0 for the first. An older record does not hold it, but there each attempt
// with a result settled or reused the steps outside groups again.
function beganAfter({ events, resumedAfter }: Attempt, rows: Rows): number {
	if (resumedAfter > 0) return resumedAfter;
	const top = new Set(rows.filter((i) => i.expansion === "").map(instanceKey));
	const byStep = Map.groupBy(events, instanceKey);
	const starts = [...top].flatMap((key) => {
		const own = byStep.get(key) ?? [];
		const ended = own.filter(
			(e) => e.type === "settled" || e.type === "reused",
		);
		const before = ended.at(-2);
		const first = before && own.find((e) => e.seq > before.seq);
		return first ? [first.seq - 1] : [];
	});
	return starts.length > 0 ? Math.min(...starts) : 0;
}

// One claim makes a result claimed, else one ruling makes it ruled.
const weakest = (bases: readonly Basis[]): Basis =>
	(["claimed", "ruled"] as const).find((b) => bases.includes(b)) ?? "checked";

type Keys = readonly string[];

// The basis of each instance's outcome. What only orders or guards a step that ran counts for its path, not its basis.
function basesOf({
	graph,
	rows,
	resultBy,
	isKept,
}: Known & { isKept: (i: InstanceRecord) => boolean }) {
	const byKey = new Map(rows.map((i) => [instanceKey(i), i]));
	const byNode = Map.groupBy(rows, (i) => i.node);

	const rowOf = (node: string, keys: Keys) =>
		byKey.get(
			instanceKey({
				node,
				expansion: formatExpansion(keys.slice(0, graph.groupsOf(node).length)),
			}),
		);
	const rowsIn = (nodes: readonly string[], keys: Keys) => {
		const at = formatExpansion(keys);
		return nodes.flatMap((node) =>
			(byNode.get(node) ?? []).filter((i) => i.expansion.startsWith(at)),
		);
	};

	const outcomeOf = memo((i: InstanceRecord): Basis => {
		const node = graph.nodes.get(i.node);
		if (!node) return "claimed";
		if (i.status === "skipped") return skippedBasis(node, i);
		return isGroup(node) ? groupBasis(node, keysOf(i)) : ranBasis(node, i);
	});

	// A group that started is skipped for want of items, by a member or by a halt, so it rests on what is inside too.
	const skippedBasis = (node: IrNode, i: InstanceRecord): Basis =>
		weakest([
			skipBasis(node.id, keysOf(i)),
			...(isGroup(node) && i.startedAt !== undefined
				? [groupBasis(node, keysOf(i))]
				: []),
		]);

	const ranBasis = (node: IrNode, i: InstanceRecord): Basis => {
		if (node.kind === "approval")
			return i.status === "failed" ? "checked" : "ruled";
		if (!isDerived(node)) return resultBy(node.kind)?.basis ?? "claimed";
		// The record holds only the latest graph, which may not show what a kept step read.
		return isKept(i) ? "claimed" : readBasis(node, keysOf(i));
	};

	const portOf = (i: InstanceRecord | undefined, port = ""): Basis => {
		if (!i) return "claimed";
		const by = resultBy(graph.nodes.get(i.node)?.kind ?? "");
		const isChecked =
			by?.basis === "claimed" && by.checkedOutputs?.includes(port);
		return isChecked ? "checked" : outcomeOf(i);
	};

	const sourceOutcome = ({ from }: IrEdge, keys: Keys): Basis =>
		portOf(rowOf(from.node, keys));

	const isInner = ({ from, to }: IrEdge) =>
		graph.groupsOf(to.node).includes(from.node);

	const edgeBasis = (edge: IrEdge, keys: Keys): Basis => {
		const { node, port } = edge.from;
		const group = graph.nodes.get(node);
		return isGroup(group) && isInner(edge)
			? innerBasis(group, port ?? "", keys)
			: portOf(rowOf(node, keys), port);
	};

	// A fan-in step also reads how each source settled, which is never better founded than its value.
	const readBasis = (node: IrNode, keys: Keys): Basis => {
		const isFanIn = node.kind === "code" && node.fanin === true;
		const read = graph.edgesInto(node.id).filter((e) => e.kind !== "control");
		return weakest([
			...Object.keys(node.literals ?? {}).map(() => "claimed" as const),
			...read.map((e) =>
				isFanIn && !isInner(e) ? sourceOutcome(e, keys) : edgeBasis(e, keys),
			),
		]);
	};

	// `keys` are of a step inside `group`.
	const innerBasis = (group: GroupNode, port: string, keys: Keys): Basis => {
		if (port === "index") return "checked";
		const outer = keys.slice(0, graph.groupsOf(group.id).length);
		if (group.kind !== "loop" && port === "item")
			return inputBasis(group, "items", outer);
		const before = carriedBy(group, keys);
		if (before) return portOf(before, port);
		return Object.hasOwn(IMPLICIT_OUT, port)
			? startOutcome(group, outer)
			: inputBasis(group, port, outer);
	};

	// The member that gave the state of the round `keys` are in, if a round came before.
	const carriedBy = (group: GroupNode, keys: Keys) => {
		const depth = graph.groupsOf(group.id).length;
		const round = Number(keys[depth]);
		if (group.kind !== "loop" && group.kind !== "fold") return undefined;
		const before = [...keys.slice(0, depth), String(round - 1)];
		return Object.values(group.members)
			.map((member) => rowOf(member, before))
			.find((i) => i !== undefined);
	};

	const inputBasis = (group: GroupNode, port: string, keys: Keys): Basis => {
		const fed = graph
			.edgesInto(group.id)
			.filter((e) => "port" in e.to && e.to.port === port);
		return fed.length > 0
			? weakest(fed.map((e) => edgeBasis(e, keys)))
			: "claimed";
	};

	// A tolerating loop starts on a rejection of what feeds it, so its first `ok` and `reason` rest on that outcome.
	const startOutcome = (group: GroupNode, keys: Keys): Basis =>
		group.kind === "loop" && group.tolerate === "rejected"
			? weakest(
					graph
						.edgesInto(group.id)
						.filter((e) => e.kind === "data" && !isInner(e))
						.map((e) => sourceOutcome(e, keys)),
				)
			: "checked";

	const groupBasis = (group: GroupNode, keys: Keys): Basis => {
		const dropped = cancelledIn(group, keys);
		const members = rowsIn(Object.values(group.members), keys).filter(
			(i) => !dropped.has(i.expansion),
		);
		const started =
			members.length === 0
				? [readBasis(group, keys), startOutcome(group, keys)]
				: [];
		return weakest([
			...givenBy(group, members).map(outcomeOf),
			...started,
			...(group.kind === "loop" ? [] : [inputBasis(group, "items", keys)]),
			...chosenBy(group, members, keys),
		]);
	};

	// What each round's test or each item's condition read.
	const chosenBy = (group: GroupNode, members: Rows, keys: Keys): Basis[] => {
		const read = decidedBy(group);
		if (!read) return [];
		if (read.node === group.id)
			return [
				innerBasis(group, read.port ?? "", [...keys, "0"]),
				...members.map((i) => portOf(i, read.port)),
			];
		const dropped = cancelledIn(group, keys);
		const ended = new Set(
			members.filter((i) => endsUntested(group, i)).map((i) => i.expansion),
		);
		return rowsIn([read.node], keys)
			.filter((i) => !dropped.has(i.expansion) && !ended.has(i.expansion))
			.map((i) => (i.status === "ok" ? portOf(i, read.port) : outcomeOf(i)));
	};

	// The items of a `parFind` that its winner cancelled. A step of such an item can have settled before.
	const cancelledIn = (group: GroupNode, keys: Keys): ReadonlySet<string> =>
		new Set(
			group.kind === "parFind"
				? rowsIn(
						graph.body(group.id).map((n) => n.id),
						keys,
					)
						.filter(isCancelled)
						.map((i) => i.expansion)
				: [],
		);

	const skipBasis = (id: string, keys: Keys): Basis =>
		weakest(
			graph.edgesInto(id).flatMap((e) => {
				if (!isInner(e)) return [sourceOutcome(e, keys)];
				return e.kind === "control"
					? [edgeBasis(e, keys)]
					: carriedOutcome(e, keys);
			}),
		);

	// A step that reads the state of a round is skipped where the member before rejected without it.
	const carriedOutcome = ({ from }: IrEdge, keys: Keys): Basis[] => {
		const group = graph.nodes.get(from.node);
		if (!isGroup(group) || !Object.hasOwn(group.out ?? {}, from.port ?? ""))
			return [];
		const before = carriedBy(group, keys);
		return before ? [outcomeOf(before)] : [];
	};

	return outcomeOf;
}

const decidedBy = (group: GroupNode): PortRef | undefined => {
	if (group.kind === "loop") return group.test.port;
	return "cond" in group ? group.cond : undefined;
};

// Whether a round ends its group by how `member` settled, before the test or condition of that round is read.
function endsUntested(group: GroupNode, { status }: InstanceRecord): boolean {
	if (group.kind !== "loop") return status === "failed";
	if (group.test.at === "start" || status === "ok") return false;
	return status !== "rejected" || group.tolerate !== "rejected";
}

// The record does not name the item a `parFind` took, so each of `members` counts.
function givenBy(group: GroupNode, members: Rows): Rows {
	if (!inRounds(group)) return members;
	const roundOf = (i: InstanceRecord) => Number(keysOf(i).at(-1));
	const last = members.reduce((most, i) => Math.max(most, roundOf(i)), 0);
	return members.filter((i) => roundOf(i) === last);
}

// The record holds why a step was skipped only as the reason `perform` wrote. A `parFind` never cancels because an item
// was `skipped`: a `parMap` inside the item does, and passes that reason on as its own.
const isCancelled = ({ status, reason = "" }: InstanceRecord) =>
	status === "skipped" &&
	reason.startsWith("cancelled: ") &&
	!reason.endsWith(" skipped");
