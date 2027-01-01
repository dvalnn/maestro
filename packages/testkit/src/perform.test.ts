import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compose } from "@maestro/core/compose";
import type {
	Host,
	HostInstance,
	HostNodeResult,
	HostSetup,
} from "@maestro/core/host";
import type { CodeEntry, LoadCode } from "@maestro/core/node";
import {
	type ApprovalRequest,
	edited,
	type InstanceRecord,
	type Opening,
	openRecord,
	type PerformOptions,
	perform,
	type Records,
	type Ruling,
	traceOf,
	Unrulable,
} from "@maestro/core/perform";
import {
	type ArtifactRef,
	CORE_TYPES,
	type CodeContext,
	type CodeNode,
	IR_VERSION,
	type Ir,
	type IrEdge,
	type IrNode,
	indexGraph,
	MAESTRO_TYPE,
	MAX_TIMEOUT,
	type Ports,
	parseIr,
	reject,
	type Settled,
	TS_RUNTIME,
	type WorkerRef,
} from "@maestro/ir";
import { partKey, summarize } from "@maestro/ir/fixtures/guards";
import { isDone } from "@maestro/ir/fixtures/refine";
import {
	allSettled,
	approval,
	assert,
	Bool,
	code as codeNode,
	composition,
	firstOk,
	Int,
	iter,
	JsonFile,
	List,
	loop,
	not,
	type Ref,
	type Refs,
	type Result,
	readJson,
	Text,
	use,
} from "@maestro/sdk";
import { planPanelIr } from "@maestro/sdk/fixtures/examples";
import * as workers from "@maestro/sdk/fixtures/workers";
import { hostNode } from "@maestro/sdk/host";
import * as stdlib from "@maestro/sdk/stdlib";
import { until } from "@maestro/transcript";
import { type StubOptions, stubConcert } from "./concert";
import { FAKE_TASK, type FakeScript, fakeHost, type Step } from "./fake-host";
import { buildIr } from "./graph";

const FIXTURES = join(import.meta.dir, "../../ir/fixtures");
const STRING = { type: "string" };
const CANCELLED_CONCERT = "the concert was cancelled";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0)) await cleanup();
});

function readerIn(dir: string): Records {
	const record = openRecord(join(dir, "record.db"));
	cleanups.push(async () => record.close());
	return record;
}

function recorded(record: Records, id: string) {
	const found = record.find(id);
	if (!found) throw new Error(`no concert '${id}' in the record`);
	return found;
}

async function workspace() {
	const dir = await mkdtemp(join(tmpdir(), "maestro-perform-"));
	cleanups.push(() => rm(dir, { recursive: true, force: true }));
	return { dir, open: () => readerIn(dir) };
}

type Fn = (inputs: never, context: CodeContext) => unknown;

const loader =
	(fns: Readonly<Record<string, Fn>>): LoadCode =>
	async (ref) => {
		const fn = fns[ref.export];
		if (!fn) throw new Error(`no fixture function '${ref.export}'`);
		return fn as CodeEntry;
	};

const storage = async (options: { dir?: string }) =>
	options.dir ?? (await workspace()).dir;

const start = (
	options: Omit<
		PerformOptions,
		"config" | "recordPath" | "roots" | keyof Opening
	> &
		Opening & {
			dir: string;
			config?: PerformOptions["config"];
		},
) =>
	perform({
		config: { values: { dataRoot: options.dir }, sources: [], layers: [] },
		roots: { user: join(options.dir, "roots"), packs: {} },
		recordPath: join(options.dir, "record.db"),
		...options,
	});

async function play(source: Ir | string, options: StubOptions = {}) {
	const dir = await storage(options);
	const concert = await stubConcert(source, {
		...options,
		dir,
	});
	cleanups.push(concert.close);
	return { ...concert, concert: concert.id };
}

const fixture = async (name: string) =>
	checked(await Bun.file(join(FIXTURES, name)).json());

function checked(value: unknown): Ir {
	const parsed = parseIr(value);
	if (!parsed.ok) throw new Error(JSON.stringify(parsed.diagnostics, null, 2));
	return parsed.ir;
}

const graph = (
	nodes: IrNode[],
	edges: IrEdge[],
	result: string,
	composition = "probe",
): Ir =>
	checked({
		irVersion: IR_VERSION,
		composition: { id: composition, version: "0.1.0", pack: "tests" },
		emitter: { name: "hand", version: "1" },
		scopes: [],
		nodes,
		edges,
		result: { node: result },
	});

const worker = (name: string): WorkerRef => ({
	runtime: TS_RUNTIME,
	module: "fixture.ts",
	export: name,
	codeHash: `sha256:${"0".repeat(64)}`,
});

const task = (
	id: string,
	ports: Pick<IrNode, "in" | "out" | "literals"> = {},
): IrNode => ({ id, kind: FAKE_TASK, ...ports });

const code = (
	id: string,
	name: string,
	ports: Pick<IrNode, "in" | "out" | "literals"> = {},
): CodeNode => ({ id, kind: "code", worker: worker(name), ...ports });

const data = (from: string, to: string): IrEdge => {
	const [fromNode = "", fromPort = ""] = from.split(".");
	const [toNode = "", toPort = ""] = to.split(".");
	return {
		kind: "data",
		from: { node: fromNode, port: fromPort },
		to: { node: toNode, port: toPort },
	};
};

const settledList = {
	type: "array",
	items: { type: "object", required: ["outcome"] },
};

const byInstance = (instances: InstanceRecord[]) =>
	Object.fromEntries(instances.map((i) => [`${i.node}${i.expansion}`, i]));

type MemberValue = { text: string };

// The fixture's `merge`, reading each member's outputs (ADR 0004).
function merge(ports: { parts: Settled<MemberValue>[]; separator: string }) {
	const texts = ports.parts.flatMap((p) =>
		p.outcome === "ok" && p.value.text ? [p.value.text] : [],
	);
	return { text: texts.join(ports.separator), nonEmpty: texts.length > 0 };
}

function barrier(count: number) {
	const all = Promise.withResolvers<void>();
	let arrived = 0;
	return {
		arrive: () => {
			if (++arrived === count) all.resolve();
		},
		all: all.promise,
	};
}

const pending = () => new Promise<HostNodeResult>(() => {});

test("a parMap fans out, a reducer fans in over its settled members, a rejection's outputs included, and a loop carries state until its test is false", async () => {
	const drafts: unknown[] = [];
	const prompts: unknown[] = [];
	const { result, record, concert } = await play(
		await fixture("fanout-fanin-loop.json"),
		{
			script: {
				steps: {
					"topics/draft": (_, inputs) => {
						if (inputs.prompt === "beta")
							return { outcome: "rejected", reason: "off topic" };
						const outputs = { text: `${inputs.prompt} draft` };
						return inputs.prompt === "gamma"
							? { outcome: "rejected", reason: "rough", outputs }
							: { outcome: "ok", outputs };
					},
					"refine/loop/step": (_, inputs) => {
						prompts.push(inputs.prompt);
						return { outcome: "ok", outputs: { text: `${inputs.prompt}+` } };
					},
				},
			},
			code: {
				isDone,
				not: stdlib.not,
				get: stdlib.get,
				firstOk: (ports: { results: Settled<MemberValue>[] }) => {
					drafts.push(...ports.results);
					return stdlib.firstOk(ports);
				},
			},
		},
	);
	expect(drafts).toEqual([
		{ outcome: "ok", value: { text: "alpha draft" } },
		{ outcome: "rejected", reason: "off topic" },
		{
			outcome: "rejected",
			reason: "rough",
			value: { text: "gamma draft" },
		},
	]);
	expect(prompts).toEqual(["alpha draft", "alpha draft+"]);
	expect(result).toEqual({
		node: "refine/loop",
		expansion: "",
		outcome: "ok",
		outputs: { text: "alpha draft++" },
	});
	const instances = byInstance(record.instances(concert));
	expect(Object.keys(instances)).toContain("refine/loop/step[1]");
	expect(Object.keys(instances)).not.toContain("refine/loop/step[2]");
	expect(instances["topics/draft[beta]"]?.status).toBe("rejected");
	expect(instances["topics/draft[beta]"]?.inputs).toEqual({ prompt: "beta" });
	expect(instances["refine/loop/step[1]"]?.inputs).toEqual({
		prompt: "alpha draft+",
	});
	expect(instances.best?.inputs).toEqual({ results: drafts });
	expect(instances.topics).not.toHaveProperty("inputs");
});

test("a literal port is left out of an instance's recorded inputs, and a wired one is kept", async () => {
	const { record, concert } = await play(
		graph(
			[
				code("src", "src", { out: { text: STRING } }),
				code("use", "use", {
					in: { text: STRING, tag: STRING },
					literals: { tag: "fixed" },
				}),
			],
			[data("src.text", "use.text")],
			"use",
		),
		{ code: { src: () => ({ text: "hi" }), use: () => ({}) } },
	);
	const instances = byInstance(record.instances(concert));
	expect(instances.use?.inputs).toEqual({ text: "hi" });
});

test("a loop that tolerates rejected carries a rejected iteration into one that is accepted", async () => {
	const { result, record, concert } = await play(
		await fixture("fanout-fanin-loop.json"),
		{
			script: {
				steps: {
					"topics/draft": (_, inputs) => ({
						outcome: "ok",
						outputs: { text: `${inputs.prompt}` },
					}),
					"refine/loop/step": [
						{
							outcome: "rejected",
							reason: "rough",
							outputs: { text: "rough" },
						},
						{ outcome: "ok", outputs: { text: "smooth." } },
					],
				},
			},
			code: {
				isDone,
				not: stdlib.not,
				firstOk: stdlib.firstOk,
				get: stdlib.get,
			},
		},
	);
	expect(result).toMatchObject({
		node: "refine/loop",
		outcome: "ok",
		outputs: { text: "smooth." },
	});
	const steps = record
		.instances(concert)
		.filter((i) => i.node === "refine/loop/step")
		.map((i) => [i.expansion, i.status]);
	expect(steps).toEqual([
		["[0]", "rejected"],
		["[1]", "ok"],
	]);
});

const BOOL = { type: "boolean" };
const LOOP_INNER = { ok: BOOL, reason: STRING, index: { type: "integer" } };

const notOk = (loop: string, member: string) => ({
	node: code(`${loop}/more`, "not", {
		in: { value: BOOL },
		out: { value: BOOL },
	}),
	edge: data(`${loop}/${member}.ok`, `${loop}/more.value`),
	test: { at: "end" as const, port: { node: `${loop}/more`, port: "value" } },
});

const loopGraph = (tolerate: boolean) => {
	const more = notOk("loop", "step");
	return graph(
		[
			task("seed", { out: { text: STRING } }),
			{
				id: "loop",
				kind: "loop",
				cardinality: { upTo: 3 },
				...(tolerate && { tolerate: "rejected" as const }),
				in: { text: STRING },
				inner: { ...LOOP_INNER, text: STRING },
				out: { text: STRING },
				members: { result: "loop/step" },
				test: more.test,
			},
			task("loop/step", { in: { prompt: STRING }, out: { text: STRING } }),
			more.node,
		],
		[
			data("seed.text", "loop.text"),
			data("loop.text", "loop/step.prompt"),
			more.edge,
		],
		"loop",
	);
};

test("a loop stops at a rejected iteration it does not tolerate", async () => {
	const { result, record, concert } = await play(loopGraph(false), {
		code: { not: stdlib.not },
		script: {
			steps: {
				seed: [{ outcome: "ok", outputs: { text: "seed" } }],
				"loop/step": [{ outcome: "rejected", reason: "stuck" }],
			},
		},
	});
	expect(result).toEqual({
		node: "loop/step",
		expansion: "[0]",
		outcome: "rejected",
		reason: "stuck",
	});
	expect(
		record.instances(concert).filter((i) => i.node === "loop/step"),
	).toHaveLength(1);
});

const FINDINGS = { type: "array", items: STRING };

const lintMore = notOk("loop", "lint");

const lintLoop = graph(
	[
		{
			id: "loop",
			kind: "loop",
			cardinality: { upTo: 3 },
			tolerate: "rejected",
			in: { findings: FINDINGS },
			literals: { findings: [] },
			inner: { ...LOOP_INNER, findings: FINDINGS },
			out: { findings: FINDINGS },
			members: { result: "loop/lint" },
			test: lintMore.test,
		},
		code("loop/lint", "lint", {
			in: { seen: FINDINGS },
			out: { findings: FINDINGS },
		}),
		lintMore.node,
	],
	[data("loop.findings", "loop/lint.seen"), lintMore.edge],
	"loop",
);

test("a code node in a tolerant loop hands the findings it rejected with to the next iteration", async () => {
	const seen: unknown[] = [];
	const { result } = await play(lintLoop, {
		code: {
			not: stdlib.not,
			lint: ({ seen: last }: { seen: string[] }) => {
				seen.push(last);
				const findings = [...last, "x"];
				return last.length < 2 ? reject("dirty", { findings }) : { findings };
			},
		},
	});
	expect(seen).toEqual([[], ["x"], ["x", "x"]]);
	expect(result).toMatchObject({
		node: "loop",
		outcome: "ok",
		outputs: { findings: ["x", "x", "x"] },
	});
});

test("a tolerant reader of a declared output of a rejection without outputs is skipped before it starts, and a loop test reading one does not hold", async () => {
	const after = (from: string, to: string): IrEdge => ({
		kind: "control",
		from: { node: from },
		to: { node: to },
		tolerate: "rejected",
	});
	const { record, concert, result } = await play(
		graph(
			[
				code("check", "refuse", { out: { findings: FINDINGS } }),
				task("inspect", { out: { findings: FINDINGS } }),
				code("fix", "fix", { in: { findings: FINDINGS } }),
				task("redo", { in: { findings: FINDINGS } }),
				code("note", "fix", { in: { reason: STRING } }),
			],
			[
				data("check.findings", "fix.findings"),
				data("inspect.findings", "redo.findings"),
				data("check.reason", "note.reason"),
				after("check", "fix"),
				after("inspect", "redo"),
				after("check", "note"),
			],
			"fix",
		),
		{
			script: { steps: { inspect: [{ outcome: "rejected", reason: "poor" }] } },
			code: { refuse: () => reject("dirty"), fix: () => ({}) },
		},
	);
	const instances = byInstance(record.instances(concert));
	expect(instances.fix).toMatchObject({
		status: "skipped",
		reason: "'check' rejected without its 'findings'",
	});
	expect(instances.fix?.startedAt).toBeUndefined();
	expect(instances.redo).toMatchObject({
		status: "skipped",
		reason: "'inspect' rejected without its 'findings'",
	});
	expect(instances.note?.status).toBe("ok");
	expect(result).toMatchObject({
		node: "check",
		outcome: "rejected",
		reason: "dirty",
	});
	const loop = await play(lintLoop, {
		code: { not: stdlib.not, lint: () => reject("dirty") },
	});
	expect(loop.result).toMatchObject({
		node: "loop/lint",
		expansion: "[0]",
		outcome: "rejected",
		reason: "dirty",
	});
	const testLoop = graph(
		[
			{
				id: "loop",
				kind: "loop",
				cardinality: { upTo: 3 },
				tolerate: "rejected",
				in: { more: BOOL },
				literals: { more: true },
				inner: { ...LOOP_INNER, more: BOOL },
				out: { more: BOOL },
				members: { result: "loop/lint" },
				test: { at: "end", port: { node: "loop/lint", port: "more" } },
			},
			code("loop/lint", "lint", { out: { more: BOOL } }),
		],
		[],
		"loop",
	);
	const testRead = await play(testLoop, {
		code: { lint: () => reject("dirty") },
	});
	expect(testRead.result).toMatchObject({
		node: "loop/lint",
		expansion: "[0]",
		outcome: "rejected",
		reason: "dirty",
	});
});

test("a reader of a rejected node's status ports alone starts untolerated, and one that also reads a declared output is skipped", async () => {
	const { record, concert } = await play(
		graph(
			[
				task("x", { out: { text: STRING } }),
				task("both", { in: { ok: BOOL, text: STRING } }),
				task("status", { in: { ok: BOOL, reason: STRING } }),
			],
			[
				data("x.ok", "both.ok"),
				data("x.text", "both.text"),
				data("x.ok", "status.ok"),
				data("x.reason", "status.reason"),
			],
			"status",
		),
		{
			script: {
				steps: {
					x: [{ outcome: "rejected", reason: "red", outputs: { text: "t" } }],
				},
			},
		},
	);
	const instances = byInstance(record.instances(concert));
	expect(instances.both).toMatchObject({
		status: "skipped",
		reason: "'x' settled rejected",
	});
	expect(instances.status?.status).toBe("ok");
});

test("a find's item is read from the find, not from a previous member that rejected without outputs", async () => {
	const { result } = await play(
		graph(
			[
				{
					id: "each",
					kind: "find",
					items: ["a", "b"],
					cardinality: { upTo: 2 },
					inner: { item: STRING },
					out: { item: STRING },
					members: { result: "each/step" },
					cond: { node: "each/step", port: "ok" },
				},
				code("each/step", "step", {
					in: { item: STRING },
					out: { item: STRING },
				}),
			],
			[data("each.item", "each/step.item")],
			"each",
		),
		{
			code: {
				step: ({ item }: { item: string }) =>
					item === "a" ? reject("first") : { item },
			},
		},
	);
	expect(result).toMatchObject({
		node: "each",
		outcome: "ok",
		outputs: { item: "b" },
	});
});

test("a loop that tolerates rejected starts from rejected state and goes on while its step rejects", async () => {
	const prompts: unknown[] = [];
	const { result } = await play(loopGraph(true), {
		code: { not: stdlib.not },
		script: {
			steps: {
				seed: [
					{ outcome: "rejected", reason: "rough", outputs: { text: "seed" } },
				],
				"loop/step": (_, inputs) => {
					prompts.push(inputs.prompt);
					return prompts.length === 1
						? {
								outcome: "rejected",
								reason: "stuck",
								outputs: { text: "again" },
							}
						: { outcome: "ok", outputs: { text: "done" } };
				},
			},
		},
	});
	expect(prompts).toEqual(["seed", "again"]);
	expect(result).toMatchObject({
		node: "loop",
		outcome: "ok",
		outputs: { text: "done" },
	});
});

const COUNT = { n: Int(), done: Bool() };

const counting = (
	kind: "while" | "doWhile",
	cond: "notDone" | "ok" = "notDone",
) =>
	buildIr(
		composition("counting", { examples: [{}] }, () =>
			loop[kind]((state) => (cond === "ok" ? state.ok : not(state.out.done)), {
				init: hostNode(FAKE_TASK, { label: "init", out: COUNT }),
				step: (state) =>
					hostNode(FAKE_TASK, {
						label: "step",
						in: { n: state.out.n },
						out: COUNT,
					}),
				max: 2,
				tolerate: "rejected",
			}),
		),
	);

async function countFrom(
	ir: Ir,
	init: HostNodeResult,
	step: (n: number) => HostNodeResult,
) {
	const concert = await play(ir, {
		script: {
			steps: {
				init: [init],
				"loop/step": (_, inputs) => step(Number(inputs.n) + 1),
			},
		},
		code: { not: stdlib.not },
	});
	const steps = concert.record
		.instances(concert.concert)
		.filter((i) => i.node === "loop/step");
	return { result: concert.result, steps: steps.length };
}

const doneAt =
	(last: number) =>
	(n: number): HostNodeResult => ({
		outcome: "ok",
		outputs: { n, done: n >= last },
	});

const rough = (n: number, done: boolean): HostNodeResult => ({
	outcome: "rejected",
	reason: `rough ${n}`,
	outputs: { n, done },
});

test.each([
	["while", "false on init ends ok on init's outputs with no step", 0, 0],
	["while", "true once takes one step", 1, 1],
	["doWhile", "takes a step even when init is done", 0, 1],
] as const)(
	"loop.%s whose condition is %s",
	async (kind, _title, last, steps) => {
		const ran = await countFrom(
			counting(kind),
			{ outcome: "ok", outputs: { n: 0, done: last === 0 } },
			doneAt(last),
		);
		expect(ran.steps).toBe(steps);
		expect(ran.result).toMatchObject({
			node: "loop",
			outcome: "ok",
			outputs: { n: steps, done: true },
		});
	},
);

test.each([
	["while", "a step", 0, 1],
	["doWhile", "a step", 0, 1],
	["while", "init, taking no step", 1, 0],
] as const)(
	"a loop.%s whose condition is false on a tolerated rejected state ends rejected on %s",
	async (kind, _title, initDone, steps) => {
		const ran = await countFrom(
			counting(kind),
			initDone ? rough(0, true) : doneAt(1)(0),
			(n) => rough(n, true),
		);
		expect(ran.steps).toBe(steps);
		expect(ran.result).toMatchObject({
			outcome: "rejected",
			reason: `rough ${steps}`,
			outputs: { n: steps, done: true },
		});
	},
);

test.each(["while", "doWhile"] as const)(
	"a loop.%s on ok that tolerates a step that rejects ends rejected with its reason",
	async (kind) => {
		const ran = await countFrom(counting(kind, "ok"), doneAt(1)(0), (n) =>
			rough(n, false),
		);
		expect(ran.steps).toBe(1);
		expect(ran.result).toMatchObject({
			outcome: "rejected",
			reason: "rough 1",
		});
	},
);

test("a loop that reaches max with its condition still true ends on its last state's outcome", async () => {
	const ran = await countFrom(counting("while"), doneAt(1)(0), (n) => ({
		outcome: "rejected",
		reason: `still ${n}`,
		outputs: { n, done: false },
	}));
	expect(ran.steps).toBe(2);
	expect(ran.result).toMatchObject({ outcome: "rejected", reason: "still 2" });
});

test("a find escalates through its items until one settles ok, after a parMap keyed by its key function", async () => {
	const sizes: unknown[] = [];
	const { result, record, concert } = await play(
		await fixture("guards-and-escalation.json"),
		{
			script: {
				steps: {
					"each/work": (_, inputs) => ({
						outcome: "ok",
						outputs: { text: `${inputs.prompt}` },
					}),
					"escalate/try": (_, inputs) => {
						sizes.push(inputs.size);
						return inputs.size === "small"
							? { outcome: "rejected", reason: "too small" }
							: {
									outcome: "ok",
									outputs: { text: `${inputs.size}: ${inputs.prompt}` },
								};
					},
				},
			},
			code: {
				plan: () => ({ parts: ["intro", "body"] }),
				partKey: (item: string) => `p-${item}`,
				merge,
				summarize,
			},
		},
	);
	expect(sizes).toEqual(["small", "medium"]);
	expect(result).toEqual({
		node: "summary",
		expansion: "",
		outcome: "ok",
		outputs: { summary: "medium: intro\nbody" },
	});
	const instances = byInstance(record.instances(concert));
	expect(instances["escalate/try[0]"]?.status).toBe("rejected");
	expect(instances.gate?.status).toBe("ok");
	expect(Object.keys(instances)).toContain("each/work[p-intro]");
});

test("stop cancels the running members of a parMap as skipped, and the result names the failed member", async () => {
	const others = barrier(2);
	const ir = await fixture("guards-and-escalation.json");
	const inspect = {
		...code("inspect", "inspect", { in: { parts: true } }),
		fanin: true,
	};
	const collect: IrEdge = {
		kind: "collect",
		from: { node: "each", port: "results" },
		to: { node: "inspect", port: "parts" },
	};
	const { result, record, concert } = await play(
		{
			...ir,
			irVersion: "1.5",
			nodes: [...ir.nodes, inspect],
			edges: [...ir.edges, collect],
		},
		{
			script: {
				steps: {
					"each/work": (_, inputs) => {
						if (inputs.prompt !== "body") {
							others.arrive();
							return pending();
						}
						return others.all.then(() => ({
							outcome: "failed",
							reason: "broke",
						}));
					},
				},
			},
			code: {
				plan: () => ({ parts: ["intro", "body", "outro"] }),
				partKey,
				merge,
				summarize,
				inspect: () => ({}),
			},
		},
	);
	const instances = byInstance(record.instances(concert));
	for (const key of ["each/work[intro]", "each/work[outro]"]) {
		expect(instances[key]?.startedAt).toBeNumber();
		expect(instances[key]).toMatchObject({
			status: "skipped",
			reason: "cancelled: each[body]/work failed",
		});
	}
	expect(instances.each).toMatchObject({ status: "failed", reason: "broke" });
	expect(instances.summary?.status).toBe("skipped");
	expect(result).toEqual({
		node: "each/work",
		expansion: "[body]",
		outcome: "failed",
		reason: "broke",
	});
	const cancelled = {
		outcome: "skipped",
		reason: "cancelled: each[body]/work failed",
		cause: "cancelled",
	};
	expect(instances.inspect?.inputs?.parts).toEqual([
		cancelled,
		{ outcome: "failed", reason: "broke" },
		cancelled,
	]);
});

test("a fan-in node takes each data input settled, whatever its outcome", async () => {
	const seen: unknown[] = [];
	const { result } = await play(
		graph(
			[
				task("good", { out: { text: STRING } }),
				task("bad", { out: { text: STRING } }),
				task("flawed", { out: { text: STRING } }),
				task("interrupted", { out: { text: STRING } }),
				{
					...code("gather", "gather", {
						in: { a: true, b: true, c: true, d: true },
					}),
					fanin: true,
				},
			],
			[
				data("good.text", "gather.a"),
				data("bad.text", "gather.b"),
				data("flawed.text", "gather.c"),
				data("interrupted.text", "gather.d"),
			],
			"gather",
		),
		{
			script: {
				steps: {
					good: [{ outcome: "ok", outputs: { text: "fine" } }],
					bad: [{ outcome: "rejected", reason: "poor" }],
					flawed: [
						{ outcome: "rejected", reason: "rough", outputs: { text: "kept" } },
					],
					interrupted: [
						{
							outcome: "failed",
							reason: "timed out",
							outputs: { text: "unfinished result" },
						},
					],
				},
			},
			code: {
				gather: (ports: unknown) => {
					seen.push(ports);
					return {};
				},
			},
		},
	);
	expect(seen).toEqual([
		{
			a: { outcome: "ok", value: "fine" },
			b: { outcome: "rejected", reason: "poor" },
			c: { outcome: "rejected", value: "kept", reason: "rough" },
			d: { outcome: "failed", value: "unfinished result", reason: "timed out" },
		},
	]);
	expect(result.outcome).toBe("ok");
});

test("a failed member with a result that gave no outputs carries no value", async () => {
	const { result } = await play(
		graph(
			[
				{
					id: "m",
					kind: "parMap",
					items: ["x"],
					cardinality: { exact: 1 },
					onError: "continue",
					inner: { item: STRING },
					out: { results: settledList },
					members: { lens: "m/lens", skeptic: "m/skeptic" },
				},
				task("m/lens", { out: { text: STRING } }),
				task("m/skeptic", { out: { text: STRING } }),
			],
			[],
			"m",
		),
		{
			script: {
				steps: {
					"m/lens": [{ outcome: "ok", outputs: { text: "found" } }],
					"m/skeptic": [{ outcome: "failed", reason: "timed out" }],
				},
			},
		},
	);
	expect(result).toMatchObject({
		outputs: { results: [{ outcome: "failed", reason: "timed out" }] },
	});
	expect(result.outputs?.results).not.toHaveProperty("0.value");
});

test("a failed node carries a value only when every declared output is there and fits its schema", async () => {
	const seen: unknown[] = [];
	const checked = (id: string) =>
		task(id, { out: { logs: STRING, text: STRING } });
	const gathers: IrNode = {
		...code("gather", "gather", { in: { a: true, b: true, results: true } }),
		fanin: true,
	};
	await play(
		graph(
			[
				checked("partial"),
				checked("misfit"),
				{
					id: "m",
					kind: "parMap",
					items: ["x"],
					cardinality: { exact: 1 },
					onError: "continue",
					inner: { item: STRING },
					out: { results: settledList },
					members: { result: "m/t" },
				},
				checked("m/t"),
				gathers,
			],
			[
				data("partial.text", "gather.a"),
				data("misfit.text", "gather.b"),
				{
					kind: "collect",
					from: { node: "m", port: "results" },
					to: { node: "gather", port: "results" },
				},
			],
			"gather",
		),
		{
			script: {
				steps: {
					partial: [
						{ outcome: "failed", reason: "exit 127", outputs: { logs: "hi" } },
					],
					misfit: [
						{
							outcome: "failed",
							reason: "exit 127",
							outputs: { logs: "hi", text: 1 },
						},
					],
					"m/t": [
						{ outcome: "failed", reason: "exit 127", outputs: { logs: "hi" } },
					],
				},
			},
			code: {
				gather: (ports: unknown) => {
					seen.push(ports);
					return {};
				},
			},
		},
	);
	const bare = { outcome: "failed", reason: "exit 127" };
	expect(seen).toStrictEqual([{ a: bare, b: bare, results: [bare] }]);
});

test("fan-in receives skip causes in IR 1.5 without changing the IR 1.4 ending", async () => {
	const afterRefused = (to: string): IrEdge => ({
		kind: "control",
		from: { node: "refused" },
		to: { node: to },
		tolerate: "rejected",
	});
	const whenOk = (to: string): IrEdge => ({
		kind: "control",
		from: { node: "refused", port: "ok" },
		to: { node: to },
	});
	const causes = {
		blocked: "upstream",
		guarded: "guard",
		missing: "upstream",
		empty: "no-items",
		group: "guard",
		relayed: "upstream",
	};
	const ports = Object.keys(causes);
	const findOfOne = (id: string): IrNode => ({
		id,
		kind: "find",
		items: ["item"],
		cardinality: { upTo: 1 },
		inner: { item: STRING },
		out: { text: STRING },
		members: { result: `${id}/work` },
		cond: { node: `${id}/work`, port: "ok" },
	});
	const ir = graph(
		[
			task("refused", { out: { text: STRING } }),
			task("blocked", { in: { text: STRING }, out: { text: STRING } }),
			task("guarded", { in: { text: STRING }, out: { text: STRING } }),
			task("missing", { in: { text: STRING }, out: { text: STRING } }),
			{
				id: "empty",
				kind: "find",
				items: [],
				cardinality: { exact: 0 },
				inner: { item: STRING },
				out: { text: STRING },
				members: { result: "empty/work" },
				cond: { node: "empty/work", port: "ok" },
			},
			task("empty/work", { out: { text: STRING } }),
			findOfOne("group"),
			task("group/work", { out: { text: STRING } }),
			findOfOne("relayed"),
			task("relayed/work", { in: { text: STRING }, out: { text: STRING } }),
			{
				...code("gather", "gather", {
					in: Object.fromEntries(ports.map((p) => [p, true])),
				}),
				fanin: true,
			},
		],
		[
			...["blocked", "guarded", "missing", "relayed/work"].map((node) =>
				data("refused.text", `${node}.text`),
			),
			whenOk("blocked"),
			whenOk("guarded"),
			whenOk("group/work"),
			afterRefused("guarded"),
			afterRefused("missing"),
			...ports.map((p) => data(`${p}.text`, `gather.${p}`)),
		],
		"blocked",
	);
	const playAt = async (irVersion: string) => {
		let seen: Readonly<Record<string, Settled<string>>> | undefined;
		const { result } = await play(
			{ ...ir, irVersion },
			{
				script: {
					steps: { refused: [{ outcome: "rejected", reason: "no text" }] },
				},
				code: {
					gather: (inputs: Readonly<Record<string, Settled<string>>>) => {
						seen = inputs;
						return {};
					},
				},
			},
		);
		return { result, values: seen };
	};
	const old = await playAt("1.4");
	const current = await playAt("1.5");
	expect(current.result).toEqual(old.result);
	const legacySkips = Object.fromEntries(
		ports.map((p) => [p, { outcome: "skipped" }]),
	);
	expect(old.values).toMatchObject(legacySkips);
	const unexpectedCauses = Object.keys(old.values ?? {}).filter((p) =>
		Object.hasOwn(old.values?.[p] ?? {}, "cause"),
	);
	expect(unexpectedCauses).toEqual([]);
	const namedSkips = Object.entries(causes).map(([port, cause]) => {
		const previous = old.values?.[port];
		const reason =
			previous?.outcome === "skipped" ? previous.reason : undefined;
		return [port, { outcome: "skipped", reason, cause }];
	});
	expect(current.values).toMatchObject(Object.fromEntries(namedSkips));
});

// A stopping `parMap` whose member `m/t` waits on `m/pre`, so `m/pre` can reject a member's upstream.
// `gather` fans in the group's `Settled`, carrying the cause the group takes from its first worst member.
const stoppingBehindUpstream = graph(
	[
		{
			id: "m",
			kind: "parMap",
			items: ["x", "y"],
			cardinality: { exact: 2 },
			onError: "stop",
			inner: { item: STRING },
			out: { results: settledList },
			members: { result: "m/t" },
		},
		task("m/t", { in: { prompt: STRING } }),
		task("m/pre"),
		{ ...code("gather", "gather", { in: { a: true } }), fanin: true },
	],
	[
		data("m.item", "m/t.prompt"),
		{ kind: "control", from: { node: "m/pre" }, to: { node: "m/t" } },
		data("m.ok", "gather.a"),
	],
	"gather",
);

async function gatherGroup(rejecting: string) {
	const seen: unknown[] = [];
	await play(stoppingBehindUpstream, {
		script: {
			steps: {
				"m/pre": (instance) =>
					instance.expansion === `[${rejecting}]`
						? { outcome: "rejected", reason: "no text" }
						: pending(),
			},
		},
		code: {
			gather: (inputs: unknown) => {
				seen.push(inputs);
				return {};
			},
		},
	});
	return seen;
}

test("a stopping parMap takes the upstream skip cause of its first worst member", async () => {
	expect(await gatherGroup("x")).toMatchObject([
		{ a: { outcome: "skipped", cause: "upstream" } },
	]);
});

test("a stopping parMap takes the cancelled cause of its first worst member", async () => {
	expect(await gatherGroup("y")).toMatchObject([
		{ a: { outcome: "skipped", cause: "cancelled" } },
	]);
});

test("the members of a parMap that start together are recorded and called in item order", async () => {
	const items = ["a", "b", "c", "d", "e", "f", "g", "h"];
	const ir = graph(
		[
			{
				id: "m",
				kind: "parMap",
				items,
				cardinality: { exact: items.length },
				onError: "stop",
				inner: { item: STRING },
				out: { results: settledList },
				members: { result: "m/t" },
			},
			task("m/t", { in: { prompt: STRING } }),
		],
		[data("m.item", "m/t.prompt")],
		"m",
	);
	const called: unknown[] = [];
	const { record, concert } = await play(ir, {
		concurrency: items.length,
		script: {
			steps: {
				"m/t": (_, { prompt }) => {
					called.push(prompt);
					return { outcome: "ok", outputs: {} };
				},
			},
		},
	});
	const started = record
		.events(concert)
		.filter((e) => e.type === "running" && e.node === "m/t")
		.map((e) => e.expansion);
	expect(started).toEqual(items.map((item) => `[${item}]`));
	expect(called).toEqual(items);
});

const doneOkLoop = (at: "start" | "end") =>
	graph(
		[
			task("seed", { out: { text: STRING } }),
			{
				id: "loop",
				kind: "loop",
				cardinality: { upTo: 2 },
				in: { text: STRING },
				inner: { ...LOOP_INNER, text: STRING },
				out: { text: STRING },
				members: { result: "loop/step" },
				test: { at, port: { node: "loop/done", port: "ok" } },
			},
			task("loop/step", { in: { prompt: STRING }, out: { text: STRING } }),
			task("loop/done", { in: { text: STRING } }),
		],
		[
			data("seed.text", "loop.text"),
			data("loop.text", "loop/step.prompt"),
			data("loop.text", "loop/done.text"),
		],
		"loop",
	);

const performDoneOk = (at: "start" | "end", done: HostNodeResult) =>
	play(doneOkLoop(at), {
		script: {
			steps: {
				seed: [{ outcome: "ok", outputs: { text: "seed" } }],
				"loop/step": [{ outcome: "ok", outputs: { text: "step" } }],
				"loop/done": [done],
			},
		},
	});

test.each([
	["start", "seed"],
	["end", "step"],
] as const)(
	"a loop tested at %s on the ok of a test node that rejects ends on its state",
	async (at, text) => {
		const { result } = await performDoneOk(at, {
			outcome: "rejected",
			reason: "not yet",
		});
		expect(result).toMatchObject({ outcome: "ok", outputs: { text } });
	},
);

test.each(["start", "end"] as const)(
	"a loop tested at %s on a test node that fails fails, without that node's outputs",
	async (at) => {
		const { result, record, concert } = await performDoneOk(at, {
			outcome: "failed",
			reason: "broke",
			outputs: { text: "the test's" },
		});
		expect(result).toMatchObject({ outcome: "failed", reason: "broke" });
		const instances = byInstance(record.instances(concert));
		expect(instances.loop?.outputs).toBeUndefined();
	},
);

test("a find whose condition node fails fails, without that node's outputs", async () => {
	const { result, record, concert } = await play(
		graph(
			[
				{
					id: "g",
					kind: "find",
					items: ["a"],
					cardinality: { upTo: 1 },
					inner: { item: STRING },
					out: { text: STRING },
					members: { result: "g/t" },
					cond: { node: "g/done", port: "ok" },
				},
				task("g/t", { in: { prompt: STRING }, out: { text: STRING } }),
				task("g/done", { in: { text: STRING }, out: { text: STRING } }),
			],
			[data("g.item", "g/t.prompt"), data("g/t.text", "g/done.text")],
			"g",
		),
		{
			script: {
				steps: {
					"g/t": [{ outcome: "ok", outputs: { text: "found" } }],
					"g/done": [
						{
							outcome: "failed",
							reason: "broke",
							outputs: { text: "the condition's" },
						},
					],
				},
			},
		},
	);
	expect(result).toMatchObject({ outcome: "failed", reason: "broke" });
	const instances = byInstance(record.instances(concert));
	expect(instances.g?.outputs).toBeUndefined();
});

test("a node skipped by a guard on the ok of a rejected node names that node as the result", async () => {
	const { result } = await play(
		graph(
			[task("x"), task("y")],
			[
				{
					kind: "control",
					from: { node: "x", port: "ok" },
					to: { node: "y" },
				},
			],
			"y",
		),
		{ script: { steps: { x: [{ outcome: "rejected", reason: "no x" }] } } },
	);
	expect(result).toEqual({
		node: "x",
		expansion: "",
		outcome: "rejected",
		reason: "no x",
	});
});

test("a guard that is not true skips its node, and the result counts that as rejected", async () => {
	const { result } = await play(await fixture("guards-and-escalation.json"), {
		script: {
			steps: { "each/work": [{ outcome: "ok", outputs: { text: "" } }] },
		},
		code: { plan: () => ({ parts: ["intro"] }), partKey, merge, summarize },
	});
	expect(result).toEqual({
		node: "escalate",
		expansion: "",
		outcome: "rejected",
		reason: "the guard 'merge.nonEmpty' is not true",
	});
});

test("a parMap or parFind names duplicate keys and how to fix them, a key function's over a literal list only at perform", async () => {
	const keyed = await play(await fixture("guards-and-escalation.json"), {
		code: { plan: () => ({ parts: ["a", "a"] }), partKey, merge, summarize },
	});
	const over = (items: string[], key?: WorkerRef) =>
		graph(
			[
				{
					id: "m",
					kind: "parMap",
					items,
					...(key && { key }),
					cardinality: { exact: 2 },
					onError: "continue",
					inner: { item: STRING },
					out: { results: settledList },
					members: { result: "m/t" },
				},
				task("m/t"),
			],
			[],
			"m",
		);
	const unkeyed = await play(over(["a b", "a_b"]));
	const listed = over(["ab", "ac"], worker("firstChar"));
	const firstChar = (item: string) => item[0];
	const composed = await compose({
		ir: listed,
		config: { values: { dataRoot: "/data" }, sources: [], layers: [] },
		roots: { user: "/nonexistent", packs: {} },
		core: { dataRoot: { type: "string" } },
		packs: {},
		hosts: [fakeHost()],
		loadCode: loader({ firstChar }),
		caps: {},
	});
	expect(composed.ok).toBe(true);
	expect((await play(listed, { code: { firstChar } })).result).toMatchObject({
		node: "m",
		outcome: "failed",
		reason:
			"parMap 'm' has items 0 and 1 keyed 'a'. Make its key function return a unique key per item",
	});
	expect(keyed.result).toMatchObject({
		node: "each",
		outcome: "failed",
		reason:
			"parMap 'each' has items 0 and 1 keyed 'a'. Make its key function return a unique key per item",
	});
	const parFind = await play(
		overItems({
			...PAR_FIND,
			items: ["ab", "ac"],
			cardinality: { upTo: 2 },
			key: worker("firstChar"),
		}),
		{ code: { firstChar } },
	);
	expect(parFind.result).toMatchObject({
		node: "g",
		outcome: "failed",
		reason:
			"parFind 'g' has items 0 and 1 keyed 'a'. Make its key function return a unique key per item",
	});
	expect(unkeyed.result).toMatchObject({
		node: "m",
		outcome: "failed",
		reason:
			"parMap 'm' has items 0 and 1 keyed 'a_b'. Give the parMap a key function that returns a unique key per item",
	});
});

test("a parMap over more items than its bound fails", async () => {
	const { result } = await play(await fixture("guards-and-escalation.json"), {
		code: {
			plan: () => ({ parts: ["a", "b", "c", "d", "e"] }),
			partKey,
			merge,
			summarize,
		},
	});
	expect(result).toMatchObject({
		node: "each",
		outcome: "failed",
		reason:
			"parMap 'each' got 5 items, over its bound of 4. Raise its bound, or pass fewer items",
	});
});

test("cancelling a concert cancels running instances latest first, keeps what they report, and records none left", async () => {
	const started = barrier(3);
	const hang = () => {
		started.arrive();
		return pending();
	};
	const host = fakeHost({ steps: { a: hang, b: hang } });
	const cancelled: string[] = [];
	const [kind] = host.kinds;
	if (!kind) throw new Error("the fake host has no kind");
	const watched: Host = {
		...host,
		kinds: [
			{
				...kind,
				execute: async (instance, inputs, context) => ({
					...(await kind.execute(instance, inputs, context)),
					metrics: { tokens: 2 },
				}),
				cancel: async (instance: HostInstance) => {
					cancelled.push(instance.node.id);
					await kind.cancel(instance);
					if (instance.node.id === "b") throw new Error("hook broke");
				},
			},
		],
	};
	const { dir, open } = await workspace();
	const record = open();
	const playing = await start({
		ir: graph(
			[task("a"), task("b"), task("c"), code("d", "hang")],
			[{ kind: "control", from: { node: "a" }, to: { node: "c" } }],
			"c",
		),
		hosts: [watched],
		loadCode: loader({ hang }),
		dir,
		concurrency: 4,
	});
	await started.all;
	await playing.cancel();
	const result = await playing.done;
	const startOrder = record
		.events(playing.id)
		.filter((e) => e.type === "running" && e.node !== "d")
		.map((e) => e.node);
	expect(cancelled).toEqual(startOrder.toReversed());
	const statuses = record
		.instances(playing.id)
		.map((i) => [i.node, i.status, i.reason]);
	expect(statuses.toSorted()).toEqual([
		["a", "failed", CANCELLED_CONCERT],
		["b", "failed", CANCELLED_CONCERT],
		["d", "failed", CANCELLED_CONCERT],
	]);
	expect(record.metrics(playing.id)).toEqual({ tokens: 4 });
	expect(
		record
			.events(playing.id)
			.filter((e) => e.type === "log")
			.toSorted((x, y) => x.node.localeCompare(y.node)),
	).toMatchObject([
		{ node: "b", line: "cancel failed: hook broke" },
		{ node: "d", line: expect.stringContaining("scratch kept at") },
	]);
	expect(result).toEqual({ outcome: "failed", reason: CANCELLED_CONCERT });
	expect(record.concerts({ status: "failed" }).map((c) => c.id)).toEqual([
		playing.id,
	]);
});

test("a cancelled host instance whose execute never settles is abandoned, and the concert settles", async () => {
	const started = Promise.withResolvers<void>();
	const host = fakeHost();
	const [kind] = host.kinds;
	if (!kind) throw new Error("the fake host has no kind");
	const stuck: Host = {
		...host,
		kinds: [
			{
				...kind,
				execute: () => {
					started.resolve();
					return pending();
				},
				cancel: async () => {},
			},
		],
	};
	const { dir, open } = await workspace();
	const record = open();
	const playing = await start({
		ir: graph([task("t")], [], "t"),
		hosts: [stuck],
		loadCode: loader({}),
		dir,
		concurrency: 1,
	});
	await started.promise;
	await playing.cancel();
	expect(await playing.done).toEqual({
		outcome: "failed",
		reason: CANCELLED_CONCERT,
	});
	expect(record.instances(playing.id)).toMatchObject([
		{ node: "t", status: "failed", reason: CANCELLED_CONCERT },
	]);
});

const TOKENS_SPENT = 6;
// How long a spawned concert's `limits.timeout` would hold its process, in milliseconds.
const HELD_MS = 30_000;
const EXIT_WITHIN_MS = 10_000;
const spending: HostNodeResult = {
	outcome: "ok",
	outputs: {},
	metrics: { tokens_out: 1, tokens_cache_read: 6 },
};

test("an instance settling past limits.tokens cancels its running siblings, and the concert settles failed naming the limit", async () => {
	const sibling = Promise.withResolvers<void>();
	const host = fakeHost({
		steps: {
			a: () => sibling.promise.then(() => spending),
			b: () => {
				sibling.resolve();
				return pending();
			},
		},
	});
	const { dir, open } = await workspace();
	const record = open();
	const playing = await start({
		ir: graph(
			[task("a"), task("b"), task("c")],
			[{ kind: "control", from: { node: "b" }, to: { node: "c" } }],
			"c",
		),
		hosts: [host],
		loadCode: loader({}),
		dir,
		concurrency: 2,
		limits: { tokens: TOKENS_SPENT - 1 },
	});
	const reason = `passed limits.tokens (${TOKENS_SPENT - 1}): ${TOKENS_SPENT} tokens`;
	expect(await playing.done).toEqual({ outcome: "failed", reason });
	expect(
		record.instances(playing.id).map((i) => [i.node, i.status, i.reason]),
	).toEqual([
		["a", "ok", undefined],
		["b", "failed", reason],
	]);
	expect(recorded(record, playing.id).limits).toEqual({
		tokens: TOKENS_SPENT - 1,
	});
});

test.each([
	["no limits", undefined],
	["limits.tokens it reaches", { tokens: TOKENS_SPENT }],
])(
	"an instance settling under %s leaves the concert as it was",
	async (_, limits) => {
		const { dir, open } = await workspace();
		const playing = await start({
			ir: graph([task("a")], [], "a"),
			hosts: [fakeHost({ steps: { a: [spending] } })],
			loadCode: loader({}),
			dir,
			concurrency: 1,
			limits,
		});
		expect(await playing.done).toMatchObject({ outcome: "ok" });
		expect(recorded(open(), playing.id).limits).toEqual(limits);
	},
);

test("a resume counts the tokens of earlier attempts towards limits.tokens", async () => {
	const { dir, open } = await workspace();
	const ir = graph(
		[task("a"), task("b")],
		[{ kind: "control", from: { node: "a" }, to: { node: "b" } }],
		"b",
	);
	const failed = await start({
		ir,
		hosts: [
			fakeHost({
				steps: { a: [spending], b: [{ outcome: "failed", reason: "flaky" }] },
			}),
		],
		loadCode: loader({}),
		dir,
		concurrency: 1,
	});
	expect(await failed.done).toMatchObject({ outcome: "failed" });
	const resumed = await start({
		ir,
		resume: failed.id,
		hosts: [fakeHost({ steps: { b: [spending] } })],
		loadCode: loader({}),
		dir,
		concurrency: 1,
		limits: { tokens: TOKENS_SPENT + 1 },
	});
	expect(await resumed.done).toEqual({
		outcome: "failed",
		reason: `passed limits.tokens (${TOKENS_SPENT + 1}): 11 tokens`,
	});
	expect(recorded(open(), failed.id).limits).toEqual({
		tokens: TOKENS_SPENT + 1,
	});
});

test(
	"a concert that settles under limits.timeout leaves no timer holding its process",
	async () => {
		const { dir } = await workspace();
		const script = join(dir, "settled.ts");
		await writeFile(
			script,
			`import { perform } from ${JSON.stringify(join(import.meta.dir, "../../core/src/perform/index.ts"))};
		import { fakeHost } from ${JSON.stringify(join(import.meta.dir, "index.ts"))};
		const concert = await perform({
			ir: ${JSON.stringify(graph([task("a")], [], "a"))},
			config: { values: { dataRoot: ${JSON.stringify(dir)} }, sources: [], layers: [] },
			hosts: [fakeHost()],
			loadCode: async () => { throw new Error("no code nodes"); },
			recordPath: ${JSON.stringify(join(dir, "record.db"))},
			dir: ${JSON.stringify(dir)},
			concurrency: 1,
			limits: { timeout: ${HELD_MS} },
		});
		await concert.done;`,
		);
		const child = Bun.spawn([process.execPath, script]);
		const exited = await Promise.race([
			child.exited,
			Bun.sleep(EXIT_WITHIN_MS).then(() => "running"),
		]);
		child.kill();
		expect(exited).toBe(0);
	},
	EXIT_WITHIN_MS + HELD_MS,
);

test("perform refuses limits no timer or count holds", async () => {
	const { dir } = await workspace();
	const limited = (limits: PerformOptions["limits"]) =>
		start({
			ir: graph([task("a")], [], "a"),
			hosts: [fakeHost()],
			loadCode: loader({}),
			dir,
			concurrency: 1,
			limits,
		});
	for (const timeout of [0, 1.5, MAX_TIMEOUT + 1])
		await expect(limited({ timeout })).rejects.toThrow(RangeError);
	await expect(limited({ tokens: 0 })).rejects.toThrow("limits.tokens");
});

test("a concert past limits.timeout cancels the instance that never settles, and settles failed naming the limit", async () => {
	const { dir, open } = await workspace();
	const timeout = 200;
	const playing = await start({
		ir: graph([code("stuck", "stuck")], [], "stuck"),
		hosts: [],
		loadCode: loader({ stuck: () => new Promise(() => {}) }),
		dir,
		concurrency: 1,
		limits: { timeout },
	});
	const reason = `passed limits.timeout (${timeout}ms)`;
	expect(await playing.done).toEqual({ outcome: "failed", reason });
	expect(open().instances(playing.id)).toMatchObject([
		{ node: "stuck", status: "failed", reason },
	]);
});

test("a resumed attempt has a fresh timeout budget", async () => {
	const { dir } = await workspace();
	const options = {
		dir,
		ir: graph([code("work", "work")], [], "work"),
		hosts: [],
		concurrency: 1,
		limits: { timeout: 300 },
	};
	const first = await start({
		...options,
		loadCode: loader({ work: () => new Promise(() => {}) }),
	});
	expect(await first.done).toMatchObject({
		outcome: "failed",
		reason: expect.stringContaining("limits.timeout"),
	});
	const resumed = await start({
		...options,
		resume: first.id,
		loadCode: loader({
			work: async () => {
				await Bun.sleep(20);
				return {};
			},
		}),
	});
	expect((await resumed.done).outcome).toBe("ok");
});

const stopping = graph(
	[
		{
			id: "m",
			kind: "parMap",
			items: ["x", "y"],
			cardinality: { exact: 2 },
			onError: "stop",
			inner: { item: STRING },
			out: { results: settledList },
			members: { result: "m/t" },
		},
		task("m/t", { in: { prompt: STRING } }),
		task("m/slow"),
		task("m/after"),
	],
	[
		data("m.item", "m/t.prompt"),
		{ kind: "control", from: { node: "m/t" }, to: { node: "m/after" } },
	],
	"m",
);

test("a node after a member cancelled by stop settles with the halt's reason", async () => {
	const xStarted = Promise.withResolvers<void>();
	const { record, concert } = await play(stopping, {
		script: {
			steps: {
				"m/t": (_, inputs) => {
					if (inputs.prompt !== "x")
						return xStarted.promise.then(() => ({
							outcome: "failed",
							reason: "broke",
						}));
					xStarted.resolve();
					return pending();
				},
			},
		},
	});
	expect(byInstance(record.instances(concert))["m/after[x]"]).toMatchObject({
		status: "skipped",
		reason: "cancelled: m[y]/t failed",
	});
});

test("stop halts the other members before the failing member's frame settles, and a later concert cancel outranks it", async () => {
	const xStarted = Promise.withResolvers<void>();
	const cancelling = Promise.withResolvers<void>();
	const gate = Promise.withResolvers<void>();
	const host = fakeHost({
		steps: {
			"m/t": (_, inputs) => {
				if (inputs.prompt === "x") {
					xStarted.resolve();
					return pending();
				}
				return xStarted.promise.then(() => ({
					outcome: "failed",
					reason: "broke",
				}));
			},
			"m/slow": (instance) =>
				instance.expansion === "[y]"
					? cancelling.promise.then(() => ({ outcome: "ok", outputs: {} }))
					: { outcome: "ok", outputs: {} },
		},
	});
	const [kind] = host.kinds;
	if (!kind) throw new Error("the fake host has no kind");
	const blocking: Host = {
		...host,
		kinds: [
			{
				...kind,
				cancel: async (instance: HostInstance) => {
					cancelling.resolve();
					await gate.promise;
					await kind.cancel(instance);
				},
			},
		],
	};
	const { dir, open } = await workspace();
	const record = open();
	const playing = await start({
		ir: stopping,
		hosts: [blocking],
		loadCode: loader({}),
		dir,
		concurrency: 4,
	});
	await cancelling.promise;
	const cancel = playing.cancel();
	gate.resolve();
	await cancel;
	expect(await playing.done).toEqual({
		outcome: "failed",
		reason: CANCELLED_CONCERT,
	});
	const instances = byInstance(record.instances(playing.id));
	expect(instances["m/t[x]"]).toMatchObject({
		status: "failed",
		reason: CANCELLED_CONCERT,
	});
});

test("only a tolerating edge admits a rejected upstream, and the result follows untolerated inputs to the node that threw", async () => {
	const ir = graph(
		[
			code("boom", "boom", { out: { text: STRING } }),
			task("after", { in: { prompt: STRING }, out: { text: STRING } }),
			code("check", "check"),
			task("end", { in: { prompt: STRING } }),
			task("tidy"),
			task("strict"),
		],
		[
			data("boom.text", "after.prompt"),
			data("after.text", "end.prompt"),
			{
				kind: "control",
				from: { node: "check" },
				to: { node: "end" },
				tolerate: "rejected",
			},
			{
				kind: "control",
				from: { node: "check" },
				to: { node: "tidy" },
				tolerate: "rejected",
			},
			{ kind: "control", from: { node: "check" }, to: { node: "strict" } },
		],
		"end",
	);
	const { result, record, concert } = await play(ir, {
		code: {
			boom: () => {
				throw new Error("exploded");
			},
			check: () => reject("not needed"),
		},
	});
	expect(result).toEqual({
		node: "boom",
		expansion: "",
		outcome: "failed",
		reason: "exploded",
	});
	const logs = record
		.events(concert)
		.filter((e) => e.type === "log" && e.node === "boom");
	expect(logs[0]).toMatchObject({ type: "log", line: "Error: exploded" });
	const instances = byInstance(record.instances(concert));
	expect(instances.end?.reason).toBe("'after' settled skipped");
	expect(instances.tidy?.status).toBe("ok");
	expect(instances.strict?.reason).toBe("'check' settled rejected");
});

test("a code node sees a fixed clock, its scratch directory and frozen host facts", async () => {
	const seen: { clock?: number; scratch?: boolean; env?: unknown }[] = [];
	const host: Host = { ...fakeHost(), environment: () => ({ target: "main" }) };
	const { record, concert } = await play(
		graph([code("look", "look"), code("meddle", "meddle")], [], "look"),
		{
			hosts: [host],
			code: {
				meddle: (_: never, ctx: CodeContext) => {
					Object.assign(ctx.env.fake ?? {}, { target: "other" });
					return {};
				},
				look: (_: never, ctx: CodeContext) => {
					seen.push({
						clock: ctx.clock,
						scratch: existsSync(ctx.scratch),
						env: ctx.env,
					});
					ctx.log("looked");
					return {};
				},
			},
		},
	);
	const instances = byInstance(record.instances(concert));
	expect(seen).toEqual([
		{
			clock: instances.look?.startedAt,
			scratch: true,
			env: { fake: { target: "main" } },
		},
	]);
	expect(instances.meddle?.status).toBe("failed");
	const logOf = (node: string) =>
		record
			.events(concert)
			.flatMap((e) => (e.node === node && e.type === "log" ? [e.line] : []));
	expect(logOf("look")).toEqual(["looked"]);
	expect(logOf("meddle")[0]).toStartWith("TypeError: ");
});

test("a code node past its timeout settles failed naming the node and the limit; one within it or without one settles ok", async () => {
	const { record, concert } = await play(
		graph(
			[
				{ ...code("slow", "hang"), timeout: 20 },
				{ ...code("quick", "late"), timeout: 1000 },
				code("unbounded", "late"),
			],
			[],
			"slow",
		),
		{
			code: {
				hang: () => new Promise(() => {}),
				late: () => Bun.sleep(40).then(() => ({})),
			},
		},
	);
	const instances = byInstance(record.instances(concert));
	expect(instances.slow).toMatchObject({
		status: "failed",
		reason: "node 'slow' ran past its timeout of 20 ms",
	});
	expect(instances.quick?.status).toBe("ok");
	expect(instances.unbounded?.status).toBe("ok");
});

test("a code node's signal aborts when the concert is cancelled and when the node times out", async () => {
	const aborted: string[] = [];
	const started = barrier(2);
	const watch = (name: string) => (_: never, ctx: CodeContext) => {
		ctx.signal.addEventListener("abort", () => aborted.push(name));
		started.arrive();
		return new Promise(() => {});
	};
	const code_ = { cancelled: watch("cancelled"), slow: watch("slow") };
	const { dir } = await workspace();
	const timed = await play(
		graph([{ ...code("slow", "slow"), timeout: 20 }], [], "slow"),
		{ code: code_ },
	);
	expect(aborted).toEqual(["slow"]);
	expect(timed.record.instances(timed.concert)[0]?.status).toBe("failed");
	const playing = await start({
		ir: graph([code("cancelled", "cancelled")], [], "cancelled"),
		hosts: [],
		loadCode: loader(code_),
		dir,
		concurrency: 1,
	});
	await started.all;
	expect(aborted).toEqual(["slow"]);
	await playing.cancel();
	await playing.done;
	expect(aborted).toEqual(["slow", "cancelled"]);
});

test("a failed code node keeps its scratch and logs where, an ok or rejected one does not, and the concert's scratch goes only when empty", async () => {
	const scratches: Record<string, string> = {};
	const note =
		(name: string, fail: boolean) => async (_: never, ctx: CodeContext) => {
			scratches[name] = ctx.scratch;
			await writeFile(join(ctx.scratch, "evidence.log"), "why");
			if (fail) throw new Error("cannot judge");
			return {};
		};
	const { record, concert, dir } = await play(
		graph([code("bad", "bad"), code("good", "good")], [], "good"),
		{ code: { bad: note("bad", true), good: note("good", false) } },
	);
	const bad = scratches.bad ?? "";
	expect(readFileSync(join(bad, "evidence.log"), "utf8")).toBe("why");
	expect(existsSync(scratches.good ?? "")).toBe(false);
	expect(
		record
			.events(concert)
			.flatMap((e) => (e.node === "bad" && e.type === "log" ? [e.line] : [])),
	).toContain(`scratch kept at ${bad}`);
	expect(existsSync(join(dir, concert, "scratch"))).toBe(true);

	const clean = await play(
		graph([code("no", "no"), code("yes", "yes")], [], "yes"),
		{
			code: {
				no: async (_: never, ctx: CodeContext) => {
					scratches.no = ctx.scratch;
					return reject("nope");
				},
				yes: note("yes", false),
			},
		},
	);
	expect(existsSync(scratches.no ?? "")).toBe(false);
	expect(existsSync(scratches.yes ?? "")).toBe(false);
	expect(existsSync(join(clean.dir, clean.concert, "scratch"))).toBe(false);
});

const MISMATCHED = { in: { n: { type: "integer" } }, literals: { n: "one" } };

test("a line logged after the instance settled is dropped, never thrown", async () => {
	const { record, concert } = await play(
		graph(
			[{ ...code("abandoned", "hang"), timeout: 10 }, code("returned", "done")],
			[],
			"returned",
		),
		{
			code: {
				hang: (_: never, ctx: CodeContext) => {
					setTimeout(() => ctx.log("late"), 30);
					return new Promise(() => {});
				},
				done: (_: never, ctx: CodeContext) => {
					setTimeout(() => ctx.log("late"), 30);
					return {};
				},
			},
		},
	);
	await Bun.sleep(60);
	expect(
		record
			.events(concert)
			.filter((e) => e.type === "log" && !e.line.startsWith("scratch kept")),
	).toEqual([]);
});

const BESIDE =
	"the function returned 'outcome' or 'reason' beside its outputs. Return reject(reason, outputs) to reject";

test.each<[string, Fn, string, Pick<IrNode, "in" | "literals">?]>([
	[
		"returns nothing",
		() => undefined,
		"the function returned undefined, not outputs. Return an object keyed by output port",
	],
	["returns extra", () => ({ text: "a", reason: "r" }), BESIDE],
	[
		"returns rejected",
		() => ({ outcome: "rejected", reason: "no", text: "a" }),
		BESIDE,
	],
	[
		"rejects with a list",
		() => reject("no", ["a"]),
		"the function rejected with a list as outputs. Pass reject(reason, outputs) an object keyed by output port",
	],
	["throws", () => Promise.reject(new Error("broke")), "broke"],
	[
		"takes a mismatched input",
		() => ({ text: "a" }),
		"input 'n' must be integer",
		MISMATCHED,
	],
])(
	"a function that %s settles failed, saying why",
	async (_, fn, why, ports = {}) => {
		const ir = graph(
			[code("a", "fn", { ...ports, out: { text: STRING } })],
			[],
			"a",
		);
		const { result } = await play(ir, { code: { fn } });
		expect(result).toMatchObject({ node: "a", outcome: "failed" });
		expect(result.outcome === "failed" ? result.reason : "").toContain(why);
	},
);

const overItems = (
	fields: Record<string, unknown>,
	out: Ports = { text: STRING },
) =>
	graph(
		[
			{
				id: "g",
				items: ["a", "b", "c"],
				cardinality: { upTo: 3 },
				inner: { item: STRING },
				members: { result: "g/t" },
				...fields,
			} as never,
			task("g/t", { in: { prompt: STRING }, out }),
		],
		[data("g.item", "g/t.prompt")],
		"g",
	);

test.each([
	["stop starts no item after", "stop", ["a", "b"], "rejected"],
	[
		"continue goes on through every item past",
		"continue",
		["a", "b", "c"],
		"ok",
	],
] as const)(
	"a map with %s a rejected member",
	async (_, onError, prompts, outcome) => {
		const seen: unknown[] = [];
		const { result } = await play(
			overItems({ kind: "map", onError, out: { results: settledList } }),
			{
				script: {
					steps: {
						"g/t": (_, inputs) => {
							seen.push(inputs.prompt);
							return inputs.prompt === "b"
								? { outcome: "rejected", reason: "no" }
								: { outcome: "ok", outputs: { text: inputs.prompt } };
						},
					},
				},
			},
		);
		expect(seen).toEqual([...prompts]);
		expect(result.outcome).toBe(outcome);
	},
);

const PAR_FIND = {
	kind: "parFind",
	cond: { node: "g/t", port: "ok" },
	out: { text: STRING },
};

test("a resume keeps which member of a parFind settled last", async () => {
	const { dir } = await workspace();
	const ir = graph(
		[
			{
				...PAR_FIND,
				id: "g",
				items: ["a", "b"],
				cardinality: { upTo: 2 },
				inner: { item: STRING },
				members: { result: "g/t" },
				cond: { node: "g/no", port: "no" },
			} as never,
			task("g/t", { in: { prompt: STRING }, out: { text: STRING } }),
			code("g/no", "no", { in: { text: STRING }, out: { no: BOOL } }),
			task("end", { in: { text: STRING } }),
		],
		[
			data("g.item", "g/t.prompt"),
			data("g/t.text", "g/no.text"),
			data("g.text", "end.text"),
		],
		"end",
	);
	const got: unknown[] = [];
	const steps: FakeScript["steps"] = {
		"g/t": async (_, { prompt }) => {
			if (prompt === "a") await Bun.sleep(20);
			return { outcome: "ok", outputs: { text: String(prompt) } };
		},
		end: (_, { text }) => {
			got.push(text);
			return { outcome: "failed", reason: "flaky" };
		},
	};
	const options = {
		dir,
		script: { steps },
		code: { no: () => ({ no: false }) },
	};
	const { concert } = await play(ir, options);
	await play(concert, options);
	expect(got).toEqual(["a", "a"]);
});

test("a parFind ends on the first member to meet its condition and cancels the others as skipped", async () => {
	const started = barrier(2);
	const { result, record, concert } = await play(overItems(PAR_FIND), {
		script: {
			steps: {
				"g/t": (_, inputs) => {
					if (inputs.prompt === "c")
						return started.all.then(() => ({
							outcome: "ok",
							outputs: { text: "c" },
						}));
					started.arrive();
					return inputs.prompt === "a"
						? pending()
						: { outcome: "rejected", reason: "no" };
				},
			},
		},
	});
	expect(result).toMatchObject({
		node: "g",
		outcome: "ok",
		outputs: { text: "c" },
	});
	const instances = byInstance(record.instances(concert));
	expect(instances["g/t[a]"]).toMatchObject({
		status: "skipped",
		reason: "cancelled: g[c]/t met the condition",
	});
	expect(instances["g/t[b]"]?.status).toBe("rejected");
});

test("a parFind whose condition reads an output a rejected member did not produce goes on to the next", async () => {
	const { result } = await play(
		overItems(
			{
				...PAR_FIND,
				cond: { node: "g/t", port: "done" },
				out: { done: BOOL },
			},
			{ done: BOOL },
		),
		{
			script: {
				steps: {
					"g/t": async (_, inputs) => {
						if (inputs.prompt === "a")
							return { outcome: "rejected", reason: "no" };
						await Bun.sleep(inputs.prompt === "b" ? 1 : 5);
						return { outcome: "ok", outputs: { done: inputs.prompt === "c" } };
					},
				},
			},
		},
	);
	expect(result).toMatchObject({
		node: "g",
		outcome: "ok",
		outputs: { done: true },
	});
});

test.each(["find", "parFind"])(
	"a %s fails at a member that failed",
	async (kind) => {
		const { result } = await play(overItems({ ...PAR_FIND, kind }), {
			script: {
				steps: {
					"g/t": (_, inputs) =>
						inputs.prompt === "a"
							? { outcome: "failed", reason: "broke" }
							: pending(),
				},
			},
		});
		expect(result).toMatchObject({ outcome: "failed", reason: "broke" });
	},
);

test("a parFind none of whose members meets its condition ends on the last to settle", async () => {
	const { result } = await play(overItems(PAR_FIND), {
		script: {
			steps: {
				"g/t": async (_, inputs) => {
					if (inputs.prompt === "b") await Bun.sleep(5);
					return { outcome: "rejected", reason: `${inputs.prompt}` };
				},
			},
		},
	});
	expect(result).toMatchObject({ outcome: "rejected", reason: "b" });
});

test.each([
	[
		"seeds from its first item, performing its first phase on it alone, and steps over the rest",
		["a", "b", "c"],
		{ outcome: "ok", outputs: { text: "ab1c2" } },
		["g/first/check[0]"],
	],
	[
		"over no items is skipped, which the result counts as rejected",
		[],
		{ outcome: "rejected", reason: "fold 'g' has no items" },
		[],
	],
])("a fold %s", async (_, items, ending, checks) => {
	const LIST = { type: "array", items: STRING };
	const ir = graph(
		[
			code("src", "src", { out: { items: LIST } }),
			{
				id: "g",
				kind: "fold",
				cardinality: { upTo: 3 },
				in: { items: LIST },
				inner: { item: STRING, text: STRING, ...LOOP_INNER },
				out: { text: STRING },
				members: { first: "g/first/seed", step: "g/step/add" },
				first: ["g/first/seed", "g/first/check"],
			},
			code("g/first/seed", "first", {
				in: { item: STRING },
				out: { text: STRING },
			}),
			{
				id: "g/first/check",
				kind: "assert",
				message: "the seed failed",
				onFail: "rejected",
				in: { cond: BOOL },
			},
			code("g/step/add", "step", {
				in: { text: STRING, item: STRING, index: { type: "integer" } },
				out: { text: STRING },
			}),
		],
		[
			data("src.items", "g.items"),
			data("g.item", "g/first/seed.item"),
			data("g/first/seed.ok", "g/first/check.cond"),
			data("g.text", "g/step/add.text"),
			data("g.item", "g/step/add.item"),
			data("g.index", "g/step/add.index"),
		],
		"g",
	);
	const { result, record, concert } = await play(ir, {
		code: {
			src: () => ({ items }),
			first: ({ item }: { item: string }) => ({ text: item }),
			step: (p: { text: string; item: string; index: number }) => ({
				text: `${p.text}${p.item}${p.index}`,
			}),
		},
	});
	expect(result).toMatchObject({ node: "g", ...ending });
	const performed = Object.keys(byInstance(record.instances(concert)));
	expect(performed.filter((k) => k.includes("check"))).toEqual(checks);
});

const APPROVAL_POLL_MS = 5;
const OK: Ruling = { outcome: "ok" };

const approvalGraph = () =>
	graph(
		[
			code("draft", "draft", { out: { text: STRING } }),
			{
				id: "hold",
				kind: "approval",
				prompt: "Publish?",
				in: { text: STRING, version: STRING },
				literals: { version: "9.9.9" },
			},
			code("publish", "publish"),
		],
		[
			data("draft.text", "hold.text"),
			{ kind: "control", from: { node: "hold" }, to: { node: "publish" } },
		],
		"publish",
	);

async function heldConcert(
	options: { dir?: string; ir?: Ir; approvalPollMs?: number } = {},
) {
	const dir = await storage(options);
	const concert = await start({
		ir: options.ir ?? approvalGraph(),
		hosts: [],
		loadCode: loader({
			draft: () => ({ text: "v1" }),
			publish: () => ({}),
			other: () => ({}),
		}),
		dir,
		concurrency: 1,
		approvalPollMs: options.approvalPollMs ?? APPROVAL_POLL_MS,
	});
	const record = readerIn(dir);
	const opened = () => record.openApprovals(concert.id)[0];
	await until(() => opened() !== undefined);
	const request = opened();
	if (!request) throw new Error(`concert ${concert.id} closed its approval`);
	return { dir, concert, record, request };
}

const carries = (...words: string[]) =>
	new RegExp(words.map((word) => `(?=[\\s\\S]*${word})`).join(""));

function thrownBy(write: () => void): unknown {
	try {
		write();
	} catch (error) {
		return error;
	}
}

test("an approval holds running with an awaiting event until ruled ok, then its dependent starts", async () => {
	const asked: ApprovalRequest[] = [];
	const { result, record, concert } = await play(approvalGraph(), {
		code: { draft: () => ({ text: "v1" }), publish: () => ({}) },
		rule: (request) => {
			asked.push(request);
			return OK;
		},
	});
	expect(result).toMatchObject({ node: "publish", outcome: "ok" });
	expect(asked).toEqual([
		expect.objectContaining({
			concert,
			node: "hold",
			expansion: "",
			prompt: "Publish?",
			inputs: { text: "v1", version: "9.9.9" },
		}),
	]);
	const hold = record.events(concert).filter((e) => e.node === "hold");
	expect(hold.map((e) => e.type)).toEqual([
		"running",
		"awaiting",
		"ruled",
		"settled",
	]);
	expect(record.openApprovals()).toEqual([]);
});

test("a rejected ruling settles the concert rejected with its reason as the root cause", async () => {
	const { result } = await play(approvalGraph(), {
		code: { draft: () => ({ text: "v1" }), publish: () => ({}) },
		rule: () => ({ outcome: "rejected", reason: "not this draft" }),
	});
	expect(result).toEqual({
		node: "hold",
		expansion: "",
		outcome: "rejected",
		reason: "not this draft",
	});
});

const publishDesign = ({ design }: { design: string }) => ({ design });

function designApproval(answer: readonly string[] | ReturnType<typeof Text>) {
	return buildIr(
		composition("design", { examples: [{}] }, () => {
			const options = { label: "pick", answer };
			const pick = approval("Which design?", options);
			return codeNode(publishDesign, {
				when: pick.ok,
				in: { design: pick.out.answer ?? "no answer" },
				out: { design: Text() },
			});
		}),
		{},
		{ publishDesign },
	);
}

const bold = { outcome: "ok", answer: "bold" } as const;

const failedPublish = () => {
	throw new Error("publish broke");
};

test("a stubbed approval sends its answer downstream and reuses it on resume", async () => {
	const ir = designApproval(["plain", "bold"]);
	const published = await play(ir, {
		code: { publishDesign },
		rule: () => bold,
	});
	expect(published.result).toMatchObject({
		outcome: "ok",
		outputs: { design: "bold" },
	});
	const { dir, concert } = await play(ir, {
		code: { publishDesign: failedPublish },
		rule: () => bold,
	});
	const resumed = await play(concert, { dir, code: { publishDesign } });
	expect(resumed.result).toMatchObject({
		outcome: "ok",
		outputs: { design: "bold" },
	});
});

test("a stubbed concert cancels and fails with the refusal of an invalid answer", async () => {
	const { dir, open } = await workspace();
	const answer = { outcome: "ok", answer: "unknown" } as const;
	const playing = play(designApproval(["plain", "bold"]), {
		dir,
		code: { publishDesign },
		rule: () => answer,
	});
	await expect(playing).rejects.toThrow();
	const record = open();
	const [id = ""] = record.ids();
	expect(recorded(record, id)).toMatchObject({ status: "failed" });
	expect(byInstance(record.instances(id)).pick).toMatchObject({
		status: "failed",
		reason: CANCELLED_CONCERT,
	});
});

const listDesigns = () => ({ options: ["plain", "bold"] });

const upstreamDesignApproval = () =>
	buildIr(
		composition("design", { examples: [{}] }, () => {
			const { out } = codeNode(listDesigns, { out: { options: List(Text()) } });
			const options = { label: "pick", answer: out.options };
			return approval("Which design?", options);
		}),
		{},
		{ listDesigns },
	);

test.each<[string, Ir, string, object, object, Ruling]>([
	["inputs", approvalGraph(), "draft", { text: "v1" }, { text: "v2" }, OK],
	[
		"upstream options",
		upstreamDesignApproval(),
		"listDesigns",
		{ options: ["plain", "bold"] },
		{ options: ["bold", "wide"] },
		bold,
	],
])(
	"a ruling on old %s is refused once a resume asks on new ones",
	async (_, ir, maker, old, now, ruling) => {
		const asked: ApprovalRequest[] = [];
		const publish = () => ({});
		const { dir, concert, record } = await play(ir, {
			code: { [maker]: () => old, publish },
			rule: (request) => {
				asked.push(request);
				// A concert that ended ok has nothing to resume.
				return { outcome: "rejected", reason: "not yet" };
			},
		});
		const resumed = await start({
			ir,
			dir,
			resume: concert,
			from: { node: maker, keys: [] },
			hosts: [],
			loadCode: loader({ [maker]: () => now, publish }),
			concurrency: 1,
			approvalPollMs: APPROVAL_POLL_MS,
		});
		try {
			await until(() => record.openApprovals(concert).length > 0);
			const [first] = asked;
			expect(
				thrownBy(() => first && record.rule(first, ruling)),
			).toBeInstanceOf(Unrulable);
		} finally {
			await resumed.cancel();
		}
	},
);

test("empty, repeated and untypable upstream options fail the approval without asking", async () => {
	for (const options of [
		[],
		["plain", "plain"],
		[""],
		["plain "],
		["plain\r"],
	]) {
		const { result, record, concert } = await play(upstreamDesignApproval(), {
			code: { listDesigns: () => ({ options }) },
		});
		expect(result).toMatchObject({
			node: "pick",
			outcome: "failed",
			reason: expect.stringMatching(/\S/),
		});
		expect(record.events(concert)).not.toContainEqual(
			expect.objectContaining({ node: "pick", type: "awaiting" }),
		);
	}
});

test("resume asks again when the approval's options or answer type change", async () => {
	for (const answer of [["plain", "bold", "wide"], Text()]) {
		const { dir, concert, record } = await play(
			designApproval(["plain", "bold"]),
			{
				code: { publishDesign: failedPublish },
				rule: () => bold,
			},
		);
		const resumed = await start({
			dir,
			resume: concert,
			ir: designApproval(answer),
			hosts: [],
			loadCode: loader({ publishDesign }),
			concurrency: 1,
			approvalPollMs: APPROVAL_POLL_MS,
		});
		try {
			const hold = await record.wait(concert, 1000, { atHold: true });
			expect(hold).toEqual([expect.objectContaining({ node: "pick" })]);
			if (Array.isArray(hold) && hold[0]) record.rule(hold[0], bold);
			await resumed.done;
		} finally {
			await resumed.cancel();
		}
	}
});

test("a legacy approval shows its prompt literally and asks again when IR 1.7 fills it", async () => {
	const ir = approvalGraph();
	const prompt = "Publish {text}?";
	const legacy = {
		...ir,
		irVersion: "1.6",
		nodes: [
			{ id: "prepare", kind: "approval" as const, prompt: "Prepare?" },
			...ir.nodes.map((node) =>
				node.kind === "approval" ? { ...node, prompt } : node,
			),
		],
		edges: [
			...ir.edges,
			{
				kind: "control" as const,
				from: { node: "prepare" },
				to: { node: "hold" },
			},
		],
	};
	const draft = () => ({ text: "v1" });
	const asked: ApprovalRequest[] = [];
	const { dir, concert, record } = await play(legacy, {
		code: { draft, publish: failedPublish },
		rule: (request) => {
			asked.push(request);
			return OK;
		},
	});
	expect(asked.map((r) => r.prompt)).toEqual(["Prepare?", "Publish {text}?"]);
	const resuming = start({
		dir,
		resume: concert,
		ir: { ...legacy, irVersion: "1.7" },
		hosts: [],
		loadCode: loader({ draft, publish: () => ({}) }),
		concurrency: 1,
		approvalPollMs: APPROVAL_POLL_MS,
	});
	const resumed = await resuming;
	try {
		const hold = await record.wait(concert, 1000, { atHold: true });
		expect(hold).toEqual([expect.objectContaining({ prompt: "Publish v1?" })]);
		const [, literally] = asked;
		expect(
			thrownBy(() => literally && record.rule(literally, OK)),
		).toBeInstanceOf(Unrulable);
		if (Array.isArray(hold) && hold[0]) record.rule(hold[0], OK);
		await resumed.done;
	} finally {
		await resumed.cancel();
	}
});

test("a stubbed concert rejects an approval no rule answers, naming the missing rule", async () => {
	const { result } = await play(approvalGraph(), {
		code: { draft: () => ({ text: "v1" }), publish: () => ({}) },
	});
	expect(result).toMatchObject({
		node: "hold",
		outcome: "rejected",
		reason: "stubConcert was given no rule for approval 'hold'",
	});
});

test.each([
	["an error", new Error("rule broke")],
	["an Unrulable", new Unrulable({ id: "c", status: "running" }, "rule broke")],
])(
	"a stubbed concert whose rule throws %s is cancelled, and rejects with it",
	async (_, broke) => {
		const { dir } = await workspace();
		const playing = stubConcert(approvalGraph(), {
			dir,
			code: { draft: () => ({ text: "v1" }), publish: () => ({}) },
			rule: () => {
				throw broke;
			},
		});
		await expect(playing).rejects.toBe(broke);
		const record = readerIn(dir);
		const [id = ""] = record.ids();
		expect(recorded(record, id)).toMatchObject({ status: "failed" });
		expect(byInstance(record.instances(id)).hold).toMatchObject({
			status: "failed",
			reason: CANCELLED_CONCERT,
		});
	},
);

test("a held approval takes no slot under the concurrency cap, so a sibling still executes", async () => {
	const ir = graph(
		[{ id: "hold", kind: "approval", prompt: "Go?" }, code("other", "other")],
		[],
		"hold",
	);
	const { concert, record } = await heldConcert({ ir });
	await until(
		() => byInstance(record.instances(concert.id)).other?.status === "ok",
	);
	expect(record.openApprovals(concert.id)).toHaveLength(1);
	await concert.cancel();
	await concert.done;
});

test("open approvals are listed across concerts oldest first, or for one concert", async () => {
	const first = await heldConcert();
	const second = await heldConcert({ dir: first.dir });
	expect(first.record.openApprovals()).toEqual([first.request, second.request]);
	expect(first.record.openApprovals(second.concert.id)).toEqual([
		second.request,
	]);
	for (const { concert } of [first, second]) {
		await concert.cancel();
		await concert.done;
	}
});

test("a held approval reads its ruling only at its poll interval, and a cancel wakes it at once", async () => {
	const { concert, record, request } = await heldConcert({
		approvalPollMs: 60_000,
	});
	record.rule(request, OK);
	await Bun.sleep(APPROVAL_POLL_MS * 10);
	expect(byInstance(record.instances(concert.id)).hold?.status).toBe("running");
	const cancelled = Date.now();
	await concert.cancel();
	await concert.done;
	expect(Date.now() - cancelled).toBeLessThan(1000);
});

test("a resume keeps an ok approval, and asks again when it was edited or performs again on other inputs", async () => {
	const asked: string[] = [];
	const rule = (request: ApprovalRequest) => {
		asked.push(String(request.inputs.text));
		return OK;
	};
	const fails = () => {
		throw new Error("publish broke");
	};
	const { dir, concert } = await play(approvalGraph(), {
		code: { draft: () => ({ text: "v1" }), publish: fails },
		rule,
	});
	const again = await play(concert, {
		dir,
		code: { draft: () => ({ text: "v1" }), publish: fails },
		rule,
	});
	expect(again.result).toMatchObject({ node: "publish", outcome: "failed" });
	expect(asked).toEqual(["v1"]);
	const record = readerIn(dir);
	const askedAgain = async (
		more: Pick<PerformOptions, "ir" | "from">,
		publish: () => object,
	) => {
		const changed = await start({
			...more,
			resume: concert,
			dir,
			hosts: [fakeHost()],
			loadCode: loader({ draft: () => ({ text: "v2" }), publish }),
			concurrency: 1,
		});
		await until(() => record.openApprovals().length > 0);
		const [request] = record.openApprovals();
		if (request) record.rule(request, OK);
		const { node, outcome } = await changed.done;
		return [request?.prompt, request?.inputs.text, node, outcome];
	};
	const ir = approvalGraph();
	const hold = ir.nodes.find((n) => n.id === "hold");
	if (hold?.kind === "approval") hold.prompt = "Publish it now?";
	expect(await askedAgain({ ir }, fails)).toEqual([
		"Publish it now?",
		"v1",
		"publish",
		"failed",
	]);
	const from = { node: "draft", keys: [] };
	expect(await askedAgain({ ir, from }, () => ({}))).toEqual([
		"Publish it now?",
		"v2",
		"publish",
		"ok",
	]);
	const holds = record
		.events(concert)
		.filter((e) => e.node === "hold")
		.map((e) => e.type);
	expect(holds).toEqual([
		"running",
		"awaiting",
		"ruled",
		"settled",
		"reused",
		"running",
		"awaiting",
		"ruled",
		"settled",
		"running",
		"awaiting",
		"ruled",
		"settled",
	]);
});

test("a resume asks again after the ruling that rejected the concert", async () => {
	const { concert, record, request, dir } = await heldConcert();
	record.rule(request, { outcome: "rejected", reason: "use another draft" });
	expect((await concert.done).outcome).toBe("rejected");

	const resumed = await start({
		dir,
		resume: concert.id,
		ir: approvalGraph(),
		hosts: [],
		loadCode: loader({ draft: () => ({ text: "v1" }), publish: () => ({}) }),
		concurrency: 1,
		approvalPollMs: APPROVAL_POLL_MS,
	});
	try {
		expect(await record.wait(concert.id, 1000, { atHold: true })).toMatchObject(
			[{ node: "hold", prompt: "Publish?" }],
		);
		expect(
			record.events(concert.id).filter((event) => event.type === "awaiting"),
		).toHaveLength(2);
	} finally {
		await resumed.cancel();
		await resumed.done;
	}
});

test("a held concert times out a plain wait and returns its requests to a wait at a hold, and a kill leaves its request open", async () => {
	const { concert, record, request } = await heldConcert();
	expect(record.openApprovals()).toContainEqual(request);
	expect(await record.wait(concert.id, APPROVAL_POLL_MS * 4)).toBeUndefined();
	// Without a timeout this returns only because the concert holds.
	expect(await record.wait(concert.id, undefined, { atHold: true })).toEqual([
		request,
	]);
	await concert.cancel();
	expect(await concert.done).toEqual({
		outcome: "failed",
		reason: CANCELLED_CONCERT,
	});
	expect(byInstance(record.instances(concert.id)).hold).toMatchObject({
		status: "failed",
		reason: CANCELLED_CONCERT,
	});
	expect(record.openApprovals()).toContainEqual(request);
	expect(() => record.rule(request, OK)).not.toThrow();
	expect(record.openApprovals()).toEqual([]);
});

test("a grouped hold pauses the timeout but a running sibling spends the budget", async () => {
	const ir = buildIr(
		composition("publish", { examples: [{}] }, () =>
			iter.map(["page"], () => approval("Publish?", { label: "hold" }), {
				label: "pages",
				onError: "stop",
			}),
		),
		{},
		{},
	);
	const { dir, open } = await workspace();
	const record = open();
	const timeout = 300;
	const begin = (graph: Ir) =>
		start({
			ir: graph,
			dir,
			hosts: [],
			loadCode: loader({ stuck: () => new Promise(() => {}) }),
			concurrency: 2,
			limits: { timeout },
			approvalPollMs: APPROVAL_POLL_MS,
		});
	const held = await begin(ir);
	try {
		const request = await record.wait(held.id, 1000, { atHold: true });
		expect(request).toMatchObject([{ prompt: "Publish?" }]);
		expect(await record.wait(held.id, timeout * 2)).toBeUndefined();
		expect(record.openApprovals(held.id)).toMatchObject([
			{ prompt: "Publish?" },
		]);
	} finally {
		await held.cancel();
		await held.done;
	}
	const mixed = await begin({
		...ir,
		nodes: [...ir.nodes, code("stuck", "stuck")],
	});
	try {
		expect(await record.wait(mixed.id, 1000, { atHold: true })).toMatchObject([
			{ prompt: "Publish?" },
		]);
		expect(await record.wait(mixed.id, timeout * 3)).toMatchObject({
			status: "failed",
			reason: expect.stringContaining("limits.timeout"),
		});
	} finally {
		await mixed.cancel();
		await mixed.done;
	}
});

test("the timeout stands still at each of two holds in turn, and counts the time of every step around them", async () => {
	const { dir, open } = await workspace();
	const record = open();
	const once = approvalGraph();
	const concert = await start({
		ir: {
			...once,
			nodes: [
				...once.nodes,
				{ id: "again", kind: "approval", prompt: "Sure?" },
				code("stamp", "stamp"),
			],
			edges: [
				data("draft.text", "hold.text"),
				{ kind: "control", from: { node: "hold" }, to: { node: "again" } },
				{ kind: "control", from: { node: "again" }, to: { node: "stamp" } },
				{ kind: "control", from: { node: "stamp" }, to: { node: "publish" } },
			],
		},
		dir,
		hosts: [],
		loadCode: loader({
			draft: async () => {
				await Bun.sleep(300);
				return { text: "v1" };
			},
			stamp: async () => {
				await Bun.sleep(100);
				return {};
			},
			publish: async () => {
				await Bun.sleep(450);
				return {};
			},
		}),
		concurrency: 1,
		limits: { timeout: 700 },
		approvalPollMs: APPROVAL_POLL_MS,
	});
	for (const prompt of ["Publish?", "Sure?"]) {
		await until(() => record.openApprovals(concert.id)[0]?.prompt === prompt);
		const [request] = record.openApprovals(concert.id);
		if (!request) throw new Error("the concert never held");
		expect(await record.wait(concert.id, 900)).toBeUndefined();
		record.rule(request, OK);
	}
	expect(await concert.done).toMatchObject({
		outcome: "failed",
		reason: expect.stringContaining("limits.timeout"),
	});
	expect(byInstance(record.instances(concert.id)).stamp?.status).toBe("ok");
});

test("the first ruling wins: a second one, one under another key and a rejection without a reason are refused", async () => {
	const { concert, record, request } = await heldConcert();
	const rejected: Ruling = { outcome: "rejected", reason: "too late" };
	expect(() =>
		record.rule(request, { outcome: "rejected", reason: " " }),
	).toThrow();
	expect(() => record.rule({ ...request, key: "other" }, OK)).toThrow(
		Unrulable,
	);
	record.rule(request, OK);
	expect(record.openApprovals(concert.id)).toEqual([]);
	expect(() => record.rule(request, rejected)).toThrow(
		carries("'hold'", concert.id, "ok"),
	);
	expect(await concert.done).toMatchObject({
		node: "publish",
		outcome: "ok",
	});
	const refused = thrownBy(() => record.rule(request, rejected));
	expect(refused).toBeInstanceOf(Unrulable);
	expect(refused).toMatchObject({
		concert: { id: concert.id, status: "ok" },
	});
});

test("SDK-emitted IR and the SDK's stdlib settle through compose and perform", async () => {
	const modules: Readonly<Record<string, Readonly<Record<string, unknown>>>> = {
		"maestro:stdlib": stdlib,
		"workers.ts": workers,
	};
	const loadCode: LoadCode = async (ref) =>
		modules[ref.module]?.[ref.export] as CodeEntry;
	const ir = checked(JSON.parse(JSON.stringify(planPanelIr())));
	const script: FakeScript = {
		steps: {
			scout: [{ outcome: "ok", outputs: { text: "scouted" } }],
			"parMap/plan": (_, inputs) =>
				inputs.prompt === "risk"
					? { outcome: "rejected", reason: "too risky" }
					: { outcome: "ok", outputs: { text: `${inputs.prompt} plan` } },
			synthesis: [{ outcome: "rejected", reason: "unclear" }],
		},
	};
	const composed = await compose({
		ir,
		config: { values: { dataRoot: "/data" }, sources: [], layers: [] },
		roots: { user: "/nonexistent", packs: {} },
		core: { dataRoot: { type: "string" } },
		packs: {},
		hosts: [fakeHost(script)],
		loadCode,
		caps: {},
	});
	expect(
		composed.ok ? composed.plan.diagnostics : composed.diagnostics,
	).toEqual([]);
	const { result, record, concert } = await play(ir, {
		script,
		loadCode,
	});
	expect(result).toEqual({
		node: "answer",
		expansion: "",
		outcome: "ok",
		outputs: { value: "cost plan" },
	});
	expect(byInstance(record.instances(concert)).firstOk_text).toMatchObject({
		status: "ok",
		outputs: { value: "cost plan" },
	});
});

test("an assert node that rejects is the concert's cause, through a node that waits on it", async () => {
	const ir = buildIr(
		composition("asserted", { examples: [{}] }, () => {
			const t = hostNode(FAKE_TASK, { label: "t", out: { done: Bool() } });
			const holds = assert(t.out.done, "t is done", { onFail: "rejected" });
			return hostNode(FAKE_TASK, { label: "after", when: holds.ok });
		}),
	);
	const { result } = await play(ir, {
		script: { steps: { t: [{ outcome: "ok", outputs: { done: false } }] } },
	});
	expect(result).toMatchObject({ node: "assert", outcome: "rejected" });
});

test.each([
	["rejected", { outcome: "ok", outputs: { value: "none" } }],
	["failed", { outcome: "failed", reason: "or: its input failed: crashed" }],
] as const)(
	"or over a %s input settles as its own result",
	async (outcome, ending) => {
		const ir = buildIr(
			composition("fallback", { examples: [{}] }, () =>
				hostNode(FAKE_TASK, { label: "t", out: { text: Text() } }).out.text.or(
					"none",
				),
			),
		);
		const { result } = await play(ir, {
			script: { steps: { t: [{ outcome, reason: "crashed" }] } },
			code: { or: stdlib.or },
		});
		expect(result).toMatchObject({ node: "t_or", ...ending });
	},
);

describe("readJson over a planner's file", () => {
	const planned = buildIr(
		composition("planned", { examples: [{}] }, () => {
			const planner = hostNode(FAKE_TASK, {
				label: "planner",
				out: { plan: JsonFile(List(Text())) },
			});
			return iter.parMap(
				readJson(planner.out.plan),
				(step) =>
					hostNode(FAKE_TASK, {
						label: "do",
						in: { step },
						out: { done: Text() },
					}),
				{ max: 4, onError: "continue" },
			);
		}),
	);

	const perform = (content: string) =>
		play(planned, {
			script: {
				steps: {
					planner: async (_, __, context) => {
						const plan = join(context.scratch, "plan.json");
						await writeFile(plan, content);
						return { outcome: "ok", outputs: { plan } };
					},
					"parMap/do": (_, inputs) => ({
						outcome: "ok",
						outputs: { done: `${inputs.step} done` },
					}),
				},
			},
			code: { readJson: stdlib.readJson },
		});

	test("feeds a parMap its items, with no code node of the author's", async () => {
		const exports = planned.nodes.flatMap((n) =>
			n.kind === "code" ? [n.worker.module, n.worker.export] : [],
		);
		expect(exports).toEqual(["maestro:stdlib", "readJson"]);
		const { result } = await perform('["a","b"]');
		expect(result).toMatchObject({
			node: "parMap",
			outcome: "ok",
			outputs: {
				results: [
					{ outcome: "ok", value: { done: "a done" } },
					{ outcome: "ok", value: { done: "b done" } },
				],
			},
		});
	});

	test("rejects a file that misses the schema, naming it as the cause", async () => {
		const { result } = await perform('["a",2]');
		expect(result).toMatchObject({
			node: "planner_plan_json",
			outcome: "rejected",
			reason: expect.stringContaining("'1' must be string"),
		});
	});
});

test("a concert that cannot start settles failed with the reason", async () => {
	const host: Host = {
		...fakeHost(),
		environment: () => {
			throw new Error("no target checked out");
		},
	};
	const { result, record, concert } = await play(graph([task("t")], [], "t"), {
		hosts: [host],
	});
	expect(result).toEqual({
		outcome: "failed",
		reason: "no target checked out",
	});
	expect(await record.wait(concert, 0)).toMatchObject({ status: "failed" });
});

test("a throw while performing halts the running instances and records them settled before the concert", async () => {
	const started = Promise.withResolvers<void>();
	const { dir, open } = await workspace();
	const record = open();
	const db = new Database(join(dir, "record.db"));
	db.exec(`CREATE TRIGGER disk_full BEFORE UPDATE ON instances
		WHEN NEW.node = 'a' AND NEW.status = 'ok' BEGIN SELECT RAISE(ABORT, 'disk full'); END`);
	db.close();
	const { result, concert } = await play(
		graph([code("a", "quick"), task("b")], [], "b"),
		{
			script: {
				steps: {
					b: () => {
						started.resolve();
						return pending();
					},
				},
			},
			code: { quick: () => started.promise.then(() => ({})) },
			dir,
		},
	);
	expect(result).toEqual({ outcome: "failed", reason: "disk full" });
	const b = byInstance(record.instances(concert)).b;
	expect(b).toMatchObject({ status: "failed", reason: "disk full" });
	expect(b?.settledAt).toBeLessThanOrEqual(
		recorded(record, concert).settledAt ?? 0,
	);
});

test("inputs, code outputs and host returns are checked, and a runtime is looked up by name only", async () => {
	const inherited = { ...code("inherited", "count"), worker: worker("count") };
	inherited.worker.runtime = "constructor";
	const { record, concert } = await play(
		graph(
			[
				task("wrong-in", {
					in: { n: { type: "integer" } },
					literals: { n: "one" },
				}),
				code("wrong-out", "count", { out: { n: { type: "integer" } } }),
				code("rejects", "refuse", { out: { n: { type: "integer" } } }),
				code("rejects-off", "refuseOff", { out: { n: { type: "integer" } } }),
				task("host-off", { out: { n: { type: "integer" } } }),
				task("odd"),
				inherited,
			],
			[],
			"wrong-out",
		),
		{
			script: {
				steps: {
					odd: () => ({ outcome: "maybe" }) as unknown as HostNodeResult,
					"host-off": [{ outcome: "ok", outputs: { n: "one" } }],
				},
			},
			code: {
				count: () => ({ n: "one" }),
				refuse: () => reject("no count"),
				refuseOff: () => reject("no count", { n: "one" }),
			},
		},
	);
	const instances = byInstance(record.instances(concert));
	expect(instances["wrong-in"]).toMatchObject({
		status: "failed",
		reason: "input 'n' must be integer",
	});
	expect(instances["wrong-in"]?.startedAt).toBeUndefined();
	expect(
		record
			.events(concert)
			.some((e) => e.node === "wrong-in" && e.type === "running"),
	).toBe(false);
	expect(instances["wrong-out"]).toMatchObject({
		status: "failed",
		reason: "output 'n' must be integer",
	});
	expect(instances.rejects).toMatchObject({
		status: "rejected",
		reason: "no count",
	});
	for (const off of ["rejects-off", "host-off"])
		expect(instances[off]).toMatchObject({
			status: "failed",
			reason: "output 'n' must be integer",
		});
	expect(instances.odd).toMatchObject({
		status: "failed",
		reason: `node kind '${FAKE_TASK}' returned the outcome "maybe", not one of: ok, rejected, failed. Report this to its author`,
	});
	expect(instances.inherited).toMatchObject({
		status: "failed",
		reason: "no worker serves runtime 'constructor'. Use one of: ts",
	});
});

test("perform checks ports without defaults, so a default under anyOf compiles", async () => {
	const v = {
		type: "object",
		anyOf: [
			{ properties: { a: { type: "integer", default: 1 } } },
			{ required: ["b"] },
		],
	};
	const { result } = await play(
		graph(
			[code("a", "seen", { in: { v }, literals: { v: { b: 2 } }, out: { v } })],
			[],
			"a",
		),
		{ code: { seen: (inputs: { v: unknown }) => ({ v: inputs.v }) } },
	);
	expect(result).toMatchObject({ outcome: "ok", outputs: { v: { b: 2 } } });
});

test("a written file is moved into the artifact area, hashed, and its scratch directory deleted", async () => {
	const file = { [MAESTRO_TYPE]: CORE_TYPES.file };
	const scratches: string[] = [];
	const kept: string[] = [];
	const { result, record, concert, dir } = await play(
		graph(
			[
				code("write", "write", { out: { file } }),
				code("read", "read", { in: { file }, out: { text: STRING } }),
				code("stray", "stray", { out: { file } }),
			],
			[data("write.file", "read.file")],
			"read",
		),
		{
			code: {
				write: async (_: never, ctx: CodeContext) => {
					scratches.push(ctx.scratch);
					const path = join(ctx.scratch, "note.txt");
					await writeFile(path, "hello");
					return { file: path };
				},
				read: (ports: { file: ArtifactRef }, ctx: CodeContext) => {
					kept.push(...scratches.filter(existsSync));
					return { text: readFileSync(ctx.path(ports.file), "utf8") };
				},
				stray: async (_: never, ctx: CodeContext) => {
					const path = join(ctx.scratch, "..", "stray.txt");
					await writeFile(path, "out of bounds");
					return { file: path };
				},
			},
		},
	);
	expect(result).toMatchObject({ outcome: "ok", outputs: { text: "hello" } });
	const instances = byInstance(record.instances(concert));
	const ref = instances.write?.outputs?.file as ArtifactRef;
	expect(ref).toEqual({
		path: expect.stringMatching(/^a\w+\/note\.txt$/),
		contentHash: `sha256:${new Bun.CryptoHasher("sha256").update("hello").digest("hex")}`,
		producer: { node: "write", expansion: "" },
	});
	expect(instances.write?.artifacts).toEqual([ref]);
	expect(instances.write?.inputs).toEqual({});
	expect(instances.read?.inputs).toEqual({ file: ref });
	expect(readFileSync(join(dir, concert, "artifacts", ref.path), "utf8")).toBe(
		"hello",
	);
	expect(scratches).toHaveLength(1);
	expect(kept).toEqual([]);
	expect(
		readdirSync(join(dir, concert, "scratch")).filter((n) => n.startsWith("i")),
	).toHaveLength(1);
	expect(instances.stray?.status).toBe("failed");
	expect(instances.stray?.reason).toContain(
		"outside the instance's scratch directory",
	);
});

test("events carry node id and expansion path, progress included, and read from a cursor", async () => {
	const { record, concert } = await play(
		graph(
			[
				{
					id: "m",
					kind: "parMap",
					items: ["x", "y"],
					cardinality: { exact: 2 },
					onError: "continue",
					inner: { item: STRING },
					out: { results: settledList },
					members: { result: "m/t" },
				},
				task("m/t", { in: { prompt: STRING } }),
			],
			[data("m.item", "m/t.prompt")],
			"m",
		),
		{
			script: {
				steps: {
					"m/t": (_, inputs, context) => {
						context.emit({ said: inputs.prompt });
						return {
							outcome: "ok",
							outputs: {},
							metrics: { tokens: 3, calls: 1 },
							enrichment: { by: "fake" },
						};
					},
				},
			},
		},
	);
	const events = record.events(concert);
	const of = (expansion: string) =>
		events
			.filter((e) => e.node === "m/t" && e.expansion === expansion)
			.map((e) => e.type);
	expect(of("[x]")).toEqual(["running", "progress", "settled"]);
	expect(of("[y]")).toEqual(["running", "progress", "settled"]);
	expect(
		events.find((e) => e.type === "progress" && e.expansion === "[y]"),
	).toMatchObject({
		event: { said: "y" },
	});
	expect(
		events.find((e) => e.type === "settled" && e.node === "m/t"),
	).toMatchObject({
		outcome: "ok",
		enrichment: { by: "fake" },
	});
	const cursor = events[2]?.seq ?? 0;
	expect(record.events(concert, cursor)).toEqual(events.slice(3));
	expect(record.metrics(concert)).toEqual({ calls: 2, tokens: 6 });
	expect(byInstance(record.instances(concert))["m/t[x]"]?.metrics).toEqual({
		calls: 1,
		tokens: 3,
	});
});

test("no more instances execute at once than the concurrency cap", async () => {
	let now = 0;
	let most = 0;
	const step = async (): Promise<HostNodeResult> => {
		most = Math.max(most, ++now);
		await Bun.sleep(5);
		now--;
		return { outcome: "ok", outputs: {} };
	};
	await play(graph([task("a"), task("b"), task("c")], [], "a"), {
		script: { steps: { a: step, b: step, c: step } },
		concurrency: 2,
	});
	expect(most).toBe(2);
});

test("two concerts share one record store at once, and the record answers the CLI queries", async () => {
	const { dir, open } = await workspace();
	const gate = Promise.withResolvers<void>();
	const slow = graph([task("t")], [], "t", "slow");
	const quick = graph([task("t")], [], "t", "quick");
	const first = await start({
		ir: slow,
		hosts: [
			fakeHost({
				steps: {
					t: () =>
						gate.promise.then(() => ({ outcome: "ok", outputs: { v: 1 } })),
				},
			}),
		],
		loadCode: loader({}),
		dir,
		concurrency: 1,
	});
	const reader = open();
	const second = await play(quick, {
		script: { steps: { t: [{ outcome: "rejected", reason: "nope" }] } },
		dir,
	});
	expect(await reader.wait(first.id, 1)).toBeUndefined();
	expect(reader.result(first.id)).toBeUndefined();
	expect(reader.concerts({ status: "running" }).map((c) => c.id)).toEqual([
		first.id,
	]);
	gate.resolve();
	expect(await reader.wait(first.id)).toMatchObject({
		status: "ok",
		composition: "slow",
		ir: slow,
	});
	expect(reader.result(first.id)).toEqual({
		node: "t",
		expansion: "",
		outcome: "ok",
		outputs: { v: 1 },
	});
	expect(reader.result(second.concert)).toEqual({
		node: "t",
		expansion: "",
		outcome: "rejected",
		reason: "nope",
	});
	expect(reader.concerts().map((c) => c.id)).toEqual([
		second.concert,
		first.id,
	]);
	expect(reader.concerts({ composition: "quick" }).map((c) => c.id)).toEqual([
		second.concert,
	]);
	expect(reader.instances(first.id)).toMatchObject([
		{ node: "t", status: "ok", outputs: { v: 1 } },
	]);
	await first.done;
	const unknown = "no concert 'nope' in the record. Check the concert id";
	await expect(reader.wait("nope")).rejects.toThrow(unknown);
	expect(() => reader.instances("nope")).toThrow(unknown);
});

async function firstLine(stream: ReadableStream<Uint8Array>) {
	const { value } = await stream.getReader().read();
	return new TextDecoder().decode(value).trim();
}

test("a killed concert resumes without repeating an ok host node, and the record keeps the events of both attempts", async () => {
	const { dir, open } = await workspace();
	const ir = graph(
		[
			task("a", { out: { text: STRING } }),
			task("b", { in: { text: STRING }, out: { text: STRING } }),
			task("c", { in: { text: STRING } }),
		],
		[data("a.text", "b.text"), data("b.text", "c.text")],
		"c",
	);
	const irFile = join(dir, "ir.json");
	const script = join(dir, "killed.ts");
	await writeFile(irFile, JSON.stringify(ir));
	await writeFile(
		script,
		`import { perform } from ${JSON.stringify(join(import.meta.dir, "../../core/src/perform/index.ts"))};
		import { fakeHost } from ${JSON.stringify(join(import.meta.dir, "index.ts"))};
		await perform({
			ir: await Bun.file(${JSON.stringify(irFile)}).json(),
			config: { values: { dataRoot: ${JSON.stringify(dir)} }, sources: [], layers: [] },
			hosts: [fakeHost({ steps: {
				a: [{ outcome: "ok", outputs: { text: "A" } }],
				b: (_, __, context) => { console.log(context.concert); return new Promise(() => {}); },
			} })],
			loadCode: async () => { throw new Error("no code nodes"); },
			recordPath: ${JSON.stringify(join(dir, "record.db"))},
			dir: ${JSON.stringify(dir)},
			concurrency: 2,
		});`,
	);
	const child = Bun.spawn([process.execPath, script], { stdout: "pipe" });
	const concert = await firstLine(child.stdout);
	child.kill("SIGKILL");
	await child.exited;

	const calls: string[] = [];
	const step = (id: string) => (): HostNodeResult => {
		calls.push(id);
		return { outcome: "ok", outputs: { text: id } };
	};
	const record = open();
	const { result } = await play(concert, {
		dir,
		script: { steps: { a: step("a"), b: step("b"), c: step("c") } },
	});
	expect(calls).toEqual(["b", "c"]);
	expect(result).toMatchObject({ node: "c", outcome: "ok" });
	const history = (node: string) =>
		record
			.events(concert)
			.filter((e) => e.node === node)
			.map((e) => (e.type === "settled" ? e.reason : e.type));
	expect(history("a")).toEqual(["running", undefined, "reused"]);
	expect(history("b")).toEqual([
		"running",
		"process exited",
		"running",
		undefined,
	]);
});

test("a resume keeps the wired inputs of an instance it reuses", async () => {
	const { dir } = await workspace();
	const ir = graph(
		[
			task("a", { out: { text: STRING } }),
			task("b", { in: { text: STRING }, out: { text: STRING } }),
			task("c", { in: { text: STRING } }),
		],
		[data("a.text", "b.text"), data("b.text", "c.text")],
		"c",
	);
	const first = await play(ir, {
		dir,
		script: {
			steps: {
				a: [{ outcome: "ok", outputs: { text: "A" } }],
				b: [{ outcome: "ok", outputs: { text: "B" } }],
				c: [{ outcome: "failed", reason: "boom" }],
			},
		},
	});
	const before = byInstance(first.record.instances(first.concert)).b;
	expect(before?.inputs).toEqual({ text: "A" });
	const again = await play(first.concert, {
		dir,
		script: { steps: { c: [{ outcome: "ok", outputs: {} }] } },
	});
	const after = byInstance(again.record.instances(first.concert));
	expect(
		again.record
			.events(first.concert)
			.filter((e) => e.node === "b")
			.map((e) => e.type),
	).toContain("reused");
	expect(after.b?.inputs).toEqual({ text: "A" });
	expect(after.a?.inputs).toEqual({});
});

const resumeGraph = () => {
	const out = { v: Text(), more: Bool() };
	const step = (label: string, more: object = {}) =>
		hostNode(FAKE_TASK, { label, out, ...more });
	const checked = (v: Ref<string>, prefix: string) => {
		const checks = ["lint", "test"].map((name) =>
			step(`${prefix}${name}`, { in: { v } }),
		);
		return codeNode(gate, {
			in: { checks: allSettled(checks.map((c) => c.out.v)) },
			out: { v: Text() },
			label: `${prefix}gate`,
			tolerate: "rejected",
		});
	};
	return buildIr(
		composition("rounds", { examples: [{}] }, () => {
			const build = step("build");
			const fixed = loop.while((s) => not(s.ok), {
				init: checked(build.out.v, ""),
				step: (s) =>
					checked(step("repair", { in: { v: s.out.v } }).out.v, "re"),
				max: 2,
				tolerate: "rejected",
			});
			const parts = iter.parMap(
				["x", "y"],
				(item) => step("part", { in: { item, v: fixed.out.v } }),
				{ onError: "continue" },
			);
			const grown = (seed: string) =>
				loop.while((s) => s.out.more, {
					init: step(seed),
					step: (s) => step(`${seed}ling`, { in: { v: s.out.v } }),
					max: 1,
					tolerate: "rejected",
					label: `${seed}s`,
				}).out.v;
			const [one, two] = [grown("seed"), grown("bulb")];
			const late = iter.parMap(
				["z"],
				(item) => step("late", { in: { item, one, two } }),
				{ label: "lates", onError: "stop" },
			);
			const idle = step("idle", { in: { v: step("spare").out.v } });
			const note = step("note", {
				in: {
					idle: allSettled([idle.out.v, one], {
						label: "settled",
					}),
					herb: grown("herb"),
				},
				tolerate: "rejected",
			});
			return step("sum", {
				in: {
					v: fixed.out.v,
					results: parts.out.results,
					note: note.out.v,
					late: late.out.results,
				},
			});
		}),
		{},
		{ gate },
	);
};

function gate({ checks }: { checks: Settled<string>[] }) {
	const v = "gated";
	return checks.every((c) => c.outcome === "ok") ? { v } : reject("red", { v });
}

const RED = {
	outcome: "rejected",
	reason: "red",
	outputs: { v: "r", more: false },
} as const;
const DOWN = { outcome: "failed", reason: "quota" } as const;
const LISTED = { outcome: "ok", outputs: { items: ["k"] } } as const;
const MORE = { outcome: "ok", outputs: { v: "m", more: true } } as const;
const ROUND = (i: number) =>
	["repair", "relint", "retest"].map((id) => `loop/${id}[${i}]`);
const PARTS = ["parMap/part[x]", "parMap/part[y]"];
const AFTER = [...PARTS, "sum"];
const twoRounds = { lint: RED, "loop/relint[0]": RED };

type Attempt = {
	/** The graph as edited since the attempt before. */
	ir?: Ir;
	from?: PerformOptions["from"];
	/** Cancels the concert before any instance starts. */
	cut?: true;
	/** How each instance settles, `ok` when absent. `KILL` cancels the concert as it starts. */
	settles?: Record<string, HostNodeResult | typeof KILL>;
	/** It does not get past what stopped the attempt before. */
	stops?: true;
	performs?: string[];
	stale?: string[];
};
const KILL = "kill";

const againFromFirst: Attempt = {
	from: { node: "loop/s", keys: ["0"] },
	performs: ["loop/s[0]", "paid", "end"],
};
const againFromStart: Attempt = {
	from: { node: "a", keys: [] },
	performs: ["a", "paid", "end"],
};
// Graphs of steps that keep `end` from starting.
const STEP_OUT = { v: Text(), more: Bool() };
const stepOf = (label: string, more: object = {}) =>
	hostNode(FAKE_TASK, { label, out: STEP_OUT, ...more });
const ending = (body: () => object) =>
	buildIr(
		composition("ending", { examples: [{}] }, () => stepOf("end", body())),
		{},
		{ gate, decide, crashOnce, openLater, firstLetter, lastLetter },
	);
function firstLetter(item: string) {
	return item.slice(0, 1);
}
function lastLetter(item: string) {
	return item.slice(-1);
}
const decide = ({ checks }: { checks: Settled<string>[] }) => ({
	go: checks.every((c) => c.outcome === "ok"),
});
const anyOf = ending(() => {
	const any = iter.parFind(
		["x", "y"],
		(v) => stepOf("p", { in: { v: stepOf("q", { in: { v } }).out.v } }),
		(r) => r.out.more,
		{ label: "any" },
	);
	return { in: { v: any.out.v } };
});
let opened = false;
function openLater() {
	const go = opened;
	opened = true;
	return { go };
}
let crashed = false;
function crashOnce() {
	if (crashed) return { v: "tallied" };
	crashed = true;
	throw new Error("crashed");
}
const layered = (depth: number) =>
	ending(() => {
		let layer = [stepOf("root")];
		for (let i = 0; i < depth; i++) {
			const v = Object.fromEntries(layer.map((s, n) => [`v${n}`, s.out.v]));
			layer = [0, 1, 2].map((n) => stepOf(`s${i}-${n}`, { in: v }));
		}
		const all = allSettled(layer.map((s) => s.out.v));
		const note = stepOf("note", { in: { all } });
		return { in: { note: note.out.v, root: stepOf("last").out.v } };
	});

const paidOn = (a: object, paid: object) =>
	ending(() => {
		const v = stepOf("a", a).out.v;
		return { in: { v: stepOf("paid", { in: { v }, ...paid }).out.v } };
	});
const overList = (items: string[]) =>
	ending(() => ({
		in: {
			all: iter.parMap(items, (v) => stepOf("part", { in: { v } }), {
				label: "all",
				onError: "continue",
			}).out.results,
			paid: stepOf("paid").out.v,
		},
	}));
const upTo = (max: number) =>
	ending(() => {
		const tries = loop.while((s) => not(s.out.more), {
			init: stepOf("a"),
			step: (s) => stepOf("s", { in: { v: s.out.v } }),
			max,
			tolerate: "rejected",
			label: "tries",
		});
		return { in: { v: stepOf("paid", { in: { v: tries.out.v } }).out.v } };
	});
const overOutput = (from: "a" | "b") =>
	ending(() => {
		const out = { ...STEP_OUT, items: List(Text()) };
		const steps = {
			a: hostNode(FAKE_TASK, { label: "a", out }),
			b: hostNode(FAKE_TASK, { label: "b", out }),
		};
		const all = iter.parMap(
			steps[from].out.items,
			(v) => stepOf("part", { in: { v } }),
			{ label: "all", onError: "continue", max: 2 },
		).out.results;
		const v = stepOf("paid", { in: { all } }).out.v;
		return { in: { v, a: steps.a.out.v, b: steps.b.out.v } };
	});
const keyedBy = (key: (item: string) => string) =>
	ending(() => ({
		in: {
			all: iter.parMap(["xy", "yx"], (v) => stepOf("part", { in: { v } }), {
				label: "all",
				onError: "continue",
				key,
			}).out.results,
		},
	}));
const skippedOn = (from: "a" | "b") =>
	ending(() => {
		const steps = { a: stepOf("a"), b: stepOf("b") };
		const skipped = stepOf("skipped", {
			in: { v: steps[from].out.v },
			when: stepOf("shut").out.more,
		});
		const all = allSettled([skipped.out.v]);
		const reader = stepOf("reader", { in: { all }, tolerate: "rejected" });
		return { in: { v: reader.out.v, a: steps.a.out.v, b: steps.b.out.v } };
	});
// Each edit, the graph before and after it, and what the resume performs.
const EDITS: [string, Ir, Ir, string[]][] = [
	[
		"what a finished step reads keeps it",
		paidOn({ in: { v: "old" } }, {}),
		paidOn({ in: { v: "new" } }, {}),
		["end"],
	],
	[
		"a finished step's outputs performs it again",
		paidOn({ out: { v: Text() } }, {}),
		paidOn({}, {}),
		["a", "paid", "end"],
	],
	[
		"a finished step that now reads a new one performs both",
		paidOn({}, {}),
		ending(() => {
			const v = stepOf("a").out.v;
			const more = stepOf("added").out.v;
			return { in: { v: stepOf("paid", { in: { v, more } }).out.v } };
		}),
		["added", "paid", "end"],
	],
	[
		"the items of a list performs every member again",
		overList(["x", "y"]),
		overList(["x", "z"]),
		["all/part[x]", "all/part[z]", "end"],
	],
	[
		"a loop's limit keeps its rounds, and performs the new one and the loop's readers",
		upTo(1),
		upTo(2),
		["tries/s[1]", "paid", "end"],
	],
	[
		"a loop that makes it one step performs that step and its readers",
		upTo(1),
		ending(() => {
			const v = stepOf("tries").out.v;
			return { in: { v: stepOf("paid", { in: { v } }).out.v } };
		}),
		["tries", "paid", "end"],
	],
	[
		"a step's place, out of a loop, performs it and its readers",
		upTo(1),
		ending(() => {
			const sub = composition("moved", { examples: [{}] }, () => stepOf("s"));
			const v = use(sub, {}, { label: "tries" }).out.v;
			return { in: { v: stepOf("paid", { in: { v } }).out.v } };
		}),
		["tries/s", "paid", "end"],
	],
	[
		"which step gives a list its items performs its members and readers",
		overOutput("a"),
		overOutput("b"),
		["all/part[i]", "paid", "end"],
	],
	[
		"the key function of a list performs every member again",
		keyedBy(firstLetter),
		keyedBy(lastLetter),
		["all/part[x]", "all/part[y]", "end"],
	],
	[
		"only what a skipped step reads keeps the step that read it",
		skippedOn("a"),
		skippedOn("b"),
		["end"],
	],
];

test("an edit to what a loop starts on edits each step of it, and one to the order of inputs edits none", () => {
	const from = (label: string) =>
		ending(() => {
			const tries = loop.while((s) => not(s.ok), {
				init: stepOf(label),
				step: () => stepOf("s"),
				max: 1,
				label: "tries",
			});
			return { in: { v: tries.out.v } };
		});
	const [a, b] = [indexGraph(from("a")), indexGraph(from("b"))];
	expect(edited(a, a, "tries/s")).toBe(false);
	expect(edited(b, a, "tries/s")).toBe(true);
	const reading = (...labels: string[]) =>
		indexGraph(
			ending(() => {
				const v = labels.map((label) => [label, stepOf(label).out.v]);
				return { in: Object.fromEntries(v) };
			}),
		);
	expect(edited(reading("b", "a"), reading("a", "b"), "end")).toBe(false);
});

test.each<[string, Attempt[], Ir?]>([
	[
		"performs a rejection again whose missing output kept a tolerant reader from starting",
		[
			{ settles: { a: { outcome: "rejected", reason: "no" } } },
			{ performs: ["a", "end"] },
		],
		ending(() => ({ in: { v: stepOf("a").out.v }, tolerate: "rejected" })),
	],
	[
		"performs a rejection again whose missing output kept a round from starting on it",
		[
			{
				settles: { a: RED, "loop/s[0]": { outcome: "rejected", reason: "no" } },
			},
			{ performs: ["loop/s[0]", "end"] },
		],
		ending(() => {
			const once = loop.while((s) => not(s.ok), {
				init: stepOf("a"),
				step: (s) => stepOf("s", { in: { v: s.out.v } }),
				max: 2,
				tolerate: "rejected",
			});
			return { in: { v: once.out.v } };
		}),
	],
	[
		"performs a rejection again that a guard on its status waits for",
		[{ settles: { a: RED } }, { performs: ["a", "end"] }],
		ending(() => ({ when: stepOf("a").ok })),
	],
	[
		"performs a rejection again that a code node read before its guard stopped the concert",
		[{ settles: { a: RED } }, { performs: ["a", "end"] }],
		ending(() => {
			const checks = allSettled([stepOf("a").out.v]);
			const go = codeNode(decide, { in: { checks }, out: { go: Bool() } });
			return { when: go.out.go };
		}),
	],
	[
		"performs a rejection again that a loop ended on before its first round",
		[
			{ settles: { a: { ...RED, outputs: { v: "r", more: true } } } },
			{
				performs: ["a", "loop/again[0]", "end"],
			},
		],
		ending(() => {
			const more = loop.while((s) => not(s.out.more), {
				init: stepOf("a"),
				step: (s) => stepOf("again", { in: { v: s.out.v } }),
				max: 1,
				tolerate: "rejected",
			});
			return { in: { v: more.out.v } };
		}),
	],
	[
		"performs a rejection again that ended a loop sooner than an earlier attempt did",
		[
			{ settles: { a: MORE, "loop/s[0]": MORE, end: DOWN } },
			{ ...againFromFirst, settles: { end: DOWN } },
			{ ...againFromFirst, settles: { end: DOWN } },
			{
				from: { node: "loop/s", keys: ["0"] },
				settles: { "loop/s[0]": RED },
				stale: ["loop/s[1]"],
			},
			{ performs: ["loop/s[0]", "paid", "end"] },
		],
		ending(() => {
			const more = loop.while((s) => s.out.more, {
				init: stepOf("a"),
				step: (s) => stepOf("s", { in: { v: s.out.v } }),
				max: 2,
			});
			return { in: { v: stepOf("paid", { in: { v: more.out.v } }).out.v } };
		}),
	],
	[
		"performs a rejection again that a round's guard waits for",
		[{ settles: { a: RED } }, { performs: ["a", "end"] }],
		ending(() => {
			const once = loop.while((s) => not(s.ok), {
				init: stepOf("a"),
				step: (s) => stepOf("s", { when: s.out.more }),
				max: 1,
				tolerate: "rejected",
			});
			return { in: { v: once.out.v } };
		}),
	],
	[
		"performs only the last round again when a guard waits for what a loop ended on",
		[
			{ settles: { a: RED, "loop/s[0]": RED, "loop/s[1]": RED } },
			{ performs: ["loop/s[1]", "end"] },
		],
		ending(() => {
			const twice = loop.while((s) => not(s.ok), {
				init: stepOf("a"),
				step: (s) => stepOf("s", { in: { v: s.out.v } }),
				max: 2,
				tolerate: "rejected",
			});
			const checks = allSettled([twice.out.v]);
			const go = codeNode(decide, { in: { checks }, out: { go: Bool() } });
			return { when: go.out.go };
		}),
	],
	[
		"performs a rejected step again without the rejection it went on from",
		[{ settles: { a: RED, end: RED } }, { performs: ["end"] }],
		ending(() => ({ in: { v: stepOf("a").out.v }, tolerate: "rejected" })),
	],
	[
		"performs the rejection again that a crashed code node read",
		[{ settles: { a: RED } }, { performs: ["a", "end"] }],
		ending(() => {
			const checks = allSettled([stepOf("a").out.v]);
			const v = codeNode(crashOnce, { in: { checks }, out: { v: Text() } });
			return { in: { v: v.out.v } };
		}),
	],
	[
		"from what a loop started on performs its reader again, when an attempt before it ran no round",
		[
			{ settles: { a: MORE, end: DOWN } },
			{ ...againFromStart, settles: { end: DOWN } },
			againFromStart,
		],
		ending(() => {
			const more = loop.while((s) => s.out.more, {
				init: stepOf("a"),
				step: (s) => stepOf("s", { in: { v: s.out.v } }),
				max: 1,
			});
			return { in: { v: stepOf("paid", { in: { v: more.out.v } }).out.v } };
		}),
	],
	[
		"goes on from a failed step of a fold whose rounds hold a loop over a find",
		[
			{ settles: { "f/step/next[1]": DOWN } },
			{ performs: ["f/step/next[1]", "f/step/next[2]", "end"] },
		],
		ending(() => {
			const f = iter.fold(["x", "y", "z"], {
				label: "f",
				first: () => stepOf("first"),
				step: (s) =>
					loop.while((t) => t.out.more, {
						label: "fix",
						init: stepOf("next", { in: { v: s.out.v } }),
						step: () =>
							iter.find(
								["k", "m"],
								(v) => stepOf("try", { in: { v } }),
								(r) => r.out.more,
							),
						max: 1,
					}),
			});
			return { in: { v: f.out.v } };
		}),
	],
	[
		"from one check keeps the red one beside it",
		[
			{ settles: { lint: RED, sum: DOWN } },
			{
				from: { node: "test", keys: [] },
				performs: ["test", ...ROUND(0), ...AFTER],
			},
		],
	],
	[
		"keeps a red check whose gate a kill kept from starting",
		[
			{ settles: { lint: RED, test: KILL } },
			{
				performs: [
					"test",
					...ROUND(0),
					"idle",
					"lates/late[z]",
					"note",
					...AFTER,
				],
			},
		],
	],
	[
		"stops again at a guard that a finished step's value keeps shut, and goes on from that step",
		[
			{ settles: {} },
			{ stops: true, performs: [] },
			{ from: { node: "open", keys: [] }, performs: ["end"] },
		],
		ending(() => ({
			when: codeNode(openLater, { in: {}, out: { go: Bool() }, label: "open" })
				.out.go,
		})),
	],
	[
		"performs the one item again that stopped a parMap",
		[{ settles: { "all/s[y]": RED } }, { performs: ["all/s[y]", "end"] }],
		ending(() => {
			const all = iter.parMap(["x", "y"], (v) => stepOf("s", { in: { v } }), {
				label: "all",
				onError: "stop",
			});
			return { in: { all: all.out.results } };
		}),
	],
	[
		"goes on from a failed repair past a rejection that every round's check tolerates",
		[
			{
				settles: {
					a: RED,
					x: RED,
					"loop/check[0]": RED,
					"loop/repair[1]": DOWN,
				},
			},
			{ performs: ["loop/repair[1]", "loop/check[1]", "end"] },
		],
		ending(() => {
			const x = stepOf("x").out.v;
			const fixed = loop.while((s) => not(s.ok), {
				init: stepOf("a"),
				step: (s) => {
					const v = stepOf("repair", { in: { v: s.out.v } }).out.v;
					return stepOf("check", { in: { v, x }, tolerate: "rejected" });
				},
				max: 2,
				tolerate: "rejected",
			});
			return { in: { v: fixed.out.v } };
		}),
	],
	[
		"performs what kept every item of a parFind from starting",
		[
			{ settles: { "any/q[x]": RED, "any/q[y]": RED } },
			{ performs: ["any/q[x]", "any/p[x]", "any/q[y]", "any/p[y]", "end"] },
		],
		anyOf,
	],
	[
		"keeps an item's rejection when a kill stopped its parFind",
		[
			{ settles: { "any/q[x]": RED, "any/q[y]": KILL } },
			{ performs: ["any/q[y]", "any/p[y]", "end"] },
		],
		anyOf,
	],
	...(["rejected", "failed"] as const).map(
		(onFail): [string, Attempt[], Ir] => [
			`performs a rejection again that an assert ${onFail} on`,
			[{ settles: { a: RED } }, { performs: ["a", "end"] }],
			ending(() => {
				const checks = allSettled([stepOf("a").out.v]);
				const go = codeNode(decide, { in: { checks }, out: { go: Bool() } });
				return { when: assert(go.out.go, "go", { onFail }).ok };
			}),
		],
	),
	[
		"from a step in one item's loop performs the reader of all items again",
		[
			{ settles: { "all/seed[1]": MORE, "all/seed[2]": MORE, end: DOWN } },
			{
				from: { node: "all/loop/s", keys: ["1"] },
				performs: ["all/loop/s[1][0]", "paid", "end"],
			},
		],
		ending(() => {
			const all = iter.parMap(
				["1", "2"],
				(item) =>
					loop.while((s) => s.out.more, {
						init: stepOf("seed", { in: { item } }),
						step: (s) => stepOf("s", { in: { v: s.out.v } }),
						max: 2,
					}),
				{ label: "all", onError: "continue" },
			);
			const paid = stepOf("paid", { in: { all: all.out.results } });
			return { in: { v: paid.out.v } };
		}),
	],
	[
		"from what one item's empty list came from performs the reader of all items again",
		[
			{ settles: { "all/list[x]": LISTED, end: DOWN } },
			{
				from: { node: "all/list", keys: ["y"] },
				settles: { "all/list[y]": LISTED, end: DOWN },
				performs: ["all/list[y]", "all/each/s[y][k]", "paid", "end"],
			},
		],
		ending(() => {
			const all = iter.parMap(
				["x", "y"],
				(item) => {
					const out = { items: List(Text()) };
					const list = hostNode(FAKE_TASK, {
						label: "list",
						in: { item },
						out,
					});
					return iter.parMap(
						list.out.items,
						(v) => stepOf("s", { in: { v } }),
						{ label: "each", onError: "continue", max: 1 },
					);
				},
				{ label: "all", onError: "continue" },
			);
			const paid = stepOf("paid", { in: { all: all.out.results } });
			return { in: { v: paid.out.v } };
		}),
	],
	[
		"opens at once when a failure ran through many skipped steps",
		[{ settles: { root: DOWN, last: DOWN } }, { performs: ["last", "end"] }],
		layered(16),
	],
	[
		"goes on from a kill in a later round, past the red check of a finished one",
		[
			{ settles: { lint: RED, "loop/relint[0]": RED, "loop/relint[1]": KILL } },
			{
				performs: ["loop/relint[1]", "loop/retest[1]", ...AFTER],
			},
		],
	],
	[
		"goes on from a failed repair, and starts no check of an earlier round",
		[
			{
				settles: { ...twoRounds, "loop/repair[1]": DOWN },
			},
			{ performs: [...ROUND(1), ...AFTER] },
		],
	],
	[
		"performs every red check again that a gate stopped the concert on, and none of an earlier round",
		[
			{
				settles: {
					...twoRounds,
					"loop/relint[1]": RED,
					"loop/retest[1]": RED,
				},
			},
			{
				performs: ["loop/relint[1]", "loop/retest[1]", ...AFTER],
			},
		],
	],
	[
		"from a step of an earlier round performs every later round again, and later attempts do not read one it left stale",
		[
			{ settles: { ...twoRounds, sum: DOWN } },
			{
				from: { node: "loop/repair", keys: ["0"] },
				performs: [...ROUND(0), ...AFTER],
				settles: { "parMap/part[x]": RED, sum: DOWN },
				stale: [...ROUND(1), "loop/regate[1]", "loop/allSettled[1]"],
			},
			{ performs: ["sum"] },
		],
	],
	[
		"after one cut short still performs all that reads from a step the cut one ran again",
		[
			{ settles: { sum: DOWN } },
			{ from: { node: "build", keys: [] }, settles: { lint: KILL } },
			{ performs: ["lint", "test", ...AFTER] },
		],
	],
	[
		"after one cut short keeps a failure that a step went on from past a skipped one",
		[
			{ settles: { spare: DOWN, sum: DOWN } },
			{ cut: true },
			{ performs: ["sum"] },
		],
	],
	[
		"keeps a part that rejected before a kill, and reads its verdict",
		[
			{ settles: { "parMap/part[x]": RED, "parMap/part[y]": KILL } },
			{ performs: ["parMap/part[y]", "sum"] },
		],
	],
	...[DOWN, RED].map((seed): [string, Attempt[]] => [
		`stops again at a step that needs one ${seed.outcome} which another went on from, and goes on from that one`,
		[
			{ settles: { seed } },
			{ stops: true, performs: [] },
			{
				from: { node: "seed", keys: [] },
				performs: ["seed", "lates/late[z]", "note", "sum"],
			},
		],
	]),
	[
		"after a kill beside a rejection performs the killed step, and the one after that performs the rejection",
		[
			{ settles: { a: RED, b: KILL } },
			{ stops: true, performs: ["b"] },
			{ performs: ["a", "end"] },
		],
		ending(() => ({
			in: { a: stepOf("a").out.v, b: stepOf("b").out.v },
		})),
	],

	[
		"performs a failed part again when nothing that started on it is kept, and keeps a rejection its reader tolerates",
		[
			{ settles: { "parMap/part[x]": DOWN, herb: RED, note: DOWN } },
			{ performs: ["parMap/part[x]", "note", "sum"] },
		],
	],
	...EDITS.map(([edit, before, after, performs]): [string, Attempt[], Ir] => [
		`after an edit to ${edit}`,
		[{ settles: { end: DOWN } }, { ir: after, performs }],
		before,
	]),
])("a resume %s", async (_, attempts, first = resumeGraph()) => {
	let graph = first;
	const { dir, open } = await workspace();
	let id: string | undefined;
	const seen: unknown[] = [];
	for (const attempt of attempts) {
		const { from, cut, settles = {}, ...expected } = attempt;
		graph = attempt.ir ?? graph;
		const calls: string[] = [];
		const killed = Promise.withResolvers<void>();
		const settle = ({ node, expansion }: HostInstance): Step => {
			const name = `${node.id}${expansion}`;
			calls.push(name);
			const step = settles[name];
			if (step !== KILL)
				return (
					step ?? {
						outcome: "ok",
						outputs: { v: name, more: false, items: ["i"] },
					}
				);
			killed.resolve();
			return pending();
		};
		const opening: Opening = id === undefined ? {} : { resume: id, from };
		const concert = await start({
			ir: graph,
			hosts: [
				fakeHost({
					steps: Object.fromEntries(graph.nodes.map((n) => [n.id, settle])),
				}),
			],
			loadCode: loader({
				...stdlib,
				...{ gate, decide, crashOnce, openLater, firstLetter, lastLetter },
			}),
			dir,
			concurrency: 1,
			...opening,
		});
		id = concert.id;
		if (cut) await concert.cancel();
		void killed.promise.then(() => concert.cancel());
		const { outcome } = await concert.done;
		const stale = open()
			.instances(id)
			.filter((i) => i.stale)
			.map((i) => `${i.node}${i.expansion}`);
		seen.push({
			ok: outcome === "ok",
			performs: expected.performs && calls.toSorted(),
			stale: expected.stale && stale.toSorted(),
		});
	}
	expect(seen).toEqual(
		attempts.map(({ cut, settles, stops, performs, stale }) => ({
			ok: !cut && !settles && !stops,
			performs: performs?.toSorted(),
			stale: stale?.toSorted(),
		})),
	);
});

test("of identical parMap instances a resume reruns only the one that did not settle ok", async () => {
	const calls: string[] = [];
	let fixed = false;
	const ir = graph(
		[
			{
				id: "m",
				kind: "parMap",
				items: ["x", "y", "z"],
				cardinality: { exact: 3 },
				onError: "continue",
				inner: { item: STRING },
				out: { results: settledList },
				members: { result: "m/t" },
			},
			task("m/t"),
			task("done", { in: { results: settledList } }),
		],
		[
			{
				kind: "collect",
				from: { node: "m", port: "results" },
				to: { node: "done", port: "results" },
			},
		],
		"done",
	);
	const script: FakeScript = {
		steps: {
			"m/t": ({ expansion }): HostNodeResult => {
				calls.push(expansion);
				return expansion === "[y]" && !fixed
					? { outcome: "failed", reason: "flaked" }
					: { outcome: "ok", outputs: {} };
			},
			done: (_, inputs): HostNodeResult => {
				calls.push("done");
				const results = inputs.results as Settled<unknown>[];
				return results.every((r) => r.outcome === "ok")
					? { outcome: "ok", outputs: {} }
					: { outcome: "failed", reason: "a member failed" };
			},
		},
	};
	const first = await play(ir, { script });
	expect(first.result).toMatchObject({ node: "done", outcome: "failed" });
	calls.length = 0;
	fixed = true;
	const { result } = await play(first.concert, {
		script,
		dir: first.dir,
	});
	expect(result).toMatchObject({ node: "done", outcome: "ok" });
	expect(calls).toEqual(["[y]", "done"]);
});

test("a host that rejects then accepts resumes to completion, the spend of both attempts kept", async () => {
	let aCalls = 0;
	const ir = graph(
		[
			task("a", { out: { text: STRING } }),
			task("v", { in: { text: STRING }, out: { text: STRING } }),
			task("c", { in: { text: STRING } }),
		],
		[data("a.text", "v.text"), data("v.text", "c.text")],
		"c",
	);
	const hosts = [
		fakeHost({
			steps: {
				a: (): HostNodeResult => {
					aCalls++;
					return { outcome: "ok", outputs: { text: "A" } };
				},
				v: [
					{ outcome: "rejected", reason: "not yet", metrics: { tokens: 5 } },
					{ outcome: "ok", outputs: { text: "V" }, metrics: { tokens: 7 } },
				],
			},
		}),
	];
	const first = await play(ir, { hosts });
	expect(first.result).toMatchObject({ node: "v", outcome: "rejected" });
	const { result, record, concert } = await play(first.concert, {
		hosts,
		dir: first.dir,
	});
	expect(result).toMatchObject({ node: "c", outcome: "ok" });
	expect(aCalls).toBe(1);
	expect(record.metrics(concert)).toEqual({ tokens: 12 });
	expect(record.instances(concert).map((i) => [i.node, i.status])).toEqual([
		["a", "ok"],
		["v", "ok"],
		["c", "ok"],
	]);
});

test("a resume tells each host the concert resumes before any instance starts, and a new concert tells none", async () => {
	const seen: string[] = [];
	const ir = graph([task("v")], [], "v");
	const host: Host = {
		...fakeHost({
			steps: {
				v: () => {
					seen.push("v started");
					return seen.length === 1
						? { outcome: "rejected", reason: "not yet" }
						: { outcome: "ok", outputs: {} };
				},
			},
		}),
		resume: (concert) => {
			seen.push(`resume ${concert}`);
		},
	};
	const first = await play(ir, { hosts: [host] });
	expect(seen).toEqual(["v started"]);
	const { result } = await play(first.concert, {
		hosts: [host],
		dir: first.dir,
	});
	expect(result).toMatchObject({ node: "v", outcome: "ok" });
	expect(seen).toEqual(["v started", `resume ${first.concert}`, "v started"]);
});

test("a host that fails to resume fails the resumed concert with its error, and starts no instance", async () => {
	let starts = 0;
	const ir = graph([task("v")], [], "v");
	const steps = {
		v: (): HostNodeResult => {
			starts++;
			return { outcome: "rejected", reason: "not yet" };
		},
	};
	const first = await play(ir, { hosts: [fakeHost({ steps })] });
	expect(first.result).toMatchObject({ node: "v", outcome: "rejected" });
	const failing: Host = {
		...fakeHost({ steps }),
		resume: () => {
			throw new Error("cannot free the earlier attempt");
		},
	};
	const { result } = await play(first.concert, {
		hosts: [failing],
		dir: first.dir,
	});
	expect(result).toMatchObject({
		outcome: "failed",
		reason: expect.stringContaining("cannot free the earlier attempt"),
	});
	expect(starts).toBe(1);
});

test("each host gets its own config namespaces and store in environment and execute, and no other host's", async () => {
	const { dir } = await workspace();
	const seen: Record<string, HostSetup> = {};
	const watching =
		(name: string): Host["environment"] =>
		(setup) => {
			seen[name] = setup;
			return {};
		};
	const first = fakeHost({
		steps: {
			t: (_, __, context) => {
				seen.execute = context.setup;
				return { outcome: "ok", outputs: {} };
			},
		},
	});
	const hosts: Host[] = [
		{
			...first,
			config: { fake: { type: "object" } },
			environment: watching("fake"),
		},
		{
			...fakeHost(),
			name: "other",
			kinds: [],
			config: { other: { type: "object" } },
			environment: watching("other"),
		},
	];
	const concert = await start({
		ir: graph([task("t")], [], "t"),
		hosts,
		loadCode: loader({}),
		config: {
			values: {
				fake: { retries: 2 },
				other: { depth: 1 },
				dataRoot: dir,
			},
			sources: [],
			layers: [],
		},
		dir,
		concurrency: 1,
	});
	await concert.done;
	const fake = {
		config: { fake: { retries: 2 } },
		sources: [],
		layers: [],
		commandLine: { values: {}, replaced: [] },
		store: join(dir, "hosts/fake"),
		roots: { user: join(dir, "roots"), packs: {} },
	};
	expect(seen).toEqual({
		fake,
		execute: fake,
		other: {
			config: { other: { depth: 1 } },
			sources: [],
			layers: [],
			commandLine: { values: {}, replaced: [] },
			store: join(dir, "hosts/other"),
			roots: { user: join(dir, "roots"), packs: {} },
		},
	});
});

test("two hosts registering one node kind are refused, and nothing is recorded", async () => {
	const { dir, open } = await workspace();
	await expect(
		start({
			ir: graph([task("t")], [], "t"),
			hosts: [fakeHost(), { ...fakeHost(), name: "other" }],
			loadCode: loader({}),
			dir,
			concurrency: 1,
		}),
	).rejects.toThrow("fake.task");
	expect(open().concerts()).toEqual([]);
});

test("a concert whose process is alive is not resumed, and the refusal names its process", async () => {
	const { dir } = await workspace();
	const started = Promise.withResolvers<void>();
	const options = {
		hosts: [
			fakeHost({
				steps: {
					t: () => {
						started.resolve();
						return pending();
					},
				},
			}),
		],
		loadCode: loader({}),
		dir,
		concurrency: 1,
	};
	const ir = graph([task("t")], [], "t");
	const live = await start({ ...options, ir });
	await started.promise;
	let refused: Promise<unknown> | undefined;
	expect(() => {
		refused = start({ ...options, ir, resume: live.id });
	}).not.toThrow();
	await expect(refused).rejects.toThrow(carries(live.id, String(process.pid)));
	await live.cancel();
	await live.done;
});

test("a concert that finished ok is not resumed", async () => {
	const first = await play(graph([task("t")], [], "t"));
	await expect(play(first.concert, { dir: first.dir })).rejects.toThrow(
		carries(first.concert, "ok"),
	);
});

describe("an encore", () => {
	const looped = graph(
		[
			{
				id: "m",
				kind: "parMap",
				items: ["x"],
				cardinality: { exact: 1 },
				onError: "stop",
				inner: { item: STRING },
				out: { results: settledList },
				members: { result: "m/l" },
			},
			{
				id: "m/l",
				kind: "loop",
				cardinality: { upTo: 2 },
				in: { more: BOOL },
				literals: { more: true },
				inner: { ...LOOP_INNER, more: BOOL },
				out: { more: BOOL },
				members: { result: "m/l/t" },
				test: { at: "end", port: { node: "m/l/t", port: "more" } },
			},
			task("m/l/t", { out: { more: BOOL } }),
		],
		[],
		"m",
	);
	const options = async (
		steps: FakeScript["steps"],
		facts: Record<string, unknown> = {},
	) => ({
		hosts: [{ ...fakeHost({ steps }), environment: () => facts }],
		loadCode: loader({}),
		dir: (await workspace()).dir,
		concurrency: 1,
	});

	test("is linked to its concert, which its hosts are told with each instance's group kinds, a resume of it too", async () => {
		const seen: unknown[] = [];
		let fail = false;
		const base = await options({
			"m/l/t": ({ groups, expansion }, _, { encore }) => {
				seen.push([encore, groups, expansion]);
				return fail
					? { outcome: "failed", reason: "flaked" }
					: { outcome: "ok", outputs: { more: expansion.endsWith("[0]") } };
			},
		});
		const first = await start({ ...base, ir: looped });
		await first.done;
		fail = true;
		const config = {
			values: { dataRoot: base.dir, round: 2 },
			sources: [],
			layers: [],
		};
		const encore = await start({
			...base,
			config,
			ir: looped,
			encore: { of: first.id, guidance: [] },
		});
		expect(await encore.done).toMatchObject({ outcome: "failed" });
		const old = new Database(join(base.dir, "record.db"));
		// As an encore whose request the upgrade could not read.
		old.exec("DELETE FROM encores");
		old.close();
		fail = false;
		const resumed = await start({
			...base,
			config,
			ir: looped,
			resume: encore.id,
		});
		expect(await resumed.done).toMatchObject({ outcome: "ok" });
		const record = readerIn(base.dir);
		expect(record.find(encore.id)?.encoreOf).toBe(first.id);
		expect(record.find(first.id)).not.toHaveProperty("encoreOf");
		const nested = ["parMap", "loop"];
		expect(seen).toEqual([
			[undefined, nested, "[x][0]"],
			[undefined, nested, "[x][1]"],
			[{ of: first.id, guidance: [] }, nested, "[x][0]"],
			[{ of: first.id, guidance: [] }, nested, "[x][0]"],
			[{ of: first.id, guidance: [] }, nested, "[x][1]"],
		]);
	});

	test("is refused while its concert is live, and records nothing; once settled it performs, with nothing changed too", async () => {
		const started = Promise.withResolvers<void>();
		const base = await options(
			{
				"m/l/t": () => {
					started.resolve();
					return pending();
				},
			},
			{ revision: "a" },
		);
		const live = await start({ ...base, ir: looped });
		await started.promise;
		await expect(
			start({ ...base, ir: looped, encore: { of: live.id, guidance: [] } }),
		).rejects.toThrow(carries(live.id, String(process.pid)));
		await live.cancel();
		await live.done;
		expect(readerIn(base.dir).ids()).toEqual([live.id]);
		const done = { outcome: "ok" as const, outputs: { more: false } };
		const settles = {
			...base,
			hosts: [
				{
					...fakeHost({ steps: { "m/l/t": () => done } }),
					environment: () => ({ revision: "a" }),
				},
			],
		};
		const encore = await start({
			...settles,
			ir: looped,
			encore: { of: live.id, guidance: [] },
		});
		expect(await encore.done).toMatchObject({ outcome: "ok" });
		const again = await start({
			...settles,
			ir: looped,
			encore: { of: encore.id, guidance: [] },
		});
		expect(await again.done).toMatchObject({ outcome: "ok" });
	});
});

test("a resume marks the records it performs again stale at once, and keeps their spend", async () => {
	const hosts = [
		fakeHost({
			steps: {
				a: [{ outcome: "ok", outputs: { text: "A" }, metrics: { tokens: 3 } }],
				b: [{ outcome: "failed", reason: "flaked" }],
			},
		}),
	];
	const ir = graph(
		[task("a", { out: { text: STRING } }), task("b", { in: { text: STRING } })],
		[data("a.text", "b.text")],
		"b",
	);
	const first = await play(ir, { hosts });
	const stale = () =>
		first.record.instances(first.concert).map((i) => [i.node, i.stale]);
	expect(stale()).toEqual([
		["a", false],
		["b", false],
	]);
	const cancelled = await start({
		ir,
		resume: first.concert,
		hosts,
		loadCode: loader({}),
		dir: first.dir,
		concurrency: 1,
	});
	await cancelled.cancel();
	await cancelled.done;
	expect(stale()).toEqual([
		["a", false],
		["b", true],
	]);
	expect(first.record.metrics(first.concert)).toEqual({ tokens: 3 });
	await play(first.concert, { hosts, dir: first.dir });
	expect(stale().every(([, s]) => s === false)).toBe(true);
	expect(first.record.metrics(first.concert)).toEqual({ tokens: 3 });
});

describe("the trace of a rejected concert", () => {
	const OUT = { v: Bool(), items: List(Bool()) };
	type Refuser = (v: Ref<boolean>) => Result;
	const refuse = () => reject("refused");
	const copy = ({ v }: { v: boolean }) => ({ v });
	const anyOk = ({ all }: { all: Settled<unknown>[] }) => ({
		v: all.some((s) => s.outcome === "ok" && s.value === true),
	});
	const copied = (v: Ref<boolean>, label: string, when?: Ref<boolean>) =>
		codeNode(copy, { label, in: { v }, out: { v: Bool() }, when });
	const gathered = (all: Ref<Settled<unknown>[]>) =>
		codeNode(anyOk, { in: { all }, out: { v: Bool() } }).out.v;

	const refusers: Record<string, Refuser> = {
		code: (v) => codeNode(refuse, { label: "end", in: { v } }),
		assert: (v) => assert(v, "refused", { label: "end", onFail: "rejected" }),
		"fan-in": (v) => firstOk([copied(v, "skipped", v).out.v], { label: "end" }),
	};
	const source = (kind: `fake.${string}`) =>
		hostNode(kind, { label: "source", out: OUT });
	type Place = (from: Refs<typeof OUT>, end: Refuser) => object;
	const looped = (init: Result<{ v: typeof OUT.v }>, end: Refuser) =>
		loop.doWhile((s) => s.out.v, {
			init,
			step: (s) => copied(s.out.v, "step", end(s.out.v).ok),
			max: 2,
		});
	const places: Record<string, [items: boolean[], place: Place]> = {
		"in a group": [
			[],
			({ v }, end) =>
				iter.map([1], () => copied(v, "part", end(v).ok), { onError: "stop" }),
		],
		"that reads an item": [
			[false],
			({ items }, end) =>
				iter.map(items, (v) => copied(v, "part", end(v).ok), {
					max: 1,
					onError: "stop",
				}),
		],
		"in a loop": [[], ({ v }, end) => looped(copied(v, "init"), end)],
		"in a nested loop": [
			[],
			({ v }, end) =>
				loop.doWhile((s) => s.out.v, {
					label: "outer",
					init: copied(v, "init"),
					step: (s) => looped(copied(s.out.v, "init"), end),
					max: 2,
				}),
		],
		"after a loop with no round": [
			[],
			({ v }, end) =>
				end(
					loop.while((s) => s.out.v, {
						init: copied(v, "init"),
						step: (s) => copied(s.out.v, "step"),
						max: 2,
					}).out.v,
				),
		],
		"after a group with no item": [
			[],
			({ items }, end) => {
				const each = iter.map(items, (v) => copied(v, "part"), {
					max: 1,
					onError: "stop",
				});
				return end(gathered(allSettled(each.out.results)));
			},
		],
		"after a group over its bound": [
			[false, false],
			({ items }, end) => {
				const each = iter.map(items, (v) => copied(v, "part"), {
					max: 1,
					onError: "stop",
				});
				return end(gathered(allSettled([each.ok])));
			},
		],
		"after a skipped check": [
			[],
			({ v }, end) => {
				const check = hostNode("fake.tool", { out: OUT, when: v });
				return end(gathered(allSettled([check.out.v])));
			},
		],
	};
	const code = {
		refuse,
		copy,
		anyOk,
		firstOk: stdlib.firstOk,
		allSettled: stdlib.allSettled,
	};
	const withTool = (host: Host): Host[] => {
		const [task] = host.kinds;
		if (!task) throw new Error("the fake host has no kind");
		const tool = {
			...task,
			name: "fake.tool",
			resultBy: { basis: "checked" as const },
		};
		return [{ ...host, kinds: [task, tool] }];
	};
	const hostsGiving = (items: boolean[]) => {
		const given = { outcome: "ok" as const, outputs: { v: false, items } };
		return withTool(fakeHost({ steps: { source: [given] } }));
	};

	test.each(
		Object.keys(places).flatMap((place) =>
			Object.keys(refusers).flatMap((by) =>
				(
					[
						["checked", "fake.tool"],
						["claimed", FAKE_TASK],
					] as const
				).map(([basis, kind]) => ({ place, by, basis, kind })),
			),
		),
	)(
		"classes a $by step $place as $basis where a $kind gave what it read",
		async ({ place, by, basis, kind }) => {
			const [items = [], placed] = places[place] ?? [];
			const end = refusers[by];
			if (!placed || !end) throw new Error("no such case");
			const ir = buildIr(
				composition(
					"traced",
					{ examples: [{}] },
					() => placed(source(kind).out, end) as Result,
				),
				{},
				code,
			);
			const hosts = hostsGiving(items);
			const { result, record, concert } = await play(ir, { hosts, code });
			expect(result.outcome).toBe("rejected");
			const trace = traceOf(record.attempt(concert), result, hosts);
			const last = trace?.steps.at(-1);
			expect(last).toMatchObject({ status: "rejected", basis });
			expect(last?.node.endsWith("end")).toBe(true);
		},
	);

	const ok = (outputs: Record<string, unknown>) => ({
		outcome: "ok" as const,
		outputs,
	});
	const resultOf = async (steps: FakeScript["steps"], flow: () => Result) => {
		const ir = buildIr(
			composition("found", { examples: [{}] }, flow),
			{},
			code,
		);
		const hosts = withTool(fakeHost({ steps }));
		const { result, record, concert } = await play(ir, { hosts, code });
		return traceOf(record.attempt(concert), result, hosts)?.steps.at(-1);
	};

	test("leaves out an item that the winner of a parFind cancelled after its member settled", async () => {
		const loserProbed = barrier(1);
		const steps: FakeScript["steps"] = {
			source: [ok({ v: true, items: [true, false] })],
			"any/agent": [ok({ v: true })],
			"any/probe": (_, { isLoser }) => {
				if (!isLoser) return loserProbed.all.then(() => ok({ v: true }));
				loserProbed.arrive();
				return pending();
			},
		};
		const last = await resultOf(steps, () => {
			const { v, items } = source("fake.tool").out;
			let isLoser = v;
			return iter.parFind(
				items,
				(item) => {
					isLoser = item;
					const agent = hostNode(FAKE_TASK, {
						label: "agent",
						when: item,
						out: { v: Bool() },
					});
					return copied(firstOk([agent.out.v, v]).out.value, "member");
				},
				(r) =>
					hostNode("fake.tool", {
						label: "probe",
						in: { isLoser, v: r.out.v },
						out: { v: Bool() },
					}).out.v,
				{ label: "any", max: 2 },
			);
		});
		expect(last).toMatchObject({ node: "any", status: "ok", basis: "checked" });
	});

	test("counts the winner of a parFind though a parMap inside it cancelled its own item", async () => {
		const steps: FakeScript["steps"] = {
			source: [ok({ v: true, items: [true] })],
			"any/each/slow": () => pending(),
			"any/probe": [ok({ v: true })],
		};
		const last = await resultOf(steps, () =>
			iter.parFind(
				source("fake.tool").out.items,
				() => {
					const each = iter.parMap(
						[true, false],
						(item) =>
							hostNode("fake.tool", {
								label: "slow",
								when: item,
								out: { v: Bool() },
							}),
						{ label: "each", onError: "stop" },
					);
					return codeNode(anyOk, {
						label: "member",
						in: { all: allSettled([each.ok]) },
						out: { v: Bool() },
					});
				},
				(r) =>
					hostNode("fake.tool", {
						label: "probe",
						in: { v: r.out.v },
						out: { v: Bool() },
					}).out.v,
				{ label: "any", max: 1 },
			),
		);
		expect(last).toMatchObject({ node: "any", status: "ok", basis: "claimed" });
	});
});

test("an attempt settled by a reader leaves its host's saved work alone", async () => {
	const { dir } = await workspace();
	const saved = join(dir, "saved-work");
	await writeFile(saved, "keep for resume");
	const started = Promise.withResolvers<void>();
	const host = fakeHost({
		steps: {
			t: () => {
				started.resolve();
				return pending();
			},
		},
		dropWork: () => rm(saved),
	});
	const live = await start({
		ir: graph([task("t")], [], "t"),
		hosts: [host],
		loadCode: loader({}),
		dir,
		concurrency: 1,
	});
	const reader = openRecord(join(dir, "record.db"), { alive: () => false });
	try {
		await started.promise;
		expect(reader.find(live.id)?.status).toBe("failed");
	} finally {
		reader.close();
		await live.cancel();
	}
	expect(await live.done).toMatchObject({ outcome: "failed" });
	expect(await Bun.file(saved).exists()).toBe(true);
});

test("a snapshot settles a concert whose process died while another writer commits", async () => {
	const started = Promise.withResolvers<void>();
	const { dir } = await workspace();
	const t = () => {
		started.resolve();
		return pending();
	};
	const live = await start({
		ir: graph([task("t")], [], "t"),
		hosts: [fakeHost({ steps: { t } })],
		loadCode: loader({}),
		dir,
		concurrency: 1,
	});
	await started.promise;
	const path = join(dir, "record.db");
	const other = new Database(path);
	const reader = openRecord(path, {
		alive: () => {
			other.exec("UPDATE concerts SET title = 'changed'");
			return false;
		},
	});
	expect(reader.snapshot(live.id)).toMatchObject({
		concert: { status: "failed" },
		result: { outcome: "failed" },
	});
	reader.close();
	other.close();
	await live.cancel();
	await live.done;
});
