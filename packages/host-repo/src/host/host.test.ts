import { afterEach, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { join, relative } from "node:path";
import { compose } from "@maestro/core/compose";
import {
	CORE_CONFIG,
	type Composed,
	coreDefaults,
	layered,
	parseLayer,
	valuesLayer,
} from "@maestro/core/config";
import type { Encore, Host } from "@maestro/core/host";
import type { Inputs, LoadCode } from "@maestro/core/node";
import { concertDirs, openRecord, perform } from "@maestro/core/perform";
import {
	type HostEvent,
	IR_VERSION,
	type Ir,
	type IrEdge,
	type IrNode,
	indexGraph,
	parseIr,
	TS_RUNTIME,
} from "@maestro/ir";
import { carrying } from "@maestro/ir/fixtures/matchers";
import { until } from "@maestro/transcript";
import { type HarnessRequest, OUTBOX, type StubStep } from "../harness/index";
import { patchFiles, repoHost, targetGitDir } from "./index";
import {
	mintSession,
	openSession,
	openTarget,
	type RecordedFacts,
} from "./store";
import {
	APPROVED,
	agentOn,
	changed,
	cleanup,
	commitTo,
	configOf,
	DONE,
	fresh,
	irOf,
	type NodeSpec,
	noCode,
	OK,
	performed,
	profile,
	ROOTS,
	reply,
	sandboxed,
	setupOf,
	snapshot,
	start,
	stubHost,
	tmp,
	toyTarget,
} from "./test-support";

afterEach(cleanup);

const TRIED = { summary: "tried" };

const scoped = (host: Host) =>
	irOf(
		host,
		[
			{
				id: "a",
				kind: "agent",
				config: agentOn(fresh),
				literals: { prompt: "go" },
			},
			{
				id: "gate/b",
				kind: "agent",
				config: agentOn({ mode: "extend" }),
				literals: { prompt: "go" },
				lane: "a",
			},
		],
		"gate/b",
		undefined,
		[{ id: "gate", composition: "repair", ports: {} }],
	);

describe("compose", () => {
	test.each([
		"",
		"/tests/**",
		"tests/../src/**",
		"./tests/**",
		"tests\\**",
		"app/\\[id\\]/**",
		"tests/./x",
		"packages/cli/./src/**",
		"tests/.",
		"tests//x",
		"tests/",
		"a\n/./x",
		"a\n/../x",
	])(
		"pre-flight refuses write pattern %j and names its position",
		async (pattern) => {
			const composed = await composeWithWrites(["tests/**", pattern]);
			expect(composed.ok).toBe(false);
			expect(composed.ok ? [] : composed.diagnostics).toContainEqual(
				expect.objectContaining({ node: "a", message: carrying("'writes.1'") }),
			);
		},
	);

	test("pre-flight accepts write patterns with dot prefixes and line breaks inside segments", async () => {
		const composed = await composeWithWrites([
			".maestro/**",
			"tests/..cache/**",
			"tests/line\nbreak",
		]);
		expect(composed.ok).toBe(true);
	});

	async function composeWithWrites(writes: string[]) {
		const { host } = stubHost(() => [OK]);
		const agent = agentOn(fresh);
		const ir = irOf(
			host,
			[{ id: "a", kind: "agent", config: agent, literals: { prompt: "go" } }],
			"a",
		);
		return compose({
			ir: {
				...ir,
				nodes: ir.nodes.map((node) => ({
					...node,
					config: { ...agent, writes },
				})),
			},
			config: configOf(toyTarget()),
			roots: ROOTS,
			core: CORE_CONFIG,
			packs: {},
			hosts: [host],
			loadCode: noCode,
			caps: {},
		});
	}

	test("a double extension and a session crossing harnesses are HOST errors, with no harness run", async () => {
		const target = toyTarget();
		const { host, requests } = stubHost(() => [OK]);
		const prompt = { prompt: "go" };
		const ir = irOf(
			host,
			[
				{
					id: "a",
					kind: "agent",
					config: agentOn(fresh),
					literals: prompt,
				},
				{
					id: "b",
					kind: "agent",
					config: agentOn({ mode: "extend" }),
					literals: prompt,
					lane: "a",
				},
				{
					id: "c",
					kind: "agent",
					config: agentOn({ mode: "extend" }, "other"),
					literals: prompt,
					lane: "a",
					session: "a",
				},
				{ id: "m", kind: "commits", config: { revs: "main^!" } },
				{
					id: "f",
					kind: "agent",
					config: agentOn({ mode: "extend" }),
					literals: prompt,
					lane: "m",
				},
			],
			"c",
		);
		const composed = await compose({
			ir,
			config: configOf(target),
			roots: ROOTS,
			core: CORE_CONFIG,
			packs: {},
			hosts: [host],
			loadCode: noCode,
			caps: {},
		});
		expect(composed.ok).toBe(false);
		expect(composed.ok ? [] : composed.diagnostics).toMatchObject([
			{
				code: "HOST.lane",
				node: "c",
				message: carrying("'c'", "'a.lane'", "'b'"),
			},
			{
				code: "HOST.lane",
				node: "f",
				message: carrying("'f'", "'m.lane'"),
			},
			{
				code: "HOST.session",
				node: "c",
				message: carrying(
					"'c'",
					"other",
					"'other'",
					"'a'",
					"builder",
					"'stub'",
				),
			},
		]);
		expect(requests).toEqual([]);
	});

	test("a profile name in config that is neither bare nor <pack id>/<name> is refused at compose, and a partial or reserved field is left to its profile", async () => {
		const { host } = stubHost(() => [OK]);
		const ir = irOf(
			host,
			[
				{
					id: "a",
					kind: "agent",
					config: { profile: "builder", seat: "builder", lane: fresh },
					literals: { prompt: "go" },
				},
			],
			"a",
		);
		const partial = { attachments: { kb: {} }, context: {}, mcp: {} };
		const profiles = { Foo: {}, "a/b/c": {}, "classics/builder": partial };
		const composed = await compose({
			ir,
			config: configOf(toyTarget(), { profiles }),
			roots: ROOTS,
			core: CORE_CONFIG,
			packs: {},
			hosts: [host],
			loadCode: noCode,
			caps: {},
		});
		expect(composed.ok ? [] : composed.diagnostics).toMatchObject([
			{ code: "CFG.schema", message: carrying("'profiles.Foo'") },
			{ code: "CFG.schema", message: carrying("'profiles.a/b/c'") },
		]);
	});

	test("seats binds a seat by its pack and innermost composition's id, at pre-flight: a profile no root holds and a key claimed by no seat of this pack's composition are refused", async () => {
		const { host } = stubHost(() => [OK]);
		const seats = {
			"test/toy/builder": "nope",
			"test/repair/biulder": "builder",
			"test/repair/reviewer": "builder",
			"test/toy/biulder": "builder",
			"test/elsewhere/builder": "builder",
			"other/repair/biulder": "builder",
		};
		const composed = await compose({
			ir: scoped(host),
			config: configOf(toyTarget(), { seats }),
			roots: ROOTS,
			core: CORE_CONFIG,
			packs: {},
			hosts: [host],
			loadCode: noCode,
			caps: {},
		});
		expect(composed.ok ? [] : composed.diagnostics).toMatchObject([
			{
				code: "HOST.profile",
				message: carrying("nope"),
				hint: carrying("profiles/nope/profile.yaml"),
			},
			{
				code: "HOST.seat",
				message: carrying("'seats.test/repair/biulder'", "'test/repair'"),
				hint: carrying(
					"'seats.test/repair/builder'",
					"'seats.test/repair/biulder'",
				),
			},
			{
				code: "HOST.seat",
				message: carrying("'seats.test/repair/reviewer'", "'test/repair'"),
				hint: carrying(
					"'test/repair/builder'",
					"maestro compose test.repair --plan",
				),
			},
			{
				code: "HOST.seat",
				message: carrying("'seats.test/toy/biulder'", "'test/toy'"),
				hint: carrying("'seats.test/toy/builder'", "'seats.test/toy/biulder'"),
			},
		]);
	});

	test("seats refuses a key naming this pack and a composition here that seats no agent, naming the seat keys there are", async () => {
		const { host } = stubHost(() => [OK]);
		const ir = irOf(
			host,
			[
				{
					id: "a",
					kind: "agent",
					config: agentOn(fresh),
					literals: { prompt: "go" },
				},
				{
					id: "probe/x",
					kind: "check",
					config: { lane: fresh, check: "hello" },
				},
			],
			"a",
			undefined,
			[{ id: "probe", composition: "lint", ports: {} }],
		);
		const composed = await compose({
			ir,
			config: configOf(toyTarget(), {
				seats: { "test/lint/builder": "builder" },
			}),
			roots: ROOTS,
			core: CORE_CONFIG,
			packs: {},
			hosts: [host],
			loadCode: noCode,
			caps: {},
		});
		expect(composed.ok ? [] : composed.diagnostics).toMatchObject([
			{
				code: "HOST.seat",
				message: carrying("'seats.test/lint/builder'", "'test/lint'"),
				hint: carrying("'test/toy/builder'", "maestro compose test.toy --plan"),
			},
		]);
	});

	test.each([
		[
			"seats only a check",
			(host: Host) =>
				irOf(
					host,
					[{ id: "x", kind: "check", config: { lane: fresh, check: "hello" } }],
					"x",
				),
		],
		[
			"holds no repo node",
			() => {
				const parsed = parseIr({
					irVersion: IR_VERSION,
					composition: { id: "toy", version: "0.1.0", pack: "test" },
					emitter: { name: "hand", version: "0.1.0" },
					scopes: [],
					nodes: [
						{
							id: "x",
							kind: "code",
							worker: {
								runtime: TS_RUNTIME,
								module: "m.ts",
								export: "x",
								codeHash: `sha256:${"0".repeat(64)}`,
							},
							out: { text: { type: "string" } },
						},
					],
					edges: [],
					result: { node: "x" },
				});
				if (!parsed.ok) throw new Error(JSON.stringify(parsed.diagnostics));
				return parsed.ir;
			},
		],
	] as [string, (host: Host) => Ir][])(
		"seats refuses a key naming this pack and composition when the concert %s",
		async (_, irFor) => {
			const { host } = stubHost(() => [OK]);
			const composed = await compose({
				ir: irFor(host),
				config: configOf(toyTarget(), {
					seats: { "test/toy/builder": "builder" },
				}),
				roots: ROOTS,
				core: CORE_CONFIG,
				packs: {},
				hosts: [host],
				loadCode: noCode,
				caps: {},
			});
			expect(composed.ok ? [] : composed.diagnostics).toMatchObject([
				{
					code: "HOST.seat",
					message: carrying("'seats.test/toy/builder'", "'test/toy'"),
					hint: carrying("'seats.test/toy/builder'"),
				},
			]);
		},
	);

	test.each([
		["its composition and seat", "repair/builder"],
		["one segment", "builder"],
		["a file name", "repair.ts"],
		["four segments", "test/repair/builder/x"],
	])(
		"refuses a seats key without its pack at pre-flight: %s",
		async (_, key) => {
			const { host } = stubHost(() => [OK]);
			const composed = await compose({
				ir: scoped(host),
				config: configOf(toyTarget(), { seats: { [key]: "builder" } }),
				roots: ROOTS,
				core: CORE_CONFIG,
				packs: {},
				hosts: [host],
				loadCode: noCode,
				caps: {},
			});
			expect(composed.ok ? [] : composed.diagnostics).toMatchObject([
				{ code: "CFG.schema", message: carrying(`'seats.${key}'`) },
			]);
		},
	);

	test("needs names each check a node names, and nothing for an agent's profile", () => {
		const { host } = stubHost(() => [OK]);
		const ir = irOf(
			host,
			[
				{
					id: "a",
					kind: "agent",
					config: {
						profile: "builder",
						seat: "builder",
						lane: { mode: "fresh" },
						checks: ["lint"],
					},
					literals: { prompt: "go" },
				},
				{
					id: "k",
					kind: "check",
					config: { lane: { mode: "extend" }, check: "hello" },
					lane: "a",
				},
			],
			"k",
		);
		expect(host.needs?.(indexGraph(ir))).toEqual([
			["target", "checks", "lint"],
			["target", "checks", "hello"],
		]);
	});

	const task = { prompt: "go" };
	const writer: NodeSpec = {
		id: "w",
		kind: "agent",
		config: agentOn(fresh),
		literals: task,
	};
	const continuer = (id: string, from: string, name = "builder"): NodeSpec => ({
		id,
		kind: "agent",
		config: agentOn(fresh, name),
		literals: task,
		session: from,
	});
	const SESSION = { type: "string", "x-maestro-type": "repo.session" };
	const sessionEdge = (from: string, to: string, port: string): IrEdge => ({
		kind: "data",
		from: { node: from, port: "session" },
		to: { node: to, port },
	});
	const codeNode = (id: string, ports: Pick<IrNode, "in" | "out">): IrNode => ({
		id,
		kind: "code",
		worker: {
			runtime: TS_RUNTIME,
			module: "m.ts",
			export: "pick",
			codeHash: `sha256:${"0".repeat(64)}`,
		},
		...ports,
	});
	const picker =
		(rootPort: string) =>
		(ir: Ir): void => {
			ir.nodes.push(
				codeNode("pick", {
					in: { [rootPort]: SESSION, spare: SESSION },
					out: { session: SESSION },
				}),
			);
			ir.edges = [
				...ir.edges.filter((e) => e.to.node !== "r"),
				sessionEdge("root", "pick", rootPort),
				sessionEdge("w", "pick", "spare"),
				sessionEdge("pick", "r", "session"),
			];
		};
	const startsOnRoot = (ir: Ir): void => {
		const loop = ir.nodes.find((n) => n.id === "lp");
		delete loop?.literals?.session;
		ir.edges.push(sessionEdge("root", "lp", "session"));
	};
	const endsOnStepOrRoot = (ir: Ir): void => {
		startsOnRoot(ir);
		const step = ir.nodes.find((n) => n.id === "lp/step");
		const loop = ir.nodes.find((n) => n.id === "lp");
		const { session: _, ...others } = step?.out ?? {};
		ir.nodes.push(
			codeNode("lp/end", {
				in: { ...others, current: SESSION, start: SESSION },
				out: step?.out,
			}),
		);
		Object.assign(loop ?? {}, { members: { result: "lp/end" } });
		ir.edges.push(
			...Object.keys(others).map(
				(port): IrEdge => ({
					kind: "data",
					from: { node: "lp/step", port },
					to: { node: "lp/end", port },
				}),
			),
			sessionEdge("lp/step", "lp/end", "current"),
			sessionEdge("root", "lp/end", "start"),
		);
	};
	type Row = [
		string,
		NodeSpec[],
		string,
		string | undefined,
		string[][],
		((ir: Ir) => void) | undefined,
	];
	test.each([
		[
			"two agents continue one session",
			[continuer("a", "root"), continuer("b", "root")],
			"b",
			undefined,
			[["'b'", "'root'", "'a'"]],
			undefined,
		],
		[
			"a chain continues one session, each from the one before",
			[continuer("a", "root"), continuer("b", "a")],
			"b",
			undefined,
			[],
			undefined,
		],
		[
			"a loop's step continues a session from outside the loop, once per iteration in order",
			[writer, continuer("lp/step", "root")],
			"lp",
			"w",
			[],
			undefined,
		],
		[
			"an agent on another harness continues the session of a loop's step",
			[writer, continuer("lp/step", "root"), continuer("r", "lp", "other")],
			"r",
			"w",
			[["'r'", "other", "'other'", "'lp/step'", "builder", "'stub'"]],
			undefined,
		],
		[
			"an agent on another harness continues a loop that starts on an outside session",
			[writer, continuer("lp/step", "w"), continuer("r", "lp", "other")],
			"r",
			"w",
			[
				["'r'", "'root'"],
				["'r'", "'lp/step'"],
			],
			startsOnRoot,
		],
		[
			"two agents continue a loop that may end on its step's session or the one it started on",
			[
				writer,
				continuer("lp/step", "w"),
				continuer("a", "lp"),
				continuer("b", "lp"),
			],
			"b",
			"w",
			[["'b'", "'lp/step'", "'a'"]],
			endsOnStepOrRoot,
		],
		[
			"a code node passes on its session input of the output's name",
			[writer, continuer("r", "root", "other")],
			"r",
			undefined,
			[["'r'", "'root'"]],
			picker("session"),
		],
		[
			"a code node has no session input of the output's name, so any may pass",
			[writer, continuer("r", "root", "other")],
			"r",
			undefined,
			[
				["'r'", "'root'"],
				["'r'", "'w'"],
			],
			picker("given"),
		],
	] as Row[])(
		"when %s, compose rules on the session",
		async (_, nodes, result, start, needles, edit) => {
			const { host } = stubHost(() => [OK]);
			const specs: NodeSpec[] = [
				{
					id: "root",
					kind: "agent",
					config: agentOn(fresh),
					literals: task,
				},
				...nodes,
			];
			const ir = irOf(
				host,
				specs,
				result,
				start ? { id: "lp", start } : undefined,
			);
			edit?.(ir);
			const composed = await compose({
				ir,
				config: configOf(toyTarget()),
				roots: ROOTS,
				core: CORE_CONFIG,
				packs: {},
				hosts: [host],
				loadCode: noCode,
				caps: {},
			});
			expect(composed.ok ? [] : composed.diagnostics).toMatchObject(
				needles.map((n) => ({
					code: "HOST.session",
					message: carrying(...n),
				})),
			);
		},
	);

	const extender = (id: string, from: string): NodeSpec => ({
		id,
		kind: "agent",
		config: agentOn({ mode: "extend" }),
		literals: task,
		lane: from,
	});
	const innerCheck: NodeSpec = {
		id: "lp/chk",
		kind: "check",
		config: { lane: { mode: "extend" }, check: "hello" },
		lane: "lp",
	};
	test.each([
		[
			"a step and a node after the loop extend its lane",
			[writer, extender("lp/step", "lp"), extender("r", "lp")],
			[],
		],
		[
			"three nodes after the loop extend its lane",
			[
				writer,
				extender("lp/step", "lp"),
				extender("r", "lp"),
				extender("s", "lp"),
				extender("t", "lp"),
			],
			[
				[
					["'lp.lane'", "'r'", "'s'", "'t'"],
					["'lp.lane'", "all but one", "'r'", "'s'", "'t'"],
				],
			],
		],
		[
			"two nodes in the loop extend its state",
			[writer, extender("lp/step", "lp"), innerCheck],
			[
				[
					["'lp.lane'", "'lp/step'", "'lp/chk'"],
					["'lp.lane'", "all but one", "'lp/step'", "'lp/chk'"],
				],
			],
		],
		[
			"a node in the loop extends an outside version",
			[writer, extender("lp/step", "root")],
			[
				[
					["'lp/step'", "'root.lane'", "'lp'"],
					["'root.lane'", "'lp/step'", "'lp'"],
				],
			],
		],
		[
			"two nodes in the loop and two after it extend one port",
			[
				writer,
				extender("lp/step", "lp"),
				innerCheck,
				extender("r", "lp"),
				extender("s", "lp"),
			],
			[
				[
					["'lp/step'", "'lp/chk'"],
					["'lp/step'", "'lp/chk'"],
				],
				[
					["'r'", "'s'"],
					["'r'", "'s'"],
				],
			],
		],
	] as [string, NodeSpec[], [string[], string[]][]][])(
		"when %s, compose refuses only a double extension of one side",
		async (_, nodes, refusals) => {
			const { host } = stubHost(() => [OK]);
			const specs: NodeSpec[] = [
				{
					id: "root",
					kind: "agent",
					config: { profile: "builder", seat: "builder", lane: fresh },
					literals: task,
				},
				...nodes,
			];
			const result = nodes.some((n) => n.id === "r") ? "r" : "lp";
			const composed = await compose({
				ir: irOf(host, specs, result, { id: "lp", start: "w" }),
				config: configOf(toyTarget()),
				roots: ROOTS,
				core: CORE_CONFIG,
				packs: {},
				hosts: [host],
				loadCode: noCode,
				caps: {},
			});
			expect(composed.ok ? [] : composed.diagnostics).toMatchObject(
				refusals.map(([message, hint]) => ({
					code: "HOST.lane",
					message: carrying(...message),
					hint: carrying(...hint),
				})),
			);
		},
	);

	test("a context window refusal of a value -c set names its key once and ends with the flag, keeping its fix", async () => {
		const { host } = stubHost(() => [OK]);
		const ir = irOf(
			host,
			[
				{
					id: "x",
					kind: "agent",
					config: agentOn(fresh, "shared"),
					literals: { prompt: "go" },
				},
			],
			"x",
		);
		const set = { profiles: { shared: { context: { at: "30%" } } } };
		const base = configOf(toyTarget());
		const composed = await compose({
			ir,
			config: {
				...base,
				layers: [
					...base.layers,
					valuesLayer(set, {
						layer: "flag",
						flag: {
							name: "-c 'profiles.shared.context.at=30%'",
							key: "profiles.shared.context.at",
						},
						fix: {
							value: "Set that key, or !delete it, with -c on the resume",
							text: "Perform anew",
						},
					}),
				],
			},
			roots: ROOTS,
			core: CORE_CONFIG,
			packs: {},
			hosts: [host],
			loadCode: noCode,
			caps: {},
		});
		const diagnostics = composed.ok ? [] : composed.diagnostics;
		// The key leads the message and its source closes it.
		const key = "profiles.shared.context.at";
		const text = diagnostics[0]?.message ?? "";
		expect(text.startsWith(`${key}: `)).toBe(true);
		expect(text.endsWith(`(from -c ${key})`)).toBe(true);
		expect(text.split(key)).toHaveLength(3);
		expect(diagnostics).toMatchObject([
			{
				message: carrying("'none'", "other"),
				hint: carrying("!delete", "-c"),
			},
		]);
	});

	profile("gone", "runtime: { harness: gone, model: none }\n");
	profile("modelless", "runtime: { harness: other }\n");
	profile("deep", "runtime: { harness: other, model: none, thinking: max }\n");
	profile(
		"shared",
		'runtime: { harness: other, model: none }\ncontext: { strategy: handoff, at: "25%", max: 2 }\n',
	);
	profile(
		"capped",
		"runtime: { harness: other, model: none }\ncontext: { strategy: compact, at: 150000, max: 3 }\n",
	);
	profile(
		"naming",
		"runtime: { harness: other, model: none }\ncontext: { strategy: handoff, at: 777, max: 1 }\n",
	);
	profile(
		"bound",
		"runtime: { harness: stub, model: none }\nreadOnly: [/etc]\n",
	);
	profile(
		"clash",
		"runtime: { harness: stub, model: none }\nattachments: { prompt: { path: kb, hint: x } }\n",
		{ "kb/a.md": "a\n" },
	);
	profile(
		"nested",
		"runtime: { harness: stub, model: none }\nattachments: { previous: { path: kb, hint: x } }\n",
		{ "kb/a.md": "a\n" },
	);
	profile(
		"stub-extras",
		"runtime: { harness: stub, model: none }\nharnessExtras: extras\n",
		{ "extras/models.json": "{}\n" },
	);
	profile(
		"kit-clash",
		"runtime: { harness: kit, model: none }\nharnessExtras: extras\n",
		{ "extras/settings.json": "{}\n", "extras/models.json": "{}\n" },
	);
	test.each([
		[
			"a profile no root holds",
			agentOn(fresh, "nobody"),
			"HOST.profile",
			["profiles/nobody/profile.yaml"],
			toyTarget,
		],
		[
			"a profile on a harness not loaded",
			agentOn(fresh, "gone"),
			"HOST.harness",
			["'profiles.gone.runtime.harness'", "'stub'", "'other'", "'kit'"],
			toyTarget,
			{},
			["gone", "'gone'"],
		],
		[
			"a profile with no model",
			agentOn(fresh, "modelless"),
			"HOST.profile",
			["profiles.modelless.runtime.model"],
			toyTarget,
		],
		[
			"a profile its harness cannot honour",
			agentOn(fresh, "deep"),
			"HOST.runtime",
			["low"],
			toyTarget,
			{},
			["profiles.deep.runtime.thinking", "other", "'max'"],
		],
		[
			"a context trigger in percent of a model whose window is not known",
			agentOn(fresh, "shared"),
			"HOST.runtime",
			["maestro agent probe shared"],
			toyTarget,
			{},
			["profiles.shared.context.at", "other", "'none'"],
		],
		[
			"a problem whose fix names the profile",
			agentOn(fresh, "naming"),
			"HOST.runtime",
			["maestro agent show naming"],
			toyTarget,
			{},
			["profiles.naming.context.at", "other"],
		],
		[
			"a capped compaction on a harness that reports none",
			agentOn(fresh, "capped"),
			"HOST.runtime",
			["context.max", "handoff"],
			toyTarget,
			{},
			["profiles.capped.context.max", "other"],
		],
		[
			"a profile whose file binds host paths",
			agentOn(fresh, "bound"),
			"HOST.profile",
			["'profiles.bound.readOnly'"],
			toyTarget,
		],
		[
			"a profile attachment named after the agent's own port",
			agentOn(fresh, "clash"),
			"HOST.attachment",
			["'prompt'", "clash"],
			toyTarget,
		],
		[
			"a profile attachment named after the directory of earlier copies",
			agentOn(fresh, "nested"),
			"HOST.attachment",
			["'previous'", "nested"],
			toyTarget,
			{},
			["nested", "'previous'", "'x'"],
		],
		[
			"harness extras on a harness without an extras check",
			agentOn(fresh, "stub-extras"),
			"HOST.runtime",
			["harnessExtras", "stub-extras"],
			toyTarget,
			{},
			["profiles.stub-extras.harnessExtras", "stub"],
		],
		[
			"an extras entry named like a file its harness writes itself",
			agentOn(fresh, "kit-clash"),
			"HOST.runtime",
			["settings.json"],
			toyTarget,
			{},
			["profiles.kit-clash.harnessExtras", "settings.json", "kit"],
		],
		[
			"a missing read-only bind of its profile",
			agentOn(fresh),
			"HOST.bind",
			[],
			toyTarget,
			{ profiles: { builder: { readOnly: ["/no/such/path"] } } },
			["builder"],
		],
		[
			"a profile attachment config points at a missing path",
			agentOn(fresh),
			"HOST.bind",
			[],
			toyTarget,
			{
				profiles: {
					builder: { attachments: { kb: { path: "/no/such/kb", hint: "x" } } },
				},
			},
			["profiles.builder.attachments.kb.path", "'/no/such/kb'"],
		],
		[
			"a profile config tunes that no root holds",
			agentOn(fresh),
			"HOST.profile",
			["'builder'"],
			toyTarget,
			{ profiles: { buildr: {} } },
			["'profiles.buildr'", "'buildr'"],
		],
		[
			"config roles, which profiles replace",
			agentOn(fresh),
			"HOST.roles",
			["'profiles.<profile>.runtime'", "'roles'"],
			toyTarget,
			{ roles: { builder: { harness: "stub", model: "none" } } },
		],
		[
			"a relative sandbox.path directory",
			agentOn(fresh),
			"HOST.bind",
			[],
			toyTarget,
			{ sandbox: { path: ["tools"] } },
			["sandbox.path"],
		],
		[
			"a target that is no git repository",
			agentOn(fresh),
			"HOST.target",
			["'target.repo'"],
			() => tmp("plain"),
		],
		[
			"a check with no hint",
			{ ...agentOn(fresh), checks: ["hello"] },
			"HOST.check",
			["target.checks.hello.hint"],
			toyTarget,
			{},
			["'hello'"],
		],
		[
			"a target that does not exist",
			agentOn(fresh),
			"HOST.target",
			["'target.repo'"],
			() => join(tmp("gone"), "missing"),
		],
	] as [
		string,
		Record<string, unknown>,
		string,
		string[],
		() => string,
		Record<string, unknown>?,
		string[]?,
	][])(
		"an agent naming %s is a HOST error",
		async (_, config, code, hint, target, extra = {}, named = []) => {
			const { host } = stubHost(() => [OK]);
			const ir = irOf(
				host,
				[{ id: "x", kind: "agent", config, literals: { prompt: "go" } }],
				"x",
			);
			const composed = await compose({
				ir,
				config: configOf(target(), extra),
				roots: ROOTS,
				core: CORE_CONFIG,
				packs: {},
				hosts: [host],
				loadCode: noCode,
				caps: {},
			});
			expect(composed.ok ? [] : composed.diagnostics).toMatchObject([
				{ code, hint: carrying(...hint), message: carrying(...named) },
			]);
		},
	);

	const C_FLAG = { layer: "flag", flag: { name: "-c x=y", key: "x" } } as const;
	const RESUMED = { ...C_FLAG, concert: "7f3c2a" } as const;
	const FILED = {
		layer: "workspace",
		file: "/ws/.maestro/config.yaml",
		line: 1,
	} as const;
	const gone = () => join(tmp("gone"), "missing");
	test.each([
		["a missing target.repo", "a -c", gone, {}, "target.repo", C_FLAG],
		["a missing target.repo", "a file", gone, {}, "target.repo", FILED],
		["a missing target.repo", "a resume", gone, {}, "target.repo", RESUMED],
		[
			"a non-git target.repo",
			"a -c",
			() => tmp("plain"),
			{},
			"target.repo",
			C_FLAG,
		],
		[
			"an absolute target.sparse entry",
			"a -c",
			toyTarget,
			{ sparse: ["/src"] },
			"target.sparse",
			C_FLAG,
		],
		[
			"a relative sandbox.readOnly bind",
			"a -c",
			toyTarget,
			{ sandbox: { readOnly: ["rel"] } },
			"sandbox.readOnly",
			C_FLAG,
		],
		[
			"a relative target.checks bind",
			"a resume",
			toyTarget,
			{ checks: { lint: { run: "true", hint: "h", readOnly: ["rel"] } } },
			"target.checks.lint",
			RESUMED,
		],
	] as const)(
		"%s that %s gave carries its layer and concert",
		async (_, _by, target, extra, key, source) => {
			const { host } = stubHost(() => [OK]);
			const ir = irOf(
				host,
				[
					{
						id: "x",
						kind: "agent",
						config: agentOn(fresh),
						literals: { prompt: "go" },
					},
				],
				"x",
			);
			const { sandbox, ...onTarget } = extra as Record<string, unknown>;
			const base = configOf(target(), sandbox ? { sandbox } : {});
			const values = {
				...base.values,
				target: { ...base.values.target, ...onTarget },
			};
			const composed = await compose({
				ir,
				config: {
					...base,
					values,
					sources: [{ path: key.split("."), source }],
				},
				roots: ROOTS,
				core: CORE_CONFIG,
				packs: {},
				hosts: [host],
				loadCode: noCode,
				caps: {},
			});
			expect(
				composed.ok
					? []
					: composed.diagnostics.map((d) => [d.layer, d.concert]),
			).toEqual([
				[source.layer, "concert" in source ? source.concert : undefined],
			]);
		},
	);

	test("an extras directory inside the lanes is a HOST error, as a read-only bind there is", async () => {
		const { host } = stubHost(() => [OK]);
		const dataRoot = tmp("data");
		const extras = join(dataRoot, "hosts/repo/lanes/extras");
		mkdirSync(extras, { recursive: true });
		const ir = irOf(
			host,
			[
				{
					id: "x",
					kind: "agent",
					config: agentOn(fresh, "kit-clash"),
					literals: { prompt: "go" },
				},
			],
			"x",
		);
		const composed = await compose({
			ir,
			config: configOf(toyTarget(), {
				dataRoot,
				profiles: { "kit-clash": { harnessExtras: extras } },
			}),
			roots: ROOTS,
			core: CORE_CONFIG,
			packs: {},
			hosts: [host],
			loadCode: noCode,
			caps: {},
		});
		expect(composed.ok ? [] : composed.diagnostics).toMatchObject([
			{
				code: "HOST.bind",
				message: carrying("profiles.kit-clash.harnessExtras", `'${extras}'`),
				hint: carrying(),
			},
		]);
	});

	profile("stub-modelless", "runtime: { harness: stub }\n");
	profile(
		"stub-shared",
		'runtime: { harness: stub }\ncontext: { strategy: handoff, at: "25%", max: 2 }\n',
	);
	test.each([
		["with no model", "stub-modelless"],
		["with a context trigger in percent and no window known", "stub-shared"],
	])("an agent naming a stub profile %s composes", async (_, name) => {
		const { host } = stubHost(() => [OK]);
		const ir = irOf(
			host,
			[
				{
					id: "x",
					kind: "agent",
					config: agentOn(fresh, name),
					literals: { prompt: "go" },
				},
			],
			"x",
		);
		const composed = await compose({
			ir,
			config: configOf(toyTarget()),
			roots: ROOTS,
			core: CORE_CONFIG,
			packs: {},
			hosts: [host],
			loadCode: noCode,
			caps: {},
		});
		expect(composed.ok ? [] : composed.diagnostics).toEqual([]);
	});

	profile(
		"noted",
		"runtime: { harness: stub, model: none }\nattachments: { notes: { path: kb, hint: x } }\n",
		{ "kb/a.md": "a\n" },
	);
	const noting: NodeSpec = {
		id: "w",
		kind: "agent",
		config: {
			...agentOn(fresh),
			out: { notes: { file: "n.md", format: "markdown" } },
		},
		literals: { prompt: "go" },
	};
	test.each([
		[
			"a profile attachment named after a graph attachment",
			{
				id: "x",
				kind: "agent",
				config: {
					...agentOn(fresh, "noted"),
					attachments: { notes: { hint: "y", type: "core.markdown" } },
				},
				literals: { prompt: "go" },
				wires: { notes: "w.notes" },
			},
			"HOST.attachment",
			["noted", "'notes'", "'x'"],
			undefined,
		],
		[
			"one seat name holding two profiles",
			{
				id: "x",
				kind: "agent",
				config: { ...agentOn(fresh, "other"), seat: "builder" },
				literals: { prompt: "go" },
			},
			"HOST.seat",
			["'w'", "'x'", "'test/toy/builder'"],
			undefined,
		],
		[
			"a reply field named after a declared output",
			{
				id: "x",
				kind: "agent",
				config: {
					...agentOn(fresh),
					reply: { notes: { type: "string" } },
					out: { notes: { file: "n.md", format: "markdown" } },
				},
				literals: { prompt: "go" },
			},
			"HOST.reply",
			["'x'", "'notes'"],
			undefined,
		],
		[
			"a relay named after an attachment",
			{
				id: "x",
				kind: "agent",
				config: {
					...agentOn(fresh),
					attachments: { notes: { hint: "y", type: "core.markdown" } },
					relay: [{ name: "notes", schema: { type: "string" } }],
				},
				literals: { prompt: "go" },
				wires: { notes: "w.notes" },
			},
			"HOST.relay",
			["'x'", "'notes'"],
			undefined,
		],
		[
			"a graph attachment named previous",
			{
				id: "x",
				kind: "agent",
				config: {
					...agentOn(fresh),
					attachments: { previous: { hint: "y", type: "core.markdown" } },
				},
				literals: { prompt: "go" },
				wires: { previous: "w.notes" },
			},
			"HOST.attachment",
			["'x'", "'previous'"],
			undefined,
		],
		[
			"an output named after an agent's own port",
			{
				id: "x",
				kind: "agent",
				config: {
					...agentOn(fresh),
					out: { report: { file: "r.md", format: "markdown" } },
				},
				literals: { prompt: "go" },
			},
			"HOST.output",
			["'x'", "'report'"],
			undefined,
		],
		[
			"a 1.0 agent node, built before profiles",
			{
				id: "x",
				kind: "agent",
				config: agentOn(fresh),
				literals: { prompt: "go" },
			},
			"HOST.legacy",
			["'x'"],
			(ir: Ir) => {
				const node = ir.nodes.find((n) => n.id === "x");
				Object.assign(ir, { irVersion: "1.0" });
				Object.assign(node ?? {}, {
					config: { role: { name: "builder" }, lane: fresh },
				});
			},
		],
	] as [string, NodeSpec, string, string[], ((ir: Ir) => void)?][])(
		"a graph with %s is a HOST error",
		async (_, spec, code, message, edit) => {
			const { host } = stubHost(() => [OK]);
			const ir = irOf(host, [noting, spec], "x");
			edit?.(ir);
			const composed = await compose({
				ir,
				config: configOf(toyTarget()),
				roots: ROOTS,
				core: CORE_CONFIG,
				packs: {},
				hosts: [host],
				loadCode: noCode,
				caps: {},
			});
			expect(composed.ok ? [] : composed.diagnostics).toMatchObject([
				{ code, message: carrying(...message) },
			]);
		},
	);

	test.each([
		[
			"a check node",
			{ id: "x", kind: "check", config: { lane: fresh, check: "lint" } },
			["'hello'", "'red'", "'missing'"],
		],
		[
			"an agent allowed to run it",
			{
				id: "x",
				kind: "agent",
				config: {
					profile: "builder",
					seat: "builder",
					lane: fresh,
					checks: ["lint"],
				},
				literals: { prompt: "go" },
			},
			["'target.checks'"],
		],
	] as [string, NodeSpec, string[]][])(
		"%s naming a check config lacks is a HOST error with the fix",
		async (_, spec, hint) => {
			const { host } = stubHost(() => [OK]);
			const ir = irOf(host, [spec], "x");
			const composed = await compose({
				ir,
				config: configOf(toyTarget()),
				roots: ROOTS,
				core: CORE_CONFIG,
				packs: {},
				hosts: [host],
				loadCode: noCode,
				caps: {},
			});
			expect(composed.ok ? [] : composed.diagnostics).toMatchObject([
				{ code: "HOST.check", hint: carrying(...hint) },
			]);
		},
	);

	test("agents naming a check config lacks are one HOST error naming each of them", async () => {
		const { host } = stubHost(() => [OK]);
		const agent = (id: string, checks: string[]): NodeSpec => ({
			id,
			kind: "agent",
			config: { profile: "builder", seat: id, lane: fresh, checks },
			literals: { prompt: "go" },
		});
		const ir = irOf(
			host,
			[agent("a", ["lint"]), agent("b", ["lint"]), agent("c", ["lint"])],
			"c",
		);
		const composed = await compose({
			ir,
			config: configOf(toyTarget()),
			roots: ROOTS,
			core: CORE_CONFIG,
			packs: {},
			hosts: [host],
			loadCode: noCode,
			caps: {},
		});
		expect(
			composed.ok
				? []
				: composed.diagnostics.filter((d) => d.code === "HOST.check"),
		).toMatchObject([
			{
				node: "a",
				message: carrying("'a'", "'b'", "'c'", "'lint'", "'target.checks'"),
				unset: [[["target", "checks", "lint"]]],
			},
		]);
	});

	test("a repo.check node's inline check with a relative bind is refused with HOST.bind naming it", async () => {
		const { host } = stubHost(() => [OK]);
		const target = toyTarget();
		for (const [key, bind] of [
			["readOnly", "rel-ro"],
			["writable", "rel-rw"],
		] as const) {
			const ir = irOf(
				host,
				[
					{
						id: "x",
						kind: "check",
						config: { lane: fresh, check: { run: "true", [key]: [bind] } },
					},
				],
				"x",
			);
			const composed = await compose({
				ir,
				config: configOf(target),
				roots: ROOTS,
				core: CORE_CONFIG,
				packs: {},
				hosts: [host],
				loadCode: noCode,
				caps: {},
			});
			expect(composed.ok ? [] : composed.diagnostics).toMatchObject([
				{ code: "HOST.bind", node: "x", message: carrying(`'${bind}'`) },
			]);
		}
	});
});

describe("perform", () => {
	profile(
		"careful",
		"runtime: { harness: stub, model: none }\ninstructions: [intro.md, instructions.md]\n",
		{ "intro.md": "Be exact.", "instructions.md": "You are careful." },
	);
	test("environment gives code nodes the target, its base, the revision it names, its sparse patterns, null when unset, and a digest of the profiles", async () => {
		const { host } = stubHost(() => []);
		const environment = (repo: string, extra: Record<string, unknown>) => {
			const config = configOf(repo);
			const target = { ...config.values.target, ...extra };
			return host.environment({ ...setupOf(config), config: { target } });
		};
		expect(await environment("/repo", { sparse: ["src"] })).toEqual({
			target: "/repo",
			base: "main",
			revision: null,
			sparse: ["src"],
			profiles: expect.stringMatching(/^sha256:[0-9a-f]{64}$/),
		});
		expect(await environment("/repo", {})).toMatchObject({ sparse: null });
		const repo = toyTarget();
		const head = Bun.spawnSync(["git", "rev-parse", "main"], { cwd: repo });
		expect(await environment(repo, {})).toMatchObject({
			revision: head.stdout.toString().trim(),
		});
		const seed = { patch: join(tmp("patch"), "missing.patch") };
		expect(await environment(repo, { seed })).toMatchObject({ seed: null });
	});

	test("fresh, agent, read check, then an agent extending its version continues the first agent's session", async () => {
		const target = toyTarget();
		const before = snapshot(target);
		const { host, requests } = stubHost((req) =>
			req.prompt.startsWith("first")
				? [
						{ write: "hello.txt", content: "hi" },
						{ write: `${OUTBOX}/notes.json`, content: '{"n":1}' },
						{ emit: { type: "usage", tokens_in: 7, tokens_out: 2 } },
						OK,
					]
				: [{ write: "world.txt", content: "w" }, OK],
		);
		const notes = {
			file: "notes.json",
			format: "json",
			schema: { type: "object", required: ["n"] },
		};
		const ir = irOf(
			host,
			[
				{
					id: "first",
					kind: "agent",
					config: { ...agentOn({ mode: "fresh" }, "careful"), out: { notes } },
					literals: { prompt: "first task" },
				},
				{
					id: "look",
					kind: "check",
					config: { lane: { mode: "read" }, check: "hello" },
					lane: "first",
				},
				{
					id: "second",
					kind: "agent",
					config: agentOn({ mode: "extend" }),
					literals: { prompt: "second task" },
					lane: "first",
					session: "first",
				},
			],
			"second",
		);
		const config = configOf(target);
		const { id, result, instances, artifact } = await performed(
			host,
			ir,
			config,
		);

		expect(result).toMatchObject({ outcome: "ok", node: "second" });
		expect(instances.find((i) => i.node === "look")?.status).toBe("ok");
		const [first, second] = requests;
		expect(second?.session).toEqual(
			first?.session as HarnessRequest["session"],
		);
		const sessionOf = (node: string) =>
			instances.find((i) => i.node === node)?.outputs?.session;
		expect(sessionOf("first")).toBe(`${id}.first`);
		expect(sessionOf("second")).toBe(`${id}.first`);
		expect(
			(second?.prompt ?? "")
				.split("\n")
				.filter((l) => !l.startsWith("- /tmp: "))
				.join("\n"),
		).toBe(
			[
				"# Since your last turn",
				"- Task: changed, the new text below.\n- Attachments: unchanged.\n- Working copy: unchanged.\n- Contract: changed.",
				"# Task",
				"second task",
			].join("\n\n"),
		);
		const series = await changed(config, target, `${id}.second`);
		expect(series).toContain("hello.txt");
		expect(series).toContain("world.txt");
		expect(series).not.toContain("from-check.txt");
		expect(
			JSON.parse(readFileSync(artifact("first", "notes"), "utf8")),
		).toEqual({ n: 1 });
		const staged = artifact("first", "staged");
		const instructions = readFileSync(join(staged, "instructions.md"), "utf8");
		expect(instructions).toStartWith(
			"Be exact.\n\nYou are careful.\n\n# Your run\n",
		);
		expect(instructions).toContain(`${OUTBOX}/notes.json`);
		expect(first?.instructions).toEndWith("/staged/instructions.md");
		expect(readFileSync(join(staged, "prompt.md"), "utf8")).toBe("first task");
		expect(first?.prompt).toBe("first task");
		expect(instances.find((i) => i.node === "first")?.metrics).toEqual({
			tokens_in: 7,
			tokens_out: 2,
		});
		expect(snapshot(target)).toEqual(before);
	});

	profile(
		"kitted",
		"runtime: { harness: kit, model: none }\nharnessExtras: extras\n",
		{ "extras/models.json": "{}\n" },
	);
	profile("kit-bare", "runtime: { harness: kit, model: none }\n");
	test("an agent whose profile sets extras, continuing a session recorded with none, is given no extras", async () => {
		const { host, requests } = stubHost(() => [OK]);
		const ir = irOf(
			host,
			[
				{
					id: "first",
					kind: "agent",
					config: agentOn(fresh, "kit-bare"),
					literals: { prompt: "go" },
				},
				{
					id: "second",
					kind: "agent",
					config: agentOn({ mode: "extend" }, "kitted"),
					literals: { prompt: "go on" },
					lane: "first",
					session: "first",
				},
			],
			"second",
		);
		const config = configOf(toyTarget());
		const { id, result } = await performed(host, ir, config);

		expect(result).toMatchObject({ outcome: "ok" });
		expect(requests).toHaveLength(2);
		expect(requests.map((r) => r.extras)).toEqual([undefined, undefined]);
		const { root } = openTarget(
			setupOf(config).store,
			config.values.target.repo,
		);
		expect(openSession(root, `${id}.first`)).not.toHaveProperty("extras");
	});

	test.each([
		[1, "ok"],
		[3, "failed"],
	])(
		"%i malformed envelopes end %s, corrected in the same session",
		async (bad, outcome) => {
			const { host, requests } = stubHost(() =>
				requests.length <= bad
					? [{ emit: { type: "text", text: "done!" } }]
					: [OK],
			);
			const ir = irOf(
				host,
				[
					{
						id: "x",
						kind: "agent",
						config: {
							profile: "builder",
							seat: "builder",
							lane: { mode: "fresh" },
						},
						literals: { prompt: "go" },
					},
				],
				"x",
			);
			const { result } = await performed(host, ir, configOf(toyTarget()));
			expect(result).toMatchObject({ outcome });
			expect(requests).toHaveLength(Math.min(bad + 1, 3));
			expect(new Set(requests.map((r) => r.session.id)).size).toBe(1);
			// The correction restates the reply contract.
			expect(requests[1]?.prompt).toContain('"report"');
		},
	);

	test.each([
		["red", "rejected", ["'red'", "line 2", "exited 1"], /exited 1$/],
		[
			"missing",
			"failed",
			["'missing'", "line 1", "exited 127", "no-such-command"],
			/exited 127: .*no-such-command/,
		],
		[
			undefined,
			"failed",
			[
				"check 'hello' line 1 exited 1",
				"check 'red' line 2 exited 1",
				"check 'missing' line 1 exited 127",
			],
			/exited 127: .*no-such-command/,
		],
		[
			{ run: "sleep 5", timeout: "1s" },
			"failed",
			["'inline'", "line 1", "exited 124"],
			/exited 124$/,
		],
		[
			{ run: "exit 137" },
			"failed",
			["'inline'", "line 1", "exited 137"],
			/exited 137$/,
		],
		[
			{
				run: ["true", "echo warn >&2; echo bad news; printf '\\n\\n'; exit 1"],
			},
			"rejected",
			["'inline'", "line 2", "exited 1"],
			/exited 1: bad news$/,
		],
		[
			{
				run: [
					"echo evil > a.txt; git update-index --assume-unchanged a.txt",
					"git diff --quiet HEAD",
				],
			},
			"rejected",
			["'inline'", "line 2", "exited 1"],
			/exited 1$/,
		],
		[
			{ run: "echo summary; echo warn >&2; exit 1" },
			"rejected",
			["'inline'", "line 1", "exited 1"],
			/exited 1: warn$/,
		],
		[
			{ run: "printf '\\033[31mred\\033[0m\\tx\\033]0;title\\007\\n'; exit 1" },
			"rejected",
			["'inline'", "line 1", "exited 1"],
			/exited 1: red x$/,
		],
		[
			{ run: "printf '%0250d' 0; exit 1" },
			"rejected",
			["'inline'", "line 1", "exited 1"],
			/exited 1: 0{200}$/,
		],
	])(
		"check %j ends %s, naming the line",
		async (check, outcome, values, ending) => {
			const { host } = stubHost(() => [OK]);
			const ir = irOf(
				host,
				[
					{
						id: "x",
						kind: "check",
						config: { lane: { mode: "fresh" }, ...(check && { check }) },
					},
				],
				"x",
			);
			const { result, artifact } = await performed(
				host,
				ir,
				configOf(toyTarget()),
			);
			expect(result).toMatchObject({ outcome });
			if (result.outcome === "ok") throw new Error("the check did not end");
			const { reason } = result;
			expect(reason).toEqual(carrying(...values));
			expect(reason).toMatch(ending);
			expect(readFileSync(artifact("x", "logs"), "utf8")).toContain("$ ");
		},
	);

	const checkWithStop = (host: Host, stopOnFail: boolean) =>
		irOf(
			host,
			[{ id: "x", kind: "check", config: { lane: fresh, stopOnFail } }],
			"x",
		);

	test.each([
		[1, "rejected"],
		[3, "failed"],
	] as [number, "rejected" | "failed"][])(
		"a check node stops after a red check that exits %i and names the skipped checks",
		async (exit, outcome) => {
			const { host } = stubHost(() => [OK]);
			const target = toyTarget();
			const config = configOf(target, {
				target: {
					repo: target,
					base: "main",
					checks: {
						green: "touch $MAESTRO_CHECK_OUTPUT/before",
						red: `touch $MAESTRO_CHECK_OUTPUT/red; exit ${exit}`,
						later_alpha: "touch $MAESTRO_CHECK_OUTPUT/after1",
						later_beta: "touch $MAESTRO_CHECK_OUTPUT/after2",
					},
				},
			});
			const ir = checkWithStop(host, true);
			const { result, artifact } = await performed(host, ir, config);
			expect(result.outcome).toBe(outcome);
			expect(readdirSync(artifact("x", "output")).sort()).toEqual([
				"before",
				"red",
			]);
			const log = readFileSync(artifact("x", "logs"), "utf8");
			expect(log).toContain("later_alpha");
			expect(log).toContain("later_beta");
		},
	);

	test("a check node with stopOnFail false runs checks after a red check", async () => {
		const { host } = stubHost(() => [OK]);
		const target = toyTarget();
		const config = configOf(target, {
			target: {
				repo: target,
				base: "main",
				checks: {
					red: "exit 1",
					later: "touch $MAESTRO_CHECK_OUTPUT/after",
				},
			},
		});
		const ir = checkWithStop(host, false);
		const { result, artifact } = await performed(host, ir, config);
		expect(result.outcome).toBe("rejected");
		expect(readdirSync(artifact("x", "output"))).toEqual(["after"]);
	});

	test("a check node whose last check is red logs what it logs without stopOnFail", async () => {
		const target = toyTarget();
		const config = configOf(target, {
			target: {
				repo: target,
				base: "main",
				checks: { green: "true", red: "exit 1" },
			},
		});
		const logOf = async (stopOnFail: boolean) => {
			const { host } = stubHost(() => [OK]);
			const { result, artifact } = await performed(
				host,
				checkWithStop(host, stopOnFail),
				config,
			);
			expect(result.outcome).toBe("rejected");
			return readFileSync(artifact("x", "logs"), "utf8");
		};
		expect(await logOf(true)).toBe(await logOf(false));
	});

	const lone = (
		host: Parameters<typeof irOf>[0],
		{ verdict = false, notes = false } = {},
	) =>
		irOf(
			host,
			[
				{
					id: "x",
					kind: "agent",
					config: {
						profile: "builder",
						seat: "builder",
						lane: { mode: "fresh" },
						...(verdict && { verdict }),
						...(notes && {
							out: { notes: { file: "notes.md", format: "markdown" } },
						}),
					},
					literals: { prompt: "go" },
				},
			],
			"x",
		);

	test.each([
		[
			"one composition's seat of the name",
			{ "test/repair/builder": "rebound" },
		],
		[
			"both seats of the name",
			{ "test/toy/builder": "x", "test/repair/builder": "x" },
		],
	] as [string, Record<string, string>][])(
		"seats rebinding %s never clashes it with another composition's",
		async (_, seats) => {
			profile("rebound", "runtime: { harness: stub, model: rebound }\n");
			profile("x", "runtime: { harness: stub, model: x }\n");
			const { host } = stubHost(() => [OK]);
			const composed = await compose({
				ir: scoped(host),
				config: configOf(toyTarget(), { seats }),
				roots: ROOTS,
				core: CORE_CONFIG,
				packs: {},
				hosts: [host],
				loadCode: noCode,
				caps: {},
			});
			expect(composed.ok ? [] : composed.diagnostics).toEqual([]);
		},
	);

	test("an agent runs the profile seats binds its seat to, keyed by its pack and the composition of its scope", async () => {
		profile("rebound", "runtime: { harness: stub, model: rebound }\n");
		const { host, requests } = stubHost(() => [OK]);
		const seats = { "test/repair/builder": "rebound" };
		const config = configOf(toyTarget(), { seats });
		const { result } = await performed(host, scoped(host), config);
		expect(result.outcome).toBe("ok");
		expect(requests.map((r) => r.runtime.model)).toEqual(["none", "rebound"]);
	});

	test("seats leaves another pack's composition of the same id alone", async () => {
		profile("rebound", "runtime: { harness: stub, model: rebound }\n");
		const { host, requests } = stubHost(() => [OK]);
		const seats = {
			"other/repair/builder": "rebound",
			"other/toy/builder": "rebound",
		};
		const config = configOf(toyTarget(), { seats });
		const { result } = await performed(host, scoped(host), config);
		expect(result.outcome).toBe("ok");
		expect(requests.map((r) => r.runtime.model)).toEqual(["none", "none"]);
	});

	test("an agent's sightings arrive in its report output and its record, and a sighting without its cites is corrected", async () => {
		const sighting = {
			path: "src/a.ts",
			text: "dead branch",
			cites: "no dead code",
		};
		const { host, requests } = stubHost(() =>
			requests.length <= 1
				? [
						reply({
							report: {
								...TRIED,
								sightings: [{ path: "src/a.ts", text: "x" }],
							},
						}),
					]
				: [reply({ report: { ...TRIED, sightings: [sighting] } })],
		);
		const { result, instances } = await performed(
			host,
			lone(host, {}),
			configOf(toyTarget()),
		);
		expect(requests).toHaveLength(2);
		expect(requests[1]?.prompt).toContain("sightings");
		expect(result).toMatchObject({
			outcome: "ok",
			outputs: { report: { ...TRIED, sightings: [sighting] } },
		});
		expect(instances[0]?.enrichment?.report).toEqual({
			...TRIED,
			sightings: [sighting],
		});
	});

	test("a node whose report schema predates sightings gets no sightings line and ends ok", async () => {
		const { host, requests } = stubHost(() => [OK]);
		const ir = lone(host);
		const old = {
			...ir,
			nodes: ir.nodes.map((n) => {
				const report = n.out?.report as { properties: Record<string, unknown> };
				const { sightings: _, ...properties } = report.properties;
				return { ...n, out: { ...n.out, report: { ...report, properties } } };
			}),
		} as typeof ir;
		const { result, artifact } = await performed(
			host,
			old,
			configOf(toyTarget()),
		);
		expect(result).toMatchObject({ outcome: "ok" });
		expect(requests).toHaveLength(1);
		expect(
			readFileSync(join(artifact("x", "staged"), "instructions.md"), "utf8"),
		).not.toContain("sightings");
	});

	test("a verdict rejection without an envelope reason settles with its report summary and outputs", async () => {
		const { host, requests } = stubHost(() => [
			reply({ outcome: "rejected", report: TRIED }),
		]);
		const ir = lone(host, { verdict: true });
		const { result, instances } = await performed(
			host,
			ir,
			configOf(toyTarget()),
		);
		expect(result).toMatchObject({
			outcome: "rejected",
			reason: "tried",
			outputs: { report: TRIED },
		});
		expect(requests).toHaveLength(1);
		expect(instances[0]).toMatchObject({
			status: "rejected",
			reason: "tried",
			outputs: { report: TRIED },
		});
	});

	test.each([
		[
			"a verdict agent that rejects",
			true,
			{ outcome: "rejected", report: TRIED },
			{ outcome: "rejected", reason: "tried" },
		],
		[
			"a blocked agent",
			false,
			{
				blocked: "no network",
				report: { ...TRIED, gaps: [], obstacles: ["no network"] },
			},
			{ outcome: "failed", reason: carrying("no network") },
		],
		[
			"a blocked verdict agent",
			true,
			{ blocked: "no network", report: TRIED },
			{ outcome: "failed", reason: carrying("no network") },
		],
	])(
		"%s that misses a declared output ends at once as it said, with no outputs and its report recorded",
		async (_, verdict, envelope, ended) => {
			const { host, requests } = stubHost(() => [reply(envelope)]);
			const ir = lone(host, { verdict, notes: true });
			const { result, instances } = await performed(
				host,
				ir,
				configOf(toyTarget()),
			);
			expect(requests).toHaveLength(1);
			expect(result).toMatchObject(ended);
			expect("outputs" in result).toBe(false);
			const { gaps: _gaps, ...kept } = envelope.report as { gaps?: unknown };
			expect(instances[0]?.enrichment?.report).toEqual(kept);
		},
	);

	test.each([
		[
			"a work agent's outcome",
			false,
			{ outcome: "ok", report: DONE },
			"reply must NOT have additional properties ('outcome')",
		],
		[
			"a verdict agent's missing outcome",
			true,
			{ report: DONE },
			"reply.outcome is required unless reply.blocked is set",
		],
		[
			"a verdict agent's blocked beside its verdict",
			true,
			{ blocked: "no network", outcome: "rejected", report: DONE },
			"reply.blocked excludes reply.outcome",
		],
		[
			"a report as text",
			false,
			{ report: "done" },
			"reply.report must be object",
		],
	])(
		"%s is corrected, and the contract and the correction state only its kind's fields",
		async (_, verdict, envelope, problem) => {
			const { host, requests } = stubHost(() =>
				requests.length <= 1 ? [reply(envelope)] : [verdict ? APPROVED : OK],
			);
			const ir = lone(host, { verdict });
			const { result, artifact } = await performed(
				host,
				ir,
				configOf(toyTarget()),
			);
			expect(result).toMatchObject({ outcome: "ok" });
			expect(requests).toHaveLength(2);
			const second = requests[1];
			const contract = readFileSync(
				join(artifact("x", "staged"), "instructions.md"),
				"utf8",
			);
			expect(second?.prompt).toContain(problem);
			for (const text of [contract, second?.prompt]) {
				expect(text).toContain('"blocked"');
				expect(text?.includes('"outcome"')).toBe(verdict);
			}
		},
	);

	test.each([
		["missing", [OK], ["output 'notes'", "/out/notes.json"]],
		[
			"off its schema",
			[{ write: `${OUTBOX}/notes.json`, content: "{}" }, OK],
			["output 'notes'", "/out/notes.json", "'n'"],
		],
		[
			"a link",
			[{ sh: `ln -s /etc/hostname ${OUTBOX}/notes.json` }, OK],
			["output 'notes'", "/out/notes.json", "not a regular file"],
		],
	])("a declared output %s fails the agent", async (_, steps, values) => {
		const { host } = stubHost(() => steps);
		const notes = {
			file: "notes.json",
			format: "json",
			schema: { type: "object", required: ["n"] },
		};
		const ir = irOf(
			host,
			[
				{
					id: "x",
					kind: "agent",
					config: {
						profile: "builder",
						seat: "builder",
						lane: { mode: "fresh" },
						out: { notes },
					},
					literals: { prompt: "go" },
				},
			],
			"x",
		);
		const { result } = await performed(host, ir, configOf(toyTarget()));
		expect(result).toMatchObject({
			outcome: "failed",
			reason: carrying(...values),
		});
	});

	test("cancelling mid-agent kills its processes and records the concert failed", async () => {
		const { host, requests } = stubHost(() => [{ hang: true }]);
		const ir = irOf(
			host,
			[
				{
					id: "x",
					kind: "agent",
					config: {
						profile: "builder",
						seat: "builder",
						lane: { mode: "fresh" },
					},
					literals: { prompt: "go" },
				},
			],
			"x",
		);
		const { concert, recordPath } = await start(
			host,
			ir,
			configOf(toyTarget()),
		);
		await until(() => requests.length > 0);
		let pids: number[] = [];
		await until(() => {
			pids = sandboxed();
			return pids.length > 0;
		});
		await concert.cancel();
		const result = await concert.done;
		expect(result).toMatchObject({
			outcome: "failed",
			reason: carrying("cancelled"),
		});
		expect(sandboxed().filter((p) => pids.includes(p))).toEqual([]);
		const record = openRecord(recordPath);
		expect(record.find(concert.id)?.status).toBe("failed");
		expect(record.instances(concert.id).map((i) => [i.node, i.status])).toEqual(
			[["x", "failed"]],
		);
		record.close();
	});

	const watched = {
		file: "w.json",
		format: "json",
		schema: { type: "object" },
	};
	test.each([
		["fresh", "fails"],
		["fork", "fails"],
		["extend", "fails"],
		["fresh", "is cancelled"],
		["fork", "is cancelled"],
		["extend", "is cancelled"],
	])(
		"an agent on a %s lane that %s mid-run resumes to ok in a clean lane",
		async (mode, how) => {
			let attempt = 0;
			const { host, requests } = stubHost(() => {
				attempt++;
				// A failing agent gets its two corrections before it fails.
				if (attempt > (how === "fails" ? 3 : 1))
					return [
						{ write: "done.txt", content: "d" },
						{ write: `${OUTBOX}/w.json`, content: "{}" },
						OK,
					];
				const stale: StubStep = { write: "stale.txt", content: "s" };
				return how === "fails" ? [stale, OK] : [stale, { hang: true }];
			});
			const base = {
				id: "base",
				kind: "check" as const,
				config: { lane: fresh, check: { run: "touch base.txt" } },
			};
			const agent = {
				id: "x",
				kind: "agent" as const,
				config: {
					profile: "builder",
					seat: "builder",
					lane: { mode },
					out: { watched },
				},
				literals: { prompt: "go" },
				...(mode !== "fresh" && { lane: "base" }),
			};
			const ir = irOf(host, [base, agent], "x");
			const config = configOf(toyTarget());
			const first = await start(host, ir, config);
			if (how === "is cancelled") {
				await until(() => requests.length > 0);
				await until(() => sandboxed().length > 0);
				await first.concert.cancel();
			}
			expect(await first.concert.done).toMatchObject({ outcome: "failed" });
			const { root } = openTarget(
				setupOf(config).store,
				config.values.target.repo,
			);
			// A cancelled agent keeps its changes as a partial before its lane is dropped.
			const lane = join(root, "lanes", first.concert.id, "x");
			await until(() => !existsSync(lane));
			const { result } = await performed(host, ir, config, {
				resume: first.concert.id,
			});
			expect(result).toMatchObject({ outcome: "ok", node: "x" });
			const series = await changed(
				config,
				config.values.target.repo,
				`${first.concert.id}.x`,
			);
			expect(series).toContain("done.txt");
			expect(series).not.toContain("stale.txt");
			expect(series.includes("base.txt")).toBe(mode !== "fresh");
		},
	);

	test("a rejected check that sealed its version runs again on resume", async () => {
		const flags = tmp("flags");
		const { host } = stubHost(() => [OK]);
		const ir = irOf(
			host,
			[
				{
					id: "x",
					kind: "check",
					config: {
						lane: fresh,
						check: { run: [`touch seen.txt`, `test -f ${flags}/go`] },
					},
				},
			],
			"x",
		);
		const config = configOf(toyTarget(), { sandbox: { readOnly: [flags] } });
		const first = await performed(host, ir, config);
		expect(first.result).toMatchObject({ outcome: "rejected" });
		writeFileSync(join(flags, "go"), "");
		const again = await performed(host, ir, config, { resume: first.id });
		expect(again.result).toMatchObject({ outcome: "ok" });
		expect(
			await changed(config, config.values.target.repo, `${first.id}.x`),
		).toContain("seen.txt");
	});

	test("a resume reviews a rebuilt lane or continued session again, and does not settle ok on the old review", async () => {
		const { host, requests } = stubHost((req) => [
			{ write: "f.txt", content: req.prompt },
			OK,
		]);
		const ir = (prompt: string) =>
			irOf(
				host,
				[
					{
						id: "build",
						kind: "agent",
						config: agentOn(fresh),
						literals: { prompt },
					},
					{
						id: "review",
						kind: "check",
						config: {
							lane: { mode: "extend" },
							check: { run: "grep -q one f.txt" },
						},
						lane: "build",
					},
					{
						id: "talk",
						kind: "agent",
						config: agentOn(fresh),
						literals: { prompt: "talk" },
						session: "build",
					},
					{
						id: "last",
						kind: "check",
						config: {
							lane: { mode: "read" },
							check: { run: "grep -q two f.txt" },
						},
						lane: "review",
						tolerates: "talk",
					},
				],
				"last",
			);
		const config = configOf(toyTarget());
		const first = await performed(host, ir("one"), config);
		expect(first.result).toMatchObject({ outcome: "rejected", node: "last" });
		const again = await performed(host, ir("two"), config, {
			resume: first.id,
			from: { node: "build", keys: [] },
		});
		expect(again.result).toMatchObject({
			outcome: "rejected",
			node: "review",
		});
		expect(requests.map((r) => r.instance)).toEqual([
			"build",
			"talk",
			"build",
			"talk",
		]);
	});

	test("a resume releases an earlier attempt's lane extension before any instance of the resumed attempt runs", async () => {
		const { host } = stubHost(() => [
			{ write: "gate.txt", content: "g\n" },
			OK,
		]);
		const gate: NodeSpec = {
			id: "gate",
			kind: "agent",
			config: agentOn(fresh),
			literals: { prompt: "gate" },
		};
		const firstIr = irOf(
			host,
			[
				gate,
				{
					id: "ext1",
					kind: "check",
					config: { lane: { mode: "extend" }, check: { run: "exit 1" } },
					lane: "gate",
				},
			],
			"ext1",
		);
		const config = configOf(toyTarget());
		const first = await performed(host, firstIr, config);
		expect(first.result).toMatchObject({ outcome: "rejected", node: "ext1" });

		const secondIr = irOf(
			host,
			[
				gate,
				{
					id: "ext2",
					kind: "check",
					config: {
						lane: { mode: "extend" },
						check: { run: "test -f gate.txt" },
					},
					lane: "gate",
				},
			],
			"ext2",
		);
		const again = await performed(host, secondIr, config, {
			resume: first.id,
		});
		expect(again.result).toMatchObject({ outcome: "ok", node: "ext2" });
	});

	test("a resume that reuses an ok extender keeps its sealed version for its dependents", async () => {
		const flags = tmp("flags");
		const { host, requests } = stubHost((req) =>
			req.prompt === "a"
				? [{ write: "from-a.txt", content: "a\n" }, OK]
				: [{ write: "from-b.txt", content: "b\n" }, OK],
		);
		const ir = irOf(
			host,
			[
				{
					id: "a",
					kind: "agent",
					config: agentOn(fresh),
					literals: { prompt: "a" },
				},
				{
					id: "b",
					kind: "agent",
					config: agentOn({ mode: "extend" }),
					literals: { prompt: "b" },
					lane: "a",
				},
				{
					id: "c",
					kind: "check",
					config: {
						lane: { mode: "fork" },
						check: {
							run: `test -f from-a.txt && test -f from-b.txt && test -f ${flags}/go`,
						},
					},
					lane: "b",
				},
			],
			"c",
		);
		const config = configOf(toyTarget(), { sandbox: { readOnly: [flags] } });
		const first = await performed(host, ir, config);
		expect(first.result).toMatchObject({ outcome: "rejected", node: "c" });
		expect(requests).toHaveLength(2);

		writeFileSync(join(flags, "go"), "");
		const again = await performed(host, ir, config, { resume: first.id });
		expect(again.result).toMatchObject({ outcome: "ok", node: "c" });
		expect(requests).toHaveLength(2);
		const record = openRecord(join(config.values.dataRoot, "record.db"));
		const bEvents = record
			.events(first.id)
			.filter((e) => e.node === "b")
			.map((e) => e.type);
		record.close();
		expect(bEvents).toContain("reused");
		const patches = await changed(
			config,
			config.values.target.repo,
			`${first.id}.b`,
		);
		expect(patches).toContain("from-a.txt");
		expect(patches).toContain("from-b.txt");
	});

	const notCode: LoadCode = async () => (inputs: Inputs) => ({
		value: !inputs.value,
	});

	function hostNodeFor(host: Host, spec: NodeSpec): IrNode {
		const kind = `repo.${spec.kind}` as const;
		const draft = { id: spec.id, kind, config: spec.config };
		const ports = host.kinds.find((k) => k.name === kind)?.ports(draft);
		return {
			...draft,
			in: ports?.in,
			out: ports?.out,
			literals: spec.literals,
		};
	}

	function testLoopGraph(
		host: Host,
		checkRun: string,
		extraNodes: NodeSpec[],
		extraEdges: IrEdge[],
		result: string,
	): Ir {
		const repairSpec: NodeSpec = {
			id: "lp/repair",
			kind: "agent",
			config: agentOn({ mode: "extend" }),
			literals: { prompt: "repair" },
		};
		const specs: NodeSpec[] = [
			{
				id: "gate",
				kind: "agent",
				config: agentOn(fresh),
				literals: { prompt: "gate" },
			},
			{
				id: "lp/test",
				kind: "check",
				config: { lane: { mode: "read" }, check: { run: checkRun } },
			},
			repairSpec,
			...extraNodes,
		];
		const state = hostNodeFor(host, repairSpec).out ?? {};
		const lpNode: IrNode = {
			id: "lp",
			kind: "loop",
			cardinality: { upTo: 3 },
			in: state,
			inner: {
				...state,
				ok: { type: "boolean" },
				reason: { type: "string" },
				index: { type: "integer" },
			},
			out: state,
			members: { result: "lp/repair" },
			test: { at: "start", port: { node: "lp/more", port: "value" } },
		};
		const moreNode: IrNode = {
			id: "lp/more",
			kind: "code",
			worker: {
				runtime: TS_RUNTIME,
				module: "m.ts",
				export: "not",
				codeHash: `sha256:${"0".repeat(64)}`,
			},
			in: { value: { type: "boolean" } },
			out: { value: { type: "boolean" } },
		};
		const wired: IrEdge[] = specs.flatMap((s) =>
			s.lane
				? [
						{
							kind: "data" as const,
							from: { node: s.lane, port: "lane" },
							to: { node: s.id, port: "lane" },
						},
					]
				: [],
		);
		const gateToLoop: IrEdge[] = Object.keys(state).map((port) => ({
			kind: "data",
			from: { node: "gate", port },
			to: { node: "lp", port },
		}));
		const parsed = parseIr({
			irVersion: IR_VERSION,
			composition: { id: "toy", version: "0.1.0", pack: "test" },
			emitter: { name: "hand", version: "0.1.0" },
			scopes: [],
			nodes: [...specs.map((s) => hostNodeFor(host, s)), lpNode, moreNode],
			edges: [
				...wired,
				...extraEdges,
				...gateToLoop,
				{
					kind: "data",
					from: { node: "lp", port: "lane" },
					to: { node: "lp/test", port: "lane" },
				},
				{
					kind: "data",
					from: { node: "lp/test", port: "ok" },
					to: { node: "lp/more", port: "value" },
				},
				{
					kind: "control",
					from: { node: "lp/test" },
					to: { node: "lp/more" },
					tolerate: "rejected",
				},
				{
					kind: "data",
					from: { node: "lp", port: "lane" },
					to: { node: "lp/repair", port: "lane" },
				},
			],
			result: { node: result },
		});
		if (!parsed.ok) throw new Error(JSON.stringify(parsed.diagnostics));
		return parsed.ir;
	}

	async function startWithCode(
		host: Host,
		ir: Ir,
		config: ReturnType<typeof configOf>,
		resume?: string,
	) {
		const composed = await compose({
			ir,
			config,
			roots: ROOTS,
			core: CORE_CONFIG,
			packs: {},
			hosts: [host],
			loadCode: notCode,
			caps: {},
		});
		if (!composed.ok) throw new Error(JSON.stringify(composed.diagnostics));
		return perform({
			ir,
			hosts: [host],
			config,
			roots: ROOTS,
			loadCode: notCode,
			recordPath: join(config.values.dataRoot, "record.db"),
			dir: join(config.values.dataRoot, "concerts"),
			concurrency: 4,
			...(resume !== undefined && { resume }),
		});
	}

	test("a second instance of one attempt extending a version is refused, naming the version", async () => {
		const { host } = stubHost((req) =>
			req.prompt === "gate"
				? [{ write: "app.txt", content: "v1\n" }, OK]
				: [{ write: "fix.txt", content: "fixed\n" }, OK],
		);
		const ir = testLoopGraph(
			host,
			"test -f fix.txt",
			[
				{
					id: "r",
					kind: "check",
					config: { lane: { mode: "extend" }, check: { run: "true" } },
					lane: "gate",
				},
			],
			[{ kind: "control", from: { node: "lp" }, to: { node: "r" } }],
			"r",
		);
		const concert = await startWithCode(host, ir, configOf(toyTarget()));
		const result = await concert.done;
		expect(result).toMatchObject({
			outcome: "failed",
			node: "r",
			reason: expect.stringContaining(`${concert.id}.gate`),
		});
	});

	const comm = (pid: number) => {
		try {
			return readFileSync(`/proc/${pid}/comm`, "utf8").trim();
		} catch {
			return ""; // exited since it was listed
		}
	};

	test("a concert cancelled during a test loop's retest resumes to ok with its final gate and changeset", async () => {
		const flags = tmp("flags");
		const { host } = stubHost((req) =>
			req.prompt === "gate"
				? [{ write: "app.txt", content: "v1\n" }, OK]
				: [{ write: "fix.txt", content: "fixed\n" }, OK],
		);
		const ir = testLoopGraph(
			host,
			`test -f ${flags}/pass || { [ ! -f fix.txt ] && exit 1 || sleep 300; }`,
			[
				{
					id: "final",
					kind: "check",
					config: {
						lane: { mode: "extend" },
						check: { run: "test -f app.txt" },
					},
				},
				{ id: "proof", kind: "changeset", config: {}, lane: "final" },
			],
			[
				{
					kind: "data",
					from: { node: "lp", port: "lane" },
					to: { node: "final", port: "lane" },
				},
			],
			"proof",
		);
		const config = configOf(toyTarget(), { sandbox: { readOnly: [flags] } });
		const first = await startWithCode(host, ir, config);
		await until(() => sandboxed().some((pid) => comm(pid) === "sleep"));
		await first.cancel();
		expect(await first.done).toMatchObject({ outcome: "failed" });

		writeFileSync(join(flags, "pass"), "");
		const resumed = await startWithCode(host, ir, config, first.id);
		const result = await resumed.done;
		expect(result).toMatchObject({ outcome: "ok", node: "proof" });
		const record = openRecord(join(config.values.dataRoot, "record.db"));
		const final = record
			.instances(first.id)
			.find((i) => i.node === "final" && !i.stale);
		record.close();
		expect(final?.status).toBe("ok");
		expect(
			await changed(config, config.values.target.repo, `${first.id}.final`),
		).toContain("app.txt");
	});

	test("a check line killed by a signal fails, naming the signal and the line", async () => {
		const { host } = stubHost(() => [OK]);
		const ir = irOf(
			host,
			[
				{
					id: "x",
					kind: "check",
					config: { lane: fresh, check: { run: "sleep 300" } },
				},
			],
			"x",
		);
		const done = performed(host, ir, configOf(toyTarget()));
		// The outer bwrap can be the only sandbox process listed for a while. Kill
		// only once `sleep` runs, so the whole set is listed and no child is orphaned.
		const comm = (pid: number) => {
			try {
				return readFileSync(`/proc/${pid}/comm`, "utf8").trim();
			} catch {
				return ""; // exited since it was listed
			}
		};
		let pids: number[] = [];
		await until(() => {
			pids = sandboxed();
			return pids.some((pid) => comm(pid) === "sleep");
		});
		for (const pid of pids) {
			try {
				process.kill(pid, "SIGKILL");
			} catch {} // exited since it was listed, e.g. under its outer bwrap's kill
		}
		const { result } = await done;
		expect(result.outcome).toBe("failed");
		if (result.outcome !== "failed") throw new Error("the killed check ran");
		const { reason } = result;
		expect(reason).toEqual(carrying("'inline'", "line 1", "SIGKILL"));
		// No output follows the signal, so the reason ends at the signal's name.
		expect(reason).toMatch(/SIGKILL$/);
	});

	test("settle drops the lane directories but leaves versions and sessions for later use", async () => {
		const { host } = stubHost(() => [
			{ write: "hello.txt", content: "hi\n" },
			OK,
		]);
		const ir = irOf(
			host,
			[
				{
					id: "x",
					kind: "agent",
					config: {
						profile: "builder",
						seat: "builder",
						lane: { mode: "fresh" },
					},
					literals: { prompt: "go" },
				},
			],
			"x",
		);
		const config = configOf(toyTarget());
		const { id, result } = await performed(host, ir, config);
		expect(result.outcome).toBe("ok");
		const setup = setupOf(config);
		const { root, lanes } = openTarget(setup.store, config.values.target.repo);
		const dir = join(root, "lanes", id, "x");
		expect(existsSync(dir)).toBe(false);
		const read = await lanes.read(`${id}.x`, "later.read");
		const fork = await lanes.fork(`${id}.x`, "later.fork");
		expect(readFileSync(join(read.dir, "hello.txt"), "utf8")).toBe("hi\n");
		expect(readFileSync(join(fork.dir, "hello.txt"), "utf8")).toBe("hi\n");
		const patch = await changed(config, config.values.target.repo, `${id}.x`);
		expect(patch.split("\n")).toContain("+hi");
		expect(openSession(root, `${id}.x`).id).toBe(`${id}.x`);
		expect(await host.resources?.usage(id, setup.store)).toBeGreaterThan(0);
		await host.resources?.release(id, setup.store);
		expect(await host.resources?.usage(id, setup.store)).toBe(0);
		expect(readdirSync(join(root, "sessions"))).toEqual([]);
		expect(() => openSession(root, `${id}.x`)).toThrow(`${id}.x`);
	});

	test("settling an encore leaves the encored concert's lane directories alone", async () => {
		const { host } = stubHost(() => [OK]);
		const ir = irOf(
			host,
			[
				{
					id: "x",
					kind: "agent",
					config: agentOn(fresh),
					literals: { prompt: "go" },
				},
			],
			"x",
		);
		const config = configOf(toyTarget());
		const first = await performed(host, ir, config);
		expect(first.result.outcome).toBe("ok");
		const { root } = openTarget(
			setupOf(config).store,
			config.values.target.repo,
		);
		const original = join(root, "lanes", first.id, "x", "work");
		// An older concert can still have a working copy when its encore starts.
		mkdirSync(original, { recursive: true });
		const marker = join(original, "kept.txt");
		writeFileSync(marker, "keep me\n");
		const encoreConfig = {
			...config,
			values: { ...config.values, concurrency: 2 },
		};
		const encore = await performed(host, ir, encoreConfig, {
			encore: { of: first.id, guidance: [] },
		});
		expect(encore.result.outcome).toBe("ok");
		expect(readFileSync(marker, "utf8")).toBe("keep me\n");
		expect(existsSync(join(root, "lanes", encore.id, "x"))).toBe(false);
	});

	test("a malformed session record and an older store's session files are released with their concert", async () => {
		const { host } = stubHost(() => [OK]);
		const ir = irOf(
			host,
			[
				{
					id: "x",
					kind: "agent",
					config: { profile: "builder", seat: "builder", lane: fresh },
					literals: { prompt: "go" },
				},
			],
			"x",
		);
		const config = configOf(toyTarget());
		const { id, result } = await performed(host, ir, config);
		expect(result.outcome).toBe("ok");
		const setup = setupOf(config);
		const root = openTarget(setup.store, config.values.target.repo).root;
		const sessions = join(root, "sessions");
		const [session = ""] = readdirSync(sessions);
		writeFileSync(join(sessions, session, "session.json"), "{not json");
		const before = (await host.resources?.usage(id, setup.store)) ?? 0;
		const legacy = (v: string, uuid: string) => {
			mkdirSync(join(sessions, uuid), { recursive: true });
			writeFileSync(join(sessions, uuid, "session.json"), "x".repeat(1024));
			mkdirSync(join(sessions, "written"), { recursive: true });
			writeFileSync(join(sessions, "written", encodeURIComponent(v)), uuid);
		};
		legacy(`${id}.x`, "old");
		legacy("another.y", "foreign");
		expect(await host.resources?.usage(id, setup.store)).toBeGreaterThan(
			before + 1024,
		);
		await host.resources?.release(id, setup.store);
		expect(await host.resources?.usage(id, setup.store)).toBe(0);
		expect(readdirSync(sessions).sort()).toEqual(["foreign", "written"]);
		expect(readdirSync(join(sessions, "written"))).toEqual(["another.y"]);
		expect(existsSync(join(root, "lanes", id))).toBe(false);
	});
});

test("a commits version reads, forks and makes a changeset, and keeps its commits after the branch moves", async () => {
	const { host } = stubHost(() => [OK]);
	const target = toyTarget();
	commitTo(target, { "b.txt": "b\n" });
	const ir = irOf(
		host,
		[
			{ id: "commits", kind: "commits", config: { revs: "main^!" } },
			...["read", "fork"].map((mode) => ({
				id: mode,
				kind: "agent" as const,
				config: { profile: "builder", seat: "builder", lane: { mode } },
				literals: { prompt: "go" },
				lane: "commits",
			})),
			{ id: "patches", kind: "changeset", config: {}, lane: "commits" },
		],
		"patches",
	);
	const config = configOf(target);
	const { id, result, artifact } = await performed(host, ir, config);
	expect(result).toMatchObject({ outcome: "ok" });
	const patches = artifact("patches", "changeset");
	expect(readdirSync(patches).sort()).toEqual(["0001.patch", "base"]);
	expect(readFileSync(join(patches, "0001.patch"), "utf8")).toContain("b.txt");
	expect(await changed(config, target, `${id}.fork`)).toContain("b.txt");
	commitTo(target, { "c.txt": "c\n" });
	const pinned = await changed(config, target, `${id}.commits`);
	expect(pinned).toContain("b.txt");
	expect(pinned).not.toContain("c.txt");
});

test("the read of a running instance sums its usage and context spend, gives the limits recorded, and counts one call back to a different one", async () => {
	const tool = (command: string, name = "bash") => ({
		kind: "tool",
		name,
		input: { command },
	});
	const read = (...events: HostEvent[]) =>
		repoHost({ harnesses: [] }).running?.(
			{
				concert: "c1",
				id: "build",
				events: [
					{ seq: 1, at: 0, node: "build", expansion: "", type: "running" },
					...events.map((event, i) => ({
						seq: i + 2,
						at: 0,
						node: "build",
						expansion: "",
						type: "progress" as const,
						event,
					})),
				],
			},
			setupOf(configOf(tmp("target"))),
			new AbortController().signal,
		);
	const usage = { kind: "usage", metrics: { tokens_in: 10, tokens_out: 2 } };
	const context = { ...usage, kind: "context", used: 50 };

	expect(
		await read(
			{ kind: "agent", harness: "stub", limits: { tokens: 9 } },
			tool("b", "powershell"),
			tool("b"),
			usage,
			tool("b"),
			context,
			{ kind: "text", text: "hm" },
			tool("b"),
		),
	).toMatchObject({
		usage: { tokens_in: 20, tokens_out: 4 },
		limits: { timeoutMs: undefined, tokens: 9 },
		repeats: { count: 3, text: 'bash {"command":"b"}' },
		fields: { harness: "stub", lane: null },
	});
	expect(await read(tool("b"), tool("b"), tool("a"))).toMatchObject({
		limits: {},
		repeats: undefined,
	});
});

describe("target.seed", () => {
	const check = (
		id: string,
		run: string,
		lane: { mode: string; base?: string } = fresh,
	): NodeSpec => ({
		id,
		kind: "check",
		config: { lane, check: { run } },
	});

	const git = (cwd: string, ...args: string[]) => {
		const result = Bun.spawnSync(["git", "--no-optional-locks", ...args], {
			cwd,
		});
		if (result.exitCode !== 0) throw new Error(result.stderr.toString());
		return result.stdout.toString().trim();
	};

	async function runSeed(
		host: Host,
		ir: Ir,
		config: Composed,
		options: { encore?: Encore; loadCode?: LoadCode } = {},
	) {
		const loadCode = options.loadCode ?? noCode;
		const setup = { ir, config, roots: ROOTS, hosts: [host], loadCode };
		const composed = await compose({
			...setup,
			core: CORE_CONFIG,
			packs: {},
			caps: {},
		});
		expect(composed).toMatchObject({ ok: true });
		const { dataRoot } = config.values;
		if (typeof dataRoot !== "string")
			throw new Error("a seed test needs a data root");
		const dir = join(dataRoot, "concerts");
		const recordPath = join(dataRoot, "record.db");
		const run = perform({
			...setup,
			recordPath,
			dir,
			concurrency: 4,
			encore: options.encore,
		});
		await expect(run).resolves.toHaveProperty("done");
		const { id, done } = await run;
		const result = await done;
		const record = openRecord(recordPath);
		const instances = record.instances(id);
		record.close();
		const artifact = (node: string, port: string) => {
			const output = instances.find((i) => i.node === node)?.outputs?.[port];
			if (
				!output ||
				typeof output !== "object" ||
				!("path" in output) ||
				typeof output.path !== "string"
			) {
				throw new Error(`expected ${node}.${port} to carry an artifact`);
			}
			return join(concertDirs(dir, id).artifacts, output.path);
		};
		return { id, result, instances, artifact };
	}

	const patchText = `diff --git a/a.txt b/a.txt
--- a/a.txt
+++ b/a.txt
@@ -1 +1 @@
-a
+patched
`;

	test("working-copy checks see disk edits and share a changeset base without changing the checkout", async () => {
		const repo = toyTarget({ "deleted.txt": "delete me\n" });
		writeFileSync(join(repo, "a.txt"), "staged\n");
		git(repo, "add", "a.txt");
		writeFileSync(join(repo, "a.txt"), "on disk\n");
		git(repo, "rm", "deleted.txt");
		writeFileSync(join(repo, "new.txt"), "new\n");
		const operator = tmp("operator");
		const excludes = join(operator, "ignore");
		const globalConfig = join(operator, "gitconfig");
		writeFileSync(excludes, "ignored.txt\n");
		git(repo, "config", "--file", globalConfig, "core.excludesFile", excludes);
		writeFileSync(join(repo, "ignored.txt"), "private\n");
		const checkout = () => ({
			status: git(repo, "status", "--short"),
			head: git(repo, "rev-parse", "HEAD"),
			refs: git(repo, "show-ref"),
			index: readFileSync(join(repo, ".git/index")),
			objects: git(
				repo,
				"cat-file",
				"--batch-all-objects",
				"--batch-check=%(objectname)",
			),
			files: ["a.txt", "new.txt", "ignored.txt"].map((path) =>
				readFileSync(join(repo, path), "utf8"),
			),
		});
		const before = checkout();
		const { host } = stubHost(() => [
			{ write: "agent.txt", content: "agent work\n" },
			OK,
		]);
		const readSeed =
			'test "$(cat a.txt)" = "on disk" && test "$(cat new.txt)" = new && test ! -e deleted.txt && test ! -e ignored.txt';
		const graph = irOf(
			host,
			[
				check("first", readSeed),
				check("second", readSeed),
				{
					id: "edit",
					kind: "agent",
					config: agentOn({ mode: "extend" }),
					literals: { prompt: "edit" },
					lane: "first",
				},
				{ id: "work", kind: "changeset", config: {}, lane: "edit" },
				{ id: "clean", kind: "changeset", config: {}, lane: "second" },
			],
			"work",
		);
		const config = configOf(repo, { target: { repo, seed: "working-copy" } });
		const previous = process.env.GIT_CONFIG_GLOBAL;
		process.env.GIT_CONFIG_GLOBAL = globalConfig;
		const { result, instances, artifact } = await runSeed(
			host,
			graph,
			config,
		).finally(() => {
			if (previous === undefined) delete process.env.GIT_CONFIG_GLOBAL;
			else process.env.GIT_CONFIG_GLOBAL = previous;
		});
		expect(result.outcome).toBe("ok");
		expect(instances.find((i) => i.node === "clean")?.status).toBe("ok");
		const work = artifact("work", "changeset");
		const clean = artifact("clean", "changeset");
		const base = readFileSync(join(work, "base"), "utf8").trim();
		expect(base).not.toBe(before.head);
		expect(readFileSync(join(clean, "base"), "utf8").trim()).toBe(base);
		const diffs = patchFiles(work).flatMap((file) =>
			readFileSync(join(work, file), "utf8")
				.split("\n")
				.filter((line) => line.startsWith("diff --git ")),
		);
		expect([...new Set(diffs)]).toEqual(["diff --git a/agent.txt b/agent.txt"]);
		expect(checkout()).toEqual(before);
	});

	test("a sparse checkout keeps omitted files and runs no configured git commands while taking a seed", async () => {
		const repo = toyTarget({
			"keep/file.txt": "old\n",
			"omit/file.txt": "from HEAD\n",
			".gitattributes": "keep/file.txt filter=probe\n",
		});
		git(repo, "sparse-checkout", "set", "--cone", "keep");
		const probes = tmp("probes");
		const marker = join(probes, "ran");
		const script = `#!/bin/sh\n: > '${marker}'\n`;
		for (const name of ["pre-commit", "post-index-change", "probe"]) {
			writeFileSync(join(probes, name), script, { mode: 0o700 });
		}
		git(repo, "config", "core.hooksPath", probes);
		git(repo, "config", "filter.probe.clean", join(probes, "probe"));
		git(repo, "config", "core.fsmonitor", join(probes, "probe"));
		writeFileSync(join(repo, "keep/file.txt"), "from disk\n");
		const { host } = stubHost(() => []);
		const graph = irOf(
			host,
			[
				check(
					"read",
					'test "$(cat keep/file.txt)" = "from disk" && test "$(cat omit/file.txt)" = "from HEAD"',
				),
			],
			"read",
		);
		const config = configOf(repo, { target: { repo, seed: "working-copy" } });
		const { result } = await runSeed(host, graph, config);
		expect(result.outcome).toBe("ok");
		expect(existsSync(marker)).toBe(false);
	});

	test.each(["HEAD", "configured base"])(
		"a layer-relative patch seeds from %s but does not seed an explicit lane base or recorded commits",
		async (base) => {
			const repo = toyTarget();
			git(repo, "branch", "patch-base");
			commitTo(
				repo,
				base === "HEAD"
					? { "tip.txt": "from HEAD\n" }
					: { "a.txt": "wrong base\n", "tip.txt": "only on HEAD\n" },
			);
			const layerDir = tmp("config");
			writeFileSync(join(layerDir, "fix.patch"), patchText);
			const { host } = stubHost(() => []);
			const layer = parseLayer(
				`target:\n  repo: ${relative(layerDir, repo)}\n  seed: { patch: ./fix.patch }\n${base === "HEAD" ? "" : "  base: patch-base\n"}`,
				{
					file: join(layerDir, "config.yaml"),
					layer: "workspace",
					paths: host.paths,
				},
			);
			const config = layered(
				[coreDefaults(tmp("data"), ""), layer],
				host.deferred,
			);
			const tip = base === "HEAD" ? "test -f tip.txt" : "test ! -e tip.txt";
			const picked = base === "HEAD" ? "a" : "wrong base";
			const graph = irOf(
				host,
				[
					check("seeded", `test "$(cat a.txt)" = patched && ${tip}`),
					check("explicit", 'test "$(cat a.txt)" = a && test ! -e tip.txt', {
						mode: "fresh",
						base: "patch-base",
					}),
					{ id: "picked", kind: "commits", config: { revs: "main^!" } },
					{
						...check(
							"recorded",
							`test "$(cat a.txt)" = "${picked}" && test -f tip.txt`,
							{ mode: "read" },
						),
						lane: "picked",
					},
				],
				"seeded",
			);
			const { result, instances } = await runSeed(host, graph, config);
			expect(result.outcome).toBe("ok");
			expect(instances.find((i) => i.node === "explicit")?.status).toBe("ok");
			expect(instances.find((i) => i.node === "recorded")?.status).toBe("ok");
		},
	);

	test.each(["missing", "conflicting"])(
		"a %s patch fails the node and names the patch path and base",
		async (kind) => {
			const repo = toyTarget({ "a.txt": "not the patch context\n" });
			const base = git(repo, "rev-parse", "HEAD");
			const patch = join(tmp("patch"), `${kind}.patch`);
			if (kind === "conflicting") writeFileSync(patch, patchText);
			const { host } = stubHost(() => []);
			const graph = irOf(host, [check("check", "true")], "check");
			const config = configOf(repo, {
				target: { repo, base, seed: { patch } },
			});
			const { result } = await runSeed(host, graph, config);
			expect(result).toMatchObject({
				outcome: "failed",
				node: "check",
				reason: carrying(patch, base),
			});
		},
	);

	test("an untracked nested repository fails the seeded node and names its path", async () => {
		const repo = toyTarget();
		const nested = join(repo, "nested-repo");
		mkdirSync(nested);
		git(nested, "init", "-q");
		commitTo(nested, { "inner.txt": "inner\n" });
		const { host } = stubHost(() => []);
		const graph = irOf(host, [check("check", "true")], "check");
		const config = configOf(repo, { target: { repo, seed: "working-copy" } });
		const { result } = await runSeed(host, graph, config);
		expect(result).toMatchObject({
			outcome: "failed",
			node: "check",
			reason: carrying("nested-repo"),
		});
	});

	test("composition refuses working-copy with target.base and names both keys", async () => {
		const repo = toyTarget();
		const { host } = stubHost(() => []);
		const ir = irOf(host, [check("check", "true")], "check");
		const config = configOf(repo, {
			target: { repo, base: "main", seed: "working-copy" },
		});
		const composed = await compose({
			ir,
			config,
			roots: ROOTS,
			core: CORE_CONFIG,
			packs: {},
			hosts: [host],
			loadCode: noCode,
			caps: {},
		});
		expect(composed.ok).toBe(false);
		const diagnostics = composed.ok ? [] : composed.diagnostics;
		expect(
			diagnostics.map((d) => `${d.message}\n${d.hint ?? ""}`).join("\n"),
		).toEqual(carrying("target.base", "target.seed"));
	});

	test("a code node sees the concert's seed commit separately from the base revision", async () => {
		const repo = toyTarget();
		const head = git(repo, "rev-parse", "HEAD");
		writeFileSync(join(repo, "a.txt"), "edited\n");
		const { host } = stubHost(() => []);
		const graph = irOf(
			host,
			[
				check(
					"check",
					'printf "%s\\n" "$MAESTRO_LANE_BASE" > "$MAESTRO_CHECK_OUTPUT/base"',
				),
			],
			"check",
		);
		const node: IrNode = {
			id: "facts",
			kind: "code",
			worker: {
				runtime: TS_RUNTIME,
				module: "m.ts",
				export: "facts",
				codeHash: `sha256:${"0".repeat(64)}`,
			},
			out: { seed: { type: "string" }, revision: { type: "string" } },
		};
		const ir: Ir = {
			...graph,
			nodes: [...graph.nodes, node],
			edges: [
				{ kind: "control", from: { node: "check" }, to: { node: "facts" } },
			],
			result: { node: "facts" },
		};
		const config = configOf(repo, { target: { repo, seed: "working-copy" } });
		const loadCode: LoadCode =
			async () =>
			(_, { env }) => ({
				seed: env.repo?.seed,
				revision: env.repo?.revision,
			});
		const { result, artifact } = await runSeed(host, ir, config, { loadCode });
		expect(result.outcome).toBe("ok");
		const base = readFileSync(
			join(artifact("check", "output"), "base"),
			"utf8",
		).trim();
		expect(base).not.toBe(head);
		expect(result).toMatchObject({ outputs: { seed: base, revision: head } });
	});

	test("a clean working-copy seed uses HEAD, and an encore with edited seed content performs", async () => {
		const repo = toyTarget();
		const head = git(repo, "rev-parse", "HEAD");
		const { host } = stubHost(() => []);
		const graph = irOf(
			host,
			[
				check("check", 'cat a.txt > "$MAESTRO_CHECK_OUTPUT/a.txt"'),
				{ id: "changes", kind: "changeset", config: {}, lane: "check" },
			],
			"changes",
		);
		const config = configOf(repo, { target: { repo, seed: "working-copy" } });
		const first = await runSeed(host, graph, config);
		expect(first.result.outcome).toBe("ok");
		expect(
			readFileSync(
				join(first.artifact("changes", "changeset"), "base"),
				"utf8",
			).trim(),
		).toBe(head);
		writeFileSync(join(repo, "a.txt"), "edited\n");
		const encore = await runSeed(host, graph, config, {
			encore: { of: first.id, guidance: [] },
		});
		expect(encore.result.outcome).toBe("ok");
		expect(
			readFileSync(join(encore.artifact("check", "output"), "a.txt"), "utf8"),
		).toBe("edited\n");
	});
});

test("param reads a lane ref and refuses other text", () => {
	const { host } = stubHost(() => []);
	expect(host.param?.("repo.lane", "c1.lens[risk]/skeptic")).toEqual({
		value: "c1.lens[risk]/skeptic",
	});
	expect(host.param?.("repo.lane", "nodot")).toMatchObject({
		diagnostics: [{ code: "HOST.param" }],
	});
});

test("the read of a running instance ends when a pipe in its lane keeps git waiting, and says the lane could not be read", async () => {
	const config = configOf(toyTarget());
	const setup = setupOf(config);
	const { lanes } = openTarget(setup.store, config.values.target.repo);
	const { dir } = await lanes.fresh("main", "c1.build");
	expect(Bun.spawnSync(["mkfifo", join(dir, ".gitignore")]).exitCode).toBe(0);
	const { timeout } = AbortSignal;
	using _ = spyOn(AbortSignal, "timeout").mockImplementation(() =>
		timeout.call(AbortSignal, 100),
	);

	const read = await repoHost({ harnesses: [] }).running?.(
		{
			concert: "c1",
			id: "build",
			events: [
				{ seq: 1, at: 0, node: "build", expansion: "", type: "running" },
			],
		},
		setup,
		new AbortController().signal,
	);

	expect(read).toMatchObject({
		fields: { lane: null },
		text: "lane  could not be read",
	});
});

describe("sweep", () => {
	const HOUR = 3_600_000;
	const sweep = async (
		store: string,
		recorded: RecordedFacts,
		signal?: AbortSignal,
	) => repoHost({ harnesses: [] }).resources?.sweep?.(store, recorded, signal);

	const age = (gitDir: string, hours = 25) => {
		const at = new Date(Date.now() - hours * HOUR);
		utimesSync(join(gitDir, "HEAD"), at, at);
	};

	// A target's folder that nothing uses, with an object only its store holds.
	async function unusedFolder(store?: string) {
		const target = toyTarget();
		const config = configOf(target);
		const at = store ?? setupOf(config).store;
		const { root, lanes } = openTarget(at, target);
		await lanes.fresh("main", "gone.x");
		await lanes.drop("gone");
		const gitDir = join(root, "store.git");
		const only = join(gitDir, "only-here");
		writeFileSync(only, "");
		age(gitDir);
		return { target, config, store: at, root, gitDir, only };
	}

	type Folder = Awaited<ReturnType<typeof unusedFolder>>;

	test.each<[string, (f: Folder) => ReturnType<RecordedFacts>]>([
		["is recorded without facts", () => [{}, undefined]],
		[
			"is recorded with a target that leads to it",
			({ target }) => [{ repo: { target } }],
		],
		[
			"opens it",
			({ store, target }) => {
				openTarget(store, target);
				return [];
			},
		],
		[
			"leaves a session in it",
			({ root }) => {
				mkdirSync(join(root, "sessions/late"), { recursive: true });
				writeFileSync(join(root, "sessions/late/session.json"), "{}");
				return [];
			},
		],
	])(
		"a folder stays whole when a concert %s after its store moved aside",
		async (_, happens) => {
			const f = await unusedFolder();
			const recorded = () => (existsSync(f.gitDir) ? [] : happens(f));
			expect(await sweep(f.store, recorded)).toEqual([]);
			expect(existsSync(f.only)).toBe(true);
		},
	);

	test("a store opened less than 24 hours ago stays, and no target or one with no folder holds none back", async () => {
		const f = await unusedFolder();
		age(f.gitDir, 23);
		await sweep(f.store, () => [{ repo: {} }]);
		expect(existsSync(f.only)).toBe(true);
		age(f.gitDir);
		const unopened = { repo: { target: toyTarget() } };
		await sweep(f.store, () => [{ repo: {} }, unopened]);
		expect(existsSync(f.root)).toBe(false);
	});

	// A recorded target that is a link below `priv`, which `hide` then closes to a reader.
	async function keptBehind(hide: (priv: string) => void) {
		const f = await unusedFolder();
		const priv = join(toyTarget(), "priv");
		mkdirSync(priv);
		const link = join(priv, "link");
		symlinkSync(f.target, link);
		hide(priv);
		try {
			expect(await sweep(f.store, () => [{ repo: { target: link } }])).toEqual(
				[],
			);
			expect(existsSync(f.only)).toBe(true);
		} finally {
			if (existsSync(priv)) chmodSync(priv, 0o755);
		}
	}

	test.skipIf(process.getuid?.() === 0)(
		"a store whose recorded target is behind an unreadable directory stays",
		() => keptBehind((priv) => chmodSync(priv, 0o000)),
	);

	test("a store whose recorded target is behind a missing directory stays", () =>
		keptBehind((priv) => renameSync(priv, `${priv}.away`)));

	test("a missing target whose folder the store has keeps that folder alone", async () => {
		const gone = await unusedFolder();
		const other = await unusedFolder(gone.store);
		rmSync(gone.target, { recursive: true });
		await sweep(gone.store, () => [{ repo: { target: gone.target } }]);
		expect(existsSync(gone.only)).toBe(true);
		expect(existsSync(other.root)).toBe(false);
	});

	const holdRef = ({ gitDir, target }: Folder) => {
		const { stdout } = Bun.spawnSync(["git", "rev-parse", "main"], {
			cwd: target,
		});
		mkdirSync(join(gitDir, "refs/heads"), { recursive: true });
		writeFileSync(join(gitDir, "refs/heads/kept"), stdout);
	};

	// A running lane reads the objects of the store, so even a short move would break it.
	test
		.skipIf(process.getuid?.() === 0)
		.each<[string, boolean, (f: Folder) => void]>([
			["a recorded target", true, () => {}],
			["a ref", false, holdRef],
			["a recent open", false, ({ gitDir }) => age(gitDir, 1)],
		])("a store in use by %s is never moved", async (_, led, use) => {
		const f = await unusedFolder();
		use(f);
		const facts = led ? [{ repo: { target: f.target } }] : [];
		chmodSync(f.root, 0o555);
		try {
			expect(await sweep(f.store, () => facts)).toEqual([]);
		} finally {
			chmodSync(f.root, 0o755);
		}
	});

	test("a store that git cannot read stays, with a warning that keeps the fix apart from git's words", async () => {
		const f = await unusedFolder();
		writeFileSync(join(f.gitDir, "HEAD"), "");
		age(f.gitDir);
		expect(await sweep(f.store, () => [])).toEqual([
			{
				message: expect.stringContaining(f.gitDir),
				hint: expect.stringContaining(f.gitDir),
			},
		]);
		expect(existsSync(f.only)).toBe(true);
	});

	test.each<[string, (f: Folder) => void]>([
		[
			"a broken ref",
			({ gitDir }) => {
				mkdirSync(join(gitDir, "refs/heads"), { recursive: true });
				writeFileSync(join(gitDir, "refs/heads/broken"), "HEAD");
			},
		],
		["a ref", holdRef],
		["a recent open", ({ gitDir }) => age(gitDir, 1)],
	])("a stopped removal puts back a store with %s", async (_, use) => {
		const f = await unusedFolder();
		use(f);
		renameSync(f.gitDir, join(f.root, "store.aside"));
		await sweep(f.store, () => []);
		expect(existsSync(f.only)).toBe(true);
	});

	test.each([
		["is aside", "store.aside", true],
		["has begun to be deleted", "store.marked", false],
	])(
		"a concert whose store %s performs, and only a whole store comes back",
		async (_, name, back) => {
			const f = await unusedFolder();
			renameSync(f.gitDir, join(f.root, name));
			if (!back) rmSync(join(f.root, name, "HEAD"));
			const { host } = stubHost(() => [OK]);
			const ir = irOf(
				host,
				[
					{
						id: "x",
						kind: "agent",
						config: agentOn(fresh),
						literals: { prompt: "go" },
					},
				],
				"x",
			);
			expect((await performed(host, ir, f.config)).result.outcome).toBe("ok");
			expect(targetGitDir(f.store, f.target)).toBe(f.gitDir);
			expect(existsSync(f.only)).toBe(back);
		},
	);

	test.each(["store.aside", "store.marked"])(
		"a removal stopped with its store at %s is finished",
		async (name) => {
			const f = await unusedFolder();
			renameSync(f.gitDir, join(f.root, name));
			await sweep(f.store, () => []);
			expect(existsSync(f.root)).toBe(false);
		},
	);

	test("a changeset command that opens an aside store once keeps it from the next prune", async () => {
		const f = await unusedFolder();
		renameSync(f.gitDir, join(f.root, "store.aside"));
		expect(targetGitDir(f.store, f.target)).toBe(f.gitDir);
		await sweep(f.store, () => []);
		expect(existsSync(f.only)).toBe(true);
	});

	test("a folder in which a concert is making a new store stays", async () => {
		const f = await unusedFolder();
		rmSync(f.gitDir, { recursive: true });
		const refs = join(f.root, "store.init-x/refs");
		mkdirSync(refs, { recursive: true });
		expect(await sweep(f.store, () => [])).toEqual([]);
		expect(existsSync(refs)).toBe(true);
	});

	test("a session is made although a prune removes its directory before its record is written", async () => {
		const { root } = await unusedFolder();
		const write = fs.writeFileSync;
		const pruned = spyOn(fs, "writeFileSync").mockImplementationOnce(
			(path, ...rest) => {
				rmSync(root, { recursive: true });
				write(path, ...rest);
			},
		);
		try {
			const { dir } = mintSession(root, "stub", "new", "x");
			expect(openSession(root, "new.x").dir).toBe(dir);
			expect(existsSync(dir)).toBe(true);
		} finally {
			pruned.mockRestore();
		}
	});

	// Each runs `open` at one moment of the removal of the empty directories.
	type Moment = (f: Folder, open: () => void) => { mockRestore: () => void };

	const atFirstRemoval: Moment = (_, open) => {
		const remove = fs.rmdirSync;
		return spyOn(fs, "rmdirSync").mockImplementationOnce((path) => {
			open();
			remove(path);
		});
	};

	// Runs `before` ahead of each read of a directory.
	const onRead = (before: (path: string) => void) => {
		const read = fs.readdirSync;
		return spyOn(fs, "readdirSync").mockImplementation(((
			...args: Parameters<typeof read>
		) => {
			before(String(args[0]));
			return read(...args);
		}) as typeof read);
	};

	// The third read of the folder once its store is gone comes after its directories are listed.
	const atThirdRead: Moment = ({ root, gitDir }, open) => {
		const aside = ["store.aside", "store.marked"].map((n) => join(root, n));
		let reads = 0;
		return onRead((path) => {
			if (path !== root || [gitDir, ...aside].some(existsSync)) return;
			reads += 1;
			if (reads === 3) open();
		});
	};

	test.each<[string, Moment]>([
		["at the first removal", atFirstRemoval],
		["before the check", atThirdRead],
	])(
		"a session made %s of the empty directories stays, without a warning",
		async (_, moment) => {
			const f = await unusedFolder();
			mkdirSync(join(f.root, "sessions"));
			const opened = moment(f, () => mintSession(f.root, "stub", "new", "x"));
			try {
				expect(await sweep(f.store, () => [])).toEqual([]);
				expect(existsSync(openSession(f.root, "new.x").dir)).toBe(true);
			} finally {
				opened.mockRestore();
			}
		},
	);

	test.skipIf(process.getuid?.() === 0)(
		"a session that cannot be written fails with the file system's reason",
		async () => {
			const { root } = await unusedFolder();
			chmodSync(root, 0o555);
			try {
				expect(() => mintSession(root, "stub", "new", "x")).toThrow(
					expect.objectContaining({ code: "EACCES" }),
				);
			} finally {
				chmodSync(root, 0o755);
			}
		},
	);

	test("a folder that another prune removes meanwhile gets no warning", async () => {
		const first = await unusedFolder();
		const folders = [first, await unusedFolder(first.store)];
		// At the last check of one removal, the folder whose store is still in place goes.
		const recorded = () => {
			const waiting = folders.filter(({ gitDir }) => existsSync(gitDir));
			if (waiting.length === 1)
				rmSync(waiting[0]?.root ?? "", { recursive: true });
			return [];
		};
		expect(await sweep(first.store, recorded)).toEqual([]);
	});

	test("a directory that goes while a folder is searched keeps the folder, without a warning", async () => {
		const { root, store, only } = await unusedFolder();
		const gone = join(root, "sessions");
		mkdirSync(gone);
		const searched = onRead((path) => {
			if (path === gone) rmSync(gone, { recursive: true, force: true });
		});
		try {
			expect(await sweep(store, () => [])).toEqual([]);
			expect(existsSync(only)).toBe(true);
		} finally {
			searched.mockRestore();
		}
	});

	test.skipIf(process.getuid?.() === 0)(
		"a folder that cannot be searched stays, with a warning",
		async () => {
			const { root, store, only } = await unusedFolder();
			const closed = join(root, "sessions");
			mkdirSync(closed, { mode: 0o000 });
			try {
				expect(await sweep(store, () => [])).toHaveLength(1);
				expect(existsSync(only)).toBe(true);
			} finally {
				chmodSync(closed, 0o755);
			}
		},
	);

	test("a session made after the last check of a removal stays whole", async () => {
		const { root, store, gitDir } = await unusedFolder();
		const recorded = () => {
			if (!existsSync(gitDir))
				queueMicrotask(() => mintSession(root, "stub", "new", "x"));
			return [];
		};
		expect(await sweep(store, recorded)).toEqual([]);
		expect(existsSync(gitDir)).toBe(false);
		expect(existsSync(openSession(root, "new.x").dir)).toBe(true);
	});

	test.skipIf(process.getuid?.() === 0)(
		"an empty folder that cannot be removed gets a warning",
		async () => {
			const { root, store } = await unusedFolder();
			chmodSync(store, 0o555);
			try {
				expect(await sweep(store, () => [])).toHaveLength(1);
				expect(existsSync(root)).toBe(true);
			} finally {
				chmodSync(store, 0o755);
			}
		},
	);

	test("a signal lets the removal under way end and starts no other", async () => {
		const first = await unusedFolder();
		const second = await unusedFolder(first.store);
		const folders = [first, second];
		const left = () => folders.filter(({ root }) => existsSync(root));
		const stop = new AbortController();
		const recorded = () => {
			if (!folders.every(({ gitDir }) => existsSync(gitDir))) stop.abort();
			return [];
		};
		await sweep(first.store, recorded, stop.signal);
		expect(left()).toHaveLength(1);

		const during = new AbortController();
		const late = () => {
			queueMicrotask(() => during.abort());
			return [];
		};
		await sweep(first.store, late, during.signal);
		expect(left()).toHaveLength(1);

		const [kept = first] = left();
		const marked = join(kept.root, "store.marked");
		renameSync(kept.gitDir, marked);
		await sweep(first.store, () => [], AbortSignal.abort());
		expect(existsSync(marked)).toBe(true);
	});
});
