import { describe, expect, test } from "bun:test";
import {
	CORE_TYPES,
	type HostNode,
	type JsonSchema,
	MAESTRO_TYPE,
	settledSchema,
} from "@maestro/ir";
import { carrying } from "@maestro/ir/fixtures/matchers";
import { layered, parseLayer, valuesLayer } from "../config";
import type { NodeKind } from "../host";
import {
	code,
	composeWith,
	DATA_ROOT,
	data,
	fakeHost,
	golden,
	irOf,
} from "./fixtures/support";
import type { ComposeInput } from "./index";

const STRING = { type: "string" };
const NUMBER = { type: "number" };
const marked = (type: string, rest: object = {}) => ({
	[MAESTRO_TYPE]: type,
	...rest,
});

const failures = async (...args: Parameters<typeof composeWith>) => {
	const result = await composeWith(...args);
	return result.ok ? [] : result.diagnostics;
};

const edge = (from: object, to: object, over: object = {}) =>
	failures(
		irOf(
			[
				code("a", "a", { out: { v: from } }),
				code("b", "b", { in: { v: to }, ...over }),
			],
			[data("a", "b", "v")],
		),
	);

describe("edge types", () => {
	test.each([
		["the same type", STRING, STRING],
		["an integer into a number", { type: "integer" }, NUMBER],
		["an untyped side", {}, NUMBER],
		[
			"differing enums and annotations",
			{ type: "string", enum: ["a"] },
			{ type: "string", enum: ["b"], description: "d" },
		],
		[
			"differing required and extra properties",
			{ type: "object", properties: { k: STRING, x: STRING }, required: ["k"] },
			{
				type: "object",
				properties: { k: STRING },
				additionalProperties: false,
			},
		],
		["a marker into an untyped port", marked(CORE_TYPES.file), {}],
		[
			"one marker over differing content",
			marked(CORE_TYPES.file, STRING),
			marked(CORE_TYPES.file, NUMBER),
		],
	])("accept %s", async (_, from, to) => {
		expect(await edge(from, to)).toEqual([]);
	});

	test.each([
		["another type", STRING, NUMBER, ""],
		["a number into an integer", NUMBER, { type: "integer" }, ""],
		[
			"other items",
			{ type: "array", items: STRING },
			{ type: "array", items: NUMBER },
			" at /items",
		],
		[
			"a shared property of another type",
			{ type: "object", properties: { k: STRING } },
			{ type: "object", properties: { k: NUMBER } },
			" at /properties/k",
		],
		[
			"a shared property of another type under a key holding ~ and /",
			{ type: "object", properties: { "a~b/c": STRING } },
			{ type: "object", properties: { "a~b/c": NUMBER } },
			" at /properties/a~0b~1c",
		],
		["another marker", marked(CORE_TYPES.file), marked(CORE_TYPES.dir), ""],
		["a marker into a plain type", marked(CORE_TYPES.file), STRING, ""],
		[
			"JSON file content of another type",
			marked(CORE_TYPES.jsonFile, { properties: { k: STRING } }),
			marked(CORE_TYPES.jsonFile, { properties: { k: NUMBER } }),
			" at /properties/k",
		],
	])("reject %s", async (_, from, to, at) => {
		const [found, ...rest] = await edge(from, to);
		expect(rest).toEqual([]);
		expect(found?.code).toBe("TYPE.edge");
		expect(found?.message).toEndWith(`is expected${at}`);
	});

	test("checks a data edge into a fan-in input against the settled value (ADR 0006)", async () => {
		const fanin = (value: JsonSchema) =>
			edge(STRING, settledSchema(value), { fanin: true });
		expect(await fanin(STRING)).toEqual([]);
		expect((await fanin(NUMBER)).map((d) => d.code)).toEqual(["TYPE.edge"]);
	});

	test("checks a guard's source port is a boolean", async () => {
		const guard = (out: object) =>
			failures(
				irOf(
					[code("a", "a", { out: { v: out } }), code("b", "b")],
					[
						{
							kind: "control",
							from: { node: "a", port: "v" },
							to: { node: "b" },
						},
					],
				),
			);
		expect(await guard({ type: "boolean" })).toEqual([]);
		expect((await guard(STRING)).map((d) => d.message)).toEqual([
			"edge from 'a.v' to 'the guard of b' carries string where boolean is expected",
		]);
	});

	test("rejects a marker the artifact walker cannot reach", async () => {
		const out = { v: { anyOf: [marked(CORE_TYPES.file)] } };
		const [found] = await failures(irOf([code("a", "a", { out })]));
		expect(found?.code).toBe("TYPE.marker");
		expect(found?.path).toBe("/nodes/0/out/v/anyOf/0");
	});

	test("reports escaped schema positions under property keys", async () => {
		const out = {
			v: {
				properties: {
					"property~1/name": { anyOf: [marked(CORE_TYPES.file)] },
				},
			},
		};
		const result = await composeWith(irOf([code("a", "a", { out })]));
		expect(result.ok).toBe(false);
		const diagnostics = result.ok ? [] : result.diagnostics;
		expect(diagnostics.map((d) => [d.code, d.path])).toEqual([
			["TYPE.marker", "/nodes/0/out/v/properties/property~01~1name/anyOf/0"],
		]);
	});

	test("rejects a node kind no installed host registers", async () => {
		const [found] = await failures(irOf([{ id: "a", kind: "other.task" }]));
		expect(found?.code).toBe("HOST.kind");
	});
});

describe("host nodes", () => {
	const INTEGER = { type: "integer" };
	const fixed = fakeHost({
		types: ["fake.handle"],
		kinds: [
			{
				...fakeHost().kinds[0],
				name: "fake.fixed",
				config: { type: "object", properties: { retries: INTEGER } },
				ports: (n: HostNode) => {
					const { retries = 0 } = n.config ?? {};
					if (!Number.isInteger(retries))
						throw new Error(`retries ${retries} is no integer`);
					return {
						in: { prompt: STRING },
						out: { text: STRING, count: INTEGER },
					};
				},
			} as NodeKind,
		],
	});
	const node = (over: object = {}) => ({
		id: "t",
		kind: "fake.fixed",
		in: { prompt: STRING },
		literals: { prompt: "p" },
		out: { text: STRING, count: NUMBER },
		...over,
	});
	const found = async (over: object) =>
		(await failures(irOf([node(over)]), { hosts: [fixed] })).map((d) => [
			d.code,
			d.message,
		]);

	test("accept a node whose config and ports match its kind's, by the edge rule", async () => {
		expect(await found({ config: { retries: 2 } })).toEqual([]);
	});

	test.each([
		[
			"a config off the kind's schema",
			{ config: { retries: "x" } },
			"HOST.config",
			"config 'retries' of node 't' must be integer",
		],
		[
			"a port the IR lacks",
			{ in: {}, literals: {} },
			"HOST.ports",
			"node 't' lacks in port 'prompt', which kind 'fake.fixed' gives it",
		],
		[
			"a port the kind lacks",
			{ out: { text: STRING, count: INTEGER, extra: STRING } },
			"HOST.ports",
			"node 't' has out port 'extra', which kind 'fake.fixed' does not give it",
		],
		[
			"a port of another type",
			{ out: { text: NUMBER, count: INTEGER } },
			"HOST.ports",
			"out port 'text' of node 't' is number where kind 'fake.fixed' gives string",
		],
	])("reject %s", async (_, over, code, message) => {
		expect(await found(over)).toEqual([[code, message]]);
	});

	test("a ports() that throws is a HOST.ports error naming the host", async () => {
		const throwing = fakeHost({
			kinds: [
				{
					...fakeHost().kinds[0],
					ports: () => {
						throw new Error("down");
					},
				} as NodeKind,
			],
		});
		const diagnostics = await failures(irOf([node({ kind: "fake.task" })]), {
			hosts: [throwing],
		});
		expect(diagnostics).toMatchObject([
			{ code: "HOST.ports", message: carrying("'fake'", "'t'", "down") },
		]);
	});

	test("reject a type no one installed owns, and accept core's, an installed host's and a marker-shaped value", async () => {
		const out = {
			mine: marked("fake.handle"),
			core: { type: "array", items: marked(CORE_TYPES.file) },
			other: marked("other.thing"),
			value: { type: "object", default: marked("other.value") },
		};
		const ir = irOf([code("a", "a", { out })]);
		const diagnostics = await failures(ir, { hosts: [fixed] });
		expect(diagnostics).toMatchObject([
			{
				code: "TYPE.owner",
				message: carrying("'other.thing'", "/nodes/0/out/other"),
			},
		]);
	});
});

describe("config", () => {
	const ir = async () => {
		const base = await golden("fanout-fanin-loop.json");
		return {
			...base,
			scopes: base.scopes.map((scope) => ({ ...scope, pack: "demo" })),
		};
	};
	const unused = fakeHost({
		name: "other",
		kinds: [],
		config: { other: { type: "object", required: ["x"] } },
	});
	const packs = { demo: { greet: ["name", "loud"] } };
	const configOf = (values: Record<string, unknown>) =>
		layered([
			valuesLayer({ dataRoot: DATA_ROOT, ...values }, { layer: "user" }),
		]);
	const found = async (
		values: Record<string, unknown>,
		over: Partial<ComposeInput> = {},
	) =>
		failures(await ir(), {
			config: configOf(values),
			core: {
				dataRoot: STRING,
				core: { type: "object", additionalProperties: false },
			},
			hosts: [fakeHost(), unused],
			packs,
			...over,
		});
	const requiring = fakeHost({
		config: { fake: { type: "object", required: ["retries"] } },
	});

	test.each<
		[string, Record<string, unknown>, string, string[], Partial<ComposeInput>?]
	>([
		[
			"an unclaimed key near a claimed one",
			{ fak: {} },
			"CFG.unclaimed",
			["'fak'", "'fake'"],
		],
		["an unclaimed key", { zzzzz: {} }, "CFG.unclaimed", ["'zzzzz'"]],
		[
			"a key under a pack that names none of its compositions",
			{ demo: { gret: {} } },
			"CFG.unclaimed",
			["'demo.gret'", "'demo.greet'"],
		],
		[
			"a key under a composition that names none of its params",
			{ demo: { greet: { nmae: "x" } } },
			"CFG.unclaimed",
			["'demo.greet.nmae'", "'demo.greet.name'"],
		],
		[
			"a pack's value that is not a mapping",
			{ demo: 3 },
			"CFG.schema",
			["'demo'"],
		],
		[
			"a used host's namespace off its schema",
			{ fake: { retries: "x" } },
			"CFG.schema",
			[],
		],
		["a core namespace off its schema", { core: { x: 1 } }, "CFG.schema", []],
		[
			"a used host's absent namespace that requires a key",
			{},
			"CFG.schema",
			["'fake'"],
			{ hosts: [requiring] },
		],
		[
			"a composition named like an inherited property",
			{ demo: { constructor: { a: 1 } } },
			"CFG.unclaimed",
			["'demo.constructor'"],
		],
		[
			"a pack whose id a host's namespace claims",
			{},
			"CFG.claim",
			["'fake'"],
			{ packs: { ...packs, fake: {} } },
		],
	])("rejects %s", async (_, values, want, hint, over = {}) => {
		expect(await found(values, over)).toMatchObject([
			{ code: want, hint: carrying(...hint) },
		]);
	});

	test("a short unclaimed key is too far from a claimed one to suggest it", async () => {
		const diagnostics = await found({ fa: {} });
		expect(diagnostics[0]?.hint).not.toContain("'fake'");
		expect(diagnostics).toMatchObject([
			{ code: "CFG.unclaimed", hint: carrying("'fa'") },
		]);
	});

	test("accepts a pack's composition params, and ignores the namespace of a host the graph does not use (D-24)", async () => {
		expect(await found({ demo: { greet: { name: "x" } }, other: {} })).toEqual(
			[],
		);
	});

	test("refuses a -c key under a composition the concert does not use, and ignores the same key from a file or preset", async () => {
		const reach = {
			demo: { other: ["x"], "refine-until-done": ["x"] },
		};
		const via = async (key: string, origin: Parameters<typeof parseLayer>[1]) =>
			failures(await ir(), {
				packs: reach,
				config: layered([
					parseLayer(`demo:\n  ${key}:\n    x: 1\ndataRoot: /data\n`, origin),
				]),
			});
		const flag = {
			layer: "flag",
			flag: "-c demo.other.x=1",
			key: "demo.other.x",
			base: "/w",
		} as const;
		expect(await via("other", flag)).toMatchObject([
			{
				code: "CFG.unreached",
				message: carrying("'demo.other'", "-c demo.other.x"),
				hint: carrying("'other'"),
			},
		]);
		expect(await via("refine-until-done", flag)).toEqual([]);
		for (const layer of ["workspace" as const, "preset" as const])
			expect(await via("other", { layer, file: "/w/c.yaml" })).toEqual([]);
	});

	test("reaches a composition, the root included, by its declaring pack, not by its name alone", async () => {
		const packs = {
			demo: { "refine-until-done": ["x"] },
			rival: { "refine-until-done": ["x"], "fanout-fanin-loop": ["x"] },
			fixtures: { "fanout-fanin-loop": ["x"] },
		};
		const flag = (key: string) =>
			parseLayer(
				`${key.split(".")[0]}:\n  ${key.split(".")[1]}:\n    x: 1\ndataRoot: /data\n`,
				{
					layer: "flag",
					flag: `-c ${key}=1`,
					key,
					base: "/w",
				},
			);
		const via = async (key: string) =>
			(await failures(await ir(), { packs, config: layered([flag(key)]) })).map(
				(d) => d.code,
			);
		expect(await via("demo.refine-until-done.x")).toEqual([]);
		expect(await via("rival.refine-until-done.x")).toEqual(["CFG.unreached"]);
		expect(await via("fixtures.fanout-fanin-loop.x")).toEqual([]);
		expect(await via("rival.fanout-fanin-loop.x")).toEqual(["CFG.unreached"]);
	});

	test("a scope without a pack reaches its composition in any pack", async () => {
		const pristine = await golden("fanout-fanin-loop.json");
		const packs = {
			rival: { "refine-until-done": ["x"], unused: ["x"] },
		};
		const flag = (id: string) =>
			parseLayer(`rival:\n  ${id}:\n    x: 1\ndataRoot: /data\n`, {
				layer: "flag",
				flag: `-c rival.${id}.x=1`,
				key: `rival.${id}.x`,
				base: "/w",
			});
		const via = async (id: string) =>
			(await failures(pristine, { packs, config: layered([flag(id)]) })).map(
				(d) => d.code,
			);
		expect(await via("refine-until-done")).toEqual([]);
		expect(await via("unused")).toEqual(["CFG.unreached"]);
	});

	test("warns of a -c key a use overrides, naming the compositions that use it, and of no other key nor layer", async () => {
		const scope = (id: string, composition: string, fixed?: string[]) => ({
			id,
			composition,
			pack: "demo",
			ports: {},
			...(fixed && { fixed }),
		});
		const base = await ir();
		const root = `${base.composition.pack}.${base.composition.id}`;
		const nested = {
			...base,
			irVersion: "1.6",
			scopes: [
				...base.scopes,
				scope("outer", "middle"),
				scope("outer/deep", "inner", ["b", "a"]),
				scope("outer/free", "inner"),
				scope("outer/free/leaf", "inner", ["b"]),
				scope("direct", "inner", ["a"]),
				{ ...scope("rival", "inner", ["c"]), pack: "rival" },
			],
		};
		const flag = {
			layer: "flag",
			flag: "-c demo=x",
			key: "demo",
			base: "/w",
		} as const;
		const via = async (
			text: string,
			origin: Parameters<typeof parseLayer>[1] = flag,
		) => {
			const result = await composeWith(nested, {
				packs: { demo: { inner: ["a", "b", "c"], middle: ["a"] } },
				config: layered([parseLayer(`${text}\ndataRoot: /data\n`, origin)]),
			});
			if (!result.ok) throw new Error(JSON.stringify(result.diagnostics));
			return result.plan.diagnostics;
		};
		expect(
			await via(
				"demo:\n  middle: { a: 1 }\n  inner:\n    a: 1\n    b: 1\n    c: 1",
			),
		).toMatchObject([
			{
				code: "CFG.fixed",
				severity: "warning",
				message: carrying(
					"'demo.inner.b'",
					"where demo.inner, demo.middle sets",
				),
				hint: carrying("Drop the -c"),
			},
			{
				code: "CFG.fixed",
				severity: "warning",
				message: carrying("'demo.inner.a'", `where demo.middle, ${root} sets`),
			},
		]);
		expect(await via("demo:\n  inner: { c: 1 }")).toEqual([]);
		for (const layer of ["workspace" as const, "preset" as const])
			expect(
				await via("demo:\n  inner: { a: 1 }", { layer, file: "/w/c.yaml" }),
			).toEqual([]);
		const recorded = {
			...flag,
			concert: "7f3c2a",
			fix: { value: "Set that key", text: "Perform anew" },
		};
		expect(await via("demo:\n  inner: { a: 1 }", recorded)).toMatchObject([
			{ hint: carrying("-c demo.inner.a=!delete") },
		]);
	});

	test("locates a config error at the file and line that set the key", async () => {
		const layer = parseLayer(
			"demo:\n  greet:\n    nmae: x\ndataRoot: /data\n",
			{
				file: "/w/.maestro/config.yaml",
				layer: "workspace",
			},
		);
		const diagnostics = await failures(await ir(), {
			config: layered([layer]),
			packs,
		});
		expect(diagnostics).toMatchObject([
			{
				message: carrying("'demo.greet.nmae'", "'demo.greet'"),
				source: { file: "/w/.maestro/config.yaml", line: 3 },
			},
		]);
	});
});
