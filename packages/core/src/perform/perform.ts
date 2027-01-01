import { rm, rmdir } from "node:fs/promises";
import { resolve } from "node:path";
import {
	type AnswerType,
	type ApprovalNode,
	boundOf,
	type CodeNode,
	durationText,
	type Facts,
	type FindNode,
	type FoldNode,
	fillPrompt,
	firstDuplicate,
	formatExpansion,
	type GraphIndex,
	type GroupNode,
	type HostNode,
	IMPLICIT_OUT,
	type Ir,
	type IrEdge,
	type IrNode,
	indexGraph,
	isGroup,
	itemKey,
	type LoopNode,
	MAX_TIMEOUT,
	type MapNode,
	messageOf,
	type NodeInstance,
	outputValue,
	type ParFindNode,
	type ParMapNode,
	type PortRef,
	parseOptions,
	readsFrom,
	type Settled,
	type SkipCause,
	showsInputs,
	TS_RUNTIME,
	tokensOf,
	tolerates,
	upstreamIn,
	validator,
	worstOutcome,
} from "@maestro/ir";
import type { Composed, ConcertLimits } from "../config";
import {
	type Encore,
	type Host,
	type HostNodeResult,
	type HostSetup,
	hostSetup,
	type Roots,
	storeOf,
} from "../host";
import type { Inputs, LoadCode } from "../node";
import { instanceKey, kindLookup, loadFunction } from "../shared";
import {
	type ConcertDirs,
	concertDirs,
	diskUseOf,
	makeDirs,
	type Staged,
	scratchDir,
	stage,
} from "./artifacts";
import { type WorkClock, workClock } from "./clock";
import {
	asserted,
	callOf,
	type Executed,
	finish,
	type Kit,
	portCheck,
	timed,
} from "./execute";
import { noteCounts } from "./notes";
import {
	type ConcertOrigin,
	type ConcertResult,
	type ConfigSnapshot,
	type InstanceRecord,
	openWriter,
	type RecordWriter,
	type Ruling,
	type Settling,
} from "./record";
import { type Leaf, resumeKey, type Step } from "./resume";
import { tsWorker } from "./ts-worker";

type PerformBase = {
	hosts: readonly Host[];
	config: Composed;
	roots: Roots;
	loadCode: LoadCode;
	recordPath: string;
	/** A resumed concert takes only `moduleDir`, `config` and `params` from it, and keeps the rest of its own. */
	origin?: ConcertOrigin;
	/** The directory of the workspace a new concert is performed in, which its config snapshot records (ADR 0019). */
	workspaceDir?: string;
	/** The directory each concert's artifact area and scratch directories go under, in `<dir>/<concert id>/`. */
	dir: string;
	/** The most node instances executing at once in this concert (D-26). A positive integer. */
	concurrency: number;
	stage?: readonly Staged[];
	limits?: ConcertLimits;
	approvalPollMs?: number;
};

const APPROVAL_POLL_MS = 1000;

type NewConcert = {
	encore?: Encore;
	resume?: undefined;
	from?: undefined;
	dropStart?: undefined;
};

type ResumedConcert = {
	resume: string;
	/** A step to perform again, and so all that reads from it. */
	from?: Step;
	/** Deletes where the encore starts from the record for good. */
	dropStart?: boolean;
	encore?: undefined;
};

export type Opening = NewConcert | ResumedConcert;

/**
 * `ir` passed `parseIr`, and each code reference carries its current `codeHash` (ADR 0008). With `resume`, `ir` replaces
 * the stored IR, `keptOf` says what performs again, and the record gives what an encore is asked.
 */
export type PerformOptions = PerformBase & { ir: Ir } & Opening;

export type Concert = {
	id: string;
	done: Promise<ConcertResult>;
	/**
	 * No other instance starts or gets a record. The concert settles `failed`, its result with no node (architecture 7).
	 */
	cancel(): Promise<void>;
};

type Opened = PerformOptions & {
	record: RecordWriter;
	kinds: Kit["kinds"];
	env: () => Promise<Record<string, Facts>>;
};

type Entered = { kept: Map<string, InstanceRecord>; encore?: Encore };

// Never recorded: the call is abandoned only on a halt, and `executeIn` settles it with that halt.
const ABANDONED: HostNodeResult = { outcome: "failed", reason: "abandoned" };

// The IR minor from which a skipped `Settled` names its cause (ADR 0023).
const CAUSES_MINOR = 5;

const CANCELLED: Halt = {
	outcome: "failed",
	reason: "the concert was cancelled",
};

// A `failed` halt outranks a `skipped` one, which a sibling that ended the group gives.
type Halt =
	| { outcome: "failed"; reason: string }
	| { outcome: "skipped"; reason: string; skip: "cancelled" };

// `keys` is the expansion path, one key per enclosing group.
type Frame = {
	readonly keys: readonly string[];
	readonly parent?: Frame;
	readonly group?: string;
	readonly inner: Inputs;
	/** The previous iteration's member, whose outputs a `loop` iteration's state ports hold. */
	readonly carried?: State;
	readonly states: Map<string, Promise<State>>;
	halt?: Halt;
};

// `cause` is the next state the result rule follows (architecture 7), while `skip` is the cause the record keeps (ADR
// 0023). `reused` is an instance a resume kept, which has no new record.
type Ending = (
	| Executed
	| (Extract<Settling, { outcome: "skipped" }> & { skip: SkipCause })
) & { cause?: State; reused?: true };

// `order` counts settlements within the concert.
type State = NodeInstance & Ending & { order: number };

type Running = { frame: Frame; cancel(): Promise<void>; halted?: Halt };

type Slots = { acquire(): Promise<void>; release(): void };

// What `cancel` and the limits reach of a concert, from before its hosts are up.
type Stoppable = {
	root: Frame;
	running: Set<Running>;
	settlingNodes: Set<Promise<void>>;
	clock?: WorkClock;
};

type Live = Stoppable & {
	id: string;
	index: GraphIndex;
	keptInstances: ReadonlyMap<string, InstanceRecord>;
	loadCode: LoadCode;
	kit: Kit;
	slots: Slots;
	startedKeys: Set<string>;
	order: number;
	limits: ConcertLimits;
	approvalPollMs: number;
	/** Whether a skipped `Settled` carries its cause: under IR 1.5 and later, whose `Settled` schema admits it (ADR 0023). */
	causes: boolean;
};

/**
 * Every refusal rejects.
 * @throws RangeError for a bad `concurrency` or `limits`.
 * @throws Error for a duplicate kind or unknown concert.
 * @throws Unresumable when it is running or `ok`.
 * @throws Unencorable when its chain is running or being pruned.
 */
export async function perform(options: PerformOptions): Promise<Concert> {
	const { concurrency, recordPath } = options;
	if (!isCount(concurrency))
		throw new RangeError(
			`concurrency must be a positive integer, got ${concurrency}`,
		);
	checkLimits(options.limits ?? {});
	const kinds = kindLookup(options.hosts);
	const id = options.resume ?? Bun.randomUUIDv7();
	const obtain = () =>
		environments(options.hosts, (host) =>
			hostSetup(host, options.config, options.roots),
		);
	// A new concert is recorded with its facts; a host that cannot give them fails it once recorded. A resume restarts at
	// once, so its timeout covers the hosts.
	const started = options.resume === undefined ? obtain() : undefined;
	const facts = await started?.catch(() => undefined);
	const record = openWriter(recordPath);
	const opened: Opened = {
		...options,
		record,
		kinds,
		env: () => started ?? obtain(),
	};
	let entered: Entered;
	try {
		entered = enter(id, opened, facts);
	} catch (error) {
		record.close();
		throw error;
	}
	const root: Frame = { keys: [], inner: {}, states: new Map() };
	const running = new Set<Running>();
	const stoppable: Stoppable = {
		root,
		running,
		settlingNodes: new Set(),
		clock: wallClock(options.limits?.timeout, running, root),
	};
	return {
		id,
		done: conduct(id, options.ir, entered, opened, stoppable).finally(() =>
			record.close(),
		),
		cancel: () => halt(running, root, CANCELLED),
	};
}

const isCount = (n: number) => Number.isInteger(n) && n >= 1;

function checkLimits({ timeout, tokens }: ConcertLimits): void {
	if (timeout !== undefined && !(isCount(timeout) && timeout <= MAX_TIMEOUT))
		throw new RangeError(
			`limits.timeout must be a whole number of milliseconds from 1 to ${MAX_TIMEOUT}, got ${timeout}`,
		);
	if (tokens !== undefined && !isCount(tokens))
		throw new RangeError(
			`limits.tokens must be a positive integer, got ${tokens}`,
		);
}

const snapshotOf = (
	{ layers }: Composed,
	workspaceDir: string | undefined,
): ConfigSnapshot => ({
	...(workspaceDir !== undefined && { workspace: workspaceDir }),
	layers: layers.flatMap(({ parsed }) => (parsed ? [parsed] : [])),
});

function enter(
	id: string,
	opened: Opened,
	facts: Record<string, Facts> | undefined,
): Entered {
	const { record, resume, from, dropStart, encore, ir, limits } = opened;
	const snapshot = snapshotOf(opened.config, opened.workspaceDir);
	if (resume !== undefined) {
		const { moduleDir, config, params } = opened.origin ?? {};
		const {
			concert,
			kept,
			encore: asked,
		} = record.resume({
			id,
			ir,
			limits,
			from,
			snapshot,
			dropStart,
			moduleDir,
			config,
			params,
		});
		const { encoreOf: of } = concert;
		const unasked = of === undefined ? undefined : { of, guidance: [] };
		return {
			kept: new Map(kept.map((i) => [instanceKey(i), i])),
			encore: asked ?? unasked,
		};
	}
	record.begin({
		id,
		ir,
		startedAt: Date.now(),
		...opened.origin,
		encore,
		limits,
		facts,
		snapshot,
	});
	return { kept: new Map(), encore };
}

const LOST =
	"the concert was settled or resumed by another process while this one performed it";

// A throw halts the running instances `failed` and waits for every node to settle, so none stays running.
async function conduct(
	id: string,
	ir: Ir,
	entered: Entered,
	options: Opened,
	stoppable: Stoppable,
): Promise<ConcertResult> {
	const { root, running, settlingNodes, clock } = stoppable;
	const dirs = concertDirs(resolve(options.dir), id);
	let result: ConcertResult;
	try {
		result = await performed(id, ir, entered, options, dirs, stoppable);
	} catch (error) {
		const failed = { outcome: "failed", reason: messageOf(error) } as const;
		await halt(running, root, failed);
		while (settlingNodes.size > 0) await Promise.all(settlingNodes);
		result = failed;
	} finally {
		clock?.stop();
	}
	// A later attempt goes on from what the hosts keep of one that lost its concert.
	const { record } = options;
	if (record.performs(id)) {
		// Instances remove their own scratch, except a failed code node's, which stays for inspection.
		await rmdir(dirs.scratch).catch(() => undefined);
		await dropWork(options, id);
	}
	await keepDiskUse(options, [id, entered.encore?.of]);
	keepNotes(options, id, ir);
	if (!record.performs(id)) return { outcome: "failed", reason: LOST };
	record.finish(id, result, Date.now());
	return result;
}

// Never the concert an encore continues, which a resume may be running. A host that fails keeps what it holds.
async function dropWork(options: Opened, concert: string) {
	for (const host of options.hosts)
		try {
			await host.resources?.dropWork?.(concert, storeOf(host, options.config));
		} catch {
			// Its disk use is measured with what it kept.
		}
}

// The concert it encores is measured again, as this one continued its sessions.
async function keepDiskUse(
	options: Opened,
	concerts: readonly (string | undefined)[],
) {
	for (const concert of concerts) {
		if (concert === undefined) continue;
		const use = await diskUseOf(
			resolve(options.dir),
			concert,
			options.hosts,
			(host) => storeOf(host, options.config),
		);
		try {
			options.record.setDiskUse(concert, use);
		} catch {
			// The concert it encores was removed while it ran, or this one lost its own.
		}
	}
}

function keepNotes({ record, hosts }: Opened, concert: string, ir: Ir) {
	try {
		record.setNotes(concert, (instances) => noteCounts(hosts, ir, instances));
	} catch {
		// A host's text threw. A listing counts them itself.
	}
}

async function performed(
	id: string,
	ir: Ir,
	{ kept, encore }: Entered,
	options: Opened,
	dirs: ConcertDirs,
	stoppable: Stoppable,
): Promise<ConcertResult> {
	const { loadCode } = options;
	const { root } = stoppable;
	const setup = (host: Host) => hostSetup(host, options.config, options.roots);
	const index = indexGraph(ir);
	const env = await recordedFacts(id, options);
	if (options.resume !== undefined) await resumeHosts(id, options.hosts, setup);
	await makeDirs(dirs);
	await stage(dirs.artifacts, options.stage ?? []);
	const check = portCheck(validator());
	const kit: Kit = {
		concert: id,
		encore,
		record: options.record,
		dirs,
		env,
		kinds: options.kinds,
		setup,
		workers: new Map([[TS_RUNTIME, tsWorker(loadCode, check)]]),
		check,
	};
	const c: Live = {
		...stoppable,
		id,
		index,
		keptInstances: kept,
		loadCode,
		kit,
		slots: slots(options.concurrency),
		startedKeys: new Set(),
		order: 0,
		limits: options.limits ?? {},
		approvalPollMs: options.approvalPollMs ?? APPROVAL_POLL_MS,
		causes: namesCauses(ir.irVersion),
	};
	const top = ir.nodes.filter((n) => index.groupsOf(n.id).length === 0);
	await startFrame(c, top, root);
	const returned = await stateIn(root, ir.result.node);
	return root.halt
		? { outcome: "failed", reason: root.halt.reason }
		: resultOf(returned);
}

const namesCauses = (irVersion: string) => readsFrom(irVersion, CAUSES_MINOR);

async function recordedFacts(
	id: string,
	{ env, record, resume }: Opened,
): Promise<Record<string, Facts>> {
	const facts = await env();
	if (resume !== undefined) record.setFacts(id, facts);
	return facts;
}

async function resumeHosts(
	id: string,
	hosts: readonly Host[],
	setup: (host: Host) => HostSetup,
) {
	for (const host of hosts) await host.resume?.(id, setup(host));
}

async function environments(
	hosts: readonly Host[],
	setup: (host: Host) => HostSetup,
): Promise<Record<string, Facts>> {
	const facts = hosts.map(async (h) => [h.name, await h.environment(setup(h))]);
	return Object.fromEntries(await Promise.all(facts));
}

function slots(size: number): Slots {
	let free = size;
	const waiting: (() => void)[] = [];
	return {
		acquire: () => {
			if (free === 0) return new Promise((go) => waiting.push(go));
			free--;
			return Promise.resolve();
		},
		release: () => {
			const next = waiting.shift();
			if (next) next();
			else free++;
		},
	};
}

// The result rule (architecture 7).
function resultOf(returned: State): ConcertResult {
	let state = returned;
	while (state.outcome !== "ok" && state.cause) state = state.cause;
	const instance = { node: state.node, expansion: state.expansion };
	if (state.outcome === "ok")
		return { ...instance, outcome: "ok", outputs: state.outputs };
	if (state.outcome === "rejected" && state.outputs !== undefined)
		return {
			...instance,
			outcome: "rejected",
			reason: state.reason,
			outputs: state.outputs,
		};
	const outcome = state.outcome === "skipped" ? "rejected" : state.outcome;
	return { ...instance, outcome, reason: state.reason };
}

function startFrame(
	c: Live,
	nodes: readonly IrNode[],
	frame: Frame,
): Promise<State[]> {
	// Every state is registered before any node looks up its upstreams.
	const pending = nodes.map((node) => {
		const settled = Promise.withResolvers<State>();
		frame.states.set(node.id, settled.promise);
		return { node, settled };
	});
	for (const { node, settled } of pending) {
		const settling = settleNode(c, node, frame).then(
			settled.resolve,
			settled.reject,
		);
		c.settlingNodes.add(settling);
		settling.then(() => c.settlingNodes.delete(settling));
	}
	return Promise.all(pending.map((p) => p.settled.promise));
}

async function settleNode(c: Live, node: IrNode, frame: Frame): Promise<State> {
	const instance = { node: node.id, expansion: formatExpansion(frame.keys) };
	const sources = await upstreams(c, node, frame);
	const kept = c.keptInstances.get(instanceKey(instance));
	if (kept) return reuse(c, kept);
	const stop =
		haltOf(frame) ??
		gate(c, node, frame, sources) ??
		unproduced(c, node, frame, sources);
	if (stop) return settle(c, instance, stop);
	const inputs = gather(c, node, frame, sources);
	const mismatch = c.kit.check(node.in, inputs, "input");
	if (mismatch)
		return settle(c, instance, { outcome: "failed", reason: mismatch });
	const ending = isGroup(node)
		? await group(c, node, frame, instance, inputs, sources)
		: await leaf(c, node, frame, instance, inputs);
	return settle(c, instance, ending);
}

function reuse(
	c: Live,
	{
		node,
		expansion,
		status,
		reason = "",
		outputs,
		settledAt = 0,
	}: InstanceRecord,
): State {
	const instance = { node, expansion };
	c.kit.record.reuse(c.id, instance, Date.now());
	const ending: Ending =
		status === "ok"
			? { outcome: "ok", outputs: outputs ?? {} }
			: {
					outcome: status === "rejected" ? "rejected" : "failed",
					reason,
					outputs,
				};
	// Before every new settlement, in the order of the earlier ones.
	const order = settledAt - Number.MAX_SAFE_INTEGER;
	return { ...settle(c, instance, { ...ending, reused: true }), order };
}

// Unrecorded when reused, or never started in a halted concert (architecture 7).
function settle(c: Live, instance: NodeInstance, ending: Ending): State {
	const recorded = c.startedKeys.has(instanceKey(instance)) || !c.root.halt;
	if (recorded && !ending.reused) {
		c.kit.record.settle(c.id, instance, ending, Date.now());
		c.clock?.settled(instanceKey(instance));
		if (ending.metrics) checkTokens(c);
	}
	return { ...ending, ...instance, order: c.order++ };
}

function wallClock(
	timeout: number | undefined,
	running: ReadonlySet<Running>,
	root: Frame,
): WorkClock | undefined {
	if (timeout === undefined) return undefined;
	const reason = `passed limits.timeout (${durationText(timeout)})`;
	return workClock(
		timeout,
		() => void halt(running, root, { outcome: "failed", reason }),
	);
}

function checkTokens(c: Live): void {
	const { tokens } = c.limits;
	if (tokens === undefined || c.root.halt) return;
	const spent = tokensOf(c.kit.record.metrics(c.id));
	if (spent <= tokens) return;
	const reason = `passed limits.tokens (${tokens}): ${spent} tokens`;
	void halt(c.running, c.root, { outcome: "failed", reason });
}

function start(
	c: Live,
	instance: NodeInstance,
	at: number,
	inputs?: Inputs,
): void {
	c.kit.record.start(c.id, instance, at, inputs);
	const key = instanceKey(instance);
	c.startedKeys.add(key);
	const node = c.index.nodes.get(instance.node);
	if (node) c.clock?.started(key, node);
}

const isInner = (c: Live, edge: IrEdge) =>
	c.index.groupsOf(edge.to.node).includes(edge.from.node);

async function upstreams(
	c: Live,
	node: IrNode,
	frame: Frame,
): Promise<Map<string, State>> {
	const ids = new Set(
		c.index
			.edgesInto(node.id)
			.filter((e) => !isInner(c, e))
			.map((e) => e.from.node),
	);
	const states = await Promise.all(
		[...ids].map((id) => stateIn(frameOf(c, frame, id), id)),
	);
	return new Map(states.map((s) => [s.node, s]));
}

function frameOf(c: Live, frame: Frame, id: string): Frame {
	const depth = c.index.groupsOf(id).length;
	let at = frame;
	while (at.keys.length > depth && at.parent) at = at.parent;
	return at;
}

function stateIn(frame: Frame, id: string): Promise<State> {
	const state = frame.states.get(id);
	if (!state) throw new Error(`node '${id}' has no instance in this frame`);
	return state;
}

function haltOf(frame: Frame): Halt | undefined {
	let worst: Halt | undefined;
	for (let at: Frame | undefined = frame; at; at = at.parent)
		if (at.halt) worst = worseOf(worst, at.halt);
	return worst;
}

const worseOf = (current: Halt | undefined, halt: Halt): Halt =>
	current && worstOutcome([current.outcome, halt.outcome]) === current.outcome
		? current
		: halt;

const shown = (c: Live, instance: NodeInstance) =>
	c.index.instanceName(instance);

const firstSettled = (states: readonly (State | undefined)[]) =>
	states.filter((s) => s !== undefined).sort((a, b) => a.order - b.order)[0];

// Names the first non-`ok` upstream to settle as the cause (CORE-04), or for a false guard the one whose status port it
// reads.
function gate(
	c: Live,
	node: IrNode,
	frame: Frame,
	sources: ReadonlyMap<string, State>,
): Ending | undefined {
	const edges = c.index.edgesInto(node.id);
	const cause = firstSettled(
		[...sources.values()].filter((s) => blocks(node, edges, s)),
	);
	if (cause)
		return {
			outcome: "skipped",
			reason: `'${shown(c, cause)}' settled ${cause.outcome}`,
			skip: "upstream",
			cause,
		};
	const guard = edges.find(
		(e) =>
			e.kind === "control" &&
			e.from.port !== undefined &&
			edgeValue(e, frame, sources) !== true,
	);
	if (!guard) return undefined;
	const source = sources.get(guard.from.node);
	const status = Object.hasOwn(IMPLICIT_OUT, guard.from.port ?? "");
	return {
		outcome: "skipped",
		reason: `the guard '${guard.from.node}.${guard.from.port}' is not true`,
		skip: "guard",
		...(status && source?.outcome !== "ok" && { cause: source }),
	};
}

const isFanIn = (node: IrNode) => node.kind === "code" && node.fanin === true;

// A fan-in node takes any outcome over a `data` or `collect` edge (ADR 0006).
function blocks(
	node: IrNode,
	edges: readonly IrEdge[],
	source: State,
): boolean {
	if (source.outcome === "ok") return false;
	const from = edges.filter((e) => e.from.node === source.node);
	if (!from.some((e) => e.kind === "control" || !isFanIn(node))) return false;
	return !(source.outcome === "rejected" && tolerates(node, from));
}

// A rejection may carry no outputs (ADR 0008), so a reader of its declared ports is skipped.
function unproduced(
	c: Live,
	node: IrNode,
	frame: Frame,
	sources: ReadonlyMap<string, State>,
): Ending | undefined {
	for (const edge of c.index.edgesInto(node.id)) {
		if (edge.kind === "control" || (edge.kind === "data" && isFanIn(node)))
			continue;
		const source = sources.get(edge.from.node) ?? carriedBy(c, frame, edge);
		const port = edge.from.port ?? "";
		if (source && lacks(c, source, port))
			return {
				outcome: "skipped",
				reason: `'${shown(c, source)}' rejected without its '${port}'`,
				skip: "upstream",
				cause: source,
			};
	}
}

const lacks = (c: Live, state: State, port: string) =>
	state.outcome === "rejected" &&
	state.outputs === undefined &&
	Object.hasOwn(c.index.nodes.get(state.node)?.out ?? {}, port);

function carriedBy(c: Live, frame: Frame, edge: IrEdge): State | undefined {
	const group = c.index.nodes.get(edge.from.node);
	const port = edge.from.port ?? "";
	const carrying = group?.kind === "loop" || group?.kind === "fold";
	if (!carrying || !Object.hasOwn(group.out ?? {}, port)) return undefined;
	for (let at: Frame | undefined = frame; at; at = at.parent)
		if (at.group === group.id) return at.carried;
}

function edgeValue(
	edge: IrEdge,
	frame: Frame,
	sources: ReadonlyMap<string, State>,
): unknown {
	const port = edge.from.port ?? "";
	const state = sources.get(edge.from.node);
	if (state) return outputValue(state, state.outputs, port);
	for (let at: Frame | undefined = frame; at; at = at.parent)
		if (at.group === edge.from.node) return at.inner[port];
}

// A copy, so no instance changes another's.
function gather(
	c: Live,
	node: IrNode,
	frame: Frame,
	sources: ReadonlyMap<string, State>,
): Inputs {
	const inputs: Record<string, unknown> = { ...node.literals };
	for (const edge of c.index.edgesInto(node.id)) {
		if (edge.kind === "control") continue;
		const value = edgeValue(edge, frame, sources);
		const wrap = edge.kind === "data" && isFanIn(node);
		inputs[edge.to.port] = wrap
			? asSettled(c, sources.get(edge.from.node), value)
			: value;
	}
	return structuredClone(inputs);
}

function wiredInputs(node: IrNode, inputs: Inputs): Inputs {
	return Object.fromEntries(
		Object.entries(inputs).filter(([port]) => !(port in (node.literals ?? {}))),
	);
}

function asSettled(
	c: Live,
	state: State | undefined,
	value: unknown,
): Settled<unknown> {
	if (!state) return { outcome: "ok", value };
	return settledOf(c, state, isWhole(c, state), value);
}

// A failed node may settle with declared outputs missing or off their schema.
function isWhole(c: Live, { node, outputs }: State): boolean {
	const ports = c.index.nodes.get(node)?.out;
	return (
		outputs !== undefined && c.kit.check(ports, outputs, "output") === undefined
	);
}

function settledOf<T>(
	c: Live,
	state: State,
	complete: boolean,
	value: T,
): Settled<T> {
	if (state.outcome === "ok") return { outcome: "ok", value };
	if (state.outcome !== "skipped" && complete)
		return { outcome: state.outcome, reason: state.reason, value };
	if (state.outcome === "skipped" && c.causes)
		return { outcome: "skipped", reason: state.reason, cause: state.skip };
	return { outcome: state.outcome, reason: state.reason };
}

async function leaf(
	c: Live,
	node: Leaf,
	frame: Frame,
	instance: NodeInstance,
	inputs: Inputs,
): Promise<Ending> {
	const halted = haltOf(frame);
	if (halted) return halted;
	// A hold executes nothing, so it takes no slot from the concurrency cap.
	if (node.kind === "approval") return hold(c, node, frame, instance, inputs);
	await c.slots.acquire();
	try {
		return await settleLeaf(c, node, frame, instance, inputs);
	} finally {
		c.slots.release();
	}
}

async function settleLeaf(
	c: Live,
	node: Exclude<Leaf, ApprovalNode>,
	frame: Frame,
	instance: NodeInstance,
	inputs: Inputs,
): Promise<Ending> {
	if (node.kind !== "assert") return execute(c, node, frame, instance, inputs);
	const late = haltOf(frame);
	if (late) return late;
	start(c, instance, Date.now(), wiredInputs(node, inputs));
	return asserted(node, inputs);
}

// An upstream option list is the answer type's, so it is no input of the request too.
function answerOf(
	{ answerType }: ApprovalNode,
	inputs: Inputs,
): { inputs: Inputs; answerType?: AnswerType } | { problem: string } {
	if (answerType === undefined) return { inputs };
	if (answerType.kind === "text" || answerType.options !== undefined)
		return { inputs, answerType };
	const { options, ...rest } = inputs;
	const parsed = parseOptions(options);
	return "problem" in parsed
		? parsed
		: { inputs: rest, answerType: { kind: "option", options: parsed.options } };
}

function requestOf({ index }: Live, node: ApprovalNode, inputs: Inputs) {
	const asked = answerOf(node, inputs);
	if ("problem" in asked) return asked;
	const prompt = showsInputs(index.irVersion, node.prompt)
		? fillPrompt(node.prompt, inputs)
		: node.prompt;
	return { key: resumeKey(node, inputs, prompt), prompt, ...asked };
}

function ruledAs(ruling: Ruling): Ending {
	if (ruling.outcome === "rejected") return ruling;
	const { answer } = ruling;
	return { outcome: "ok", outputs: answer === undefined ? {} : { answer } };
}

async function hold(
	c: Live,
	node: ApprovalNode,
	frame: Frame,
	instance: NodeInstance,
	inputs: Inputs,
): Promise<Ending> {
	const late = haltOf(frame);
	if (late) return late;
	const { record } = c.kit;
	start(c, instance, Date.now(), wiredInputs(node, inputs));
	const request = requestOf(c, node, inputs);
	if ("problem" in request)
		return {
			outcome: "failed",
			reason: `its option list ${request.problem}`,
		};
	const stored = record.ask(c.id, instance, request, Date.now());
	if (stored) return ruledAs(stored);
	let wake = () => {};
	const entry: Running = { frame, cancel: async () => wake() };
	c.running.add(entry);
	try {
		for (;;) {
			if (entry.halted) return entry.halted;
			const ruling = record.ruling(c.id, instance);
			if (ruling) return ruledAs(ruling);
			await new Promise<void>((go) => {
				const timer = setTimeout(go, c.approvalPollMs);
				wake = () => {
					clearTimeout(timer);
					go();
				};
			});
		}
	} finally {
		c.running.delete(entry);
	}
}

async function execute(
	c: Live,
	node: CodeNode | HostNode,
	frame: Frame,
	instance: NodeInstance,
	inputs: Inputs,
): Promise<Ending> {
	const halted = haltOf(frame);
	if (halted) return halted;
	return inScratch(c, instance, async (scratch, keep) => {
		const settling = await executeIn(c, node, frame, instance, inputs, scratch);
		if (node.kind === "code" && settling.outcome === "failed") keep();
		return settling;
	});
}

async function inScratch(
	c: Live,
	instance: NodeInstance,
	body: (scratch: string, keep: () => void) => Promise<Ending>,
): Promise<Ending> {
	// Synchronous, so members that start together are recorded and called in item order.
	const scratch = scratchDir(c.kit.dirs);
	let kept = false;
	const keep = () => {
		kept = true;
		const line = `scratch kept at ${scratch}`;
		c.kit.record.note(c.id, instance, { type: "log", line }, Date.now());
	};
	try {
		return await body(scratch, keep);
	} finally {
		if (!kept) await rm(scratch, { recursive: true, force: true });
	}
}

async function executeIn(
	c: Live,
	node: CodeNode | HostNode,
	frame: Frame,
	instance: NodeInstance,
	inputs: Inputs,
	scratch: string,
): Promise<Ending> {
	const clock = Date.now();
	start(c, instance, clock, wiredInputs(node, inputs));
	const groups = c.index
		.groupsOf(instance.node)
		.map((g) => c.index.nodes.get(g))
		.filter(isGroup)
		.map((g) => g.kind);
	const call = callOf(c.kit, node, instance, inputs, {
		scratch,
		clock,
		id: shown(c, instance),
		groups,
		innermostComposition: c.index.compositionOf(instance.node),
		rootPack: c.index.pack,
	});
	const timeout = node.kind === "code" ? node.timeout : undefined;
	const { reported, halted } = await awaitCall(c.running, frame, call, {
		name: shown(c, instance),
		timeout,
	});
	const { metrics, enrichment } = reported;
	return halted
		? { ...halted, metrics, enrichment }
		: await finish(c.kit, node, instance, scratch, reported);
}

// A halted call is waited on until its cancel hook returns and the event loop has turned, so a call the hook settles
// gives its metrics; a later result is ignored.
async function awaitCall(
	running: Set<Running>,
	frame: Frame,
	call: ReturnType<typeof callOf>,
	limit: Parameters<typeof timed>[1],
): Promise<{ reported: HostNodeResult; halted?: Halt }> {
	const abandoned = Promise.withResolvers<HostNodeResult>();
	const entry: Running = {
		frame,
		cancel: async () => {
			await call.cancel();
			setImmediate(() => abandoned.resolve(ABANDONED));
		},
	};
	running.add(entry);
	const reported = await timed(
		Promise.race([call.invoke(), abandoned.promise]),
		limit,
		async (reason) => {
			await stop(entry, { outcome: "failed", reason });
			return abandoned.promise;
		},
	).finally(() => running.delete(entry));
	return { reported, halted: entry.halted };
}

// Latest started first, so dependents go before what they depend on.
async function halt(
	running: ReadonlySet<Running>,
	frame: Frame,
	reason: Halt,
): Promise<void> {
	frame.halt ??= reason;
	const inside = [...running].filter((r) => within(r.frame, frame)).reverse();
	for (const r of inside) await stop(r, reason);
}

async function stop(r: Running, reason: Halt): Promise<void> {
	const cancelled = r.halted !== undefined;
	r.halted = worseOf(r.halted, reason);
	if (!cancelled) await r.cancel();
}

function within(frame: Frame, outer: Frame): boolean {
	for (let at: Frame | undefined = frame; at; at = at.parent)
		if (at === outer) return true;
	return false;
}

async function group(
	c: Live,
	node: GroupNode,
	frame: Frame,
	instance: NodeInstance,
	inputs: Inputs,
	sources: ReadonlyMap<string, State>,
): Promise<Ending> {
	start(c, instance, Date.now());
	const ending = await groupEnding(c, node, frame, instance, inputs, sources);
	return haltOf(frame) ?? ending;
}

function groupEnding(
	c: Live,
	node: GroupNode,
	frame: Frame,
	instance: NodeInstance,
	inputs: Inputs,
	sources: ReadonlyMap<string, State>,
): Promise<Ending> {
	if (node.kind === "parMap" || node.kind === "parFind")
		return parallel(c, node, frame, instance, inputs);
	if (node.kind === "map") return inOrder(c, node, frame, instance, inputs);
	const first: Ending =
		node.kind === "loop"
			? firstState(c, node, sources, inputs)
			: { outcome: "ok", outputs: inputs };
	return serial(c, node, frame, instance, first);
}

// `ok` unless a node whose data feeds it rejected; a tolerated rejection takes the first such to settle.
function firstState(
	c: Live,
	node: LoopNode,
	sources: ReadonlyMap<string, State>,
	inputs: Inputs,
): Ending {
	const rejected = firstSettled(
		c.index
			.edgesInto(node.id)
			.flatMap((e) => (e.kind === "data" ? [sources.get(e.from.node)] : []))
			.filter((s) => s?.outcome === "rejected"),
	);
	return rejected
		? { ...endingOf(rejected), outputs: inputs }
		: { outcome: "ok", outputs: inputs };
}

const childFrame = (
	frame: Frame,
	group: string,
	key: string,
	inner: Inputs,
	carried?: State,
): Frame => ({
	keys: [...frame.keys, key],
	parent: frame,
	group,
	inner,
	...(carried && { carried }),
	states: new Map(),
});

function itemsOf(
	c: Live,
	node: Exclude<GroupNode, LoopNode>,
	instance: NodeInstance,
	inputs: Inputs,
): unknown[] | Ending {
	const items = node.items ?? inputs.items;
	const name = `${node.kind} '${shown(c, instance)}'`;
	if (!Array.isArray(items))
		return {
			outcome: "failed",
			reason: `${name} got items that are not a list`,
		};
	const most = boundOf(node.cardinality);
	if (items.length > most)
		return {
			outcome: "failed",
			reason: `${name} got ${items.length} items, over its bound of ${most}. Raise its bound, or pass fewer items`,
		};
	return items;
}

type Parallel = ParMapNode | ParFindNode;

const noItems = (c: Live, node: GroupNode, instance: NodeInstance): Ending => ({
	outcome: "skipped",
	reason: `${node.kind} '${shown(c, instance)}' has no items`,
	skip: "no-items",
});

async function keysOf(
	c: Live,
	node: Parallel,
	instance: NodeInstance,
	items: unknown[],
): Promise<string[] | Ending> {
	const name = `${node.kind} '${shown(c, instance)}'`;
	let named = items;
	try {
		const key = node.key && (await loadFunction(c.loadCode, node.key));
		if (key) named = await Promise.all(items.map(async (item) => key(item)));
	} catch (error) {
		return {
			outcome: "failed",
			reason: `the key function of ${name} threw: ${messageOf(error)}`,
		};
	}
	const keys = named.map((k, i) => itemKey(k, i));
	const dup = firstDuplicate(keys);
	if (!dup) return keys;
	const reason = `${name} has items ${dup.first} and ${dup.second} keyed '${dup.key}'. ${keyFix(node)}`;
	return { outcome: "failed", reason };
}

const keyFix = (node: Parallel) =>
	node.key
		? "Make its key function return a unique key per item"
		: `Give the ${node.kind} a key function that returns a unique key per item`;

type Member = { settled: Settled<unknown>; state: State };

async function memberOf(
	c: Live,
	node: GroupNode,
	frame: Frame,
): Promise<Member> {
	const entries = await Promise.all(
		Object.entries(node.members).map(
			async ([name, id]) => [name, await stateIn(frame, id)] as const,
		),
	);
	const worst = worstOutcome(entries.map(([, s]) => s.outcome));
	const [, state] = entries.find(([, s]) => s.outcome === worst) ?? [];
	if (!state) throw new Error(`${node.kind} '${node.id}' has no members`);
	const value =
		entries.length === 1
			? state.outputs
			: Object.fromEntries(entries.map(([n, s]) => [n, s.outputs]));
	const complete = entries.every(([, s]) => isWhole(c, s));
	return { settled: settledOf(c, state, complete, value), state };
}

// Once a member ends the group, the others are halted as `skipped` (ADR 0006): with `stop`, a parMap's first member to
// settle non-`ok`; a parFind's first member to settle failed or meeting `cond`.
async function parallel(
	c: Live,
	node: Parallel,
	frame: Frame,
	instance: NodeInstance,
	inputs: Inputs,
): Promise<Ending> {
	const items = itemsOf(c, node, instance, inputs);
	if (!Array.isArray(items)) return items;
	if (node.kind === "parFind" && items.length === 0)
		return noItems(c, node, instance);
	const keys = await keysOf(c, node, instance, items);
	if (!Array.isArray(keys)) return keys;
	const frames = keys.map((key, i) =>
		childFrame(frame, node.id, key, { item: items[i] }),
	);
	let ended: Ending | undefined;
	const members = await Promise.all(
		frames.map(async (member) => {
			const body = startFrame(c, c.index.body(node.id), member);
			const found = await memberOf(c, node, member);
			const ends = await endsGroup(node, member, found.state);
			if (ends && !ended) {
				ended = ends;
				await haltOthers(
					c,
					frames,
					member,
					cancelled(c, node, found.state, ends),
				);
			}
			await body;
			return found;
		}),
	);
	if (node.kind === "parMap") return collectedEnding(node, members);
	return ended ?? endingOf(lastSettled(members));
}

async function endsGroup(
	node: Parallel,
	frame: Frame,
	state: State,
): Promise<Ending | undefined> {
	if (node.kind === "parFind") return found(node, frame, state);
	return node.onError === "stop" && state.outcome !== "ok"
		? endingOf(state)
		: undefined;
}

async function found(
	node: FindNode | ParFindNode,
	frame: Frame,
	last: State,
): Promise<Ending | undefined> {
	const read = await stateIn(frame, node.cond.node);
	const broken = last.outcome === "failed" ? endingOf(last) : brokenBy(read);
	if (broken) return broken;
	return holds(read, node.cond.port) ? endingOf(last) : undefined;
}

const lastSettled = (members: readonly Member[]) =>
	members.map((m) => m.state).toSorted((a, b) => b.order - a.order)[0] as State;

async function inOrder(
	c: Live,
	node: MapNode,
	frame: Frame,
	instance: NodeInstance,
	inputs: Inputs,
): Promise<Ending> {
	const items = itemsOf(c, node, instance, inputs);
	if (!Array.isArray(items)) return items;
	const members: Member[] = [];
	for (let i = 0; i < items.length && !haltOf(frame); i++) {
		const f = childFrame(frame, node.id, String(i), { item: items[i] });
		await startFrame(c, c.index.body(node.id), f);
		const member = await memberOf(c, node, f);
		members.push(member);
		if (node.onError === "stop" && member.state.outcome !== "ok") break;
	}
	return collectedEnding(node, members);
}

function collectedEnding(
	node: ParMapNode | MapNode,
	members: readonly Member[],
): Ending {
	const results = members.map((m) => m.settled);
	const worst = worstOutcome(results.map((r) => r.outcome));
	const first = members.find((m) => m.settled.outcome === worst)?.state;
	if (node.onError === "continue" || !first || first.outcome === "ok")
		return { outcome: "ok", outputs: { results } };
	return { ...endingOf(first), outputs: { results } };
}

function cancelled(
	c: Live,
	node: Parallel,
	state: State,
	ending: Ending,
): string {
	const by = shown(c, ending.cause ?? state);
	return node.kind === "parFind" && ending.outcome !== "failed"
		? `cancelled: ${by} met the condition`
		: `cancelled: ${by} ${ending.outcome}`;
}

async function haltOthers(
	c: Live,
	frames: readonly Frame[],
	member: Frame,
	reason: string,
): Promise<void> {
	for (const other of frames.filter((f) => f !== member))
		await halt(c.running, other, {
			outcome: "skipped",
			reason,
			skip: "cancelled",
		});
}

type Serial = FindNode | FoldNode | LoopNode;

async function serial(
	c: Live,
	node: Serial,
	frame: Frame,
	instance: NodeInstance,
	first: Ending,
): Promise<Ending> {
	const steps = stepsOf(c, node, instance, first);
	if ("outcome" in steps) return steps;
	const phases = phasesOf(c, node);
	let last: State | undefined;
	let state = first;
	for (let i = 0; i < steps.count && !haltOf(frame); i++) {
		const f = childFrame(
			frame,
			node.id,
			String(i),
			steps.inner(i, state),
			last,
		);
		const before = phases.test && (await startTest(c, f, phases.test, state));
		if (before) return before;
		const phase = (i === 0 && phases.first) || phases.step;
		await startFrame(c, phase.nodes, f);
		last = await stateIn(f, phase.member);
		state = endingOf(last);
		const ending = await endAfter(node, f, last);
		if (ending) return ending;
	}
	return state;
}

type StartTest = { port: PortRef; nodes: IrNode[] };

type Phase = { nodes: readonly IrNode[]; member: string };

// A fold's `first` is performed on the first item in place of its step.
function phasesOf(
	c: Live,
	node: Serial,
): { test?: StartTest; first?: Phase; step: Phase } {
	const body = c.index.body(node.id);
	const apart = (phase: ReadonlySet<string>) =>
		[
			body.filter((n) => phase.has(n.id)),
			body.filter((n) => !phase.has(n.id)),
		] as const;
	if (node.kind === "fold") {
		const [once, rest] = apart(new Set(node.first));
		return {
			first: { nodes: once, member: node.members.first },
			step: { nodes: rest, member: node.members.step },
		};
	}
	const member = Object.values(node.members)[0] ?? "";
	if (node.kind !== "loop" || node.test.at !== "start")
		return { step: { nodes: body, member } };
	const [test, rest] = apart(upstreamIn(c.index, node.id, node.test.port.node));
	return {
		test: { port: node.test.port, nodes: [...test] },
		step: { nodes: rest, member },
	};
}

async function startTest(
	c: Live,
	frame: Frame,
	test: StartTest,
	state: Ending,
): Promise<Ending | undefined> {
	if (test.port.node === frame.group)
		return frame.inner[test.port.port] === true ? undefined : state;
	await startFrame(c, test.nodes, frame);
	return loopTest(frame, test.port, state);
}

async function loopTest(
	frame: Frame,
	port: PortRef,
	state: Ending,
): Promise<Ending | undefined> {
	const read = await stateIn(frame, port.node);
	const broken = brokenBy(read);
	if (broken) return broken;
	return holds(read, port.port) ? undefined : state;
}

const holds = (read: State, port: string) =>
	outputValue(read, read.outputs, port) === true;

async function endAfter(
	node: Serial,
	frame: Frame,
	last: State,
): Promise<Ending | undefined> {
	if (!carries(node, last)) return endingOf(last);
	if (node.kind === "find") return found(node, frame, last);
	if (node.kind === "loop" && node.test.at === "end")
		return loopTest(frame, node.test.port, endingOf(last));
}

function endingOf(last: State): Ending {
	if (last.outcome === "ok") return { outcome: "ok", outputs: last.outputs };
	const { reason, outputs } = last;
	return last.outcome === "skipped"
		? { outcome: "skipped", reason, outputs, skip: last.skip, cause: last }
		: { outcome: last.outcome, reason, outputs, cause: last };
}

// A failed test or condition node's outputs are its own, never the group's.
function brokenBy(read: State): Ending | undefined {
	if (read.outcome !== "failed") return undefined;
	return { outcome: "failed", reason: read.reason, cause: read };
}

const stateInner = (state: Ending): Inputs => ({
	...state.outputs,
	ok: state.outcome === "ok",
	...(state.outcome !== "ok" && { reason: state.reason }),
});

// A loop's state, and a fold's after its first item, carry `ok` and `reason` beside the outputs.
function stepsOf(
	c: Live,
	node: Serial,
	instance: NodeInstance,
	first: Ending,
):
	| {
			count: number;
			inner(i: number, state: Ending): Inputs;
	  }
	| Ending {
	if (node.kind === "loop")
		return {
			count: boundOf(node.cardinality),
			inner: (index, state) => ({ ...stateInner(state), index }),
		};
	const items = itemsOf(c, node, instance, first.outputs ?? {});
	if (!Array.isArray(items)) return items;
	if (items.length === 0) return noItems(c, node, instance);
	if (node.kind === "find")
		return { count: items.length, inner: (i) => ({ item: items[i] }) };
	return {
		count: items.length,
		inner: (index, state) => ({
			...(index > 0 && stateInner(state)),
			item: items[index],
			index,
		}),
	};
}

const carries = (node: Serial, last: State) =>
	node.kind === "find" ||
	last.outcome === "ok" ||
	(last.outcome === "rejected" && node.tolerate === "rejected");
