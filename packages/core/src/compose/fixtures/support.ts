import { resolve } from "node:path";
import { type Ir, parseIr, TS_RUNTIME } from "@maestro/ir";
import type { Host, NodeKind } from "../../host";
import type { CodeEntry, KeyFunction, LoadCode } from "../../node";
import { type ComposeInput, compose } from "../index";

const GOLDEN = resolve(import.meta.dir, "../../../../ir/fixtures");
const TEST_MODULE = "test.ts";
const STDLIB_MODULE = "maestro:stdlib";

const kind = (name: string): NodeKind => ({
	name,
	config: { type: "object" },
	ports: (node) => ({ in: node.in ?? {}, out: node.out ?? {} }),
	execute: () => Promise.reject(new Error("compose starts no host node")),
	cancel: () => Promise.resolve(),
});

export function fakeHost(over: Partial<Host> = {}): Host {
	return {
		name: "fake",
		kinds: [kind("fake.task"), kind("fake.check")],
		types: [],
		config: {
			fake: { type: "object", properties: { retries: { type: "integer" } } },
		},
		validate: () => [],
		bounds: () => ({}),
		environment: () => ({}),
		...over,
	};
}

const unset = (name: string) => () => {
	throw new Error(`'${name}' is not given to this test`);
};

const STDLIB: Readonly<Record<string, CodeEntry>> = {
	firstOk: unset("firstOk"),
	not: unset("not"),
	or: unset("or"),
	get: unset("get"),
};

export function loader(
	functions: Readonly<Record<string, CodeEntry | KeyFunction>> = {},
): LoadCode {
	return async (ref) => {
		const own = functions[ref.export];
		if (own) return own;
		if (ref.module === TEST_MODULE) return unset(ref.export);
		const module =
			ref.module === STDLIB_MODULE
				? STDLIB
				: await import(resolve(GOLDEN, ref.module));
		const fn = module[ref.export];
		if (typeof fn !== "function")
			throw new Error(`'${ref.module}' has no export '${ref.export}'`);
		return fn;
	};
}

export function valid(value: unknown): Ir {
	const parsed = parseIr(value);
	if (!parsed.ok)
		throw new Error(parsed.diagnostics.map((d) => d.message).join("\n"));
	return parsed.ir;
}

export const golden = async (name: string) =>
	valid(await Bun.file(resolve(GOLDEN, name)).json());

export const sdkBuilt = async (name: string) =>
	valid(await Bun.file(resolve(import.meta.dir, name)).json());

export const composeWith = (ir: Ir, over: Partial<ComposeInput> = {}) =>
	compose({
		ir,
		config: { values: { dataRoot: DATA_ROOT }, sources: [], layers: [] },
		roots: { user: "/nonexistent", packs: {} },
		core: { dataRoot: { type: "string" } },
		packs: {},
		hosts: [fakeHost()],
		loadCode: loader(),
		caps: {},
		...over,
	});

export const DATA_ROOT = "/data";

const STRING = { type: "string" };

export const HASH = `sha256:${"0".repeat(64)}`;

export const code = (id: string, name: string, over: object = {}) => ({
	id,
	kind: "code",
	worker: {
		runtime: TS_RUNTIME,
		module: TEST_MODULE,
		export: name,
		codeHash: HASH,
	},
	out: { text: STRING },
	...over,
});

export const data = (from: string, to: string, port = "text") => ({
	kind: "data",
	from: { node: from, port },
	to: { node: to, port },
});

export const irOf = (
	nodes: object[],
	edges: object[] = [],
	over: object = {},
): Ir =>
	valid({
		irVersion: "1.0",
		composition: { id: "test", version: "0.1.0", pack: "test" },
		emitter: { name: "hand", version: "1" },
		scopes: [],
		nodes,
		edges,
		result: { node: (nodes.at(-1) as { id: string }).id },
		...over,
	});
