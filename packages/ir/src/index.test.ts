import { describe, expect, test } from "bun:test";
import {
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import fanoutFaninLoop from "../fixtures/fanout-fanin-loop.json";
import guards from "../fixtures/guards-and-escalation.json";
import { carrying } from "../fixtures/matchers";
import minimal from "../fixtures/minimal.json";
import {
	CORE_TYPES,
	IR_VERSION,
	irSchema,
	MAESTRO_TYPE,
	MAX_TIMEOUT,
	parseIr,
	readsFrom,
	tokensOf,
} from "./index";

test("token totals weigh named metrics by relative spend and ignore unpriced metrics", () => {
	expect([
		tokensOf({ tokens_in: 20 }),
		tokensOf({ tokens_out: 20 }),
		tokensOf({ tokens_cache_write: 20 }),
		tokensOf({ tokens_cache_read: 20 }),
		tokensOf({ tokens_out: 20, tokens_reasoning: 15, tokens_future: 30 }),
		tokensOf({
			tokens_cache_read: 6_970_000,
			tokens_cache_write: 32_000,
			tokens_out: 7_800,
		}),
	]).toEqual([20, 100, 25, 2, 100, 776_000]);
});

test("a weighted token total rounds to the nearest whole token after summing", () => {
	expect([
		tokensOf({ tokens_cache_read: 4 }),
		tokensOf({ tokens_cache_write: 1, tokens_cache_read: 3 }),
	]).toEqual([0, 2]);
});

const fixturesDir = `${import.meta.dir}/../fixtures`;

// Ajv's raw keywords for "no allowed shape matched", which a plain-words message never names.
const AJV_KEYWORD = /\b(?:oneOf|anyOf)\b/;

test("shared and inline port schemas load as the same inline IR without a table", () => {
	const inline = structuredClone({ ...fanoutFaninLoop, irVersion: "1.3" });
	const shared = {
		...inline,
		schemas: {
			text: { type: "string" },
			flag: { type: "boolean" },
			anything: true,
			nothing: false,
			opaque: { $ref: "https://example.org/authored-schema.json" },
		},
		nodes: inline.nodes.map((n) => ({ ...n })),
		scopes: [{ ...inline.scopes[0], ports: { text: "text" } }],
	};
	Object.assign(inline.nodes[2]?.out ?? {}, {
		anything: true,
		nothing: false,
		opaque: { $ref: "https://example.org/authored-schema.json" },
	});
	Object.assign(shared.nodes[0] ?? {}, { inner: { item: "text" } });
	Object.assign(shared.nodes[1] ?? {}, {
		in: { prompt: "text" },
		out: { text: "text" },
	});
	Object.assign(shared.nodes[2] ?? {}, {
		out: {
			value: { type: "object", properties: { text: { type: "string" } } },
			anything: "anything",
			nothing: "nothing",
			opaque: "opaque",
		},
	});
	Object.assign(shared.nodes[5] ?? {}, { out: { value: "flag" } });
	const loaded: unknown = parseIr(shared);
	const plain: unknown = parseIr(inline);
	expect(loaded).toEqual({ ok: true, ir: inline });
	expect(plain).toEqual({ ok: true, ir: inline });
});

test.each<[string, Mutation]>([
	["/nodes/1/in/prompt", (ir) => (ir.nodes[1].in.prompt = "absent-schema")],
	["/nodes/1/out/text", (ir) => (ir.nodes[1].out.text = "absent-schema")],
	["/nodes/0/inner/item", (ir) => (ir.nodes[0].inner.item = "absent-schema")],
	["/scopes/0/ports/text", (ir) => (ir.scopes[0].ports.text = "absent-schema")],
])(
	"an unknown schema key is refused at port %s with IR.ref and its key",
	(path, mutate) => {
		const diagnostics = rejects(fanoutFaninLoop, (ir) => {
			ir.irVersion = "1.3";
			ir.schemas = { text: { type: "string" } };
			mutate(ir);
		});
		const diagnostic = diagnostics.find((d) => d.path === path);
		expect(diagnostic).toBeDefined();
		expect(diagnostic).toMatchObject({
			code: "IR.ref",
			severity: "error",
			path,
		});
		const words = diagnostic?.message.split(/[\s'"`,:;()]+/) ?? [];
		expect(words).toContain("absent-schema");
	},
);

test.each(readdirSync(fixturesDir).filter((f) => f.endsWith(".json")))(
	"golden fixture %s is accepted",
	async (file) => {
		const ir = await Bun.file(`${fixturesDir}/${file}`).json();
		expect(parseIr(ir)).toEqual({ ok: true, ir });
	},
);

test("an approval that declares an output is refused at its out", async () => {
	const ir = await Bun.file(`${fixturesDir}/approval.json`).json();
	const diagnostics = rejects(ir, (ir) => {
		ir.nodes[3].out = { go: { type: "boolean" } };
	});
	expect(diagnostics).toMatchObject([
		{ code: "IR.schema", path: "/nodes/3/out", node: "each/approve" },
	]);
});

test.each<[string, Mutation, string]>([
	["no prompt", (ir) => delete ir.nodes[3].prompt, "/nodes/3"],
	["an empty prompt", (ir) => (ir.nodes[3].prompt = ""), "/nodes/3/prompt"],
])("an approval with %s is refused", async (_, mutate, path) => {
	const ir = await Bun.file(`${fixturesDir}/approval.json`).json();
	expect(rejects(ir, mutate)).toMatchObject([
		{ code: "IR.schema", path, node: "each/approve" },
	]);
});

const PICK = {
	answerType: { kind: "option", options: ["plain", "bold"] },
	out: { answer: { type: "string" } },
};

test.each<[string, object, string]>([
	["an answer type and no answer port", { ...PICK, out: {} }, "IR.graph"],
	["an answer port and no type", { out: PICK.out }, "IR.graph"],
	[
		"a repeated option",
		{ ...PICK, answerType: { kind: "option", options: ["a", "a"] } },
		"IR.graph",
	],
	[
		"no options and no input port for them",
		{ ...PICK, answerType: { kind: "option" } },
		"IR.ref",
	],
	[
		"a placeholder for no input",
		{ prompt: "Publish {constructor}?" },
		"IR.ref",
	],
	[
		"a placeholder for an artifact",
		{
			prompt: "Publish {text}?",
			in: { text: { [MAESTRO_TYPE]: CORE_TYPES.markdown } },
		},
		"IR.graph",
	],
])("an approval with %s is refused from 1.7", async (_, fields, code) => {
	const ir = await Bun.file(`${fixturesDir}/approval.json`).json();
	ir.irVersion = "1.7";
	const found = rejects(ir, (ir) =>
		ir.nodes.splice(3, 1, { ...ir.nodes[3], ...fields }),
	);
	expect(found).toMatchObject([{ code, node: "each/approve" }]);
});

test("an approval's prompt may name no input before 1.7", async () => {
	const ir = await Bun.file(`${fixturesDir}/approval.json`).json();
	ir.irVersion = "1.6";
	ir.nodes[3].prompt = "rename {id}";
	expect(parseIr(ir)).toEqual({ ok: true, ir });
});

// biome-ignore lint/suspicious/noExplicitAny: mutations deliberately break the IR's types
type Mutation = (ir: any) => void;

function rejects(base: object, mutate: Mutation) {
	const ir = structuredClone(base);
	mutate(ir);
	const result = parseIr(ir);
	if (result.ok) throw new Error("expected the IR to be rejected");
	expect(
		result.diagnostics.filter((d) => d.severity !== "error" || d.hint === ""),
	).toEqual([]);
	return result.diagnostics;
}

test.each<[string, Mutation, string]>([
	[
		"a code node without a worker",
		(ir) => delete ir.nodes[0].worker,
		"/nodes/0",
	],
	[
		"an unknown node kind",
		(ir) => (ir.nodes[0].kind = "repeat"),
		"/nodes/0/kind",
	],
	[
		"a core field on the wrong kind",
		(ir) => (ir.nodes[0].onFail = "failed"),
		"/nodes/0",
	],
	["an unknown top-level field", (ir) => (ir.extra = 1), "/"],
	[
		"a result rule",
		(ir) => (ir.result = { rule: "node", node: "greet" }),
		"/result",
	],
	["a params block", (ir) => (ir.params = { schema: {}, examples: [{}] }), "/"],
	["a code node's purity", (ir) => (ir.nodes[0].pure = true), "/nodes/0"],
	[
		"a group with no members",
		(ir) =>
			(ir.nodes[0] = {
				id: "g",
				kind: "parMap",
				inner: {},
				members: {},
				cardinality: { upTo: 1 },
				onError: "continue",
			}),
		"/nodes/0/members",
	],
	["a bad node id", (ir) => (ir.nodes[0].id = "a//b"), "/nodes/0/id"],
	["a timeout of 0", (ir) => (ir.nodes[0].timeout = 0), "/nodes/0/timeout"],
	[
		"a fractional timeout",
		(ir) => (ir.nodes[0].timeout = 1.5),
		"/nodes/0/timeout",
	],
	[
		"a timeout past the longest timer",
		(ir) => (ir.nodes[0].timeout = MAX_TIMEOUT + 1),
		"/nodes/0/timeout",
	],
	[
		"an unknown edge kind",
		(ir) =>
			ir.edges.push({
				kind: "state",
				from: { node: "greet" },
				to: { node: "greet" },
			}),
		"/edges/0/kind",
	],
	[
		"a guard edge that tolerates",
		(ir) =>
			ir.edges.push({
				kind: "control",
				from: { node: "greet", port: "ok" },
				to: { node: "greet" },
				tolerate: "rejected",
			}),
		"/edges/0",
	],
])("the shape check rejects %s", (_, mutate, path) => {
	const diagnostics = rejects(minimal, mutate);
	expect(diagnostics.every((d) => d.code === "IR.schema")).toBe(true);
	expect(diagnostics.map((d) => d.path)).toContain(path);
});

test("schema diagnostics name the offending property", () => {
	const diagnostics = rejects(minimal, (ir) => (ir.nodes[0].onFail = "failed"));
	expect(diagnostics).toEqual([
		{
			code: "IR.schema",
			severity: "error",
			path: "/nodes/0",
			message: "has unexpected property 'onFail'",
			hint: "Remove 'onFail' from /nodes/0, or correct its spelling",
			node: minimal.nodes[0]?.id,
		},
	]);
});

test("a port name off its pattern gives one diagnostic", () => {
	const diagnostics = rejects(
		minimal,
		(ir) => (ir.nodes[0].out = { "bad name": { type: "string" } }),
	);
	expect(diagnostics.map((d) => d.message)).toEqual([
		expect.stringContaining("must match the pattern"),
	]);
});

test("schema diagnostics skip noise from the branch that failed", () => {
	const diagnostics = rejects(minimal, (ir) => delete ir.nodes[0].worker);
	expect(diagnostics.map((d) => d.message)).toEqual([
		"is missing required property 'worker'",
	]);
});

test.each<[string, Mutation, string, string[], string[]]>([
	[
		"enum lists the allowed values",
		(ir) => (ir.nodes[0].kind = "repeat"),
		"/nodes/0/kind",
		[
			'"code"',
			'"assert"',
			'"approval"',
			'"parMap"',
			'"map"',
			'"find"',
			'"parFind"',
			'"fold"',
			'"loop"',
		],
		[
			"/nodes/0/kind",
			'"code"',
			'"assert"',
			'"approval"',
			'"parMap"',
			'"map"',
			'"find"',
			'"parFind"',
			'"fold"',
			'"loop"',
		],
	],
	[
		"const names the required value",
		(ir) =>
			(ir.edges = [
				{
					kind: "control",
					from: { node: "greet" },
					to: { node: "greet" },
					tolerate: "x",
				},
			]),
		"/edges/0/tolerate",
		['"rejected"'],
		["/edges/0/tolerate", '"rejected"'],
	],
	[
		"oneOf says no allowed shape matched",
		(ir) => {
			ir.nodes[0].kind = "parMap";
			ir.nodes[0].cardinality = { exact: 1, upTo: 1 };
		},
		"/nodes/0/cardinality",
		[],
		["/nodes/0/cardinality", "ir.schema.json", "packages/ir/README.md"],
	],
	[
		"anyOf says no allowed shape matched",
		(ir) => (ir.nodes[0].kind = "repeat"),
		"/nodes/0/kind",
		[],
		["/nodes/0/kind", "ir.schema.json", "packages/ir/README.md"],
	],
	[
		"pattern names the pattern",
		(ir) => (ir.nodes[0].id = "a//b"),
		"/nodes/0/id",
		["'^[A-Za-z0-9_-]+(/[A-Za-z0-9_-]+)*$'"],
		["/nodes/0/id", "'^[A-Za-z0-9_-]+(/[A-Za-z0-9_-]+)*$'"],
	],
	[
		"type names the expected type",
		(ir) => (ir.nodes[0].id = 3),
		"/nodes/0/id",
		["string"],
		["/nodes/0/id", "string"],
	],
])(
	"schema diagnostics say in plain words: %s",
	(_, mutate, path, message, hint) => {
		const diagnostics = rejects(minimal, mutate);
		expect(diagnostics).toContainEqual(
			expect.objectContaining({
				code: "IR.schema",
				path,
				message: carrying(...message),
				hint: carrying(...hint),
			}),
		);
		expect(diagnostics.map((d) => d.message).join("\n")).not.toMatch(
			AJV_KEYWORD,
		);
	},
);

test.each<[string, Mutation, [string, string][]]>([
	[
		"an extra property on the worker",
		(ir) => (ir.nodes[0].worker.foo = 1),
		[["/nodes/0/worker", "'foo'"]],
	],
	[
		"an extra property on the node and a bad codeHash",
		(ir) => {
			ir.nodes[0].foo = 1;
			ir.nodes[0].worker.codeHash = "sha256:0000";
		},
		[["/nodes/0/worker/codeHash", "'^sha256:[0-9a-f]{64}$'"]],
	],
])(
	"schema diagnostics drop unexpected-property noise above an error: %s",
	(_, mutate, expected) => {
		expect(rejects(minimal, mutate)).toMatchObject(
			expected.map(([path, needle]) => ({
				path,
				message: expect.stringContaining(needle),
			})),
		);
	},
);

const SHA = `sha256:${"ab".repeat(32)}`;
const STDLIB = "maestro:stdlib";

const workerSites = [
	["a code node", minimal, "nodes/0/worker"],
	["a group key", guards, "nodes/1/key"],
] as const;

const setWorker =
	(site: string, module: string, codeHash: string): Mutation =>
	(ir) =>
		Object.assign(
			site.split("/").reduce((o, k) => o[k], ir),
			{ module, codeHash },
		);

describe.each(workerSites)("a worker reference on %s", (_, base, site) => {
	test.each([
		["a content hash", "w.ts", SHA],
		["a stdlib version", STDLIB, `${STDLIB}@1.2.3`],
		["a stdlib pre-release and build", STDLIB, `${STDLIB}@1.0.0-rc.1+b.5`],
	])("accepts %s", (_n, module, hash) => {
		const ir: Parameters<Mutation>[0] = structuredClone(base);
		setWorker(site, module, hash)(ir);
		expect(parseIr(ir)).toEqual({ ok: true, ir });
	});

	test.each([
		["a placeholder", "w.ts", "sha256:0000"],
		["uppercase hex", "w.ts", `sha256:${"AB".repeat(32)}`],
		["a missing prefix", "w.ts", "ab".repeat(32)],
		["a stdlib hash on another module", "w.ts", `${STDLIB}@1.2.3`],
		["a content hash on the stdlib module", STDLIB, SHA],
		["a non-semver stdlib version", STDLIB, `${STDLIB}@1.2`],
		["a leading-zero stdlib version", STDLIB, `${STDLIB}@01.2.3`],
	])("rejects %s", (_n, module, hash) => {
		const diagnostics = rejects(base, setWorker(site, module, hash));
		expect(diagnostics.map((d) => [d.code, d.path])).toEqual([
			["IR.schema", `/${site}/codeHash`],
		]);
	});
});

const node = (ir: { nodes: { id: string }[] }, id: string) =>
	ir.nodes.find((n) => n.id === id) as never as Record<string, unknown>;

test.each<[string, Mutation, string, string, string[], string[]]>([
	[
		"a duplicate id",
		(ir) => ir.scopes.push({ id: "best", composition: "x", ports: {} }),
		"SCOPE.duplicate",
		"/scopes/1",
		["'best'"],
		["'best'"],
	],
	[
		"a scope under an undeclared id",
		(ir) => ir.scopes.push({ id: "nowhere/s", composition: "x", ports: {} }),
		"IR.graph",
		"/scopes/1",
		["'nowhere/s'", "'nowhere'"],
		["'nowhere'", "'nowhere/s'"],
	],
	[
		"a node under a node that is not a group",
		(ir) => ir.nodes.push({ id: "best/extra", kind: "fake.task" }),
		"IR.graph",
		"/nodes/8",
		["'best/extra'", "'best'"],
		["'best'", "'best/extra'"],
	],
	[
		"an edge from an unknown node",
		(ir) => (ir.edges[2].from.node = "ghost"),
		"IR.ref",
		"/edges/2",
		["'ghost'"],
		["'ghost'"],
	],
	[
		"an edge into an undeclared port",
		(ir) => (ir.edges[2].to.port = "txt"),
		"IR.ref",
		"/edges/2",
		["'refine/loop'", "'txt'"],
		["'txt'", "'refine/loop'"],
	],
	[
		"an edge from an undeclared port",
		(ir) => (ir.edges[2].from.port = "txt"),
		"IR.ref",
		"/edges/2",
		["'text'", "'txt'"],
		["'txt'", "'text'"],
	],
	[
		"a literal for an undeclared port",
		(ir) => (node(ir, "best").literals = { mode: "first" }),
		"IR.ref",
		"/nodes/2",
		["'best'", "'mode'"],
		["'mode'", "'best'"],
	],
	[
		"a result naming an unknown node",
		(ir) => (ir.result = { node: "ghost" }),
		"IR.ref",
		"/result",
		["'ghost'"],
		["result.node"],
	],
	[
		"an unfed input port",
		(ir) => ir.edges.splice(2, 1),
		"IR.graph",
		"/nodes/3",
		["'text'", "'refine/loop'"],
		["'text'", "'refine/loop'"],
	],
	[
		"an input port fed twice",
		(ir) => (node(ir, "best").literals = { results: [] }),
		"IR.graph",
		"/nodes/2",
		["'results'", "'best'"],
		["'results'", "'best'"],
	],
	[
		"an edge leaving a group body",
		(ir) =>
			(ir.edges[1] = {
				kind: "data",
				from: { node: "topics/draft", port: "text" },
				to: ir.edges[1].to,
			}),
		"IR.graph",
		"/edges/1",
		["'topics/draft'", "'topics'"],
		["'topics'"],
	],
	[
		"an inner port read outside the body",
		(ir) => (ir.edges[2].from = { node: "topics", port: "item" }),
		"IR.ref",
		"/edges/2",
		["'topics'", "'item'"],
		["'item'", "'topics'"],
	],
	[
		"a collect edge that does not start at parMap results",
		(ir) => (ir.edges[2].kind = "collect"),
		"IR.graph",
		"/edges/2",
		["'text'", "'results'"],
		["'results'"],
	],
	[
		"parMap results leaving through a data edge",
		(ir) => (ir.edges[1].kind = "data"),
		"IR.graph",
		"/edges/1",
		["'topics'"],
		['"collect"'],
	],
	[
		"a member outside the group body",
		(ir) => (node(ir, "topics").members = { result: "best" }),
		"IR.graph",
		"/nodes/0",
		["'best'", "'topics'"],
		["'best'", "'topics/'"],
	],
	[
		"a loop with two members",
		(ir) =>
			(node(ir, "refine/loop").members = {
				a: "refine/loop/step",
				b: "refine/loop/done",
			}),
		"IR.graph",
		"/nodes/3",
		["'refine/loop'", `IR ${IR_VERSION}`, "got 2"],
		["'refine/loop'"],
	],
	[
		"a test outside the group body",
		(ir) =>
			(node(ir, "refine/loop").test = {
				at: "end",
				port: { node: "best", port: "value" },
			}),
		"IR.graph",
		"/nodes/3",
		["'best'", "'refine/loop'"],
		["'best'", "'refine/loop/'"],
	],
	[
		"a test on a port that is not a boolean",
		(ir) =>
			(node(ir, "refine/loop").test = {
				at: "end",
				port: { node: "refine/loop/step", port: "text" },
			}),
		"IR.graph",
		"/nodes/3",
		["'refine/loop/step.text'", "'refine/loop'", "boolean"],
		["'refine/loop'", "boolean"],
	],
	[
		"a test at end on a state port",
		(ir) =>
			(node(ir, "refine/loop").test = {
				at: "end",
				port: { node: "refine/loop", port: "ok" },
			}),
		"IR.graph",
		"/nodes/3",
		["'refine/loop.ok'", "'refine/loop'"],
		["'refine/loop'", "test.at", '"start"'],
	],
	[
		"a test at start on a state port that is not a boolean",
		(ir) =>
			(node(ir, "refine/loop").test = {
				at: "start",
				port: { node: "refine/loop", port: "index" },
			}),
		"IR.graph",
		"/nodes/3",
		["'refine/loop.index'", "'refine/loop'", "boolean"],
		["'refine/loop'", "boolean"],
	],
	[
		"a test at start that reads the member through another body node",
		(ir) => (ir.edges[4].from.node = "refine/loop/step"),
		"IR.graph",
		"/nodes/3",
		["'refine/loop/more'", "'refine/loop'", "'refine/loop/step'"],
		["'refine/loop/more'", "'refine/loop'", "test.at", '"end"'],
	],
	[
		"a test at start that reads the member through a nested group",
		(ir) => {
			const text = { type: "string" };
			ir.nodes.push(
				{
					id: "refine/loop/inner",
					kind: "loop",
					cardinality: { upTo: 1 },
					in: { text },
					inner: {
						ok: { type: "boolean" },
						reason: text,
						index: { type: "integer" },
						text,
					},
					out: { text },
					members: { result: "refine/loop/inner/s" },
					test: {
						at: "end",
						port: { node: "refine/loop/inner/s", port: "ok" },
					},
				},
				{
					id: "refine/loop/inner/s",
					kind: "fake.task",
					in: { prompt: text },
					out: { text },
				},
			);
			ir.edges.push(
				{
					kind: "data",
					from: { node: "refine/loop", port: "text" },
					to: { node: "refine/loop/inner", port: "text" },
				},
				{
					kind: "data",
					from: { node: "refine/loop/step", port: "text" },
					to: { node: "refine/loop/inner/s", port: "prompt" },
				},
			);
			ir.edges[5].from = { node: "refine/loop/inner", port: "ok" };
		},
		"IR.graph",
		"/nodes/3",
		["'refine/loop/more'", "'refine/loop'", "'refine/loop/step'"],
		["'refine/loop/more'", "'refine/loop'", "test.at", '"end"'],
	],
	[
		"parMap ports other than item and results",
		(ir) =>
			((node(ir, "topics").out as object as Record<string, object>).extra = {}),
		"IR.graph",
		"/nodes/0",
		["'topics'", "[results]", "[extra, results]"],
		["[results]", "'topics'"],
	],
	[
		"loop state ports that do not mirror the member",
		(ir) =>
			((
				node(ir, "refine/loop/step").out as object as Record<string, object>
			).notes = {}),
		"IR.graph",
		"/nodes/3",
		[
			"'refine/loop'",
			"[index, notes, ok, reason, text]",
			"[index, ok, reason, text]",
		],
		["[index, notes, ok, reason, text]", "'refine/loop'"],
	],
	[
		"literal items with an items port",
		(ir) => (node(ir, "topics").in = { items: {} }),
		"IR.graph",
		"/nodes/0",
		["'topics'", "[]", "[items]"],
		["[]", "'topics'"],
	],
	[
		"an exact cardinality that disagrees with the items",
		(ir) => (node(ir, "topics").cardinality = { exact: 2 }),
		"IR.graph",
		"/nodes/0",
		["'topics'", "{ exact: 3 }"],
		["'topics'", "{ exact: 3 }"],
	],
	[
		"an exact cardinality on a loop",
		(ir) => (node(ir, "refine/loop").cardinality = { exact: 2 }),
		"IR.graph",
		"/nodes/3",
		["'refine/loop'", "{ upTo: N }"],
		["'refine/loop'", "{ upTo: N }"],
	],
	[
		"a cycle",
		(ir) =>
			ir.edges.push({
				kind: "control",
				from: { node: "refine/loop" },
				to: { node: "best" },
			}),
		"IR.graph",
		"/edges",
		["best -> text -> refine/loop -> best"],
		[],
	],
	[
		"a cycle through a group body",
		(ir) =>
			ir.edges.push({
				kind: "control",
				from: { node: "best" },
				to: { node: "topics/draft" },
			}),
		"IR.graph",
		"/edges",
		["topics -> best -> topics"],
		[],
	],
	[
		"a result node inside a group body",
		(ir) => (ir.result = { node: "topics/draft" }),
		"IR.graph",
		"/result",
		["'topics/draft'"],
		["result.node", "'topics'"],
	],
])("the graph check rejects %s", (_, mutate, code, path, message, hint) => {
	expect(rejects(fanoutFaninLoop, mutate)).toContainEqual(
		expect.objectContaining({
			code,
			path,
			message: carrying(...message),
			hint: carrying(...hint),
		}),
	);
});

test.each<[string, object, Mutation, string, string | undefined]>([
	[
		"a schema error inside a node",
		minimal,
		(ir) => (ir.nodes[0].kind = "repeat"),
		"/nodes/0/kind",
		minimal.nodes[0]?.id,
	],
	[
		"a schema error on a node's unreadable id",
		minimal,
		(ir) => (ir.nodes[0].id = 3),
		"/nodes/0/id",
		undefined,
	],
	[
		"a graph error on a node",
		fanoutFaninLoop,
		(ir) => ir.edges.splice(2, 1),
		"/nodes/3",
		"refine/loop",
	],
	[
		"a graph error on a scope",
		fanoutFaninLoop,
		(ir) => ir.scopes.push({ id: "best/s", composition: "x", ports: {} }),
		"/scopes/1",
		undefined,
	],
])(
	"a diagnostic names the node its path points into: %s",
	(_, base, mutate, path, node) => {
		const found = rejects(base, mutate).filter((d) => d.path === path);
		expect(found).not.toEqual([]);
		expect(found.filter((d) => d.node !== node)).toEqual([]);
	},
);

test.each<[string, string[], string[], Mutation, object]>([
	[
		"/scopes/1/pack",
		["1.0", "1.1"],
		["1.2", "1.3", "1.4", "1.5", "1.6", "1.7"],
		(ir) =>
			ir.scopes.push({
				id: "extra",
				composition: "extra",
				pack: "fixtures",
				ports: {},
			}),
		{},
	],
	[
		"/schemas",
		["1.0", "1.1", "1.2"],
		["1.3", "1.4", "1.5", "1.6", "1.7"],
		(ir) => (ir.schemas = {}),
		{},
	],
	[
		"/schemas",
		["1.0", "1.1", "1.2"],
		["1.3", "1.4", "1.5", "1.6", "1.7"],
		(ir) => (ir.schemas = { text: { type: "string" } }),
		{},
	],
	[
		"/nodes/1/in/prompt",
		["1.0", "1.1", "1.2"],
		["1.3", "1.4", "1.5", "1.6", "1.7"],
		(ir) => (ir.nodes[1].in.prompt = "text"),
		{ schemas: { text: { type: "string" } } },
	],
	[
		"/nodes/1/out/text",
		["1.0", "1.1", "1.2"],
		["1.3", "1.4", "1.5", "1.6", "1.7"],
		(ir) => (ir.nodes[1].out.text = "text"),
		{ schemas: { text: { type: "string" } } },
	],
	[
		"/nodes/0/inner/item",
		["1.0", "1.1", "1.2"],
		["1.3", "1.4", "1.5", "1.6", "1.7"],
		(ir) => (ir.nodes[0].inner.item = "text"),
		{ schemas: { text: { type: "string" } } },
	],
	[
		"/scopes/0/ports/text",
		["1.0", "1.1", "1.2"],
		["1.3", "1.4", "1.5", "1.6", "1.7"],
		(ir) => (ir.scopes[0].ports.text = "text"),
		{ schemas: { text: { type: "string" } } },
	],
	[
		"/nodes/8",
		["1.0", "1.1", "1.2", "1.3"],
		["1.4", "1.5", "1.6", "1.7"],
		(ir) => ir.nodes.push({ id: "hold", kind: "approval", prompt: "Go?" }),
		{},
	],
	[
		"/scopes/0/fixed",
		["1.0", "1.1", "1.2", "1.3", "1.4", "1.5"],
		["1.6", "1.7"],
		(ir) => (ir.scopes[0].fixed = ["rounds"]),
		{},
	],
	[
		"/nodes/8/answerType",
		["1.4", "1.5", "1.6"],
		["1.7"],
		(ir) =>
			ir.nodes.push({
				id: "hold",
				kind: "approval",
				prompt: "Go?",
				answerType: { kind: "text" },
				out: { answer: { type: "string" } },
			}),
		{},
	],
])(
	"field %s is refused below its minor and accepted from its minor onward",
	(path, older, supported, mutate, acceptedFields) => {
		const ir = structuredClone(fanoutFaninLoop);
		mutate(ir);
		const schemaError = expect.objectContaining({
			code: "IR.schema",
			severity: "error",
			path,
		});
		const refusal = {
			ok: false as const,
			diagnostics: expect.arrayContaining([schemaError]),
		};
		const refused = older.map((irVersion) => parseIr({ ...ir, irVersion }));
		expect(refused).toEqual(older.map(() => refusal));
		const accepted = supported.map(
			(irVersion) => parseIr({ ...ir, ...acceptedFields, irVersion }).ok,
		);
		expect(accepted).toEqual(supported.map(() => true));
	},
);

test("readsFrom accepts a numeric minor at or above the threshold", () => {
	expect(readsFrom("1.10", 5)).toBe(true);
	expect(readsFrom("1.5", 5)).toBe(true);
	expect(readsFrom("1.4", 5)).toBe(false);
});

test.each(["0.0", "2.0", "1.8"])(
	"unsupported version %s gets IR.version alone even with newer fields and a broken shape",
	(irVersion) => {
		const result = parseIr({
			...fanoutFaninLoop,
			irVersion,
			schemas: {},
			scopes: [
				{
					id: "extra",
					composition: "extra",
					pack: "fixtures",
					ports: { text: "text" },
				},
			],
			nodes: "not an array",
		});
		expect(result.ok).toBe(false);
		if (result.ok) return;
		expect(
			result.diagnostics.map(({ code, path }) => ({ code, path })),
		).toEqual([{ code: "IR.version", path: "/irVersion" }]);
	},
);

const withVersion = (irVersion: unknown) => ({ ...minimal, irVersion });

test("an unknown major version is rejected with a clear error", () => {
	expect(parseIr(withVersion("2.0"))).toEqual({
		ok: false,
		diagnostics: [
			{
				code: "IR.version",
				severity: "error",
				path: "/irVersion",
				message:
					"IR version 2.0 has major version 2, and this reader supports major version 1 only",
				hint: "Re-emit the IR with an emitter that targets IR 1.x, or use a maestro that reads IR 2.x",
			},
		],
	});
});

test("a newer minor version than the reader knows is rejected", () => {
	const result = parseIr(withVersion("1.8"));
	if (result.ok) throw new Error("expected a refusal");
	expect(result.diagnostics[0]?.code).toBe("IR.version");
	expect(result.diagnostics[0]?.message).toBe(
		"IR version 1.8 is newer than this maestro reads (1.7). It was emitted by a newer SDK, for example one bundled in a pack",
	);
	expect(result.diagnostics[0]?.hint).toBe(
		"Upgrade maestro to a version that reads IR 1.8, or re-emit the IR with an SDK that targets IR 1.7",
	);
});

test.each([[undefined], ["1"], [1], ["v1.0"]])(
	"a missing or malformed version %p is rejected before the shape is checked",
	(irVersion) => {
		const result = parseIr({ irVersion, nodes: "not even close" });
		if (result.ok) throw new Error("expected a refusal");
		expect(result.diagnostics.map((d) => d.code)).toEqual(["IR.version"]);
	},
);

test("a code node may carry a timeout of whole milliseconds", () => {
	for (const timeout of [1, MAX_TIMEOUT]) {
		const node = { ...minimal.nodes[0], timeout };
		expect(parseIr({ ...minimal, nodes: [node] }).ok).toBe(true);
	}
});

test("the schema accepts exactly the versions this reader reads, 1.0 and 1.1 among them", () => {
	// The schema pins accepted versions, so it and IR_VERSION are bumped together.
	expect(irSchema.properties.irVersion.enum.at(-1)).toBe(IR_VERSION);
	expect(parseIr(withVersion("1.0")).ok).toBe(true);
	expect(parseIr(withVersion("1.1")).ok).toBe(true);
});

test("an independent reader with no maestro code parses the fan-out, fan-in and loop IR", () => {
	// Acceptance evidence: a missing python3 must fail this test, never skip it.
	const python = Bun.which("python3");
	if (!python)
		throw new Error("python3 is required for the independent reader test");
	const reader = Bun.spawnSync([
		python,
		"-I",
		`${import.meta.dir}/../test/read_ir.py`,
		`${fixturesDir}/fanout-fanin-loop.json`,
	]);
	expect(reader.stderr.toString()).toBe("");
	expect(reader.stdout.toString()).toBe(
		[
			"fan-out: parMap topics, exactly 3 members, each result=topics/draft",
			"loop: refine/loop, up to 2 iterations, each result=refine/loop/step, tested at start on refine/loop/more.value, tolerating rejected",
			"fan-in: topics.results -> best.results (reducer)",
			"order: topics -> best -> text -> refine/loop",
			"",
		].join("\n"),
	);
});

describe("a fold", () => {
	const text = { type: "string" };
	const fold = {
		irVersion: IR_VERSION,
		composition: { id: "merge", version: "0.1.0", pack: "fixtures" },
		emitter: { name: "hand", version: "1" },
		scopes: [],
		nodes: [
			{
				id: "fold",
				kind: "fold",
				items: ["a", "b"],
				cardinality: { upTo: 2 },
				inner: {
					item: text,
					index: { type: "integer" },
					ok: { type: "boolean" },
					reason: text,
					text,
				},
				out: { text },
				members: { first: "fold/first/seed", step: "fold/step/add" },
				first: ["fold/first/seed"],
			},
			{
				id: "fold/first/seed",
				kind: "fake.task",
				in: { prompt: text },
				out: { text },
			},
			{
				id: "fold/step/add",
				kind: "fake.task",
				in: { prompt: text, acc: text },
				out: { text },
			},
		],
		edges: [
			{
				kind: "data",
				from: { node: "fold", port: "item" },
				to: { node: "fold/first/seed", port: "prompt" },
			},
			{
				kind: "data",
				from: { node: "fold", port: "item" },
				to: { node: "fold/step/add", port: "prompt" },
			},
			{
				kind: "data",
				from: { node: "fold", port: "text" },
				to: { node: "fold/step/add", port: "acc" },
			},
		],
		result: { node: "fold" },
	};

	test("is accepted with a first and a step member", () => {
		expect(parseIr(fold).ok).toBe(true);
	});

	test.each<[string, Mutation, string]>([
		[
			"a step member",
			(ir) => delete ir.nodes[0].members.step,
			"/nodes/0/members",
		],
		["its first phase", (ir) => delete ir.nodes[0].first, "/nodes/0"],
	])("without %s fails the shape check", (_, mutate, at) => {
		const diagnostics = rejects(fold, mutate);
		expect(diagnostics.map((d) => [d.code, d.path])).toContainEqual([
			"IR.schema",
			at,
		]);
	});

	test.each<[string, Mutation, string[], string[]]>([
		[
			"a first phase that reads the accumulator",
			(ir) => (ir.edges[0].from.port = "text"),
			["'fold/first/seed'", "'fold.text'", "'fold'"],
			["'fold/first/seed'", "'fold'"],
		],
		[
			"a step that reads the first phase",
			(ir) => (ir.edges[2].from = { node: "fold/first/seed", port: "text" }),
			["'fold/step/add'", "'fold'", "'fold/first/seed'"],
			["'fold'"],
		],
		[
			"a first phase that lists the step",
			(ir) => ir.nodes[0].first.push("fold/step/add"),
			["'fold'", "'fold/first/seed'", "'fold/step/add'"],
			["'fold'"],
		],
		[
			"members whose out ports differ",
			(ir) => (ir.nodes[1].out = { text, notes: text }),
			["'fold'", "[notes, text]", "[text]"],
			["'fold/first/seed'", "'fold/step/add'"],
		],
	])("rejects %s", (_, mutate, message, hint) => {
		expect(rejects(fold, mutate)).toContainEqual(
			expect.objectContaining({
				code: "IR.graph",
				path: "/nodes/0",
				message: carrying(...message),
				hint: carrying(...hint),
			}),
		);
	});
});

test.each(["find", "parFind"])(
	"a %s without cond fails the shape check",
	(kind) => {
		const diagnostics = rejects(guards, (ir) => {
			ir.nodes[4].kind = kind;
			delete ir.nodes[4].cond;
		});
		expect(diagnostics.map((d) => [d.code, d.path])).toContainEqual([
			"IR.schema",
			"/nodes/4",
		]);
	},
);

test("packing ir omits the matcher module and carries no bun:test import", () => {
	const dir = mkdtempSync(join(tmpdir(), "ir-pack-"));
	try {
		const pkgDir = resolve(import.meta.dir, "..");
		const pack = Bun.spawnSync(
			["bun", "pm", "pack", "--destination", dir, "--quiet"],
			{ cwd: pkgDir },
		);
		expect(pack.exitCode).toBe(0);
		const tgz = pack.stdout.toString().trim();
		const list = Bun.spawnSync(["tar", "-tzf", tgz]);
		expect(list.exitCode).toBe(0);
		const entries = list.stdout.toString().trim().split("\n");
		expect(entries).not.toContain("package/fixtures/matchers.ts");

		const unpacked = join(dir, "unpacked");
		mkdirSync(unpacked);
		expect(Bun.spawnSync(["tar", "-xzf", tgz, "-C", unpacked]).exitCode).toBe(
			0,
		);
		const bunTestImports = entries
			.filter((entry) => entry.endsWith(".ts") || entry.endsWith(".js"))
			.filter((entry) =>
				/\b(?:from|import)\s*\(?\s*["']bun:test["']/.test(
					readFileSync(join(unpacked, entry), "utf8"),
				),
			);
		expect(bunTestImports).toEqual([]);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
