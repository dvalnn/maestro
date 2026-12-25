import { describe, expect, test } from "bun:test";
import { IR_VERSION, type IrEdge, type IrNode, parseIr } from "@maestro/ir";
import type { Host, ResultBy } from "../host";
import type { InstanceRecord } from "./record";
import type { Attempt, OrderedEvent } from "./resume";
import { traceOf } from "./trace";

const TEXT = { type: "string" };
const BOOL = { type: "boolean" };
const OUT = { v: TEXT, go: BOOL };

const kind = (name: string, resultBy?: ResultBy) => ({
	name,
	config: {},
	ports: () => ({ in: {}, out: OUT }),
	execute: async () => ({ outcome: "ok" as const, outputs: {} }),
	cancel: async () => {},
	resultBy,
});
const host: Host = {
	name: "h",
	kinds: [
		kind("h.tool", { basis: "checked" }),
		kind("h.pipe", { basis: "checked", plumbing: true }),
		kind("h.agent", { basis: "claimed", checkedOutputs: ["v"] }),
		kind("h.judge", { basis: "claimed", checkedOutputs: ["go"] }),
	],
	types: [],
	config: {},
	validate: () => [],
	bounds: () => ({}),
	environment: () => ({}),
};

const code = (id: string, ports: string[] = [], more: object = {}): IrNode => ({
	id,
	kind: "code",
	worker: {
		runtime: "ts",
		module: "m.ts",
		export: "f",
		codeHash: `sha256:${"0".repeat(64)}`,
	},
	in: Object.fromEntries(ports.map((port) => [port, {}])),
	out: OUT,
	...more,
});
const data = (from: string, to: string): IrEdge => {
	const [node = "", port = ""] = from.split(".");
	const [reader = "", input = ""] = to.split(".");
	return {
		kind: "data",
		from: { node, port },
		to: { node: reader, port: input },
	};
};

type Row = Partial<InstanceRecord> & { node: string };
const row = (of: Row): InstanceRecord => ({
	expansion: "",
	status: "ok",
	stale: false,
	metrics: {},
	artifacts: [],
	...of,
});

type Recorded = Partial<Pick<Attempt, "events" | "resumedAfter">>;

// Traces the last of `rows`, each settled in turn unless `events` says otherwise.
function traced(
	nodes: IrNode[],
	edges: IrEdge[],
	rows: Row[],
	recorded: Recorded = {},
) {
	const instances = rows.map(row);
	const last = instances.at(-1);
	if (!last) throw new Error("no rows");
	const parsed = parseIr({
		irVersion: IR_VERSION,
		composition: { id: "c", version: "0.1.0", pack: "tests" },
		emitter: { name: "hand", version: "1" },
		scopes: [],
		nodes,
		edges,
		result: { node: last.node.split("/")[0] },
	});
	if (!parsed.ok) throw new Error(JSON.stringify(parsed.diagnostics, null, 2));
	const trace = traceOf(
		{
			ir: parsed.ir,
			instances,
			requests: new Set(),
			events: instances.map(({ node, expansion }, i) => ({
				node,
				expansion,
				seq: i + 1,
				type: "settled",
			})),
			resumedAfter: 0,
			...recorded,
		},
		{
			node: last.node,
			expansion: last.expansion,
			outcome: "ok",
			outputs: {},
		},
		[host],
	);
	if (!trace) throw new Error("no trace");
	const steps = trace.steps.map((s) => [`${s.node}${s.expansion}`, s.basis]);
	return { kept: trace.kept, steps, last: steps.at(-1)?.[1] };
}

const TOOL: IrNode = { id: "tool", kind: "h.tool", out: OUT };
const LATE: IrNode = { ...TOOL, id: "late" };
const AGENT: IrNode = { id: "agent", kind: "h.agent", out: OUT };

test("a trace leaves out a step that an earlier attempt left", () => {
	const nodes = [TOOL, AGENT, code("end", ["a", "b"])];
	const edges = [data("tool.v", "end.a"), data("agent.v", "end.b")];
	const rows = [{ node: "agent", stale: true }, { node: "tool" }];
	expect(traced(nodes, edges, [...rows, { node: "end" }]).steps).toEqual([
		["tool", "checked"],
		["end", "claimed"],
	]);
});

test("a trace hides a skipped step, and a plumbing step or an assert that ended ok", () => {
	const holds = {
		id: "holds",
		kind: "assert",
		message: "no",
		onFail: "rejected",
	} as IrNode;
	const nodes: IrNode[] = [
		{ id: "good", kind: "h.pipe", out: OUT },
		{ id: "bad", kind: "h.pipe", out: OUT },
		TOOL,
		holds,
		code("end", ["a", "b", "c", "d"], { fanin: true }),
	];
	const edges = [
		data("good.v", "end.a"),
		data("bad.v", "end.b"),
		data("tool.v", "end.c"),
		data("holds.ok", "end.d"),
	];
	const rows: Row[] = [
		{ node: "good" },
		{ node: "bad", status: "failed", reason: "broke" },
		{ node: "tool", status: "skipped", reason: "a guard" },
		{ node: "holds" },
		{ node: "end" },
	];
	expect(traced(nodes, edges, rows).steps).toEqual([
		["bad", "checked"],
		["end", "checked"],
	]);
});

const LOOP: IrNode = {
	id: "loop",
	kind: "loop",
	cardinality: { upTo: 2 },
	in: OUT,
	out: OUT,
	inner: { ...OUT, ok: BOOL, reason: TEXT, index: { type: "integer" } },
	members: { result: "loop/step" },
	test: { at: "start", port: { node: "loop", port: "go" } },
};

test.each([
	["checked", "agent.v"],
	["claimed", "agent.go"],
])("a loop with no round is %s when it started on %s", (basis, from) => {
	const nodes = [TOOL, AGENT, LOOP, code("loop/step", ["v"])];
	const edges = [
		data(from, "loop.v"),
		data("tool.go", "loop.go"),
		data("loop.v", "loop/step.v"),
	];
	const rows = [{ node: "tool" }, { node: "agent" }, { node: "loop" }];
	expect(traced(nodes, edges, rows).last).toBe(basis);
});

test.each([
	["checked", "v"],
	["claimed", "go"],
	["claimed", "ok"],
])(
	"a step that read a claimed kind is %s for its output '%s'",
	(basis, port) => {
		const nodes = [AGENT, code("end", ["a"])];
		const rows = [{ node: "agent" }, { node: "end" }];
		const { steps } = traced(nodes, [data(`agent.${port}`, "end.a")], rows);
		expect(steps).toEqual([
			["agent", "claimed"],
			["end", basis],
		]);
	},
);

test.each([
	["checked", "tool.v"],
	["claimed", "agent.go"],
])(
	"a step whose inputs did not fit is %s where they came from %s",
	(basis, from) => {
		const nodes = [TOOL, AGENT, code("end", ["a"])];
		const rows: Row[] = [
			{ node: "tool", startedAt: 1 },
			{ node: "agent", startedAt: 1 },
			{ node: "end", status: "failed", reason: "input 'a' must be integer" },
		];
		expect(traced(nodes, [data(from, "end.a")], rows).last).toBe(basis);
	},
);

test("an approval that failed with no ruling is checked", () => {
	const ask: IrNode = { id: "ask", kind: "approval", prompt: "Go?" };
	const rows: Row[] = [{ node: "ask", status: "failed" }];
	expect(traced([ask], [], rows).last).toBe("checked");
});

test("a resume that starts with steps an edit added kept none of them", () => {
	const nodes = [TOOL, code("fresh", ["a"]), LATE, code("end", ["a", "b"])];
	const edges = [
		data("tool.v", "fresh.a"),
		data("fresh.v", "end.a"),
		data("late.v", "end.b"),
	];
	const settled = ["late", "end", "tool", "fresh", "late", "end"];
	const events = settled.map((node, i) => ({
		node,
		expansion: "",
		seq: i + 1,
		type: "settled" as const,
	}));
	const rows = ["tool", "fresh", "late", "end"].map((node) => ({ node }));
	const { last, kept } = traced(nodes, edges, rows, {
		events,
		resumedAfter: 2,
	});
	expect({ last, kept }).toEqual({ last: "checked", kept: false });
});

test("a skipped step rests on the outcome of what it read, not on the value", () => {
	const nodes = [AGENT, code("end", ["a"])];
	const rows: Row[] = [
		{ node: "agent", status: "failed", reason: "broke" },
		{ node: "end", status: "skipped", reason: "agent failed" },
	];
	expect(traced(nodes, [data("agent.v", "end.a")], rows).last).toBe("claimed");
});

test("a resumed trace tells of a kept step that it does not show", () => {
	const nodes = [code("tally"), code("end", ["a"])];
	const rows = [{ node: "tally" }, { node: "end" }];
	const edges = [data("tally.v", "end.a")];
	const { steps, kept } = traced(nodes, edges, rows, { resumedAfter: 1 });
	expect({ steps, kept }).toEqual({ steps: [["end", "claimed"]], kept: true });
});

describe("a resumed concert whose record does not say where its last attempt began", () => {
	const nodes = [TOOL, code("tally", ["a"]), LATE, code("end", ["a", "b"])];
	const edges = [
		data("tool.v", "tally.a"),
		data("tally.v", "end.a"),
		data("late.v", "end.b"),
	];
	const rows = ["tool", "tally", "late", "end"].map((node) => ({ node }));
	const event = (type: OrderedEvent["type"], node: string) => ({ type, node });
	type Types = readonly OrderedEvent["type"][];
	const attempts = (before: Types, tally: Types) =>
		[
			event("running", "tool"),
			event("settled", "tool"),
			...before.map((type) => event(type, "tally")),
			event("settled", "late"),
			event("settled", "end"),
			event("reused", "tool"),
			...tally.map((type) => event(type, "tally")),
			event("running", "late"),
			event("settled", "late"),
			event("settled", "end"),
		].map((e, i) => ({ ...e, expansion: "", seq: i + 1 }));

	test.each([
		["claimed", "kept", ["settled"], ["reused"]],
		["claimed", "left without an event", ["settled"], []],
		["checked", "performed again", ["settled"], ["running", "settled"]],
		["checked", "first performed", [], ["running", "settled"]],
	] as const)(
		"has a result %s where a code step was %s",
		(basis, _, before, tally) => {
			const events = attempts(before, tally);
			const { last, kept } = traced(nodes, edges, rows, { events });
			expect({ last, kept }).toEqual({ last: basis, kept: true });
		},
	);
});

test("a step in a group that only an earlier resume performed again counts as kept", () => {
	const nodes = [TOOL, over("map"), code("g/m")];
	const rows = [{ node: "tool" }, at("m", "0"), { node: "g" }];
	const settled = ["tool", "g/m", "g", "g/m", "g", "g"];
	const events = settled.map((node, i) => ({
		node,
		expansion: node === "g/m" ? "[0]" : "",
		seq: i + 1,
		type: "settled" as const,
	}));
	const edges = [data("tool.v", "g.items")];
	expect(traced(nodes, edges, rows, { events }).last).toBe("claimed");
});

const ITEMS = { type: "array" };
const STATUS = { ok: BOOL, reason: TEXT, index: { type: "integer" } };
const INNER: Record<string, object> = {
	loop: { ...OUT, ...STATUS },
	fold: { ...OUT, ...STATUS, item: TEXT },
};
const over = (kind: string, fields: object = {}, id = "g"): IrNode =>
	({
		id,
		kind,
		cardinality: { upTo: 2 },
		in: { items: ITEMS },
		inner: INNER[kind] ?? { item: TEXT },
		out: kind === "map" ? { results: ITEMS } : OUT,
		members: { result: `${id}/m` },
		...(kind === "map" && { onError: "stop" }),
		...fields,
	}) as IrNode;
const looped = (fields: object = {}) =>
	over("loop", {
		in: OUT,
		test: { at: "end", port: { node: "g/m", port: "go" } },
		...fields,
	});
const inside = (id: string, kind = "h.tool", ports: string[] = []): IrNode =>
	({
		id: `g/${id}`,
		kind,
		in: Object.fromEntries(ports.map((port) => [port, {}])),
		out: OUT,
	}) as IrNode;
const at = (node: string, key: string, more: Partial<Row> = {}): Row => ({
	node: `g/${node}`,
	expansion: `[${key}]`,
	...more,
});
const STATE = [data("tool.v", "g.v"), data("tool.go", "g.go")];
const ASK = { id: "g/m", kind: "approval", prompt: "Go?" } as IrNode;
const LOOP_AT_START = looped({
	test: { at: "start", port: { node: "g", port: "go" } },
});
const FOLD = over("fold", {
	members: { first: "g/first", step: "g/step" },
	first: ["g/first"],
});
const cancelled = {
	status: "skipped",
	reason: "cancelled: g[a]/m met the condition",
} as const;
const COND = { cond: { node: "g/c", port: "go" } };
// The member of item 0 read an agent, which a guard skipped in item 1.
const FIRST_CLAIMED = [
	inside("w", "h.agent"),
	code("g/m", ["a"], { fanin: true }),
	inside("c"),
];
const FIRST_CLAIMED_EDGES: IrEdge[] = [
	data("tool.v", "g.items"),
	{
		kind: "control",
		from: { node: "g", port: "item" },
		to: { node: "g/w" },
	},
	data("g/w.v", "g/m.a"),
];
const FIRST_CLAIMED_ROWS = [
	at("w", "0"),
	at("m", "0"),
	at("c", "0"),
	at("w", "1", { status: "skipped", reason: "a guard" }),
	at("m", "1"),
	at("c", "1"),
];

test.each<[string, string, IrNode[], IrEdge[], Row[]]>([
	[
		"every member of a map",
		"ruled",
		[over("map"), ASK],
		[data("tool.v", "g.items")],
		[at("m", "0"), at("m", "1", { status: "failed" })],
	],
	[
		"what a loop started on only where no round ran",
		"checked",
		[looped(), inside("m")],
		[data("agent.go", "g.v"), data("tool.go", "g.go")],
		[at("m", "0")],
	],
	[
		"no guard of a tolerating loop",
		"checked",
		[looped({ tolerate: "rejected" }), inside("m")],
		[
			...STATE,
			{
				kind: "control",
				from: { node: "agent", port: "go" },
				to: { node: "g" },
			},
		],
		[],
	],
	[
		"the items of a map",
		"claimed",
		[over("map"), inside("m")],
		[data("agent.go", "g.items")],
		[at("m", "0")],
	],
	[
		"the condition of a find",
		"claimed",
		[over("find", COND), inside("m"), inside("c", "h.agent")],
		[data("tool.v", "g.items")],
		[at("m", "0"), at("c", "0")],
	],
	[
		"a condition's checked output",
		"checked",
		[over("find", COND), inside("m"), inside("c", "h.judge")],
		[data("tool.v", "g.items")],
		[at("m", "0"), at("c", "0")],
	],
	[
		"the outcome of a condition that failed",
		"claimed",
		[over("find", COND), inside("m"), inside("c", "h.judge")],
		[data("tool.v", "g.items")],
		[at("m", "0"), at("c", "0", { status: "failed" })],
	],
	[
		"no cancelled member or condition of a parFind",
		"checked",
		[
			over("parFind", COND),
			inside("m", "h.tool", ["v"]),
			inside("c", "h.tool", ["v"]),
		],
		[
			data("tool.v", "g.items"),
			data("agent.go", "g/m.v"),
			data("agent.go", "g/c.v"),
		],
		[
			at("m", "a"),
			at("c", "a"),
			at("m", "b", cancelled),
			at("c", "b", cancelled),
		],
	],
	[
		"no item of a parFind that was cancelled in a step beside its member",
		"checked",
		[over("parFind", COND), ...FIRST_CLAIMED, inside("x")],
		FIRST_CLAIMED_EDGES,
		[...FIRST_CLAIMED_ROWS, at("x", "0", cancelled), at("x", "1")],
	],
	[
		"no earlier item of a find",
		"checked",
		[over("find", COND), ...FIRST_CLAIMED],
		FIRST_CLAIMED_EDGES,
		FIRST_CLAIMED_ROWS,
	],
	[
		"a member of a parFind that its guard skipped",
		"claimed",
		[over("parFind", COND), inside("m"), inside("c")],
		[
			data("tool.v", "g.items"),
			{
				kind: "control",
				from: { node: "agent", port: "go" },
				to: { node: "g/m" },
			},
		],
		[at("m", "a", { status: "skipped", reason: "a guard" }), at("c", "a")],
	],
	[
		"a parFind member that rejected with words like a cancel's",
		"claimed",
		[over("parFind", COND), inside("m", "h.agent"), inside("c")],
		[data("tool.v", "g.items")],
		[
			at("m", "a", { status: "rejected", reason: "cancelled: by the vendor" }),
			at("c", "a"),
		],
	],
	[
		"a cancelled member of a parMap",
		"claimed",
		[over("parMap", { onError: "stop", out: { results: ITEMS } }), inside("m")],
		[
			data("tool.v", "g.items"),
			{
				kind: "control",
				from: { node: "agent", port: "go" },
				to: { node: "g/m" },
			},
		],
		[at("m", "a", { status: "rejected" }), at("m", "b", cancelled)],
	],
	[
		"the state that each step of a fold gave the next",
		"checked",
		[FOLD, inside("first"), code("g/step", ["a"])],
		[data("tool.v", "g.items"), data("g.v", "g/step.a")],
		[at("first", "0"), at("step", "1"), at("step", "2")],
	],
	[
		"the test after a round whose member was ok",
		"claimed",
		[
			looped({ test: { at: "end", port: { node: "g/c", port: "go" } } }),
			inside("m"),
			inside("c", "h.agent"),
		],
		STATE,
		[at("m", "0"), at("c", "0")],
	],
	[
		"no test of a round whose failed member ended a tolerating loop",
		"checked",
		[
			looped({
				test: { at: "end", port: { node: "g/c", port: "go" } },
				tolerate: "rejected",
			}),
			inside("m"),
			inside("c", "h.agent"),
		],
		STATE,
		[at("m", "0", { status: "failed" }), at("c", "0")],
	],
	[
		"no test of a round whose member ended the loop",
		"checked",
		[
			looped({ test: { at: "end", port: { node: "g/c", port: "go" } } }),
			inside("m"),
			inside("c", "h.agent"),
		],
		STATE,
		[at("m", "0", { status: "rejected" }), at("c", "0")],
	],
	[
		"the test of a round whose rejected member a tolerating loop took",
		"claimed",
		[
			looped({
				test: { at: "end", port: { node: "g/c", port: "go" } },
				tolerate: "rejected",
			}),
			inside("m"),
			inside("c", "h.agent"),
		],
		STATE,
		[at("m", "0", { status: "rejected" }), at("c", "0")],
	],
	[
		"the test read before a round whose member failed",
		"claimed",
		[
			looped({ test: { at: "start", port: { node: "g/c", port: "go" } } }),
			inside("m"),
			inside("c", "h.agent"),
		],
		STATE,
		[at("c", "0"), at("m", "0", { status: "failed" })],
	],
	[
		"no condition of a find whose member failed",
		"checked",
		[over("find", COND), inside("m"), inside("c", "h.agent")],
		[data("tool.v", "g.items")],
		[at("m", "0", { status: "failed" }), at("c", "0")],
	],
	[
		"the condition of a find whose member rejected",
		"claimed",
		[over("find", COND), inside("m"), inside("c", "h.agent")],
		[data("tool.v", "g.items")],
		[at("m", "0", { status: "rejected" }), at("c", "0")],
	],
	[
		"the state each round's test read",
		"claimed",
		[LOOP_AT_START, inside("m")],
		[data("tool.v", "g.v"), data("agent.go", "g.go")],
		[at("m", "0")],
	],
	[
		"a rejection that a loop started on",
		"claimed",
		[looped({ tolerate: "rejected" }), inside("m")],
		[data("agent.v", "g.v"), data("tool.go", "g.go")],
		[],
	],
])("a group rests on %s", (_, basis, body, edges, inner) => {
	const rows = [{ node: "tool" }, { node: "agent" }, ...inner, { node: "g" }];
	expect(traced([TOOL, AGENT, ...body], edges, rows).last).toBe(basis);
});

test("a loop rests on the state that its test read from a round a resume kept", () => {
	const nodes = [TOOL, LOOP_AT_START, code("g/m")];
	const rows = [{ node: "tool" }, at("m", "0"), at("m", "1"), { node: "g" }];
	const traceAfter = (resumedAfter: number) =>
		traced(nodes, STATE, rows, { resumedAfter }).last;
	expect(traceAfter(2)).toBe("claimed");
	expect(traceAfter(0)).toBe("checked");
});

test.each([
	["checked", "its constant items", "tool.go", {}, "it never started"],
	["claimed", "its constant items", "tool.go", { startedAt: 1 }, "it started"],
	["claimed", "its guard", "agent.v", { startedAt: 1 }, "it started"],
])(
	"a skipped group is %s by %s where the guard is %s",
	(basis, from, guard, started) => {
		const isConstant = from === "its constant items";
		const items = isConstant
			? { in: {}, items: [], cardinality: { exact: 0 } }
			: {};
		const [node = "", port] = guard.split(".");
		const nodes = [
			TOOL,
			AGENT,
			over("find", { ...COND, ...items }),
			inside("m"),
			inside("c"),
		];
		const edges: IrEdge[] = [
			...(isConstant ? [] : [data("tool.v", "g.items")]),
			{ kind: "control", from: { node, port }, to: { node: "g" } },
		];
		const rows: Row[] = [
			{ node: "tool" },
			{ node: "agent" },
			{ node: "g", status: "skipped", ...started },
		];
		expect(traced(nodes, edges, rows).last).toBe(basis);
	},
);

const STATED = { ...OUT, item: TEXT };
const reader = { ...code("g/r", ["a"]) };
const guarded: IrEdge = {
	kind: "control",
	from: { node: "g", port: "item" },
	to: { node: "g/r" },
};
const SKIPPED = { status: "skipped", reason: "a guard" } as const;

test.each<[string, string, IrNode[], IrEdge[], Row[]]>([
	[
		"the accumulator of a fold",
		"checked",
		[FOLD, inside("first", "h.agent"), inside("step"), reader],
		[data("tool.v", "g.items"), data("g.v", "g/r.a")],
		[at("first", "0"), at("r", "1")],
	],
	[
		"the state of a loop, by the name 'item' too",
		"checked",
		[
			looped({ in: STATED, out: STATED, inner: { ...STATED, ...STATUS } }),
			{ ...inside("m"), out: STATED } as IrNode,
			reader,
		],
		[...STATE, data("agent.go", "g.item"), data("g.item", "g/r.a")],
		[at("m", "0"), at("r", "1")],
	],
	[
		"the one state it read",
		"checked",
		[looped(), inside("m"), reader],
		[data("tool.v", "g.v"), data("agent.go", "g.go"), data("g.v", "g/r.a")],
		[at("r", "0")],
	],
	[
		"no member that came before it, when skipped without its state",
		"checked",
		[looped(), inside("m", "h.agent"), reader],
		[...STATE, data("g.index", "g/r.a")],
		[at("m", "0"), at("r", "1", SKIPPED)],
	],
	[
		"no item before its own in a find, when skipped",
		"checked",
		[
			over("find", { ...COND, out: STATED }),
			{ ...inside("m", "h.agent"), out: STATED } as IrNode,
			inside("c"),
			reader,
		],
		[data("tool.v", "g.items"), data("g.item", "g/r.a")],
		[at("m", "0"), at("r", "1", SKIPPED)],
	],
	[
		"the outcome a tolerating loop started on, where a tool gave it",
		"checked",
		[looped({ tolerate: "rejected" }), inside("m"), reader],
		[...STATE, data("g.ok", "g/r.a")],
		[at("r", "0")],
	],
	[
		"the index of a round",
		"checked",
		[looped(), inside("m", "h.agent"), reader],
		[...STATE, data("g.index", "g/r.a")],
		[at("m", "0"), at("r", "1")],
	],
	[
		"the first state of a tolerating loop, by its outcome",
		"claimed",
		[looped({ tolerate: "rejected" }), inside("m"), reader],
		[data("agent.v", "g.v"), data("tool.go", "g.go"), data("g.ok", "g/r.a")],
		[at("r", "0")],
	],
	[
		"a guard on an item, when skipped",
		"claimed",
		[over("map"), inside("m"), reader],
		[data("agent.go", "g.items"), data("g/m.v", "g/r.a"), guarded],
		[at("m", "0"), at("r", "0", SKIPPED)],
	],
	[
		"a round that rejected without the state, when skipped",
		"claimed",
		[looped({ tolerate: "rejected" }), inside("m", "h.agent"), reader],
		[...STATE, data("g.v", "g/r.a")],
		[at("m", "0", { status: "rejected" }), at("r", "1", SKIPPED)],
	],
])("a step in a group rests on %s", (_, basis, body, edges, inner) => {
	const rows = [{ node: "tool" }, { node: "agent" }, ...inner];
	expect(traced([TOOL, AGENT, ...body], edges, rows).last).toBe(basis);
});

test("a trace shows a failed group only where nothing inside it failed", () => {
	const nodes = [
		over("map"),
		inside("m"),
		over("map", {}, "h"),
		{ ...inside("m"), id: "h/m" } as IrNode,
		TOOL,
		code("end", ["a", "b"], { fanin: true }),
	];
	const edges = [
		data("tool.v", "g.items"),
		data("tool.v", "h.items"),
		data("g.ok", "end.a"),
		data("h.ok", "end.b"),
	];
	const failed = { status: "failed", reason: "broke" } as const;
	const rows: Row[] = [
		{ node: "tool" },
		at("m", "0", failed),
		{ node: "g", ...failed },
		{ node: "h/m", expansion: "[0]" },
		{ node: "h", ...failed },
		{ node: "end" },
	];
	expect(traced(nodes, edges, rows).steps.map(([name]) => name)).toEqual([
		"tool",
		"g/m[0]",
		"h/m[0]",
		"h",
		"end",
	]);
});

const nested = (id: string, node: IrNode) => ({ ...node, id }) as IrNode;

test("a step deep in a loop rests on the state of the round before, in its own item", () => {
	const nodes = [
		TOOL,
		AGENT,
		over("map", {}, "f"),
		over(
			"loop",
			{ in: OUT, test: { at: "end", port: { node: "f/m/m", port: "go" } } },
			"f/m",
		),
		nested("f/m/m", TOOL),
		over("map", {}, "f/m/h"),
		nested("f/m/h/m", reader),
	];
	const edges = [
		data("tool.v", "f.items"),
		data("agent.go", "f/m.v"),
		data("agent.go", "f/m.go"),
		data("tool.v", "f/m/h.items"),
		data("f/m.v", "f/m/h/m.a"),
	];
	const rows = [
		{ node: "tool" },
		{ node: "agent" },
		{ node: "f/m/m", expansion: "[1][0]" },
		{ node: "f/m/h/m", expansion: "[1][1][0]" },
	];
	expect(traced(nodes, edges, rows).last).toBe("checked");
});

test("a nested fold rests on its last round alone", () => {
	const fold = {
		members: { first: "f/m/first", step: "f/m/step" },
		first: ["f/m/first"],
	};
	const nodes = [
		TOOL,
		over("map", {}, "f"),
		over("fold", fold, "f/m"),
		nested("f/m/first", AGENT),
		nested("f/m/step", TOOL),
	];
	const edges = [data("tool.v", "f.items"), data("tool.v", "f/m.items")];
	const rows = [
		{ node: "tool" },
		{ node: "f/m/first", expansion: "[1][0]" },
		{ node: "f/m/step", expansion: "[1][1]" },
		{ node: "f/m", expansion: "[1]" },
	];
	expect(traced(nodes, edges, rows).last).toBe("checked");
});

test("a trace classes a loop of 14000 rounds", () => {
	const rounds = 14_000;
	const nodes = [
		TOOL,
		looped({
			cardinality: { upTo: rounds },
			test: { at: "end", port: { node: "g/m", port: "go" } },
		}),
		code("g/m", ["a"]),
	];
	const rows = [
		{ node: "tool" },
		...Array.from({ length: rounds }, (_, i) => at("m", String(i))),
		{ node: "g" },
	];
	const edges = [...STATE, data("g.v", "g/m.a")];
	expect(traced(nodes, edges, rows).last).toBe("checked");
}, 20_000);

test("a trace takes each item of a nested group by itself", () => {
	const nodes = [
		TOOL,
		over("map", {}, "f"),
		over("map", {}, "f/m"),
		nested("f/m/m", TOOL),
	];
	const edges = [data("tool.v", "f.items"), data("tool.v", "f/m.items")];
	const failed = { status: "failed", reason: "broke" } as const;
	const rows: Row[] = [
		{ node: "f/m", expansion: "[0]" },
		{ node: "f/m/m", expansion: "[1][0]", ...failed },
		{ node: "f/m", expansion: "[1]", ...failed },
		{ node: "f/m", expansion: "[2]", ...failed },
	];
	const shown = (of: Row[]) => traced(nodes, edges, of).steps.map(([n]) => n);
	expect(shown([...rows, { node: "f", ...failed }])).toEqual([
		"f/m/m[1][0]",
		"f/m[2]",
		"f",
	]);
	expect(shown(rows)).toEqual(["f/m[2]"]);
});
