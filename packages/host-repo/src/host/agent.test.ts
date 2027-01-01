import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { isAbsolute, join } from "node:path";
import { carrying } from "@maestro/ir/fixtures/matchers";
import { until } from "@maestro/transcript";
import type { HarnessRequest, StubStep } from "../harness/index";
import { OUTBOX, stubHarness } from "../harness/index";
import { resolveProfile } from "../profile/index";
import { LAST_TURN } from "./frame";
import { probe, probeRequest } from "./probe";
import {
	concertUsage,
	findPartial,
	openSession,
	openTarget,
	releaseConcert,
	replacePartial,
} from "./store";
import {
	agentOn,
	changed,
	cleanup,
	commitTo,
	configOf,
	DONE,
	fresh,
	irOf,
	type NodeSpec,
	OK,
	PACK,
	performed,
	profile,
	reply,
	sandboxed,
	setupOf,
	start,
	stubHost,
	tmp,
	toyTarget,
} from "./test-support";
import { keepWindow, windowOf } from "./windows";

afterEach(cleanup);

const realSetTimeout = globalThis.setTimeout;
const waits: number[] = [];
// The retry waits kept to run by hand, while holding; else each runs at once.
let held: (() => void)[] | undefined;
// Whether a last turn's five minutes pass at once.
let hurried = false;
beforeEach(() => {
	waits.length = 0;
	held = undefined;
	hurried = false;
	globalThis.setTimeout = ((f: () => void, ms?: number) => {
		if (ms === 30_000) {
			waits.push(ms);
			held?.push(f);
			return realSetTimeout(held ? () => {} : f, 0);
		}
		return realSetTimeout(f, hurried && ms === 300_000 ? 0 : ms);
	}) as typeof setTimeout;
});
afterEach(() => {
	globalThis.setTimeout = realSetTimeout;
});

const usage = (tokens_in: number): StubStep => ({
	emit: { type: "usage", tokens_in, tokens_out: 1 },
});
const fault = (transient: boolean): StubStep => ({
	emit: { type: "fault", reason: "529 overloaded", transient },
});

type Limits = { timeout?: string; tokens?: number };

function limitedProfile(limits: Limits | undefined): string {
	if (!limits) return "builder";
	const name = `limited-${limits.timeout ?? "none"}-${limits.tokens ?? "none"}`;
	profile(
		name,
		`runtime: { harness: stub, model: none }\nlimits: ${JSON.stringify(limits)}\n`,
	);
	return name;
}

const lone = (host: Parameters<typeof irOf>[0], limits?: Limits) =>
	irOf(
		host,
		[
			{
				id: "x",
				kind: "agent",
				config: agentOn({ mode: "fresh" }, limitedProfile(limits)),
				literals: { prompt: "go" },
			},
		],
		"x",
	);

async function run(steps: (n: number) => StubStep[]) {
	const { host, requests } = stubHost(() => steps(requests.length));
	const { result, instances } = await performed(
		host,
		lone(host),
		configOf(toyTarget()),
	);
	return { result, metrics: instances[0]?.metrics, requests };
}

// The continuation text without its `/tmp` line, whose wording a test does not pin.
const withoutTmp = (text: string) =>
	text
		.split("\n")
		.filter((l) => !l.startsWith("- /tmp: "))
		.join("\n");

describe("agent retry", () => {
	test("a transient failure then success ends ok with every attempt's metrics", async () => {
		const { result, metrics, requests } = await run((n) =>
			n === 1 ? [usage(10), fault(true)] : [usage(5), OK],
		);
		expect(result).toMatchObject({ outcome: "ok" });
		expect(metrics).toEqual({ tokens_in: 15, tokens_out: 2 });
		expect(requests).toHaveLength(2);
		expect(requests[1]?.prompt).toContain("cut off");
		expect(requests[1]?.session).toEqual(requests[0]?.session);
		expect(waits).toHaveLength(1);
	});

	test("transient failures past MAX_RETRIES fail with the attempt count", async () => {
		const { result, metrics, requests } = await run(() => [
			usage(1),
			fault(true),
		]);
		expect(requests).toHaveLength(3);
		expect(result).toMatchObject({
			outcome: "failed",
			reason: carrying("529 overloaded", "3 attempts"),
		});
		expect(metrics).toMatchObject({ tokens_in: 3 });
	});

	test("a non-transient failure is not retried", async () => {
		const { result, requests } = await run(() => [fault(false)]);
		expect(requests).toHaveLength(1);
		expect(result).toMatchObject({
			outcome: "failed",
			reason: "529 overloaded",
		});
	});

	test("a cancel during the wait ends the node with no retry", async () => {
		held = [];
		const { host, requests } = stubHost(() => [fault(true)]);
		const { concert } = await start(host, lone(host), configOf(toyTarget()));
		await until(() => waits.length > 0);
		await concert.cancel();
		for (const f of held) f();
		expect(await concert.done).toMatchObject({ outcome: "failed" });
		await Bun.sleep(50);
		expect(requests).toHaveLength(1);
	});
});

describe("agent session", () => {
	profile(
		"before",
		"runtime: { harness: stub, model: none }\nattachments: { kb: { path: kb.md, hint: kb }, old: { path: old, hint: old } }\n",
		{ "kb.md": "a\n", old: "o\n" },
	);
	profile(
		"after",
		"runtime: { harness: stub, model: none }\nattachments: { kb: { path: kb.md, hint: kb }, new: { path: new, hint: new } }\n",
		{ "kb.md": "b\n", new: "n\n" },
	);
	const agent = (id: string, spec: Partial<NodeSpec> = {}): NodeSpec => ({
		id,
		kind: "agent",
		config: agentOn({ mode: "fresh" }),
		literals: { prompt: "go" },
		...spec,
	});
	const extending: Partial<NodeSpec> = {
		config: agentOn({ mode: "extend" }),
		lane: "w",
	};
	const turnFile = (dir: string) => join(dir, "..", "turn.json");
	const keptTask = (dir: string): string | undefined =>
		existsSync(turnFile(dir))
			? JSON.parse(readFileSync(turnFile(dir), "utf8")).task
			: undefined;
	const previousOf = (req: HarnessRequest) =>
		(req.readOnly ?? [])
			.filter((b) => b.dst?.startsWith("/in/previous/"))
			.map((b) => readFileSync(b.src, "utf8"));
	type Row = [string, string, boolean, Partial<NodeSpec>, string | RegExp];
	test.each<Row>([
		[
			"nothing changed",
			"builder",
			false,
			extending,
			"- Task: unchanged.\n- Attachments: unchanged.\n- Working copy: unchanged.",
		],
		[
			"the task changed",
			"builder",
			false,
			{ ...extending, literals: { prompt: "again" } },
			"- Task: changed, the new text below.\n- Attachments: unchanged.\n- Working copy: unchanged.",
		],
		[
			"the working copy moved",
			"builder",
			true,
			{},
			/^- Task: unchanged\.\n- Attachments: unchanged\.\n- Working copy: was `(\w{40})`, now `(?!\1)(\w{40})`[^\n]*checked out fresh[^\n]*`git diff \1 \2`[^\n]*\.\n- \/tmp: [^\n]*$/,
		],
		[
			"an attachment changed, one is new and one dropped",
			"before",
			false,
			{ ...extending, config: agentOn({ mode: "extend" }, "after") },
			"- Task: unchanged.\n- Attachments: `/in/kb.md` changed, the earlier copy at `/in/previous/kb.md`; `/in/new` new; `/in/old` dropped.\n- Working copy: unchanged.",
		],
	])(
		"when %s, a continuation runs in the session it is given and is told so",
		async (_, first, writes, second, delta) => {
			let turn = 0;
			const kept: (string | undefined)[] = [];
			const previous: string[] = [];
			const { host, requests } = stubHost((req) => {
				kept.push(keptTask(req.session.dir));
				previous.push(...previousOf(req));
				return writes && turn++ === 0
					? [{ write: "w.txt", content: "w" }, OK]
					: [OK];
			});
			const ir = irOf(
				host,
				[
					agent("w", { config: agentOn({ mode: "fresh" }, first) }),
					agent("r", { ...second, session: "w" }),
				],
				"r",
			);
			const { id, instances } = await performed(
				host,
				ir,
				configOf(toyTarget()),
			);
			const [minted, continuing] = requests;
			expect(minted?.prompt).toStartWith("go");
			expect(continuing?.session).toEqual(minted?.session);
			expect(minted?.session.dir).toEndWith(
				`sessions/${encodeURIComponent(`${id}.w`)}/harness`,
			);
			for (const node of ["w", "r"]) {
				const instance = instances.find((i) => i.node === node);
				expect(instance?.outputs?.session).toBe(`${id}.w`);
				expect(instance?.enrichment?.sessionDir).toBe(minted?.session.dir);
			}
			const [since = "", task] = (continuing?.prompt ?? "")
				.replace("# Since your last turn\n\n", "")
				.split("\n\n# Task\n\n");
			expect(since).toMatch(delta);
			expect(since.split("\n")).toHaveLength(4);
			const given = String(second.literals?.prompt ?? "go");
			expect(task).toStartWith(given);
			expect(previous).toEqual(first === "before" ? ["a\n"] : []);
			kept.push(keptTask(minted?.session.dir ?? ""));
			expect(kept).toEqual([undefined, "go", given]);
		},
	);

	test("a continuation on a lane checked out at its last turn's commit is told that commit was checked out fresh and files outside it are gone", async () => {
		let turn = 0;
		const { host, requests } = stubHost(() =>
			turn++ === 0 ? [{ write: "w.txt", content: "w" }, OK] : [OK],
		);
		const ir = irOf(
			host,
			[
				agent("w"),
				agent("r", {
					config: agentOn({ mode: "fork" }),
					lane: "w",
					session: "w",
				}),
			],
			"r",
		);
		const target = toyTarget();
		const config = configOf(target);
		const { id } = await performed(host, ir, config);
		const patch = await changed(config, target, `${id}.w`);
		const commit = /^From ([0-9a-f]{40})/m.exec(patch)?.[1] ?? "";
		expect(commit).toMatch(/^[0-9a-f]{40}$/);
		const [since = ""] = (requests[1]?.prompt ?? "")
			.replace("# Since your last turn\n\n", "")
			.split("\n\n# Task\n\n");
		const lines = since.split("\n");
		expect(lines).toHaveLength(4);
		const wc = lines.find((l) => l.startsWith("- Working copy: ")) ?? "";
		expect(wc).toContain(commit);
		expect(wc).toContain("checked out fresh");
		expect(wc).toMatch(/outside\b.*\bgone/i);
		expect(wc).not.toMatch(/uncommitted/i);
		expect(wc).not.toContain("unchanged");
	});

	test("a continuation extending another node's moved lane keeps today's working copy line without checked out fresh", async () => {
		let turn = 0;
		const { host, requests } = stubHost(() => {
			turn++;
			if (turn === 1) return [{ write: "w.txt", content: "w" }, OK];
			if (turn === 2) return [{ write: "m.txt", content: "m" }, OK];
			return [OK];
		});
		const ir = irOf(
			host,
			[
				agent("w"),
				agent("m", { ...extending, lane: "w" }),
				agent("r", { ...extending, lane: "m", session: "w" }),
			],
			"r",
		);
		const target = toyTarget();
		const config = configOf(target);
		const { id } = await performed(host, ir, config);
		const fromPatch = await changed(config, target, `${id}.w`);
		const toPatch = await changed(config, target, `${id}.m`);
		const from = /^From ([0-9a-f]{40})/m.exec(fromPatch)?.[1] ?? "";
		const to =
			[...toPatch.matchAll(/^From ([0-9a-f]{40})/gm)].at(-1)?.[1] ?? "";
		expect(from).toMatch(/^[0-9a-f]{40}$/);
		expect(to).toMatch(/^[0-9a-f]{40}$/);
		expect(to).not.toBe(from);
		const [since = ""] = (requests[2]?.prompt ?? "")
			.replace("# Since your last turn\n\n", "")
			.split("\n\n# Task\n\n");
		expect(withoutTmp(since)).toBe(
			`- Task: unchanged.\n- Attachments: unchanged.\n- Working copy: was \`${from}\`, now \`${to}\`; \`git diff ${from} ${to}\` shows what changed.`,
		);
	});

	test("a continuation whose turn declares outputs is told the outbox is empty and each file is written whole", async () => {
		const pr = { file: "pr.md", format: "markdown" };
		const { host, requests } = stubHost(() => [
			{ write: `${OUTBOX}/pr.md`, content: "draft\n" },
			OK,
		]);
		const ir = irOf(
			host,
			[
				agent("w", {
					config: { ...agentOn({ mode: "fresh" }), out: { pr } },
				}),
				agent("r", {
					config: { ...agentOn({ mode: "extend" }), out: { pr } },
					lane: "w",
					session: "w",
				}),
			],
			"r",
		);
		await performed(host, ir, configOf(toyTarget()));
		const [since = ""] = (requests[1]?.prompt ?? "")
			.replace("# Since your last turn\n\n", "")
			.split("\n\n# Task\n\n");
		const lines = since.split("\n");
		expect(lines).toHaveLength(5);
		const outbox = lines.find((l) => l.startsWith("- Outbox: ")) ?? "";
		expect(outbox).toMatch(/\bempty\b/i);
		expect(outbox).toMatch(/\bwhole\b/i);
	});

	test("a continuation whose relay changed is told its task changed, and given the new relay text", async () => {
		const relayed = (text: string): Partial<NodeSpec> => ({
			config: {
				...agentOn({ mode: "extend" }),
				relay: [{ name: "Findings", schema: { type: "string" } }],
			},
			lane: "w",
			literals: { prompt: "go", Findings: text },
		});
		const { host, requests } = stubHost(() => [OK]);
		const ir = irOf(
			host,
			[
				agent("w", {
					...relayed("old"),
					config: {
						...agentOn({ mode: "fresh" }),
						relay: [{ name: "Findings", schema: { type: "string" } }],
					},
					lane: undefined,
				}),
				agent("r", { ...relayed("new"), session: "w" }),
			],
			"r",
		);
		await performed(host, ir, configOf(toyTarget()));
		expect(withoutTmp(requests[1]?.prompt ?? "")).toBe(
			"# Since your last turn\n\n- Task: changed, the new text below.\n- Attachments: unchanged.\n- Working copy: unchanged.\n\n# Task\n\ngo\n\n## Findings\n\nnew",
		);
	});

	test("a relay of a typed value is YAML with a multi-line string as a block scalar", async () => {
		const { host, requests } = stubHost(() => [OK]);
		const ir = irOf(
			host,
			[
				agent("w", {
					config: {
						...agentOn({ mode: "fresh" }),
						relay: [{ name: "map", schema: { type: "object" } }],
					},
					literals: {
						prompt: "go",
						map: {
							pinned: [
								{ requirement: "r", file: "f", test: "1", misses: "a\nb" },
							],
							deferred: [],
							untestable: [],
						},
					},
				}),
			],
			"w",
		);
		await performed(host, ir, configOf(toyTarget()));
		expect(requests[0]?.prompt).toEndWith(
			'## map\n\npinned:\n  - requirement: r\n    file: f\n    test: "1"\n    misses: |-\n      a\n      b\ndeferred: []\nuntestable: []',
		);
	});

	test("a turn cut short keeps the earlier turn as the session's last", async () => {
		const { host, requests } = stubHost(() =>
			requests.length > 1 ? [{ hang: true }] : [OK],
		);
		const ir = irOf(
			host,
			[agent("w"), agent("r", { literals: { prompt: "again" }, session: "w" })],
			"r",
		);
		const { concert } = await start(host, ir, configOf(toyTarget()));
		await until(() => requests.length >= 2);
		await concert.cancel();
		expect(await concert.done).toMatchObject({ outcome: "failed" });
		expect(keptTask(requests[1]?.session.dir ?? "")).toBe("go");
	});

	type Broken = [
		string,
		(home: string) => void,
		string,
		(session: string, home: string) => unknown,
	];
	test.each<Broken>([
		[
			"its concert was pruned",
			(home) => rmSync(home, { recursive: true }),
			"builder",
			(session) => carrying(session, "'w'", "pruned"),
		],
		[
			"it runs on another harness",
			() => {},
			"other",
			(session) => carrying(session, "profile other", "harness 'stub'"),
		],
		[
			"its last turn is missing",
			(home) => rmSync(join(home, "turn.json")),
			"builder",
			(session, home) => carrying(session, join(home, "turn.json")),
		],
		[
			"its last turn is malformed",
			(home) => writeFileSync(join(home, "turn.json"), "{"),
			"builder",
			(session, home) => carrying(session, join(home, "turn.json")),
		],
	])(
		"continuing a session when %s fails the agent",
		async (_, broken, name, reason) => {
			const { host, requests } = stubHost(() => [OK]);
			const config = configOf(toyTarget());
			const first = await performed(
				host,
				irOf(host, [agent("w")], "w"),
				config,
			);
			const session = `${first.id}.w`;
			const home = join(requests[0]?.session.dir ?? "", "..");
			broken(home);
			const ir = irOf(
				host,
				[
					agent("r", {
						config: agentOn({ mode: "fresh" }, name),
						literals: { prompt: "go", session },
					}),
				],
				"r",
			);
			const { result } = await performed(host, ir, config);
			expect(result).toMatchObject({
				outcome: "failed",
				reason: reason(session, home),
			});
			expect(requests).toHaveLength(1);
		},
	);
});

describe("agent encore", () => {
	const agent = (id: string, spec: Partial<NodeSpec> = {}): NodeSpec => ({
		id,
		kind: "agent",
		config: agentOn(fresh),
		literals: { prompt: "go" },
		...spec,
	});
	const optedOut = agent("x", { config: { ...agentOn(fresh), encore: false } });

	test("an encore continues each counterpart's session, but at a session input, an opted-out seat or a released one", async () => {
		const { host, requests } = stubHost(() => [OK]);
		const config = configOf(toyTarget());
		const again = (n: number) => ({
			...config,
			values: { ...config.values, concurrency: n },
		});
		type Run = Awaited<ReturnType<typeof performed>>;
		const seated = (run: Run) =>
			Object.fromEntries(
				run.instances.map((i) => [
					i.node,
					[i.outputs?.session, i.enrichment?.encoreFresh],
				]),
			);
		const first = await performed(
			host,
			irOf(host, [agent("w"), agent("r"), optedOut], "w"),
			config,
		);
		const ir = irOf(
			host,
			[agent("w"), agent("r", { session: "w" }), optedOut, agent("y")],
			"w",
		);
		const second = await performed(host, ir, again(2), {
			encore: { of: first.id, guidance: [] },
		});
		const third = await performed(host, ir, again(1), {
			encore: { of: second.id, guidance: [] },
		});
		const { store } = setupOf(config);
		await releaseConcert(store, first.id);
		expect(await concertUsage(store, first.id)).toBe(0);
		const last = await performed(host, ir, again(3), {
			encore: { of: third.id, guidance: [] },
		});

		const [a, b, c, d] = [first.id, second.id, third.id, last.id];
		expect(seated(second)).toEqual({
			w: [`${a}.w`, undefined],
			r: [`${a}.w`, undefined],
			x: [`${b}.x`, undefined],
			y: [`${b}.y`, `concert ${a} kept no session of 'y'`],
		});
		expect(seated(third)).toEqual({
			w: [`${a}.w`, undefined],
			r: [`${a}.w`, undefined],
			x: [`${c}.x`, undefined],
			y: [`${b}.y`, undefined],
		});
		expect(seated(last)).toEqual({
			w: [
				`${d}.w`,
				`session ${a}.w is gone from the store: its concert was pruned`,
			],
			r: [`${d}.w`, undefined],
			x: [`${d}.x`, undefined],
			y: [`${b}.y`, undefined],
		});
		const beyondTask = requests.filter((r) => !r.prompt.endsWith("go"));
		expect(beyondTask).toEqual([]);
	});

	test("a continuation on a lane sealed past its cut, after main moved, is told to diff from the cut commit across histories", async () => {
		let turn = 0;
		const { host, requests } = stubHost(() => [
			{ write: `t${++turn}.txt`, content: "t" },
			OK,
		]);
		const ir = irOf(
			host,
			[
				agent("w"),
				agent("b", { config: agentOn({ mode: "extend" }), lane: "w" }),
			],
			"b",
		);
		const target = toyTarget();
		const config = configOf(target);
		const first = await performed(host, ir, config);
		commitTo(target, { "main.txt": "m\n" });
		const cut = Bun.spawnSync(["git", "rev-parse", "main"], { cwd: target })
			.stdout.toString()
			.trim();
		const again = { ...config, values: { ...config.values, concurrency: 2 } };
		const second = await performed(host, ir, again, {
			encore: { of: first.id, guidance: [] },
		});
		const before = await changed(config, target, `${first.id}.w`);
		const after = await changed(config, target, `${second.id}.w`);
		const beforeHead = /^From ([0-9a-f]{40})/m.exec(before)?.[1];
		const afterHead = /^From ([0-9a-f]{40})/m.exec(after)?.[1];
		expect(beforeHead).toBeDefined();
		expect(afterHead).toBeDefined();
		const [atCut, wc] = requests.slice(-2);
		expect(atCut?.prompt).toMatch(
			new RegExp(`\\bgit diff ${beforeHead} ${cut}\\b`),
		);
		expect(wc?.prompt).toMatch(
			new RegExp(`\\bgit diff ${cut} ${afterHead}\\b`),
		);
	});

	test("an encore on the same task sends the words and what changed in the profile", async () => {
		const dir = profile(
			"told",
			"runtime: { harness: stub, model: none }\nattachments: { kb: { path: kb.md, hint: read it } }\n",
			{ "kb.md": "a\n" },
		);
		const { host, requests } = stubHost(() => [OK]);
		const config = configOf(toyTarget());
		const ir = irOf(
			host,
			[
				agent("w", {
					config: agentOn(fresh, "told"),
					literals: { prompt: "Tune the zyzzyva" },
				}),
			],
			"w",
		);
		const first = await performed(host, ir, config);
		writeFileSync(join(dir, "kb.md"), "b\n");
		await performed(host, ir, config, {
			encore: { of: first.id, guidance: ["Shorter."] },
		});
		const prompt = requests.at(-1)?.prompt;
		expect(prompt).toStartWith("Shorter.");
		expect(prompt).toMatch(/(?<![\w./-])\/in\/kb\.md(?![\w/-]|\.\w)/);
		expect(prompt).not.toContain("zyzzyva");
	});
});

describe("agent profile", () => {
	test("an agent runs the workspace profile that shadows its pack's, with its binds and attachments, and records it", async () => {
		const packed = profile(
			"builder",
			"runtime: { harness: stub, model: packed }\n",
			{},
			true,
		);
		const dir = profile(
			`${PACK}/builder`,
			"runtime: { harness: stub, model: none }\nattachments: { kb: { path: kb, hint: for the house style }, docs: { path: README.md, hint: the readme }, raw: { path: raw, hint: the raw } }\n",
			{ "kb/style.md": "terse\n", "README.md": "hi\n", raw: "r\n" },
		);
		const { host, requests } = stubHost(() => [OK]);
		const ir = irOf(
			host,
			[
				{
					id: "x",
					kind: "agent",
					config: { ...agentOn({ mode: "fresh" }), profile: `${PACK}/builder` },
					literals: { prompt: "go" },
				},
			],
			"x",
		);
		const config = configOf(toyTarget(), {
			profiles: { [`${PACK}/builder`]: { readOnly: [packed] } },
		});
		const { result, instances, artifact } = await performed(host, ir, config);

		expect(result).toMatchObject({ outcome: "ok" });
		const [request] = requests;
		expect(request?.runtime).toEqual({ harness: "stub", model: "none" });
		expect(request?.readOnly).toContainEqual({ src: packed });
		expect(request?.readOnly).toContainEqual({
			src: join(dir, "kb"),
			dst: "/in/kb",
		});
		expect(request?.readOnly).toContainEqual({
			src: join(dir, "README.md"),
			dst: "/in/docs.md",
		});
		expect(request?.readOnly).toContainEqual({
			src: join(dir, "raw"),
			dst: "/in/raw",
		});
		expect(
			readFileSync(join(artifact("x", "staged"), "prompt.md"), "utf8"),
		).toContain("├── docs.md   1 line, 3 B: the readme");
		expect(instances[0]?.enrichment?.profile).toMatchObject({
			name: `${PACK}/builder`,
			dir,
			shadows: [packed],
			fields: { readOnly: [packed] },
			sources: expect.arrayContaining([
				{
					path: ["runtime", "model"],
					source: {
						layer: "directory",
						file: join(dir, "profile.yaml"),
						base: dir,
						line: 1,
					},
				},
				{ path: ["readOnly"], source: { layer: "workspace" } },
			]),
			files: {
				"profile.yaml": expect.stringMatching(/^sha256:/),
				"kb/style.md": expect.stringMatching(/^sha256:/),
			},
		});
	});
});

describe("agent probe", () => {
	test("a probe starts the profile as a concert would: its binds and attachments read-only, its PATH, its framed instructions, no outputs and an empty lane", async () => {
		const dir = profile(
			"probed",
			"runtime: { harness: stub, model: none }\ninstructions: own.md\nattachments: { kb: { path: kb.md, hint: for the house style } }\n",
			{ "own.md": "Be terse.\n", "kb.md": "terse\n" },
		);
		const [shared, bin] = [tmp("shared"), tmp("bin")];
		const base = setupOf(configOf(toyTarget()));
		const setup = {
			...base,
			config: { ...base.config, sandbox: { readOnly: [shared], path: [bin] } },
		};
		const req = probeRequest(
			await resolveProfile("probed", setup),
			setup,
			tmp("scratch"),
		);
		let seen: HarnessRequest | undefined;
		const observed = await probe(
			stubHarness((r) => {
				seen = r;
				return [{ emit: { type: "environment", tools: ["sh"] } }];
			}),
			req,
		);

		expect(observed).toEqual({ observed: { tools: ["sh"] } });
		expect(seen?.readOnly).toContainEqual({ src: shared });
		expect(seen?.readOnly).toContainEqual({ src: bin });
		expect(seen?.readOnly).toContainEqual({
			src: join(dir, "kb.md"),
			dst: "/in/kb.md",
		});
		expect(seen?.env?.PATH).toStartWith(`${bin}:`);
		const instructions = readFileSync(seen?.instructions ?? "", "utf8");
		expect(instructions).toStartWith("Be terse.\n\n");
		expect(seen?.outputs).toEqual([]);
		expect(readdirSync(seen?.lane ?? "")).toEqual([]);
		expect(seen).not.toHaveProperty("extras");
	});

	test("a probe's request carries the resolved extras path of the profile", async () => {
		const dir = profile(
			"probed-kit",
			"runtime: { harness: kit, model: none }\nharnessExtras: ../shared-kit\n",
		);
		await Bun.write(join(dir, "../shared-kit/models.json"), "{}\n");
		const setup = setupOf(configOf(toyTarget()));
		const req = probeRequest(
			await resolveProfile("probed-kit", setup),
			setup,
			tmp("scratch"),
		);
		expect(req.extras).toBe(join(dir, "../shared-kit"));
	});
});

const patchesOf = (dir: unknown) =>
	readdirSync(String(dir))
		.filter((f) => f.endsWith(".patch"))
		.map((f) => readFileSync(join(String(dir), f), "utf8"))
		.join("");

describe("agent write scope", () => {
	// Scope is checked at pre-flight and does not change the declared ports.
	const scoped = (
		ir: ReturnType<typeof irOf>,
		id: string,
		config: { writes: string[]; verdict?: boolean },
	) => ({
		...ir,
		nodes: ir.nodes.map((node) =>
			node.id === id && "config" in node
				? { ...node, config: { ...node.config, ...config } }
				: node,
		),
	});

	test.each([
		["an ok reply", false, OK],
		["a rejected verdict", true, reply({ outcome: "rejected", report: DONE })],
	] as const)(
		"out-of-scope changes prevent sealing after %s and stay in a partial",
		async (_, verdict, finalReply) => {
			const target = toyTarget({
				"src/a.ts": "original\n",
				"src/deleted.ts": "deleted\n",
				"src/moved-in.ts": "move in\n",
				"tests/moved-out.ts": "move out\n",
			});
			const config = configOf(target);
			const { host } = stubHost(() => [
				{ write: "src/a.ts", content: "outside\n" },
				{ write: "src/new.ts", content: "untracked\n" },
				{ write: "tests/new.ts", content: "inside\n" },
				{
					sh: "rm /lane/src/deleted.ts && mv /lane/src/moved-in.ts /lane/tests/ && mv /lane/tests/moved-out.ts /lane/src/",
				},
				finalReply,
			]);
			const run = performed(
				host,
				scoped(lone(host), "x", { verdict, writes: ["tests/**"] }),
				config,
			);
			await expect(run).resolves.toMatchObject({
				result: {
					outcome: "failed",
					reason: carrying(
						"src/a.ts",
						"src/deleted.ts",
						"src/moved-in.ts",
						"src/moved-out.ts",
						"src/new.ts",
					),
				},
			});
			const { id, instances } = await run;
			expect(instances[0]?.outputs?.lane).toBeUndefined();
			await expect(changed(config, target, `${id}.x`)).rejects.toThrow();
			const partialDir = instances[0]?.enrichment?.partial;
			expect(partialDir).toEqual(expect.any(String));
			const partial = patchesOf(partialDir);
			expect(partial).toContain("+outside");
			expect(partial).toContain("+inside");
		},
	);

	test("an agent is told its write patterns and seals permitted changes without ignored files", async () => {
		const path = "tests/café\tcase.ts";
		const target = toyTarget({
			[path]: "original\n",
			".gitignore": "scratch/\n",
		});
		const config = configOf(target);
		let instructions = "";
		const { host } = stubHost((request) => {
			instructions = readFileSync(request.instructions ?? "", "utf8");
			return [
				{ write: path, content: "permitted edit\n" },
				{ write: "scratch/ignored", content: "ignored edit\n" },
				OK,
			];
		});
		const run = performed(
			host,
			scoped(lone(host), "x", { writes: ["tests/**", "docs/*.md"] }),
			config,
		);
		await expect(run).resolves.toMatchObject({ result: { outcome: "ok" } });
		const { id } = await run;
		const patch = await changed(config, target, `${id}.x`);
		expect(patch).toContain("+permitted edit");
		expect(patch).not.toContain("+ignored edit");
		expect(instructions).toContain("tests/**");
		expect(instructions).toContain("docs/*.md");
	});

	test("a write scope does not check or seal changes on a read lane", async () => {
		const { host } = stubHost((request) =>
			request.instance === "look"
				? [{ write: "a.txt", content: "read lane draft\n" }, OK]
				: [OK],
		);
		const ir = irOf(
			host,
			[
				{
					id: "build",
					kind: "agent",
					config: agentOn(fresh),
					literals: { prompt: "go" },
				},
				{
					id: "look",
					kind: "agent",
					config: agentOn({ mode: "read" }),
					literals: { prompt: "look" },
					lane: "build",
				},
			],
			"look",
		);
		const target = toyTarget();
		const config = configOf(target);
		const run = performed(
			host,
			scoped(ir, "look", { writes: ["tests/**"] }),
			config,
		);
		await expect(run).resolves.toMatchObject({ result: { outcome: "ok" } });
		const { id } = await run;
		await expect(changed(config, target, `${id}.look`)).rejects.toThrow();
	});
});

describe("agent partial work", () => {
	const edit = (content: string): StubStep => ({
		write: "a.txt",
		content,
	});

	async function attempt(
		steps: (n: number) => StubStep[],
		config: ReturnType<typeof configOf>,
		resume?: string,
	) {
		const { host, requests } = stubHost(() => steps(requests.length));
		const done = await performed(host, lone(host), config, { resume });
		return { ...done, requests };
	}

	const partialOf = (instances: { enrichment?: Record<string, unknown> }[]) =>
		instances[0]?.enrichment?.partial;

	test.each([
		["a harness failure", [edit("lost\n"), fault(false)]],
		[
			"a blocked reply",
			[edit("lost\n"), reply({ blocked: "no", report: DONE })],
		],
	])(
		"%s keeps the lane's changes as a changeset outside the lane chain",
		async (_, steps) => {
			const config = configOf(toyTarget());
			const { result, instances, id } = await attempt(() => steps, config);
			expect(result).toMatchObject({ outcome: "failed" });
			const partial = partialOf(instances);
			expect(isAbsolute(String(partial))).toBe(true);
			expect(String(partial)).toContain(setupOf(config).store);
			expect(readFileSync(join(String(partial), "base"), "utf8")).toMatch(
				/^[0-9a-f]{40}\n$/,
			);
			expect(existsSync(join(String(partial), "message"))).toBe(false);
			expect(patchesOf(partial)).toContain("+lost");
			expect(instances[0]?.outputs?.lane).toBeUndefined();
			const store = setupOf(config).store;
			const used = await concertUsage(store, id);
			rmSync(String(partial), { recursive: true });
			expect(await concertUsage(store, id)).toBeLessThan(used);
		},
	);

	test("a failed agent keeps its edit and its reason beside a nested repository with no commit", async () => {
		const config = configOf(toyTarget());
		const { result, instances } = await attempt(
			() => [edit("lost\n"), { sh: "git init -q /lane/nested" }, fault(false)],
			config,
		);
		expect(result).toMatchObject({
			outcome: "failed",
			reason: "529 overloaded",
		});
		const partial = partialOf(instances);
		expect(partial).toEqual(expect.any(String));
		expect(patchesOf(partial)).toContain("+lost\n");
	});

	test("a cancel keeps the changes made so far", async () => {
		const config = configOf(toyTarget());
		const { host, requests } = stubHost(() => [edit("lost\n"), { hang: true }]);
		const { concert, recordPath } = await start(host, lone(host), config);
		const { openRecord } = await import("@maestro/core/perform");
		const partial = () => {
			const record = openRecord(recordPath);
			const found = record.instances(concert.id)[0]?.enrichment?.partial;
			record.close();
			return found;
		};
		await until(() => requests.length > 0);
		await until(() => sandboxed().length > 0);
		await Bun.sleep(300);
		await concert.cancel();
		expect(await concert.done).toMatchObject({ outcome: "failed" });
		expect(patchesOf(partial())).toContain("+lost");
	});

	test("an unchanged lane keeps nothing, and neither does an ok agent or a read one", async () => {
		const config = configOf(toyTarget());
		const failed = await attempt(() => [fault(false)], config);
		expect(partialOf(failed.instances)).toBeUndefined();
		const ok = await attempt(() => [edit("kept\n"), OK], configOf(toyTarget()));
		expect(ok.result).toMatchObject({ outcome: "ok" });
		expect(partialOf(ok.instances)).toBeUndefined();

		const { host, requests } = stubHost(() =>
			requests.length === 1
				? [edit("kept\n"), OK]
				: [edit("lost\n"), fault(false)],
		);
		const ir = irOf(
			host,
			[
				{
					id: "build",
					kind: "agent",
					config: agentOn({ mode: "fresh" }),
					literals: { prompt: "go" },
				},
				{
					id: "look",
					kind: "agent",
					config: agentOn({ mode: "read" }),
					literals: { prompt: "look" },
					lane: "build",
				},
			],
			"look",
		);
		const read = await performed(host, ir, configOf(toyTarget()));
		const look = read.instances.filter((i) => i.node === "look");
		expect(look[0]?.status).toBe("failed");
		expect(partialOf(look)).toBeUndefined();
	});

	test("a re-run starts from its input and leaves the partial, a later failed run with changes replaces it, and prune removes it", async () => {
		const config = configOf(toyTarget());
		const first = await attempt(() => [edit("first\n"), fault(false)], config);
		const partial = String(partialOf(first.instances));
		const again = await attempt(
			(n) =>
				n === 1
					? [
							{ sh: "! grep -q first /lane/a.txt || touch /lane/leaked" },
							fault(false),
						]
					: [OK],
			config,
			first.id,
		);
		expect(again.result).toMatchObject({ outcome: "failed" });
		const { store } = setupOf(config);
		const found = () => findPartial(store, first.id, "x");
		expect(found()).toBe(partial);
		expect(patchesOf(partial)).toContain("+first");
		expect(patchesOf(partial)).not.toContain("leaked");
		const second = await attempt(
			() => [edit("second\n"), fault(false)],
			config,
			first.id,
		);
		const replaced = String(partialOf(second.instances));
		expect(found()).toBe(replaced);
		expect(patchesOf(replaced)).toContain("+second");
		expect(patchesOf(replaced)).not.toContain("+first");
		expect(existsSync(partial)).toBe(false);
		await releaseConcert(store, first.id);
		expect(existsSync(replaced)).toBe(false);
	});

	test("a partial is found in any target's store, the newest one, and never one half written or in the old layout", async () => {
		const store = tmp("host-store");
		const dir = (target: string, name: string) => {
			const path = join(store, target, "partials", "c.build", name);
			mkdirSync(path, { recursive: true });
			return path;
		};
		const [one, other] = ["0".repeat(16), "1".repeat(16)];
		writeFileSync(join(dir(one, "."), "0001.patch"), "old layout");
		dir(one, "writing");
		expect(findPartial(store, "c", "build")).toBeUndefined();
		mkdirSync(join(store, "2".repeat(16)));
		const second = dir(one, "0000000002");
		dir(other, "0000000001");
		expect(findPartial(store, "c", "build")).toBe(second);
		const written = replacePartial(join(store, one), "c.build", (path) =>
			mkdirSync(path, { recursive: true }),
		);
		expect(findPartial(store, "c", "build")).toBe(written);
		const elsewhere = replacePartial(join(store, other), "c.build", (path) =>
			mkdirSync(path, { recursive: true }),
		);
		expect(findPartial(store, "c", "build")).toBe(elsewhere);
	});
});

describe("agent limits", () => {
	const edit: StubStep = { write: "a.txt", content: "lost\n" };
	const hang: StubStep = { hang: true };
	const prose: StubStep = { emit: { type: "text", text: "not json" } };

	async function limited(limits: Limits, steps: (n: number) => StubStep[]) {
		const { host, requests } = stubHost(() => steps(requests.length));
		const done = await performed(
			host,
			lone(host, limits),
			configOf(toyTarget()),
		);
		return { ...done, requests };
	}

	const partialOf = (instances: { enrichment?: Record<string, unknown> }[]) =>
		String(instances[0]?.enrichment?.partial);

	test("a reply after a passed token limit fails and resume reruns the agent with its partial kept", async () => {
		const config = configOf(toyTarget());
		const report = { summary: "Edited a.txt", gaps: ["Checks not run"] };
		const { host, requests } = stubHost(() => {
			if (requests.length === 1)
				return [edit, OK, { emit: { type: "settled" } }, usage(46)];
			return requests.length === 2 ? [reply({ report })] : [OK];
		});
		const ir = lone(host, { tokens: 50 });
		const first = await performed(host, ir, config);
		expect(first.result).toMatchObject({
			outcome: "failed",
			reason: carrying("token limit of 50", "51 spent"),
		});
		expect(first.instances[0]?.status).toBe("failed");
		expect(first.instances[0]?.enrichment?.report).toEqual(report);
		expect(first.instances[0]?.outputs).toBeUndefined();
		const partial = partialOf(first.instances);
		const patches = readdirSync(partial)
			.filter((f) => f.endsWith(".patch"))
			.map((f) => readFileSync(join(partial, f), "utf8"))
			.join("");
		expect(patches).toContain("+lost");

		const resumed = await performed(host, ir, config, { resume: first.id });
		expect(resumed.result).toMatchObject({ outcome: "ok" });
		expect(requests).toHaveLength(3);
		const kept = readdirSync(partial)
			.filter((f) => f.endsWith(".patch"))
			.map((f) => readFileSync(join(partial, f), "utf8"))
			.join("");
		expect(kept).toContain("+lost");
	});

	test("a reply after a passed timeout fails with the timeout reason", async () => {
		const { result, instances } = await limited({ timeout: "1s" }, () => [
			OK,
			{ emit: { type: "settled" }, delayMs: 1500 },
		]);
		expect(result).toMatchObject({
			outcome: "failed",
			reason: carrying("timeout", "1s"),
		});
		expect(instances[0]?.status).toBe("failed");
	});

	test("a token limit ends the agent failed with its reason and keeps the partial", async () => {
		const { result, instances } = await limited({ tokens: 50 }, (n) =>
			n === 1 ? [edit, usage(100), hang] : [OK],
		);
		expect(result).toMatchObject({
			outcome: "failed",
			reason: carrying("token limit of 50", "105 spent"),
		});
		const patches = readdirSync(partialOf(instances))
			.filter((f) => f.endsWith(".patch"))
			.map((f) => readFileSync(join(partialOf(instances), f), "utf8"))
			.join("");
		expect(patches).toContain("+lost");
	});

	test("a timeout ends the agent failed with its reason and keeps the partial", async () => {
		const { result, instances, requests } = await limited(
			{ timeout: "1s" },
			(n) => (n === 1 ? [edit, hang] : [OK]),
		);
		expect(result).toMatchObject({
			outcome: "failed",
			reason: carrying("timeout", "1s"),
		});
		expect(existsSync(partialOf(instances))).toBe(true);
		expect(requests).toHaveLength(2);
		expect(requests[1]?.session).toEqual(requests[0]?.session);
	});

	const report = { summary: "Found one issue", gaps: ["Did not review tests"] };
	const findings = ["Empty input is not handled"];
	async function limitedReader(
		lastTurn: StubStep[],
		out?: Record<string, unknown>,
		tokens = 50,
	) {
		const { host, requests } = stubHost(() => {
			if (requests.length === 1) return [OK];
			return requests.length === 2 ? [usage(2 * tokens), hang] : lastTurn;
		});
		const ir = irOf(
			host,
			[
				{
					id: "build",
					kind: "agent",
					config: agentOn(fresh),
					literals: { prompt: "build" },
				},
				{
					id: "look",
					kind: "agent",
					config: {
						...agentOn({ mode: "read" }, limitedProfile({ tokens })),
						reply: { findings: { type: "array", items: { type: "string" } } },
						...(out && { out }),
					},
					literals: { prompt: "review" },
					lane: "build",
				},
			],
			"look",
		);
		const { result, instances } = await performed(
			host,
			ir,
			configOf(toyTarget()),
		);
		return {
			result,
			requests,
			reader: instances.find((i) => i.node === "look"),
		};
	}

	test("a read-only agent hands in its findings and report after exceeding its token limit", async () => {
		const { result, reader, requests } = await limitedReader([
			usage(0),
			reply({ report, findings }),
		]);
		expect(requests).toHaveLength(3);
		expect(requests[2]?.session).toEqual(requests[1]?.session);
		expect(result.outcome).toBe("failed");
		expect(reader?.outputs).toMatchObject({ report, findings });
		expect(reader?.metrics).toMatchObject({ tokens_in: 100, tokens_out: 2 });
	});

	// A context of 20,000 sets the floor at 37,000: 1.25 and 0.1 times the context, and 2,000 output tokens at 5.
	// `usage(n)` weighs n + 5.
	const context = (used: number): StubStep => ({
		emit: { type: "context", used },
	});
	const whole = reply({ report, findings });

	test.each([
		["spends the floor of its context", 50, [usage(36_995), context(20_000)]],
		[
			"spends 10% of a limit above the floor",
			1_000_000,
			[context(20_000), usage(99_995)],
		],
		["reports no context", 50, [usage(1_000_000)]],
		["reports an empty context", 50, [context(0), usage(1_000_000)]],
	])("a last turn that %s hands in its reply", async (_, tokens, steps) => {
		const { reader } = await limitedReader(
			[...steps, whole],
			undefined,
			tokens,
		);
		expect(reader?.outputs).toMatchObject({ report, findings });
	});

	test.each([
		[
			"its first read passes the floor",
			[usage(36_996), context(20_000), whole],
		],
		[
			"its usage passes the floor after the reply",
			[context(20_000), whole, { emit: { type: "settled" } }, usage(36_996)],
		],
		[
			"only a later, larger context would make room",
			[context(0), context(20_000), context(90_000), usage(36_996), whole],
		],
	])("a last turn hands in nothing when %s", async (_, steps) => {
		const { result, reader, requests } = await limitedReader(steps);
		expect(requests).toHaveLength(3);
		expect(result.outcome).toBe("failed");
		expect(reader?.outputs).toBeUndefined();
	});

	test("a last turn ends at five minutes", async () => {
		hurried = true;
		const { result, reader } = await limitedReader([hang]);
		expect(result).toMatchObject({
			outcome: "failed",
			reason: carrying("token limit of 50", "105 spent"),
		});
		expect(reader?.outputs).toBeUndefined();
	});

	test("a cancel during the last turn stops it and keeps the partial", async () => {
		const { host, requests } = stubHost(() =>
			requests.length === 1 ? [edit, usage(100), hang] : [hang],
		);
		const { concert, recordPath } = await start(
			host,
			lone(host, { tokens: 50 }),
			configOf(toyTarget()),
		);
		await until(() => requests.length === 2);
		await concert.cancel();
		await concert.done;
		const { openRecord } = await import("@maestro/core/perform");
		const record = openRecord(recordPath);
		const [settled] = record.instances(concert.id);
		record.close();
		expect(settled?.reason).toBe("the concert was cancelled");
		expect(existsSync(String(settled?.enrichment?.partial))).toBe(true);
	});

	test("an agent cancelled while its limit stops it gets no last turn", async () => {
		let cancel = async () => {};
		const { host, requests } = stubHost(
			() => [usage(100), hang],
			async () => {
				await cancel();
			},
		);
		const { concert } = await start(
			host,
			lone(host, { tokens: 50 }),
			configOf(toyTarget()),
		);
		cancel = async () => {
			cancel = async () => {};
			void concert.cancel();
			await Bun.sleep(50);
		};
		await concert.done;
		expect(requests).toHaveLength(1);
	});

	test("a last turn that crashes after its reply hands in nothing", async () => {
		const { reader } = await limitedReader([
			reply({ report, findings }),
			fault(false),
		]);
		expect(reader?.outputs).toBeUndefined();
	});

	test("a last reply without a declared file hands in nothing", async () => {
		const { reader } = await limitedReader([reply({ report, findings })], {
			notes: { file: "notes.md", format: "markdown" },
		});
		expect(reader?.outputs).toBeUndefined();
	});

	test("an invalid or blocked last reply leaves the original failure without a correction", async () => {
		for (const envelope of [{ report }, { blocked: "no access", report }]) {
			const { result, reader, requests } = await limitedReader([
				reply(envelope),
			]);
			expect(requests).toHaveLength(3);
			expect(result.outcome).toBe("failed");
			expect(reader?.outputs).toBeUndefined();
			expect(reader?.enrichment?.report).toBeUndefined();
		}
	});

	test("tokens count across a correction", async () => {
		const { result, requests } = await limited({ tokens: 50 }, (n) =>
			n === 1 ? [usage(30), prose] : n === 2 ? [usage(30), hang] : [OK],
		);
		expect(requests).toHaveLength(3);
		expect(result).toMatchObject({
			outcome: "failed",
			reason: carrying("token limit of 50", "70 spent"),
		});
	});

	test("tokens count across a transient retry", async () => {
		const { result, requests } = await limited({ tokens: 50 }, (n) =>
			n === 1 ? [usage(30), fault(true)] : n === 2 ? [usage(30), hang] : [OK],
		);
		expect(requests).toHaveLength(3);
		expect(result).toMatchObject({
			outcome: "failed",
			reason: carrying("token limit of 50", "70 spent"),
		});
	});

	test("the timeout counts a retry wait", async () => {
		held = [];
		const { host, requests } = stubHost(() =>
			requests.length === 1 ? [fault(true)] : [OK],
		);
		const { concert } = await start(
			host,
			lone(host, { timeout: "300ms" }),
			configOf(toyTarget()),
		);
		expect(await concert.done).toMatchObject({
			outcome: "failed",
			reason: carrying("timeout", "300ms"),
		});
		expect(requests).toHaveLength(2);
	});

	test("an agent within its limits settles as before", async () => {
		const { result, metrics } = await run(() => [usage(5), OK]);
		expect(result).toMatchObject({ outcome: "ok" });
		const within = await limited({ tokens: 1000, timeout: "60s" }, () => [
			usage(5),
			OK,
		]);
		expect(within.result).toMatchObject({ outcome: "ok" });
		expect(within.instances[0]?.metrics).toEqual(metrics);
	});

	test("a concert cancel under limits settles with the cancel reason", async () => {
		const { host, requests } = stubHost(() => [hang]);
		const { concert, recordPath } = await start(
			host,
			lone(host, { timeout: "60s", tokens: 5 }),
			configOf(toyTarget()),
		);
		await until(() => requests.length > 0);
		await concert.cancel();
		await concert.done;
		const { openRecord } = await import("@maestro/core/perform");
		const record = openRecord(recordPath);
		const [settled] = record.instances(concert.id);
		expect(settled?.status).toBe("failed");
		expect(settled?.reason).toBe("the concert was cancelled");
		record.close();
		expect(requests).toHaveLength(1);
	});
});

describe("agent context", () => {
	const RUNTIME = "runtime: { harness: stub, model: none }\n";
	profile(
		"handoff-tokens",
		`${RUNTIME}context: { strategy: handoff, at: 100, max: 1 }\n`,
	);
	profile(
		"handoff-percent",
		`${RUNTIME}context: { strategy: handoff, at: "25%", max: 1 }\n`,
	);
	profile(
		"handoff-limited",
		`${RUNTIME}context: { strategy: handoff, at: 100, max: 1 }\nlimits: { tokens: 50 }\n`,
	);
	profile(
		"compact-limited",
		`${RUNTIME}context: { strategy: compact, at: 100, max: 1 }\nlimits: { tokens: 50 }\n`,
	);
	profile(
		"compact-capped",
		`${RUNTIME}context: { strategy: compact, at: 100, max: 1 }\n`,
	);
	const full = (used = 100): StubStep => ({
		emit: { type: "context", used },
	});
	const STUB = { harness: "stub", model: "none" };
	const note: StubStep = {
		write: "/session/handoff.md",
		content: "half done\n",
	};
	const hang: StubStep = { hang: true };
	const HANDOFF_TURN = `Your context budget is spent, so this session ends after this turn. Write a handoff note to /session/handoff.md for the session that continues your task in this working copy. It reads your note as claims and checks them against the working copy, so state:
- what is done, and how you verified it;
- what remains, in the order you would do it;
- what you tried that failed, and why;
- what you learnt that the code does not show.
Change no other file. Your reply is not read.`;

	type Script = { first: StubStep[]; handoff?: StubStep[]; next?: StubStep[] };
	const scripted =
		({ first, handoff = [note], next = [OK] }: Script) =>
		(req: HarnessRequest) => {
			// A script's hang would hold the last turn for its whole 5 minutes.
			if (req.prompt === LAST_TURN) return [OK];
			if (req.prompt === HANDOFF_TURN) return handoff;
			return req.prompt.startsWith("# Handoff") ? next : first;
		};

	async function handed(name: string, script: Script, window?: number) {
		const { host, requests } = stubHost(scripted(script));
		const ir = irOf(
			host,
			[
				{
					id: "x",
					kind: "agent",
					config: agentOn({ mode: "fresh" }, name),
					literals: { prompt: "go" },
				},
			],
			"x",
		);
		const target = toyTarget();
		const config = configOf(target);
		const { store } = setupOf(config);
		if (window !== undefined) keepWindow(store, STUB, window);
		const { concert, dir, recordPath } = await start(host, ir, config);
		const result = await concert.done;
		const { concertDirs, openRecord } = await import("@maestro/core/perform");
		const record = openRecord(recordPath);
		const [instance] = record.instances(concert.id);
		const progress = record
			.events(concert.id)
			.flatMap((e) => (e.type === "progress" ? [e.event] : []));
		record.close();
		const staged = (file: string) => {
			const ref = instance?.outputs?.staged as { path: string };
			const at = join(concertDirs(dir, concert.id).artifacts, ref.path, file);
			return readFileSync(at, "utf8");
		};
		return {
			id: concert.id,
			result,
			instance,
			progress,
			requests,
			staged,
			store,
			target,
		};
	}

	test("a model call's usage and the context after it reach the record as one context event", async () => {
		const { result, progress } = await handed("handoff-tokens", {
			first: [
				{ emit: { type: "usage", tokens_in: 5, tokens_out: 1 } },
				{ emit: { type: "context", used: 7 } },
				{ emit: { type: "usage", tokens_in: 3, tokens_out: 1 } },
				OK,
			],
		});
		expect(result).toMatchObject({ outcome: "ok" });
		expect(progress).toContainEqual({
			kind: "context",
			used: 7,
			metrics: { tokens_in: 5, tokens_out: 1 },
		});
		const usages = progress.filter((e) => e.kind === "usage");
		expect(usages).toEqual([
			{ kind: "usage", metrics: { tokens_in: 3, tokens_out: 1 } },
		]);
	});

	test("a usage another usage follows stays a usage event, and the second pairs with the context after it", async () => {
		const { progress } = await handed("handoff-tokens", {
			first: [
				{ emit: { type: "usage", tokens_in: 5, tokens_out: 1 } },
				{ emit: { type: "usage", tokens_in: 3, tokens_out: 2 } },
				{ emit: { type: "context", used: 7 } },
				OK,
			],
		});
		expect(progress.filter((e) => e.kind === "usage")).toEqual([
			{ kind: "usage", metrics: { tokens_in: 5, tokens_out: 1 } },
		]);
		expect(progress).toContainEqual({
			kind: "context",
			used: 7,
			metrics: { tokens_in: 3, tokens_out: 2 },
		});
	});

	test("a usage the next event releases reaches the record before it", async () => {
		const { progress } = await handed("handoff-tokens", {
			first: [
				{ emit: { type: "usage", tokens_in: 5, tokens_out: 1 } },
				{ emit: { type: "tool", name: "bash", input: {} } },
				OK,
			],
		});
		expect(
			progress.flatMap((e) =>
				e.kind === "usage" || e.kind === "tool" ? [e.kind] : [],
			),
		).toEqual(["usage", "tool"]);
	});

	test("a raw event between a usage and its context leaves them paired", async () => {
		const { progress } = await handed("handoff-tokens", {
			first: [
				{ emit: { type: "usage", tokens_in: 5, tokens_out: 1 } },
				{ emit: { type: "unmodelled" } },
				{ emit: { type: "context", used: 7 } },
				OK,
			],
		});
		expect(progress).toContainEqual({
			kind: "context",
			used: 7,
			metrics: { tokens_in: 5, tokens_out: 1 },
		});
		expect(progress.filter((e) => e.kind === "usage")).toEqual([]);
	});

	test("a usage that ends the harness's stream still reaches the record", async () => {
		const { progress } = await handed("handoff-tokens", {
			first: [
				{ emit: { type: "usage", tokens_in: 5, tokens_out: 1 } },
				{ sh: "kill -9 $$" },
			],
		});
		expect(progress).toContainEqual({
			kind: "usage",
			metrics: { tokens_in: 5, tokens_out: 1 },
		});
	});

	test.each<[string, string, number, number | undefined]>([
		["a token trigger", "handoff-tokens", 100, undefined],
		["a percentage trigger of the window kept", "handoff-percent", 50, 200],
	])(
		"%s hands the task to a fresh session through a note",
		async (_, name, used, window) => {
			const { id, result, instance, progress, requests, staged } = await handed(
				name,
				{ first: [full(used), hang], handoff: [full(1000), note] },
				window,
			);
			expect(result).toMatchObject({ outcome: "ok" });
			const [first, handoff, fresh] = requests;
			expect(requests).toHaveLength(3);
			expect(handoff?.prompt).toBe(HANDOFF_TURN);
			expect(handoff?.session).toEqual(first?.session);
			expect(
				readFileSync(join(first?.session.dir ?? "", "handoff.md"), "utf8"),
			).toBe("half done\n");
			expect(fresh?.session.id).not.toBe(first?.session.id);
			expect(fresh?.prompt).toBe(`# Handoff

You are session 2 of up to 2 on this task. The previous session ran out of context and left the note below. Its claims are unverified, and your working copy holds its uncommitted changes: check them with \`git status\` and \`git diff\` before you build on them.

<handoff-note>
half done
</handoff-note>

# Task

go`);
			expect(staged("session-2.md")).toBe(fresh?.prompt ?? "");
			expect(staged("instructions.md")).toContain(
				"This task allows up to 2 sessions.",
			);
			const session = `${id}.x#2`;
			expect(instance?.outputs?.session).toBe(session);
			expect(instance?.enrichment?.sessionDir).toBe(fresh?.session.dir);
			expect(
				existsSync(join(fresh?.session.dir ?? "", "..", "turn.json")),
			).toBe(true);
			expect(progress).toContainEqual({ kind: "context", used });
			expect(progress.filter((e) => e.kind === "session")).toEqual([
				{ kind: "session", id: `${id}.x`, index: 1, ended: "handoff" },
				{ kind: "session", id: session, index: 2, ended: "settled" },
			]);
		},
	);

	test("an agent continuing a handed-off session continues the latest one, and counts its own handoffs", async () => {
		const { host, requests } = stubHost(scripted({ first: [full(), hang] }));
		const ir = irOf(
			host,
			["w", "r"].map((id) => ({
				id,
				kind: "agent" as const,
				config: agentOn({ mode: "fresh" }, "handoff-tokens"),
				literals: { prompt: "go" },
				...(id === "r" && { session: "w" }),
			})),
			"r",
		);
		const { id, result, instances } = await performed(
			host,
			ir,
			configOf(toyTarget()),
		);
		expect(result).toMatchObject({ outcome: "ok" });
		const continuing = requests[3];
		expect(continuing?.session).toEqual(requests[2]?.session);
		expect(continuing?.prompt).toStartWith(
			"# Since your last turn\n\n- Task: unchanged.",
		);
		expect(instances.find((i) => i.node === "r")?.outputs?.session).toBe(
			`${id}.r#2`,
		);
	});

	test("an encore of an agent that handed off continues its latest session", async () => {
		const script = scripted({ first: [full(), hang] });
		const { host, requests } = stubHost((req) =>
			req.prompt.startsWith("# Since your last turn") ? [OK] : script(req),
		);
		const ir = irOf(
			host,
			[
				{
					id: "w",
					kind: "agent",
					config: agentOn({ mode: "fresh" }, "handoff-tokens"),
					literals: { prompt: "go" },
				},
			],
			"w",
		);
		const config = configOf(toyTarget());
		const first = await performed(host, ir, config);
		const again = { ...config, values: { ...config.values, concurrency: 2 } };
		const encore = await performed(host, ir, again, {
			encore: { of: first.id, guidance: [] },
		});
		expect(encore.result).toMatchObject({ outcome: "ok" });
		expect(encore.instances[0]?.outputs?.session).toBe(`${first.id}.w#2`);
		expect(requests).toHaveLength(4);
		expect(requests[3]?.session).toEqual(requests[2]?.session);
	});

	test("a context below its trigger runs on in its session, given the window kept, and the window the run reports is kept", async () => {
		const reported = { emit: { type: "environment", window: 400 } };
		const { result, requests, store } = await handed(
			"handoff-percent",
			{ first: [full(49), reported, OK] },
			200,
		);
		expect(result).toMatchObject({ outcome: "ok" });
		expect(requests).toHaveLength(1);
		expect(requests[0]).toMatchObject({
			context: { strategy: "handoff", at: 50, max: 1 },
			window: 200,
		});
		expect(windowOf(store, STUB)).toBe(400);
	});

	test("an agent whose trigger is not below the window an earlier run kept fails before it runs", async () => {
		profile("windowed", RUNTIME);
		const { host, requests } = stubHost(() => [
			{ emit: { type: "environment", window: 100 } },
			OK,
		]);
		const ir = irOf(
			host,
			["w", "r"].map((id) => ({
				id,
				kind: "agent" as const,
				config: agentOn(
					{ mode: "fresh" },
					id === "w" ? "windowed" : "handoff-tokens",
				),
				literals: { prompt: "go" },
				...(id === "r" && { session: "w" }),
			})),
			"r",
		);
		const { result } = await performed(host, ir, configOf(toyTarget()));
		expect(result).toMatchObject({
			outcome: "failed",
			reason: carrying(
				"profiles.handoff-tokens.context.at",
				"100 tokens",
				"window of 100 tokens",
			),
		});
		expect(requests).toHaveLength(1);
	});

	test("a turn that settles before its trigger cuts it keeps its result, past the cap or not", async () => {
		const settles: StubStep[] = [OK, { emit: { type: "settled" } }, full()];
		const { id, result, instance, requests } = await handed("handoff-tokens", {
			first: [full(), hang],
			next: settles,
		});
		expect(result).toMatchObject({ outcome: "ok" });
		expect(requests).toHaveLength(3);
		expect(instance?.outputs?.session).toBe(`${id}.x#2`);
	});

	const NO_NOTE = carrying("session 1", "/session/handoff.md");
	test.each([
		[
			"a handoff turn that writes no note",
			"handoff-tokens",
			{ first: [full(), hang], handoff: [] },
			NO_NOTE,
			2,
		],
		[
			"a note left before the handoff turn",
			"handoff-tokens",
			{ first: [note, full(), hang], handoff: [] },
			NO_NOTE,
			2,
		],
		[
			"a handoff note that links elsewhere",
			"handoff-tokens",
			{
				first: [full(), hang],
				handoff: [
					{ write: "notes.md", content: "half done\n" },
					{ sh: "ln -s /lane/notes.md /session/handoff.md" },
				],
			},
			NO_NOTE,
			2,
		],
		[
			"a handoff turn that fails",
			"handoff-tokens",
			{ first: [full(), hang], handoff: [note, fault(false)] },
			carrying("handoff turn failed", "529 overloaded"),
			2,
		],
		[
			"one handoff past the cap",
			"handoff-tokens",
			{ first: [full(), hang], next: [full(), hang] },
			carrying("session 2", "profiles.handoff-tokens.context.max", "of 1"),
			3,
		],
		[
			"a token limit passed over two sessions",
			"handoff-limited",
			{ first: [usage(30), full(), hang], next: [usage(30), hang] },
			carrying("token limit of 50", "70 spent"),
			4,
		],
		[
			"a token limit passed by the call that fills the context",
			"handoff-limited",
			{ first: [usage(60), full(), hang] },
			carrying("token limit of 50", "65 spent"),
			2,
		],
		[
			"a compaction past a compact cap",
			"compact-capped",
			{
				first: [
					{ emit: { type: "compaction" } },
					{ emit: { type: "compaction" } },
					hang,
				],
			},
			carrying(
				"compacted 2 times",
				"profiles.compact-capped.context.max",
				"of 1",
			),
			1,
		],
		[
			"a token limit passed while a compact cap stops the agent",
			"compact-limited",
			{
				first: [
					{ emit: { type: "compaction" } },
					{ emit: { type: "compaction" } },
					usage(60),
					hang,
				],
			},
			carrying("compacted 2 times"),
			1,
		],
	] as [string, string, Script, unknown, number][])(
		"%s fails the agent",
		async (_, name, script, reason, turns) => {
			const { result, requests } = await handed(name, script);
			expect(result).toMatchObject({ outcome: "failed", reason });
			expect(requests).toHaveLength(turns);
		},
	);

	profile(
		"handoff-kit",
		"runtime: { harness: kit, model: none }\ncontext: { strategy: handoff, at: 100, max: 1 }\nharnessExtras: extras\n",
		{ "extras/models.json": "{}\n" },
	);

	const recordedDir = profile(
		"handoff-kit-recorded",
		"runtime: { harness: kit, model: none }\ncontext: { strategy: handoff, at: 100, max: 1 }\nharnessExtras: extras\n",
		{ "extras/models.json": "{}\n" },
	);
	test("an agent that continues a session recorded with other extras than its profile's, then hands off, keeps the recorded path in its requests and its new session", async () => {
		const { host, requests } = stubHost(scripted({ first: [full(), hang] }));
		const ir = irOf(
			host,
			[
				{ id: "w", name: "handoff-kit-recorded" },
				{ id: "r", name: "handoff-kit" },
			].map(({ id, name }) => ({
				id,
				kind: "agent" as const,
				config: agentOn({ mode: "fresh" }, name),
				literals: { prompt: "go" },
				...(id === "r" && { session: "w" }),
			})),
			"r",
		);
		const target = toyTarget();
		const config = configOf(target);
		const { id, result } = await performed(host, ir, config);
		expect(result).toMatchObject({ outcome: "ok" });
		const recorded = join(recordedDir, "extras");
		expect(requests).toHaveLength(6);
		expect(requests.map((r) => r.extras)).toEqual(Array(6).fill(recorded));
		const { root } = openTarget(setupOf(config).store, target);
		expect(openSession(root, `${id}.r#2`).extras).toBe(recorded);
	});

	test("a reply after a passed compaction cap fails with the cap reason", async () => {
		const { result, instance } = await handed("compact-capped", {
			first: [
				OK,
				{ emit: { type: "settled" } },
				{ emit: { type: "compaction" } },
				{ emit: { type: "compaction" } },
			],
		});
		expect(result).toMatchObject({
			outcome: "failed",
			reason: carrying(
				"compacted 2 times",
				"profiles.compact-capped.context.max",
				"of 1",
			),
		});
		expect(instance?.status).toBe("failed");
	});

	test("a compaction under a handoff policy is recorded as a fault and the agent runs on", async () => {
		const { result, progress } = await handed("handoff-tokens", {
			first: [{ emit: { type: "compaction" } }, OK],
		});
		expect(result).toMatchObject({ outcome: "ok" });
		expect(progress).toContainEqual({
			kind: "fault",
			reason: carrying("profiles.handoff-tokens.context.at"),
		});
	});
});

describe("agent output correction", () => {
	const prose: StubStep = { emit: { type: "text", text: "not json" } };
	const notes = {
		file: "notes.json",
		format: "json",
		schema: { type: "object", required: ["n"] },
	};
	const good: StubStep = {
		write: `${OUTBOX}/notes.json`,
		content: '{"n":1}',
	};
	const declaring = (host: Parameters<typeof irOf>[0], verdict?: boolean) =>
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
						out: { notes },
						...(verdict && { verdict }),
					},
					literals: { prompt: "go" },
				},
			],
			"x",
		);
	const attempt = async (
		steps: (n: number) => StubStep[],
		verdict?: boolean,
	) => {
		const { host, requests } = stubHost(() => steps(requests.length));
		const { result, artifact, instances } = await performed(
			host,
			declaring(host, verdict),
			configOf(toyTarget()),
		);
		return { result, requests, artifact, instances };
	};

	test.each([
		["missing", [OK], "output 'notes': the agent wrote no /out/notes.json"],
		[
			"not a regular file",
			[{ sh: `ln -s /etc/hostname ${OUTBOX}/notes.json` }, OK],
			"output 'notes': /out/notes.json is not a regular file",
		],
		[
			"bad JSON",
			[{ write: `${OUTBOX}/notes.json`, content: "{" }, OK],
			"output 'notes': /out/notes.json is not JSON",
		],
		[
			"off its schema",
			[{ write: `${OUTBOX}/notes.json`, content: "{}" }, OK],
			"output 'notes': /out/notes.json must have required property 'n'",
		],
	])(
		"a declared output %s is corrected in the same session",
		async (_, bad, problem) => {
			const { result, requests, artifact } = await attempt((n) =>
				n === 1 ? bad : [{ sh: `rm -f ${OUTBOX}/notes.json` }, good, OK],
			);
			expect(result).toMatchObject({ outcome: "ok" });
			expect(requests).toHaveLength(2);
			expect(requests[1]?.prompt).toContain(problem);
			expect(requests[1]?.session).toEqual(requests[0]?.session);
			expect(
				readFileSync(join(artifact("x", "staged"), "correction-1.md"), "utf8"),
			).toBe(String(requests[1]?.prompt));
		},
	);

	test("file corrections stop at the limit and fail with the problem", async () => {
		const { result, requests, instances } = await attempt(() => [OK]);
		expect(requests).toHaveLength(3);
		expect(result).toMatchObject({
			outcome: "failed",
			reason: carrying("output 'notes'", "/out/notes.json"),
		});
		expect(instances[0]?.enrichment).toMatchObject({ report: DONE });
		expect(requests[2]?.prompt).toContain("/out/notes.json");
	});

	test("a file fixed on the last correction settles ok", async () => {
		const { result, requests } = await attempt((n) =>
			n <= 2 ? [OK] : [good, OK],
		);
		expect(requests).toHaveLength(3);
		expect(result).toMatchObject({ outcome: "ok" });
	});

	test("envelope and file corrections share the limit", async () => {
		const { result, requests } = await attempt((n) =>
			n === 1 ? [prose] : [OK],
		);
		expect(requests).toHaveLength(3);
		expect(result).toMatchObject({
			outcome: "failed",
			reason: carrying("output 'notes'", "/out/notes.json"),
		});
	});

	test("a rejected verdict skips the output check", async () => {
		const { result, requests } = await attempt(
			() => [reply({ outcome: "rejected", report: { summary: "no" } })],
			true,
		);
		expect(requests).toHaveLength(1);
		expect(result).toMatchObject({ outcome: "rejected", reason: "no" });
	});

	test("a blocked envelope skips the output check", async () => {
		const { result, requests } = await attempt(() => [
			reply({ blocked: "no network", report: DONE }),
		]);
		expect(requests).toHaveLength(1);
		expect(result).toMatchObject({
			outcome: "failed",
			reason: "blocked: no network",
		});
	});
});

describe("agent typed reply fields", () => {
	const reason = { type: "string", minLength: 1 };
	const declaring = (host: Parameters<typeof irOf>[0], verdict?: boolean) =>
		irOf(
			host,
			[
				{
					id: "x",
					kind: "agent",
					config: {
						...agentOn(fresh),
						reply: { map: { type: "object", required: ["tier"] }, why: reason },
						...(verdict && { verdict }),
					},
					literals: { prompt: "go" },
				},
			],
			"x",
		);
	const attempt = async (
		steps: (n: number) => StubStep[],
		verdict?: boolean,
	) => {
		const { host, requests } = stubHost(() => steps(requests.length));
		const { result, instances } = await performed(
			host,
			declaring(host, verdict),
			configOf(toyTarget()),
		);
		return { result, requests, instances };
	};
	const fields = { map: { tier: "small" }, why: "tiny" };

	test("a valid reply settles ok with each field as an output", async () => {
		const { result, requests, instances } = await attempt(() => [
			reply({ report: DONE, ...fields }),
		]);
		expect(requests).toHaveLength(1);
		expect(result).toMatchObject({ outcome: "ok" });
		expect(instances[0]?.outputs).toMatchObject(fields);
	});

	test.each([
		[
			"a field off its schema",
			{ report: DONE, map: {}, why: "x" },
			"reply.map",
		],
		["a missing field", { report: DONE, map: fields.map }, "reply.why"],
	])("%s is corrected in the same session", async (_, bad, problem) => {
		const { result, requests } = await attempt((n) =>
			n === 1 ? [reply(bad)] : [reply({ report: DONE, ...fields })],
		);
		expect(result).toMatchObject({ outcome: "ok" });
		expect(requests).toHaveLength(2);
		expect(requests[1]?.prompt).toContain(problem);
		expect(requests[1]?.session).toEqual(requests[0]?.session);
	});

	test("an invalid field past the limit fails with its problem", async () => {
		const { result, requests } = await attempt(() => [
			reply({ report: DONE, map: {}, why: "x" }),
		]);
		expect(requests).toHaveLength(3);
		expect(result).toMatchObject({
			outcome: "failed",
			reason: expect.stringContaining("reply.map"),
		});
	});

	test("a rejection gives the fields, and a blocked reply gives none", async () => {
		const rejected = await attempt(
			() => [reply({ outcome: "rejected", report: DONE, ...fields })],
			true,
		);
		expect(rejected.result).toMatchObject({ outcome: "rejected" });
		const bare = await attempt(
			(n) => [
				n === 1
					? reply({ outcome: "rejected", report: DONE })
					: reply({
							outcome: "rejected",
							report: DONE,
							...fields,
						}),
			],
			true,
		);
		expect(bare.requests).toHaveLength(2);
		const blocked = await attempt(() => [
			reply({ blocked: "no network", report: DONE }),
		]);
		expect(blocked.requests).toHaveLength(1);
		expect(blocked.result).toMatchObject({ reason: "blocked: no network" });
	});
});
