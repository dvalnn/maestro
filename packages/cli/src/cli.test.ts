import { Database } from "bun:sqlite";
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { chmod, mkdir, readdir, rename, rm } from "node:fs/promises";
import { join, relative } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { takeLock } from "@maestro/core";
import type { Host } from "@maestro/core/host";
import { openRecord } from "@maestro/core/perform";
import { repoHost } from "@maestro/host-repo";
import { IR_VERSION } from "@maestro/ir";
import { shortId, shortIds, stateWord } from "@maestro/render-text/live";
import { SDK_VERSION, STDLIB_HASH } from "@maestro/sdk/loader";
import { fakeHost } from "@maestro/testkit";
import {
	fixedRun,
	type Section,
	shapeOf,
	transcript,
	until,
} from "@maestro/transcript";
import pkg from "../package.json";
import type { Answer, Look } from "./command";
import {
	cleanup,
	demoSource,
	FIXTURES,
	packOf,
	scratch,
} from "./fixtures/packs";
import { performKept, repoWorld, SMOKE_RUNTIME } from "./fixtures/repo-world";
import {
	closingOf,
	configValues,
	ECHO,
	FIRST,
	GREET,
	hostOf,
	idOf,
	json,
	shortOf,
	terminals,
	world,
} from "./fixtures/world";
import { codeHashOf } from "./loader";
import { diffColored, hinted, renderDiagnostic, renderWarning } from "./output";
import { startPager } from "./pager";

const GOLDEN = join(FIXTURES, "../../../ir/fixtures");
const HELLO = join(FIXTURES, "hello.ts");
const CLASH = join(FIXTURES, "clash.ts");
const CLASH_OUT = join(FIXTURES, "clash-out.ts");
const CLASH_NO = join(FIXTURES, "clash-no.ts");
const LOUD = join(FIXTURES, "loud.ts");
const DESCRIBED = join(FIXTURES, "described.ts");
const USES_ECHO = join(FIXTURES, "uses_echo.ts");
const ESC = "\u001b";
const SGR = new RegExp(`${ESC}\\[[\\d;]*m`);

function expectPlainClosing(
	text: string,
	verb: string | undefined,
	term: string | undefined,
) {
	const plainAlways = verb === "wait" || term === "dumb";
	expect(plainAlways ? text.includes(ESC) : SGR.test(text)).toBe(false);
}

// failglob refuses an unquoted word that globs to nothing, as zsh does.
function shellWords(text: string) {
	const shell = Bun.spawnSync([
		"bash",
		"-O",
		"failglob",
		"-c",
		`set -- ${text}; printf '%s\\n' "$@"`,
	]);
	return {
		exitCode: shell.exitCode,
		words: shell.stdout.toString().trimEnd().split("\n"),
	};
}

const LIST_ROW = [
	"id",
	"short",
	"status",
	"pack",
	"composition",
	"workspace",
	"tour",
	"title",
	"encoreOf",
	"startedAt",
	"settledAt",
	"elapsedMs",
	"heldMs",
	"stoppedMs",
	"tokens",
	"diskUse",
	"facts",
	"notes",
	"reason",
	"resultNode",
	"held",
	"keep",
];

function unmeasured(w: Awaited<ReturnType<typeof world>>, ...ids: string[]) {
	const db = new Database(join(w.env.XDG_DATA_HOME, "maestro/record.db"));
	for (const id of ids)
		db.run("UPDATE concerts SET disk_use = NULL WHERE id = ?", [id]);
	db.close();
}

const WRITE = `export async function write(_: object, ctx: { scratch: string }) {
	for (const name of ["a.txt", "b.txt"]) await Bun.write(\`\${ctx.scratch}/\${name}\`, name);
	const [a, b] = ["a.txt", "b.txt"].map((name) => \`\${ctx.scratch}/\${name}\`);
	return { file: a, nested: { files: [b] }, n: 2, s: "a b", multi: "a\\nb", tab: "a\\tb", cr: "a\\rb", sep: "a\\u2028b", none: null };
}
`;

const FILE = { "x-maestro-type": "core.file" };

const writeIr = (codeHash: string) => ({
	irVersion: "1.0",
	composition: { id: "write", version: "0.1.0", pack: "fixtures" },
	emitter: { name: "hand", version: "1" },
	scopes: [],
	nodes: [
		{
			id: "get",
			kind: "code",
			in: { value: { type: "object" }, path: { type: "string" } },
			literals: { value: { a: 1 }, path: "a" },
			out: { value: { type: "integer" } },
			worker: {
				runtime: "ts",
				module: "maestro:stdlib",
				export: "get",
				codeHash: "maestro:stdlib@0.0.0",
			},
		},
		{
			id: "write",
			kind: "code",
			out: {
				file: FILE,
				nested: {
					type: "object",
					properties: { files: { type: "array", items: FILE } },
				},
				n: { type: "number" },
				s: { type: "string" },
				multi: { type: "string" },
				tab: { type: "string" },
				cr: { type: "string" },
				sep: { type: "string" },
				none: { type: "null" },
			},
			worker: { runtime: "ts", module: "write.ts", export: "write", codeHash },
		},
	],
	edges: [],
	result: { node: "write" },
});

afterEach(cleanup);

test("--tour accepts a 64-character tour", async () => {
	const w = await world();
	const result = await w.call(["ls", "--tour", "a".repeat(64), "--json"]);
	expect(result.code).toBe(0);
});

const THROWS_AT_LOAD = `throw (
Error("missing chapter")
);`;

const ONE_COMPOSITION = `import { composition } from "@maestro/sdk";
import { hostNode } from "@maestro/sdk/host";

export const solo = composition("solo", { examples: [{}] }, () =>
	hostNode("fake.task", { label: "write" }),
);
`;

// A rename puts the file there whole, for test runs that overlap in one fixed directory.
async function place(file: string, text: string) {
	const whole = `${file}.${crypto.randomUUID()}`;
	await Bun.write(whole, text);
	await rename(whole, file);
}

async function compositionWithFont(root: string) {
	const file = join(root, "print.ts");
	const marker = join(root, "printed.txt");
	await place(join(root, "assets/body.woff2"), "wOF2");
	await place(
		file,
		`import { code, composition } from "@maestro/sdk";
import font from "./assets/body.woff2";
export async function printPage() {
	await Bun.write(${JSON.stringify(marker)}, font);
	return {};
}
export const print = composition("print", { examples: [{}] }, () => code(printPage));`,
	);
	return { file, marker };
}

describe("compose and config", () => {
	test("config fits its values and locations to a terminal and hints at full values", async () => {
		const w = await world();
		const value = "long-value-".repeat(12);
		const host: Host = {
			...hostOf(),
			config: { mode: { type: "object", required: ["token"] } },
		};
		await Bun.write(
			join(w.cwd, ".maestro/config.yaml"),
			`packs: [${w.pack}]\nmode: { token: ${value} }\n`,
		);
		const performed = await w.call(["perform", ...GREET], { hosts: [host] });
		expect(performed.code).toBe(0);
		const env = { HOME: w.root, TERM: "xterm" };
		for (const target of ["demo.greet", idOf(performed)]) {
			const args = ["config", target];
			const on = await w.call([...args, "--color"], {
				hosts: [host],
				env,
				terminal: () => ({ columns: 80, rows: 24 }),
			});
			expect(on.code).toBe(0);
			const plain = stripVTControlCharacters(on.out);
			const piped = await w.call(args, { hosts: [host], env });
			expect(piped.out).toContain(value);
			expect(piped.out).not.toContain("Full values:");
			const jsonArgs = [...args, "--json"];
			const document = await w.call(jsonArgs, {
				hosts: [host],
				env,
				terminal: () => ({ columns: 80, rows: 24 }),
			});
			expect(json(document)).toEqual(
				json(await w.call(jsonArgs, { hosts: [host], env })),
			);
			expect(configValues(document)["mode.token"]).toBe(value);
			expect(
				plain.split("\n").every((line) => Bun.stringWidth(line) <= 80),
			).toBe(true);
			expect(on.out).toContain(
				`${ESC}[2mFull values: maestro config ${target} --json${ESC}[22m`,
			);
		}
		// A file composition needs no listed pack. Nothing can be created under /proc, so no installed pack reaches this data
		// home, and no row names a temporary directory.
		await Bun.write(
			join(w.cwd, ".maestro/config.yaml"),
			`mode: { token: ${value} }\n`,
		);
		await Bun.write(join(w.cwd, "solo.ts"), ONE_COMPOSITION);
		await transcript(new URL("./transcripts/config-cut.txt", import.meta.url), [
			await w.section(
				"maestro config solo.ts, 70 columns, a long value",
				70,
				["config", "solo.ts"],
				{ hosts: [host], env: { ...env, XDG_DATA_HOME: "/proc/none" } },
			),
		]);
	});

	test("config hints at its own invocation when a value is cut and at nothing when none is", async () => {
		const w = await world();
		const value = "long-value-".repeat(12);
		const host: Host = {
			...hostOf(),
			config: { mode: { type: "object", required: ["token"] } },
		};
		await Bun.write(
			join(w.cwd, ".maestro/config.yaml"),
			`packs: [${w.pack}]\nmode: { token: ${value} }\n`,
		);
		const env = { HOME: w.root, TERM: "xterm" };
		const args = ["config", "demo.greet", "-c", "mode.other=a b"];
		const at = async (columns: number) =>
			(
				await w.call(args, {
					hosts: [host],
					env,
					terminal: () => ({ columns, rows: 24 }),
				})
			).out;
		expect(await at(80)).toContain(
			"Full values: maestro config demo.greet -c 'mode.other=a b' --json",
		);
		expect(await at(1000)).not.toContain("Full values:");
	});

	test("config's hint puts --json before a -- and stays whole however long the invocation, while its table fits", async () => {
		const w = await world();
		const value = "long-value-".repeat(12);
		const host: Host = {
			...hostOf(),
			config: { mode: { type: "object", required: ["token"] } },
		};
		await Bun.write(
			join(w.cwd, ".maestro/config.yaml"),
			`packs: [${w.pack}]\nmode: { token: ${value} }\n`,
		);
		const env = { HOME: w.root, TERM: "xterm" };
		const terminal = () => ({ columns: 80, rows: 24 });
		const ended = await w.call(["config", "demo.greet", "--"], {
			hosts: [host],
			env,
			terminal,
		});
		expect(ended.out).toContain("maestro config demo.greet --json --");
		const long = await w.call(
			["config", "demo.greet", "-c", `mode.other=${"y".repeat(220)}`],
			{
				hosts: [host],
				env,
				terminal,
			},
		);
		const [hint = "", ...rows] = long.out.split("\n").reverse();
		expect(rows.every((l) => Bun.stringWidth(l) <= 80)).toBe(true);
		// The hint is a command to run, so it stays whole however wide it is.
		expect(stripVTControlCharacters(hint)).toBe(
			`Full values: maestro config demo.greet -c mode.other=${"y".repeat(220)} --json`,
		);
		// A cut colored cell stops its color, so it cannot run into the next row.
		const count = (l: string, code: string) =>
			l.split(`${ESC}[${code}m`).length - 1;
		expect(rows.some((l) => l.includes(`…${ESC}[0m`))).toBe(true);
		// Bold and dim both end at 22, or at a reset.
		expect(
			rows.filter(
				(l) => count(l, "1") + count(l, "2") !== count(l, "22") + count(l, "0"),
			),
		).toEqual([]);
	});

	test("config distinguishes table headings, sources and home file locations on a terminal", async () => {
		const w = await world();
		await Bun.write(
			join(w.cwd, ".maestro/config.yaml"),
			`packs: [${w.pack}]\nconcurrency: 2\n`,
		);
		const terminal = () => ({ columns: 200, rows: 24 });
		const env = { HOME: w.root, TERM: "xterm" };
		const performed = await w.call(["perform", ...GREET], {
			hosts: [hostOf()],
			env,
		});
		expect(performed.code).toBe(0);
		for (const target of ["demo.greet", idOf(performed)]) {
			const on = await w.call(["config", target, "--color"], { terminal, env });
			expect(on.code).toBe(0);
			expect(on.out).toStartWith("\u001b[1m");
			expect(stripVTControlCharacters(on.out).split("\n")[0]).toMatch(
				/^key +source +value +from$/,
			);
			expect(on.out).toContain("\u001b[2mworkspace\u001b[22m");
			expect(on.out).toContain(
				"\u001b[2m~/ws/.maestro/config.yaml:2\u001b[22m",
			);
			// A row with no file or flag ends at its value, no escape after it.
			expect(on.out).toMatch(
				new RegExp(
					`^caps +${RegExp.escape("\u001b[2mdefault\u001b[22m")} +\\{\\}$`,
					"m",
				),
			);
			const piped = await w.call(["config", target], { env });
			expect(piped.code).toBe(0);
			expect(piped.out).toMatch(
				new RegExp(
					`^concurrency +workspace +2 +${RegExp.escape(join(w.cwd, ".maestro/config.yaml"))}:2$`,
					"m",
				),
			);
			expect(piped.out).not.toContain("\u001b[");
		}
	});
	test("config bolds a header only on a terminal and leaves empty from cells unstyled", async () => {
		const w = await world();
		const terminal = () => ({ columns: 200, rows: 24 });
		const forced = await w.call(["config", "demo.greet", "--color"]);
		expect(forced.code).toBe(0);
		expect(forced.out).not.toContain("\u001b[1m");
		const plain = await w.call(["config", "demo.greet", "--no-color"], {
			terminal,
		});
		expect(plain.out).toMatch(/^key +source +value +from\n/);
		const on = await w.call(["config", "demo.greet", "--color"], { terminal });
		expect(on.out.split("\n").filter((l) => l !== l.trimEnd())).toEqual([]);
	});
	test("recorded readers show the performed plan and composed snapshot without config files or composition code, and every concert when one no longer composes", async () => {
		const w = await world();
		const former: Host = {
			...hostOf(),
			config: {
				mode: { type: "object", required: ["token"] },
				profiles: { type: "object" },
			},
			paths: [["mode", "path"]],
			deferred: [["profiles"]],
		};
		const config = join(w.cwd, ".maestro/config.yaml");
		const recorded = `packs: [${w.pack}]\nmode: { token: recorded, path: relative }\n`;
		await Bun.write(config, recorded);
		await Bun.write(
			join(w.cwd, ".maestro/presets/fast.yaml"),
			"concurrency: 3\n",
		);
		const perform = async (...flags: string[]) => {
			const performed = await w.call(["perform", ...GREET, ...flags], {
				hosts: [former],
			});
			expect(performed.code).toBe(0);
			return idOf(performed);
		};
		const healthy = await perform("--preset", "fast");
		await Bun.write(
			config,
			`${recorded}profiles:\n  retired:\n    missing: !delete\n`,
		);
		const pending = await perform();
		const compose = (id: string, flag: string, options = {}) =>
			w.call(["compose", "--concert", id, flag], {
				hosts: [former],
				...options,
			});
		const before = await compose(healthy, "--json");
		expect(before.code).toBe(0);
		const plan = json(before).plan;
		expect(plan.bounds.instances).toEqual({ exact: 4 });
		const pendingPlan = await compose(pending, "--plan");
		expect(pendingPlan.code).toBe(0);
		await Bun.write(config, "[broken YAML");
		await Bun.write(
			join(w.env.XDG_CONFIG_HOME, "maestro/config.yaml"),
			"[broken YAML",
		);
		await Bun.write(
			join(w.pack, "index.js"),
			"throw new Error('composition must not load');",
		);
		const reader: Host = {
			...hostOf(),
			config: { mode: { type: "object", required: ["future"] } },
			paths: [["mode", "path"]],
		};
		const outside = { cwd: await scratch(), hosts: [reader] };
		const composed = await compose(healthy, "--json", outside);
		expect(composed.code).toBe(0);
		expect(json(composed)).toMatchObject({ ok: true, plan });
		const after = await compose(pending, "--plan", outside);
		expect(after.code).toBe(0);
		expect(after.out).toBe(pendingPlan.out);
		expect(after.err).not.toBe("");
		const document = await compose(pending, "--json", outside);
		expect(document.code).toBe(0);
		expect(json(document)).toMatchObject({
			ok: true,
			plan: { bounds: { instances: { exact: 4 } } },
		});
		const listed = await w.call(["ls", "--json"], outside);
		expect(listed.code).toBe(0);
		const rows = json(listed);
		expect(rows.map((row: { id: string }) => row.id).sort()).toEqual(
			[healthy, pending].sort(),
		);
		const single = async (id: string) => {
			const shown = await w.call(["ls", id, "--json"], outside);
			expect(shown.code).toBe(0);
			return json(shown);
		};
		expect(await single(healthy)).toMatchObject({ id: healthy });
		expect(await single(pending)).toMatchObject({ id: pending, status: "ok" });
		const configured = await w.call(["config", healthy, "--json"], outside);
		expect(configured.code).toBe(0);
		expect(configValues(configured)).toMatchObject({
			concurrency: 3,
			workspace: "ws",
			"mode.token": "recorded",
			"mode.path": join(w.cwd, "relative"),
		});
		expect((await w.call(["config", pending, "--json"], outside)).code).toBe(1);
		const table = await w.call(["ls"], outside);
		expect(table.code).toBe(0);
		expect(
			table.out
				.split("\n")
				.slice(1)
				.map((line) => line.split(/\s+/)[0])
				.sort(),
		).toEqual([shortOf(healthy), shortOf(pending)].sort());
	});

	test("compose prints the summary, the plan with --plan, and one document with --json", async () => {
		const w = await world();
		const summary = await w.call(["c", ...GREET]);
		expect(summary).toMatchObject({
			code: 0,
			out: expect.stringContaining("greet: 4 node instances"),
		});
		expect((await w.call(["compose", ...GREET, "--plan"])).out).toContain(
			"bounds:",
		);
		expect((await w.call(["compose", ...GREET, "--graph"])).out).toContain(
			"flowchart",
		);
		const drawn = await w.call(["compose", ...GREET, "--graph", "--flow"]);
		expect(drawn.code).toBe(0);
		expect(drawn.out).toContain("flowchart TD\n  start((start))\n");
		expect(drawn.out).toContain("<br/><small>");
		const alone = await w.call(["compose", ...GREET, "--flow"]);
		expect(alone.code).toBe(0);
		expect(alone.out).toBe(drawn.out);
		expect(json(await w.call(["compose", ...GREET, "--json"]))).toMatchObject({
			ok: true,
			plan: { bounds: { instances: { exact: 4 } } },
		});
	});

	// Seams: compose's JSON and exit code for a file and a recorded concert, and the --out file.
	const loopFanPlan = {
		bounds: {
			instances: { upTo: 16 },
			nodes: {
				init: { exact: 1 },
				rounds: { exact: 1 },
				"rounds/fan": { upTo: 2 },
				"rounds/fan/worker": { upTo: 4 },
				"rounds/firstOk": { upTo: 2 },
				"rounds/firstOk_text": { upTo: 2 },
				"rounds/finish": { upTo: 2 },
				"rounds/finish_not": { upTo: 2 },
			},
			counts: {},
		},
		expansion: { rounds: { "": { upTo: 2 } } },
		diagnostics: [],
		nodes: [
			{ id: "init", kind: "fake.task", inputs: [] },
			{
				id: "rounds",
				kind: "loop",
				inputs: [{ node: "init", kind: "data" }],
			},
			{ id: "rounds/fan", kind: "parMap", inputs: [] },
			{
				id: "rounds/fan/worker",
				kind: "fake.task",
				inputs: [{ node: "rounds/fan", kind: "data" }],
			},
			{
				id: "rounds/firstOk",
				kind: "code",
				inputs: [{ node: "rounds/fan", kind: "collect" }],
			},
			{
				id: "rounds/firstOk_text",
				kind: "code",
				inputs: [{ node: "rounds/firstOk", kind: "data" }],
			},
			{
				id: "rounds/finish",
				kind: "fake.task",
				inputs: [{ node: "rounds/firstOk_text", kind: "data" }],
			},
			{
				id: "rounds/finish_not",
				kind: "code",
				inputs: [{ node: "rounds/finish", kind: "data" }],
			},
		],
	};

	test("compose --plan --json prints a lean plan for a file, including its groups", async () => {
		const w = await world();
		const shown = await w.call([
			"compose",
			join(FIXTURES, "loop-fan.ts"),
			"--plan",
			"--json",
		]);
		expect(shown.code).toBe(0);
		expect(json(shown)).toEqual({ ok: true, plan: loopFanPlan, agents: [] });
	});

	test("compose --concert --plan --json prints the recorded lean plan", async () => {
		const w = await world();
		const done = { outcome: "ok", outputs: { text: "done" } } as const;
		const hosts = [
			fakeHost({
				steps: {
					init: [done],
					"rounds/fan/worker": [done],
					"rounds/finish": [done],
				},
			}),
		];
		const performed = await w.call(["perform", join(FIXTURES, "loop-fan.ts")], {
			hosts,
		});
		expect(performed.code).toBe(0);
		const shown = await w.call(
			["compose", "--concert", idOf(performed), "--plan", "--json"],
			{ hosts },
		);
		expect(shown.code).toBe(0);
		expect(json(shown)).toEqual({ ok: true, plan: loopFanPlan, agents: [] });
	});

	test("compose --json without --plan prints the full document", async () => {
		const w = await world();
		const shown = await w.call([
			"compose",
			join(FIXTURES, "loop-fan.ts"),
			"--json",
		]);
		expect(shown.code).toBe(0);
		const document = json(shown);
		expect(Object.keys(document).sort()).toEqual(["agents", "ok", "plan"]);
		expect(Object.keys(document.plan).sort()).toEqual([
			"bounds",
			"diagnostics",
			"expansion",
			"ir",
		]);
		expect(
			document.plan.ir.nodes.filter((node: object) => "inputs" in node),
		).toEqual([]);
		expect(document).toMatchObject({
			ok: true,
			agents: [],
			plan: {
				bounds: loopFanPlan.bounds,
				expansion: loopFanPlan.expansion,
				diagnostics: [],
				ir: {
					nodes: expect.arrayContaining([
						expect.objectContaining({ id: "rounds", kind: "loop" }),
						expect.objectContaining({ id: "rounds/fan", kind: "parMap" }),
					]),
					edges: expect.any(Array),
					scopes: expect.any(Array),
				},
			},
		});
	});

	test("compose --plan --json saves --out before printing the lean plan", async () => {
		const w = await world();
		const file = join(FIXTURES, "loop-fan.ts");
		const out = join(w.root, "plan.json");
		const shown = await w.call([
			"compose",
			file,
			"--plan",
			"--json",
			"--out",
			out,
		]);
		expect(shown.code).toBe(0);
		expect(await Bun.file(out).json()).toMatchObject({
			nodes: expect.arrayContaining([
				expect.objectContaining({ id: "rounds", kind: "loop" }),
			]),
			edges: expect.any(Array),
		});
		const refused = await w.call([
			"compose",
			file,
			"--plan",
			"--json",
			"--out",
			w.root,
		]);
		expect(refused.code).not.toBe(0);
		expect(json(refused)).toEqual({
			ok: false,
			error: expect.stringContaining("EISDIR"),
			exit: 1,
		});
		expect(json(shown)).toEqual({ ok: true, plan: loopFanPlan, agents: [] });
	});

	test('compose --plan --json gives each node its inputs in IR edge order with per: "item" on same fan-out data edges', async () => {
		const w = await world();
		const file = join(await scratch(), "plan-inputs.ts");
		await Bun.write(
			file,
			`import { code, composition, firstOk, iter, Text, use } from "@maestro/sdk";
import { hostNode } from "@maestro/sdk/host";

export function joinText(inputs: { text: string; extra: string }) {
	return { text: \`\${inputs.text}:\${inputs.extra}\` };
}

const panel = composition("panel", { ports: { note: Text() } }, (_, { note }) => {
	const fan = iter.parMap(
		["a", "b"],
		(item) => {
			const lens = hostNode("fake.task", {
				label: "lens",
				in: { item },
				out: { text: Text(), tag: Text() },
			});
			return hostNode("fake.task", {
				label: "skeptic",
				in: { a: lens.out.text, fromGate: note, b: lens.out.tag },
				out: { text: Text() },
			});
		},
		{ label: "fan", onError: "continue" },
	);
	return firstOk(fan, { label: "pick" });
});

export const planInputs = composition("plan_inputs", { examples: [{}] }, () => {
	const gate = hostNode("fake.task", {
		label: "gate",
		out: { text: Text(), note: Text() },
	});
	const picked = use(panel, { note: gate.out.text });
	iter.map(
		["x"],
		(item) => {
			const step1 = hostNode("fake.task", {
				label: "step1",
				in: { item },
				out: { text: Text() },
			});
			return hostNode("fake.task", {
				label: "step2",
				in: { text: step1.out.text },
				out: { text: Text() },
			});
		},
		{ label: "seq", onError: "stop" },
	);
	return code(joinText, {
		label: "summary",
		in: {
			text: picked.out.value.get("text"),
			extra: gate.out.note,
		},
		out: { text: Text() },
		when: gate.ok,
	});
});
`,
		);
		const shown = await w.call(["compose", file, "--plan", "--json"]);
		expect(shown.code).toBe(0);
		expect(json(shown).plan.nodes).toEqual([
			{ id: "gate", kind: "fake.task", inputs: [] },
			{ id: "panel/fan", kind: "parMap", inputs: [] },
			{
				id: "panel/fan/lens",
				kind: "fake.task",
				inputs: [{ node: "panel/fan", kind: "data" }],
			},
			{
				id: "panel/fan/skeptic",
				kind: "fake.task",
				inputs: [
					{ node: "panel/fan/lens", kind: "data", per: "item" },
					{ node: "gate", kind: "data" },
				],
			},
			{
				id: "panel/pick",
				kind: "code",
				inputs: [{ node: "panel/fan", kind: "collect" }],
			},
			{ id: "seq", kind: "map", inputs: [] },
			{
				id: "seq/step1",
				kind: "fake.task",
				inputs: [{ node: "seq", kind: "data" }],
			},
			{
				id: "seq/step2",
				kind: "fake.task",
				inputs: [{ node: "seq/step1", kind: "data", per: "item" }],
			},
			{
				id: "pick_text",
				kind: "code",
				inputs: [{ node: "panel/pick", kind: "data" }],
			},
			{
				id: "summary",
				kind: "code",
				inputs: [
					{ node: "pick_text", kind: "data" },
					{ node: "gate", kind: "data" },
					{ node: "gate", kind: "control" },
				],
			},
		]);
	});

	test("compose --plan --json gives a control edge inside one fan-out no per", async () => {
		const w = await world();
		const file = join(await scratch(), "plan-control.ts");
		await Bun.write(
			file,
			`import { composition, firstOk, iter, Text } from "@maestro/sdk";
import { hostNode } from "@maestro/sdk/host";

export const planControl = composition("plan_control", { examples: [{}] }, () => {
	const fan = iter.parMap(
		["a", "b"],
		(item) => {
			const lens = hostNode("fake.task", {
				label: "lens",
				in: { item },
				out: { text: Text() },
			});
			return hostNode("fake.task", {
				label: "skeptic",
				in: { a: lens.out.text },
				out: { text: Text() },
				when: lens.ok,
			});
		},
		{ label: "fan", onError: "continue" },
	);
	return firstOk(fan, { label: "pick" });
});
`,
		);
		const shown = await w.call(["compose", file, "--plan", "--json"]);
		expect(shown.code).toBe(0);
		const skeptic = json(shown).plan.nodes.find(
			(n: { id: string }) => n.id === "fan/skeptic",
		);
		expect(skeptic.inputs).toEqual([
			{ node: "fan/lens", kind: "data", per: "item" },
			{ node: "fan/lens", kind: "control" },
		]);
	});

	test("compose highlights the composition name on a terminal and leaves piped output plain", async () => {
		const w = await world();
		const args = ["compose", ...GREET];
		const terminal = () => ({ columns: 120, rows: 24 });
		const piped = await w.call(args);
		const shown = await w.call(args, { terminal });
		expect(piped.code).toBe(0);
		expect(shown.code).toBe(0);
		expect(piped.out).toStartWith("greet: 4 node instances");
		expect(shown.out).toStartWith(`${ESC}[1mgreet${ESC}[22m: 4 node instances`);
		expect(stripVTControlCharacters(shown.out)).toBe(piped.out);
	});

	test("compose --plan highlights the composition name on a terminal", async () => {
		const w = await world();
		const shown = await w.call(["compose", ...GREET, "--plan"], {
			terminal: () => ({ columns: 120, rows: 24 }),
		});
		expect(shown.code).toBe(0);
		expect(shown.out).toStartWith(`${ESC}[1mgreet${ESC}[22m: 4 node instances`);
	});

	test("compose --concert pre-flights the graph the concert recorded, not one built anew, and takes no composition or param flag", async () => {
		const w = await world();
		const id = idOf(await w.call(["p", ...GREET]));
		const planOf = async (args: string[]) =>
			json(await w.call(["compose", ...args, "--json"])).plan;
		const recorded = await planOf(["--concert", id]);
		expect(recorded).toEqual(await planOf(GREET));
		expect(recorded).not.toEqual(await planOf(["demo.greet", "--name", "y"]));
		const refusals: [string[], string, string][] = [
			[["--concert", id, "--name", "y"], "unknown flag", "--name"],
			[[...GREET, "--concert", id], "takes no composition", "demo.greet"],
			[["--concert", id, "demo.greet"], "takes no composition", "demo.greet"],
			[["--concert", "--plan"], "needs a concert", "--concert"],
			[["--plan", "--concert"], "needs a concert", "--concert"],
			[["--concert", "fffffff"], "no concert", "fffffff"],
		];
		const misses: unknown[] = [];
		for (const [args, branch, named] of refusals) {
			const refused = await w.call(["c", ...args]);
			if (
				refused.code !== 2 ||
				!refused.err.includes(branch) ||
				!refused.err.includes(named)
			)
				misses.push({ args, code: refused.code, err: refused.err });
		}
		expect(misses).toEqual([]);
	});

	test("an example set's file resolves against the composition file's directory, or the pack's, not the cwd", async () => {
		const bare = await world();
		const out = await bare.call(["compose", join(FIXTURES, "sample.ts")]);
		expect(out.err).toBe("");
		expect(out.code).toBe(0);
		const packed = await world();
		const dir = await scratch();
		await packOf(join(FIXTURES, "sample.ts"), dir, { id: "sample" });
		await Bun.write(join(dir, "sample.md"), "A sample.\n");
		await Bun.write(
			join(packed.cwd, ".maestro/config.yaml"),
			`packs:\n  - ${dir}\n`,
		);
		expect((await packed.call(["compose", "sample.sample"])).code).toBe(0);
	});

	test("a composition that cannot be built exits 1 with its diagnostics, no location inside its bundle, or one document with --json", async () => {
		const w = await world();
		const file = join(FIXTURES, "twice.ts");
		const human = await w.call(["compose", file]);
		expect(human.code).toBe(1);
		expect(human.err).toMatch(/^error: /);
		expect((await w.call(["compose", file, "--json"])).code).toBe(1);
		const document = json(await w.call(["compose", file, "--json"]));
		expect(document.ok).toBe(false);
		expect(document.diagnostics.length).toBeGreaterThan(0);
	});

	test("compose blames a throw on the author's file as transcripts/compose-throws.txt shows, exiting 1 with BUILD.threw", async () => {
		const w = await world();
		// The output names the files, so a scratch directory would change the transcript. Runs that overlap share this one:
		// it is never removed.
		const dir = "/tmp/maestro-compose-throws";
		const broken = join(dir, "broken.ts");
		const draft = join(dir, "draft.ts");
		const thrown = async (file: string, name: string) => {
			const drawn = await w.section(name, 100, ["compose", file]);
			expect(drawn.code).toBe(1);
			return drawn;
		};
		await place(broken, THROWS_AT_LOAD);
		await place(
			join(dir, "chapter.ts"),
			`export function chapter() {
	throw (
Error("missing chapter\\nRestore the outline.\\nThen rerun compose.")
	);
}`,
		);
		await place(
			draft,
			`import { composition } from "@maestro/sdk";
import { chapter } from "./chapter.ts";
export const draft = composition("draft", { examples: [{}] }, () => {
	chapter();
	return 1;
});`,
		);
		await transcript(
			new URL("./transcripts/compose-throws.txt", import.meta.url),
			[
				await thrown(broken, "maestro compose broken.ts, which throws at load"),
				await thrown(
					draft,
					"maestro compose draft.ts, whose build calls an import that throws a message of three lines",
				),
			],
		);
		const atLoad = await w.call(["compose", broken, "--json"]);
		expect(atLoad.code).toBe(1);
		expect(json(atLoad).diagnostics).toMatchObject([{ code: "BUILD.threw" }]);
		const inBuild = await w.call(["compose", draft, "--json"]);
		expect(inBuild.code).toBe(1);
		expect(json(inBuild).diagnostics).toMatchObject([
			{
				code: "BUILD.threw",
				hint: expect.stringContaining(
					"Restore the outline.\nThen rerun compose.",
				),
			},
		]);
	});

	test("a record of another schema version and a damaged stored value are refused as transcripts/record-refused.txt shows, exiting 1", async () => {
		const w = await world();
		const refused = async (age: string, version: number, name: string) => {
			// The output names the record, so the directory is fixed. Runs that overlap share it, and a rename puts the
			// record there whole.
			const data = `/tmp/maestro-record-${age}`;
			const record = join(data, "maestro/record.db");
			const whole = `${record}.${crypto.randomUUID()}`;
			await mkdir(join(data, "maestro"), { recursive: true });
			const db = new Database(whole);
			db.exec(`PRAGMA user_version = ${version}`);
			db.close();
			await rename(whole, record);
			const drawn = await w.section(name, 100, ["ls"], {
				env: { XDG_DATA_HOME: data },
			});
			expect(drawn.code).toBe(1);
			return drawn;
		};
		const damaged = await fixed(async () => {
			const id = idOf(
				await w.call(["perform", ...GREET], { hosts: [hostOf()] }),
			);
			using db = new Database(join(w.env.XDG_DATA_HOME, "maestro/record.db"));
			db.run("UPDATE concerts SET params = '{' WHERE id = ?", [id]);
			return w.section(
				"maestro config <concert>, its stored params are damaged",
				100,
				["config", id],
			);
		});
		expect(damaged.code).toBe(1);
		await transcript(
			new URL("./transcripts/record-refused.txt", import.meta.url),
			[
				await refused("newer", 99, "maestro ls on a newer maestro's record"),
				await refused("older", 3, "maestro ls on a record too old to upgrade"),
				damaged,
			],
		);
	});

	test("a record that cannot be read for another reason is reported as unexpected", async () => {
		const w = await world();
		await Bun.write(join(w.root, "data/maestro/record.db"), "x".repeat(4096));
		const shown = await w.call(["ls"]);
		expect(shown.code).toBe(1);
		expect(shown.err).toContain("bug in maestro");
	});

	test("compose names the pack and its entry when loading the entry throws", async () => {
		const w = await world();
		await Bun.write(join(w.pack, "index.js"), 'throw Error("missing cover");');
		const shown = await w.call(["compose", ...GREET]);
		expect(shown.code).toBe(1);
		for (const part of ["demo", "index.js", "missing cover"])
			expect(shown.err).toContain(part);
		expect(shown.err).not.toContain("bug in maestro");
	});

	test("compose blames a build throw without a stack on its pack", async () => {
		const w = await world();
		const source = join(await scratch(), "draft.ts");
		await Bun.write(
			source,
			`import { composition } from "@maestro/sdk";
export const draft = composition("draft", { examples: [{}] }, () => {
	throw "missing outline";
});`,
		);
		await packOf(source, w.pack);
		const shown = await w.call(["compose", "demo.draft"]);
		expect(shown.code).toBe(1);
		expect(shown.err).toContain("demo");
		expect(shown.err).toContain("missing outline");
		expect(shown.err).not.toContain("bug in maestro");
	});

	test("compose reports a pack's incompatible SDK and its fix without blaming maestro", async () => {
		const w = await world();
		await Bun.write(
			join(w.pack, "maestro-pack.json"),
			JSON.stringify({
				id: "demo",
				version: "1.0.0",
				entry: "index.js",
				sdk: "^99.0.0",
			}),
		);
		const shown = await w.call(["compose", ...GREET]);
		expect(shown.code).toBe(1);
		const [refusal, ...fix] = shown.err.split("\n");
		expect(refusal).toContain("^99.0.0");
		expect(refusal).toContain(w.pack);
		expect(fix.join("\n")).toContain(SDK_VERSION);
		expect(shown.err).not.toContain("bug in maestro");
	});

	test.each([
		["a pack's composition", GREET],
		["the file itself", [HELLO]],
	])(
		"a key under a bare file's name is unclaimed config when the target is %s",
		async (_, target) => {
			const w = await world();
			await Bun.write(
				join(w.cwd, ".maestro/config.yaml"),
				`packs:\n  - ${w.pack}\nhello:\n  hello:\n    name: yaml\n`,
			);
			expect(await w.call(["compose", ...target])).toMatchObject({
				code: 1,
				err: expect.stringContaining(
					"config key 'hello' is claimed by no installed host",
				),
			});
		},
	);

	test("a pack's composition params reach a bare file that uses it, from -c, the workspace config and a preset", async () => {
		const w = await world();
		const out = join(w.root, "out");
		await Bun.write(
			join(w.cwd, ".maestro/presets/more.yaml"),
			"demo:\n  echo:\n    times: 4\n",
		);
		const timesOf = async (...extra: string[]) => {
			const file = join(out, `${extra.length}.json`);
			await w.call(["compose", USES_ECHO, "--out", file, ...extra]);
			const ir = await Bun.file(file).json();
			return ir.nodes.find((n: { id: string }) => n.id === "echo/echo").literals
				.times;
		};
		expect(await timesOf()).toBe(1);
		expect(await timesOf("-c", "demo.echo.times=3")).toBe(3);
		expect(await timesOf("--preset", "more")).toBe(4);
		await Bun.write(
			join(w.cwd, ".maestro/config.yaml"),
			`packs:\n  - ${w.pack}\ndemo:\n  echo:\n    times: 5\n`,
		);
		expect(await timesOf()).toBe(5);
	});

	test("compose parses a list param as a repeatable flag taking each occurrence as one item", async () => {
		const w = await world();
		const file = join(await scratch(), "list-flags.ts");
		await Bun.write(
			file,
			`import { composition, Enum, Int, List, Struct, Text } from "@maestro/sdk";
import { hostNode } from "@maestro/sdk/host";

export const listFlags = composition(
	"list_flags",
	{
		params: {
			lenses: List(Enum(["correctness", "spec", "tests"]), {
				default: ["spec"],
			}),
			tags: List(Text(), { default: [] }),
			counts: List(Int(), { default: [] }),
			items: List(Struct({ name: Text() }), { default: [] }),
		},
		examples: [{}],
	},
	({ lenses, tags, counts, items }) =>
		hostNode("fake.task", {
			label: "run",
			in: { lenses, tags, counts, items },
		}),
);
`,
		);
		const composed = await w.call([
			"compose",
			file,
			"--lenses",
			"tests",
			"--lenses",
			"spec",
			"--tags",
			"a,b",
			"--tags",
			"c",
			"--counts",
			"5",
			"--counts",
			"9",
			"--items",
			'{"name":"one"}',
			"--items",
			'{"name":"two"}',
			"--json",
		]);
		expect(composed.code).toBe(0);
		expect(json(composed).plan.ir.nodes[0].literals).toEqual({
			lenses: ["tests", "spec"],
			tags: ["a,b", "c"],
			counts: [5, 9],
			items: [{ name: "one" }, { name: "two" }],
		});
		const comma = await w.call(["compose", file, "--lenses", "spec,tests"]);
		expect(comma.code).toBe(2);
		expect(comma.err).toContain("--lenses");
		const jsonArray = await w.call([
			"compose",
			file,
			"--items",
			'[{"name":"one"}]',
		]);
		expect(jsonArray.code).toBe(2);
		expect(jsonArray.err).toContain("--items");
	});

	// Seams: config's table and JSON, concert resolution and usage exits at the CLI.
	test("config shows a concert's recorded values, sources, params and invocation from any folder", async () => {
		const w = await world();
		const config = join(w.cwd, ".maestro/config.yaml");
		const preset = join(w.cwd, ".maestro/presets/a.yaml");
		await Bun.write(config, `packs: [${w.pack}]\nconcurrency: 2\n`);
		await Bun.write(preset, "concurrency: 4\n");
		await Bun.write(
			join(w.cwd, ".maestro/presets/b.yaml"),
			"workspace: rehearsal\n",
		);
		const flags = [
			"--preset",
			"a",
			"--preset",
			"b",
			"-c",
			"limits.tokens=10000",
			"-c",
			"limits.timeout=2h",
		];
		const performed = await w.call(["perform", ...GREET, ...flags], {
			hosts: [hostOf()],
		});
		expect(performed.code).toBe(0);
		const id = idOf(performed);
		await Bun.write(config, "[broken YAML");
		await Bun.write(preset, "[broken YAML");
		await Bun.write(
			join(w.env.XDG_CONFIG_HOME, "maestro/config.yaml"),
			"[broken YAML",
		);
		const outside = { cwd: await scratch(), hosts: [hostOf()] };
		const shown = await w.call(["config", id, "--json"], outside);
		expect(shown.code).toBe(0);
		const document = json(shown);
		expect(document).toMatchObject({
			presets: ["a", "b"],
			flags: ["limits.tokens=10000", "limits.timeout=2h"],
			limits: { tokens: 10000, timeout: 7200000 },
			params: { name: "x" },
			moduleDir: expect.any(String),
		});
		expect(document).not.toHaveProperty("file");
		expect(document.values).toContainEqual(
			expect.objectContaining({
				key: "packs",
				value: [w.pack],
				layer: "workspace",
				file: config,
				line: 1,
			}),
		);
		expect(document.values).toContainEqual(
			expect.objectContaining({
				key: "concurrency",
				value: 4,
				layer: "preset",
				file: preset,
				line: 1,
			}),
		);
		expect(document.values).toContainEqual(
			expect.objectContaining({
				key: "limits.tokens",
				value: 10000,
				layer: "flag",
				flag: "-c limits.tokens=10000",
			}),
		);
		expect(document.values).toContainEqual(
			expect.objectContaining({
				key: "demo.greet.name",
				value: "x",
				layer: "flag",
			}),
		);
		const table = await w.call(["config", id], outside);
		expect(table.code).toBe(0);
		expect(table.out).toMatch(
			new RegExp(`^concurrency +preset a +4 +${RegExp.escape(preset)}:1$`, "m"),
		);
		expect(table.out).toMatch(
			/^limits\.tokens +flag +10000 +-c limits\.tokens=10000$/m,
		);
		expect(table.out).toMatch(/^demo\.greet\.name +flag +"x"$/m);
	});

	test("config resolves concert ids and prefixes as ls does", async () => {
		const w = await world();
		const a = idOf(await w.call(["perform", ...GREET], { hosts: [hostOf()] }));
		const b = idOf(await w.call(["perform", ...GREET], { hosts: [hostOf()] }));
		const shared = [...a].findIndex((c, i) => c !== b[i]);
		const prefix = a.slice(0, shared + 1);
		const full = await w.call(["config", a, "--json"]);
		expect(full.code).toBe(0);
		for (const name of [prefix, shortId(a)]) {
			const abbreviated = await w.call(["config", name, "--json"]);
			expect(abbreviated.code).toBe(0);
			expect(json(abbreviated)).toEqual(json(full));
		}
		const ambiguous = a.slice(0, shared);
		const ls = await w.call(["ls", ambiguous]);
		const refused = await w.call(["config", ambiguous]);
		expect(ls.code).toBe(2);
		expect(refused.code).toBe(2);
		expect(refused.out).toBe("");
		expect(refused.err).not.toBe("");
	});

	test("config refuses presets and overrides for a concert", async () => {
		const w = await world();
		const id = idOf(await w.call(["perform", ...GREET], { hosts: [hostOf()] }));
		for (const flags of [
			["--preset", "fast"],
			["-c", "concurrency=2"],
			["--config", "concurrency=2"],
		]) {
			for (const args of [
				["config", id, ...flags],
				[...flags, "config", id],
			]) {
				const refused = await w.call(args);
				expect(refused.code).toBe(2);
				expect(refused.out).toBe("");
			}
		}
	});

	test("config shows no presets, flags or limits for a concert performed without them", async () => {
		const w = await world();
		const id = idOf(await w.call(["perform", ...GREET], { hosts: [hostOf()] }));
		const document = json(await w.call(["config", id, "--json"]));
		expect(document.presets).toEqual([]);
		expect(document.flags).toEqual([]);
		expect(document).not.toHaveProperty("limits");
	});

	test("config shows the workspace value of a concert performed from a bare file named workspace", async () => {
		const w = await world();
		const file = join(FIXTURES, "workspace.ts");
		const performed = await w.call(["perform", file, "--name", "x"], {
			hosts: [hostOf()],
		});
		expect(performed.code).toBe(0);
		const rows = json(
			await w.call(["config", idOf(performed), "--json"]),
		).values;
		expect(
			rows.find((r: { key: string }) => r.key === "workspace"),
		).toBeDefined();
		expect(rows).not.toContainEqual(
			expect.objectContaining({ key: "workspace.named.name" }),
		);
	});

	test("config keeps the layer of a param that config gave and adds no row for a param no flag gave", async () => {
		const w = await world();
		const config = join(w.cwd, ".maestro/config.yaml");
		await Bun.write(
			config,
			`packs: [${w.pack}]\ndemo:\n  greet:\n    name: fromfile\n`,
		);
		const performed = await w.call(["perform", "demo.greet"], {
			hosts: [hostOf()],
		});
		expect(performed.code).toBe(0);
		const rows = json(
			await w.call(["config", idOf(performed), "--json"]),
		).values;
		const named = rows.filter(
			(r: { key: string }) => r.key === "demo.greet.name",
		);
		expect(named).toHaveLength(1);
		expect(named[0]).toMatchObject({
			value: "fromfile",
			layer: "workspace",
			file: config,
			line: 4,
		});
	});

	test("config refuses a second argument after a concert", async () => {
		const w = await world();
		const id = idOf(await w.call(["perform", ...GREET], { hosts: [hostOf()] }));
		const refused = await w.call(["config", id, "extra"]);
		expect(refused.code).toBe(2);
		expect(refused.out).toBe("");
		expect(refused.err).toContain("extra");
	});

	test("config --help for a concert lists no --preset or -c, and for a composition lists them", async () => {
		const w = await world();
		const id = idOf(await w.call(["perform", ...GREET], { hosts: [hostOf()] }));
		const concert = await w.call(["config", id, "--help"]);
		const composition = await w.call(["config", "demo.greet", "--help"]);
		const common = (text: string) => text.split("Common flags:")[1] ?? "";
		expect(common(concert.out)).not.toContain("--preset");
		expect(common(concert.out)).not.toContain("-c/--config");
		expect(common(composition.out)).toContain("--preset");
		expect(common(composition.out)).toContain("-c/--config");
	});

	test("a snapshot that no longer composes blocks config but not prune", async () => {
		const w = await world();
		const former: Host = {
			...hostOf(),
			config: { retired: { type: "object" } },
			deferred: [["retired"]],
		};
		await Bun.write(
			join(w.cwd, ".maestro/config.yaml"),
			`packs: [${w.pack}]\nretired:\n  missing: !delete\n`,
		);
		const performed = await w.call(["perform", ...GREET], { hosts: [former] });
		expect(performed.code).toBe(0);
		const id = idOf(performed);
		await Bun.write(
			join(w.cwd, ".maestro/config.yaml"),
			`packs: [${w.pack}]\n`,
		);
		const broken = await w.call(["config", id], { hosts: [hostOf()] });
		expect(broken.code).toBe(1);
		expect(broken.out).toBe("");
		expect(broken.err.split(/[\s'"`,:;()]+/)).toContain("retired.missing");
		expect(
			await w.call(["prune", id, "--yes"], { hosts: [hostOf()] }),
		).toMatchObject({ code: 0 });
		expect(json(await w.call(["ls", "--json"]))).toEqual([]);
	});

	test.each(["params", "config", "presets", "limits"])(
		"config --json refuses damaged stored %s and names the concert and prune command",
		async (value) => {
			const w = await world();
			const deps = { hosts: [hostOf()] };
			const id = idOf(await w.call(["perform", ...GREET], deps));
			using db = new Database(join(w.env.XDG_DATA_HOME, "maestro/record.db"));
			db.run(`UPDATE concerts SET ${value} = ? WHERE id = ?`, ["{", id]);

			const refused = await w.call(["config", id, "--json"], deps);
			expect(refused.code).toBe(1);
			const { error } = json(refused);
			expect(error.split(/[^\w-]+/)).toContain(value);
			const target = /\bmaestro prune ([\w-]+)/.exec(error)?.[1] ?? "";
			expect(target).not.toBe("");
			expect([id, shortId(id)].some((name) => name.startsWith(target))).toBe(
				true,
			);
		},
	);

	test("config refuses a concert with a missing or unreadable snapshot", async () => {
		const w = await world();
		const id = idOf(await w.call(["perform", ...GREET], { hosts: [hostOf()] }));
		const db = new Database(join(w.env.XDG_DATA_HOME, "maestro/record.db"));
		for (const [snapshot, why] of [
			[null, /predates config snapshots/] as const,
			["[", /not one this maestro reads/] as const,
		]) {
			db.run("UPDATE concerts SET snapshot = ? WHERE id = ?", [snapshot, id]);
			const refused = await w.call(["config", id]);
			expect(refused.code).toBe(1);
			expect(refused.out).toBe("");
			expect(refused.err).toMatch(why);
		}
		db.close();
	});

	test("config lists every value with the layer and the file and line, or the -c, it came from", async () => {
		const w = await world();
		const SET = ["-c", "concurrency=3"];
		const rows = json(await w.call(["cfg", ...GREET, ...SET, "--json"])).values;
		expect(rows).toContainEqual(
			expect.objectContaining({
				key: "demo.greet.name",
				value: "x",
				layer: "flag",
			}),
		);
		expect(rows).toContainEqual(
			expect.objectContaining({ key: "packs", layer: "workspace", line: 1 }),
		);
		expect(rows).toContainEqual(
			expect.objectContaining({
				key: "concurrency",
				layer: "flag",
				flag: "-c concurrency=3",
			}),
		);
		const text = (await w.call(["config", ...GREET, ...SET])).out;
		expect(text).toMatch(/^packs +workspace +.*config\.yaml:1$/m);
		expect(text).toMatch(/^concurrency +flag +3 +-c concurrency=3$/m);
	});

	test("config lists a composition whose required param nothing gives, that param unset", async () => {
		const w = await world();
		const listed = await w.call(["config", "demo.greet"]);
		expect(listed.code).toBe(0);
		expect(listed.out).toMatch(/^demo\.greet\.name +unset +unset$/m);
		expect(
			json(await w.call(["config", "demo.greet", "--json"])).values,
		).toContainEqual({
			key: "demo.greet.name",
			value: null,
			layer: "unset",
		});
	});

	test("config on a bare file lists the session's values and its required param unset", async () => {
		const w = await world();
		const file = join(FIXTURES, "named.ts");
		const text = (await w.call(["config", file, "-c", "concurrency=3"])).out;
		expect(text).toMatch(/^concurrency +flag +3 +-c concurrency=3$/m);
		expect(text).toMatch(/^named\.named\.name +unset +unset$/m);
	});

	test("config leaves a required param that is given off the unset rows", async () => {
		const w = await world();
		const rows = json(await w.call(["config", ...GREET, "--json"])).values;
		expect(rows).not.toContainEqual(
			expect.objectContaining({ key: "demo.greet.name", layer: "unset" }),
		);
		expect(rows).toContainEqual(
			expect.objectContaining({ key: "demo.greet.name", value: "x" }),
		);
	});

	test("config names each preset layer by its own name", async () => {
		const w = await world();
		const presets = join(w.cwd, ".maestro/presets");
		await Bun.write(join(presets, "risky.yaml"), "concurrency: 4\n");
		await Bun.write(join(presets, "stub.yaml"), "workspace: rehearsal\n");
		const text = (
			await w.call([
				"config",
				...GREET,
				"--preset",
				"risky",
				"--preset",
				"stub",
			])
		).out;
		expect(text).toMatch(/^concurrency +preset risky +4 +.*risky\.yaml:1$/m);
		expect(text).toMatch(/^workspace +preset stub +.*stub\.yaml:1$/m);
	});

	test("compose refuses a plain font import and writes no files with --out", async () => {
		const w = await world();
		const { file } = await compositionWithFont(w.root);
		const dir = join(w.root, "out");
		await mkdir(dir);
		const plain = await w.call(["compose", file]);
		const saved = await w.call([
			"compose",
			file,
			"--out",
			join(dir, "print.json"),
		]);

		expect([plain.code, saved.code]).toEqual([1, 1]);
		expect(await readdir(dir)).toEqual([]);
	});

	test("compose and perform refuse a font outside the bundle as transcripts/outside-bundle.txt shows", async () => {
		const w = await world();
		// The output names the file, so the directory is fixed.
		const dir = "/tmp/maestro-outside-bundle";
		const { file } = await compositionWithFont(dir);
		const refused = (command: string) =>
			w.section(
				`maestro ${command} print.ts, which imports a font by path`,
				100,
				[command, file],
			);
		// Bun names an import relative to the process's directory, which would follow the checkout.
		const original = process.cwd();
		process.chdir(dir);
		try {
			await transcript(
				new URL("./transcripts/outside-bundle.txt", import.meta.url),
				[await refused("compose"), await refused("perform")],
			);
		} finally {
			process.chdir(original);
		}
	});

	test("perform refuses a font outside the bundle before running any node", async () => {
		const w = await world();
		const { file, marker } = await compositionWithFont(w.root);
		const performed = await w.call(["perform", file], { hosts: [] });

		expect(performed.code).not.toBe(0);
		expect(existsSync(marker)).toBe(false);
	});

	test("--out of a pack writes an IR that performs, and of a bare file or a concert of one writes its bundle beside it", async () => {
		const w = await world();
		const dir = join(w.root, "out");
		const concert = idOf(await w.call(["p", HELLO], { hosts: [] }));
		for (const [name, target] of [
			["greet", GREET] as const,
			["hello", [HELLO]] as const,
			["again", ["--concert", concert]] as const,
		])
			expect(
				await w.call([
					"compose",
					...target,
					"--out",
					join(dir, `${name}.json`),
				]),
			).toMatchObject({
				code: 0,
				err: expect.stringContaining("wrote"),
			});
		expect((await readdir(dir)).sort()).toEqual([
			"again.bundle.js",
			"again.json",
			"greet.json",
			"hello.bundle.js",
			"hello.json",
		]);
		for (const [name, hosts] of [
			["greet", [hostOf()]] as const,
			["hello", []] as const,
			["again", []] as const,
		])
			expect(
				await w.call(["perform", join(dir, `${name}.json`)], { hosts }),
			).toMatchObject({
				code: 0,
				err: expect.stringMatching(/ {2}ok {2}\S+$/),
			});
	});

	test("runs a relative module's function from a saved IR without an entry re-export", async () => {
		const w = await world();
		const source = join(FIXTURES, "imported.ts");
		const out = join(w.root, "out", "imported.json");
		const saved = await w.call(["compose", source, "--out", out], {
			hosts: [],
		});
		expect(saved.code).toBe(0);
		const run = await w.call(["perform", out, "--json"], { hosts: [] });
		expect(run.code).toBe(0);
		expect(json(run)).toMatchObject({ outputs: { text: "hello!" } });
	});
});

const CURSOR_CODE = new RegExp(`(${ESC}\\[\\d*[FJ])`);
const CURSOR_UP = new RegExp(`^${ESC}\\[(\\d*)F$`);

// `ESC[nF` moves up n lines, `ESC[J` clears below.
function screenOf(writes: readonly string[]): string {
	const screen: string[] = [""];
	let row = 0;
	const put = (text: string) => {
		for (const [i, line] of text.split("\n").entries()) {
			if (i > 0) row += 1;
			screen[row] = line;
		}
	};
	const apply = (part: string) => {
		const up = CURSOR_UP.exec(part);
		if (up) row = Math.max(0, row - Number(up[1] || 1));
		else if (part === `${ESC}[J`) {
			screen.length = row;
			screen[row] = "";
		} else put(part);
	};
	for (const write of writes) {
		for (const part of write.split(CURSOR_CODE).filter(Boolean)) apply(part);
		row += 1;
		screen[row] ??= "";
	}
	return screen.join("\n");
}

type Held = {
	host: ReturnType<typeof hostOf>;
	writes: string[];
	running: Promise<{ code: number; out: string; err: string }>;
	finish(): void;
};

const wrote = (writes: readonly string[], text: string) =>
	stripVTControlCharacters(writes.join("\n")).includes(text);

// Matched by its start, not a time, since the clock differs per run.
function nowShowsFirstAlone(writes: readonly string[]): boolean {
	const lines = [
		...stripVTControlCharacters(writes.join("\n")).matchAll(
			/now {3}● first[^\n]*/g,
		),
	];
	const line = lines.at(-1)?.[0];
	if (line === undefined) return false;
	return !/\+\d+ running/.test(line) || line.trimEnd().endsWith("…");
}

async function held(
	w: Awaited<ReturnType<typeof world>>,
	args: readonly string[],
	{
		columns = 120,
		env = { TERM: "xterm", NO_COLOR: "1" },
		beforeHold,
		writes = [],
		text,
		sharedTerminal = false,
		block = true,
	}: {
		block?: boolean;
		sharedTerminal?: boolean;
		writes?: string[];
		text?: object;
		columns?: number | (() => number);
		env?: Record<string, string>;
		beforeHold?: (ctx: {
			emit: (event: object) => void;
		}) => void | Promise<void>;
	} = {},
): Promise<Held> {
	const step = Promise.withResolvers<typeof ECHO>();
	const started = Promise.withResolvers<void>();
	const base = hostOf(ECHO, {
		steps: {
			first: async (_instance: unknown, _inputs: unknown, ctx: never) => {
				await beforeHold?.(ctx);
				started.resolve();
				return step.promise;
			},
			"echo/echo": [ECHO],
		},
	});
	const host = text ? Object.create(base, { text: { value: text } }) : base;
	const running = w.call([...args], {
		hosts: [host],
		...(sharedTerminal && { terminal: () => ({ columns: 120, rows: 40 }) }),
		stderrTerminal: () => ({
			columns: typeof columns === "number" ? columns : columns(),
		}),
		env,
		stderr: (text) => writes.push(text),
	});
	await Promise.race([started.promise, running]);
	if (block) await until(() => nowShowsFirstAlone(writes));
	return { host, writes, running, finish: () => step.resolve(ECHO) };
}

// Leaves each failed concert running under process `pid`, as one performed in a container on this machine reads.
function moveToOtherPidNamespace(
	w: Awaited<ReturnType<typeof world>>,
	pid: number,
) {
	using db = new Database(join(w.root, "data/maestro/record.db"));
	db.run(
		`UPDATE concerts SET status = 'running', settled_at = NULL, pid = ?1,
		process = replace(replace(process, ' pid=' || pid, ' pid=' || ?1), 'pidns=', 'pidns=9')
		WHERE status = 'failed'`,
		[pid],
	);
}

const APPROVE = join(FIXTURES, "approve.ts");
const GO = "Apply the migration\u001b[31m to staging?\r";

async function holding(
	w: Awaited<ReturnType<typeof world>>,
	flags: string[] = [],
	over: Parameters<typeof w.call>[1] = {},
) {
	const performing = w.call(["perform", APPROVE, ...flags], {
		hosts: [],
		...over,
	});
	let open: { concert: string }[] = [];
	await until(async () => {
		open = json(await w.call(["approval", "--json"]));
		return open.length >= 2;
	}, 5000);
	expect(open).toHaveLength(2);
	return { id: open[0]?.concert ?? "", performing };
}

const REVIEWED = ["appendix.txt", "draft.md", "first.txt", "second.txt"];

async function holdingWithFileParams(w: Awaited<ReturnType<typeof world>>) {
	const file = join(w.cwd, "review.ts");
	for (const name of REVIEWED) await Bun.write(join(w.cwd, name), name);
	await Bun.write(
		file,
		`import { approval, composition, File, List, Markdown, Struct } from "@maestro/sdk";
		export const review = composition("review", {
			params: { draft: Markdown(), pages: List(File()), bundle: Struct({ appendix: File() }) },
			examples: [{}],
		}, (inputs) => approval("Publish?", { in: inputs }));`,
	);
	const performing = w.call(
		[
			...["perform", file, "--draft", "draft.md"],
			...["--pages", "first.txt", "--pages", "second.txt"],
			...["--bundle", '{"appendix":"appendix.txt"}'],
		],
		{ hosts: [] },
	);
	const listed = async () => json(await w.call(["approval", "--json"]));
	await until(async () => (await listed()).length === 1, 5000);
	const [request] = await listed();
	return { request, performing };
}

async function fileInputsSection(): Promise<Section> {
	const w = await world();
	const { request, performing } = await holdingWithFileParams(w);
	await w.call(["approval", request.concert, "ok"]);
	await performing;
	return {
		name: "the shape of maestro approval --json, a file param fed directly, in a list and in an object",
		columns: 100,
		shown: shapeOf([request]).join("\n"),
	};
}

async function release(w: Awaited<ReturnType<typeof world>>, id: string) {
	await w.call(["approval", id, "ok", "--instance", "go"]);
	await w.call(["approval", id, "ok"]);
}

const RUNNING_READ = {
	usage: { tokens_in: 8_100, tokens_out: 2_000 },
	limits: { timeoutMs: 45 * 60_000, tokens: 150_000 },
	repeats: { count: 3, text: 'bash {"command":"just test"}' },
	fields: { files: 12 },
	text: "files  12 changed",
};

async function judgedSections(): Promise<Section[]> {
	const w = await world();
	const env = { HOME: w.root, PAGER: "" };
	return fixed(async (run) => {
		const live = await held(w, ["perform", ...GREET], {
			block: false,
			beforeHold: (ctx) => {
				run.at(60_000);
				ctx.emit({ kind: "text", text: "Reading the failing test" });
				run.at(90_000);
				ctx.emit({
					kind: "tool",
					text: `bash ${JSON.stringify({ command: "just test packages/cli/src/cli.test.ts" })}`,
				});
			},
		});
		let read: object = RUNNING_READ;
		const hosts = [{ ...live.host, running: () => read }];
		run.at(94_000);
		const shown = async (name: string, columns: number, ...args: string[]) => {
			const drawn = await w.section(name, columns, args, { hosts, env });
			expect(drawn.code).toBe(0);
			return drawn;
		};
		const [{ id }] = json(await w.call(["ls", "--json"], { hosts }));
		const running = json(await w.call(["ls", id, "--json"], { hosts }));
		const runningShape = shapeOf(running).join("\n");
		const sections = [
			{
				name: "the shape of maestro ls <concert> --json of a running concert",
				columns: 100,
				shown: runningShape,
			},
			await shown("maestro ls <concert> of a running concert", 100, "ls", id),
		];
		read = { ...RUNNING_READ, limits: {} };
		sections.push(
			await shown(
				"maestro ls <concert> of a running concert with no limits, 50 columns",
				50,
				"ls",
				id,
			),
		);
		live.finish();
		await live.running;
		const failing = [hostOf({ outcome: "failed", reason: "flaky" })];
		const failed = idOf(
			await w.call(["perform", ...GREET], { hosts: failing }),
		);
		sections.push(
			await shown(
				"maestro kill <concert> of a failed concert that kept no work",
				100,
				"kill",
				failed,
			),
		);
		const approving = await holding(w);
		run.at(12 * 60_000 + 94_000);
		sections.push(
			await shown("maestro ls, one concert held at an approval", 100, "ls"),
		);
		process.emit("SIGTERM");
		await approving.performing;
		const shape = async (command: string, ...args: string[]) => ({
			name: `the shape of maestro ${command}`,
			columns: 100,
			shown: shapeOf(json(await w.call([...args, "--json"]))).join("\n"),
		});
		sections.push(
			await shown(
				"maestro ls, one concert held with no process",
				100,
				"ls",
				"--limit",
				"1",
			),
			await shape("ls --json of a held concert", "ls", "--limit", "1"),
			await shape("approval --json", "approval"),
			await shape(
				"approval <concert> ok --json",
				...["approval", approving.id, "ok", "--instance", "go"],
			),
		);
		return sections;
	});
}

async function loopSection(): Promise<Section> {
	const w = await world();
	const started = Promise.withResolvers<void>();
	const step = Promise.withResolvers<typeof ECHO>();
	const worker = () => {
		started.resolve();
		return step.promise;
	};
	const hosts = [
		fakeHost({ steps: { init: [ECHO], "rounds/fan/worker": worker } }),
	];
	return fixed(async (run) => {
		const args = ["perform", join(FIXTURES, "loop-fan.ts")];
		const performing = w.call(args, { hosts });
		await Promise.race([started.promise, performing]);
		run.at(5_000);
		const [{ id }] = json(await w.call(["ls", "--json"], { hosts }));
		const drawn = await w.section(
			"maestro ls <concert> of a running loop, whose groups have no block of their own",
			80,
			["ls", id],
			{ hosts, env: { PAGER: "" } },
		);
		step.resolve(ECHO);
		await performing;
		return drawn;
	});
}

// The repo host's own text over a fixed enrichment, since a real run records maestro's version, which each release changes.
async function ranOnSections(): Promise<Section[]> {
	const w = await world();
	const host: Host = {
		...hostOf({
			...ECHO,
			enrichment: {
				harness: "claude",
				model: "haiku",
				ranOn: {
					model: "anthropic.claude-haiku-4-5-20251001-v1:0",
					harnessVersion: "2.1.357",
					maestroVersion: "0.1.0",
				},
			},
		}),
		text: repoHost({ harnesses: [] }).text,
	};
	const hosts = [host];
	return fixed(async () => {
		const id = idOf(await w.call(["perform", ...GREET], { hosts }));
		const args = ["ls", id, "echo/echo"];
		const shown = (columns: number) =>
			w.section(
				`maestro ls <concert> <instance> of a settled agent, ${columns} columns`,
				columns,
				args,
				{ hosts, env: { PAGER: "" } },
			);
		return [
			await shown(100),
			await shown(50),
			{
				name: "the shape of maestro ls <concert> <instance> --json of a settled agent",
				columns: 100,
				shown: shapeOf(json(await w.call([...args, "--json"], { hosts }))).join(
					"\n",
				),
			},
		];
	});
}

async function unreadable<T>(
	w: Awaited<ReturnType<typeof repoWorld>>,
	id: string,
	body: () => Promise<T>,
): Promise<T> {
	const lanes = new Bun.Glob(`maestro/hosts/**/lanes/${id}/build/work`);
	const [lane = ""] = lanes.scanSync({
		cwd: w.env.XDG_DATA_HOME,
		absolute: true,
		onlyFiles: false,
	});
	const file = join(lane, "locked.txt");
	writeFileSync(file, "x\n", { mode: 0 });
	try {
		return await body();
	} finally {
		rmSync(file);
	}
}

async function keptSections(): Promise<Section[]> {
	const w = await repoWorld(
		`${SMOKE_RUNTIME("stub")}    limits: { timeout: 45m, tokens: 20000 }\n`,
	);
	return fixed(async (run) => {
		run.at(94_000);
		const { id, stop } = await performKept(w, START);
		const env = { HOME: w.root, PAGER: "" };
		const shown = async (name: string, ...args: string[]) => {
			const drawn = await w.section(name, 100, args, { env });
			expect(drawn.code).toBe(0);
			return drawn;
		};
		try {
			const sections: Section[] = [
				await shown("maestro ls <concert> of a running agent", "ls", id),
				await unreadable(w, id, () =>
					shown(
						"maestro ls <concert> of a running agent whose lane cannot be read",
						"ls",
						id,
					),
				),
				await shown(
					"maestro kill <concert> of a running concert that kept work",
					"kill",
					id,
				),
			];
			const killed = json(await w.call(["kill", id, "--json"]));
			const killedShape = shapeOf(killed).join("\n");
			sections.push({
				name: "the shape of maestro kill <concert> --json of a concert that kept work",
				columns: 100,
				shown: killedShape,
			});
			return sections;
		} finally {
			await stop();
		}
	});
}

async function encoreSection(): Promise<Section> {
	const w = await world();
	const no = { hosts: [hostOf({ outcome: "rejected", reason: "too long" })] };
	const id = idOf(await w.call(["perform", ...GREET], no));
	const again = idOf(await w.call(["encore", id, "Shorter"], no));
	const { encore } = json(await w.call(["config", again, "--json"], no));
	return {
		name: "the shape of maestro config <concert> --json of an encore: its request",
		columns: 100,
		shown: shapeOf({ encore }).join("\n"),
	};
}

// Values, not only a shape: a later `-c` moves the param out of `params` and becomes its value's source.
async function movedParamSection(): Promise<Section> {
	const w = await world();
	const hosts = [hostOf({ outcome: "failed", reason: "flaky" })];
	const id = idOf(await w.call(["perform", ...GREET], { hosts }));
	await w.call(["resume", id, "-c", "demo.greet.name=y"], { hosts });
	const document = json(await w.call(["config", id, "--json"]));
	const { params, flags } = document;
	const values = document.values.filter(
		(row: { key: string }) => row.key === "demo.greet.name",
	);
	return {
		name: "maestro config <concert> --json, after a resume's -c set --name: the fields that tell of it",
		columns: 100,
		shown: JSON.stringify({ values, flags, params }, null, 2),
	};
}

async function reportsOf(w: Awaited<ReturnType<typeof world>>) {
	const host: Host = {
		...hostOf({
			...ECHO,
			enrichment: { findings: ["A gap", { text: "A sighting", path: "p" }] },
		}),
		text: {
			report: (e) => ({ findings: e.findings }),
			reportFields: { findings: "What the step found" },
		},
	};
	await w.call(["perform", ...GREET], { hosts: [host] });
	return w.call(["ls", "--report", "findings", "--json"], { hosts: [host] });
}

const START = Date.UTC(2026, 0, 5, 9);

const verbsOf = (rootHelp: string) =>
	[...rootHelp.matchAll(/^ {2}([a-z]+) /gm)].map(([, verb = ""]) => verb);

async function fixed<T>(
	body: (run: ReturnType<typeof fixedRun>) => Promise<T>,
): Promise<T> {
	const run = fixedRun(START);
	try {
		return await body(run);
	} finally {
		run.restore();
	}
}

async function printed(via: "console" | "stdout") {
	const w = await world();
	const writes: string[] = [];
	const log = spyOn(console, "log").mockImplementation((text) => {
		writes.push(String(text));
	});
	const out = spyOn(process.stdout, "write").mockImplementation(((
		text: string,
	) => {
		writes.push(text.trimEnd());
		return true;
	}) as never);
	try {
		let during = "";
		const live = await held(w, ["perform", ...GREET], {
			writes,
			sharedTerminal: via === "stdout",
			env: { TERM: "xterm" },
			beforeHold: async () => {
				await until(() => wrote(writes, "● demo.greet"));
				if (via === "console") console.log("shout hey");
				else process.stdout.write("shout hey\n");
			},
		});
		during = screenOf(writes);
		live.finish();
		await live.running;
		return { during, settled: screenOf(writes) };
	} finally {
		log.mockRestore();
		out.mockRestore();
	}
}

async function shrunk(run: ReturnType<typeof fixedRun>) {
	const w = await world();
	const writes: string[] = [];
	const log = spyOn(console, "log").mockImplementation((text) => {
		writes.push(String(text));
	});
	let columns = 100;
	try {
		const live = await held(
			w,
			["perform", ...GREET, "--title", "a very long title"],
			{
				writes,
				columns: () => columns,
				env: { TERM: "xterm" },
			},
		);
		const drawn = writes.length;
		columns = 20;
		const before = writes.length;
		console.log("MARK");
		const mark = writes.length;
		// The redraw the print itself makes, before any poll tick.
		const screen = screenOf(writes.slice(before + 1, mark));
		run.at(1000);
		await until(() => wrote(writes.slice(mark), "now   "));
		const end = writes.length;
		live.finish();
		await live.running;
		return { writes, drawn, mark, end, screen };
	} finally {
		log.mockRestore();
	}
}

async function interrupted() {
	const w = await world();
	const before = process.listenerCount("SIGINT");
	const terms = process.listenerCount("SIGTERM");
	const live = await held(w, ["perform", ...GREET], {
		env: { TERM: "xterm" },
	});
	const during = process.listenerCount("SIGINT") - before;
	process.emit("SIGINT");
	const left = process.listenerCount("SIGINT") - before;
	live.finish();
	const result = await live.running;
	const kept = process.listenerCount("SIGTERM") - terms;
	return {
		code: result.code,
		during,
		left,
		kept,
		screen: screenOf(live.writes),
	};
}

// Stops before the `concert <id>` line, whose id differs between runs.
const beforeAnnouncement = (err: string) =>
	err.split(/^concert /m)[0]?.trimEnd() ?? "";

describe("perform", () => {
	test("a resume preserves the concert's mark and an encore starts unmarked", async () => {
		const w = await world();
		const id = idOf(
			await w.call(["perform", ...GREET], {
				hosts: [hostOf({ outcome: "failed", reason: "flaky" })],
			}),
		);
		expect((await w.call(["keep", id])).code).toBe(0);
		const deps = { hosts: [hostOf()] };
		expect((await w.call(["resume", id], deps)).code).toBe(0);
		expect(json(await w.call(["ls", "--json"]))).toMatchObject([
			{ id, keep: true },
		]);
		const encore = await w.call(
			["encore", id, "Improve it", "--name", "y"],
			deps,
		);
		expect(encore.code).toBe(0);
		expect(json(await w.call(["ls", "--json"]))).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ id, keep: true }),
				expect.objectContaining({ id: idOf(encore), keep: false }),
			]),
		);
	});

	test("perform resume and encore suppress pre-flight warnings under --json", async () => {
		const w = await world();
		const host = fakeHost({
			validate: () => [
				{
					code: "fake",
					severity: "warning",
					message: "pre-flight notice",
					hint: "Check it",
				},
			],
			steps: { first: [{ outcome: "failed", reason: "flaky" }] },
		});
		const options = { hosts: [host] };
		const first = await w.call(["perform", ...GREET], options);
		expect(first.code).toBe(1);
		const id = idOf(first);
		expect(id).not.toBe("");
		const commands = [
			["perform", ...GREET],
			["resume", id],
			["encore", id, "Improve it", "--name", "y"],
		];
		const plain = [];
		const documents = [];
		for (const args of commands) {
			plain.push(await w.call(args, options));
			documents.push(await w.call([...args, "--json"], options));
		}
		expect(plain.map((result) => result.err.includes("warning:"))).toEqual([
			true,
			true,
			true,
		]);
		await transcript(
			new URL("./transcripts/preflight-warning.txt", import.meta.url),
			[
				{
					name: "maestro perform, a pre-flight warning on stderr",
					columns: 80,
					shown: beforeAnnouncement(plain[0]?.err ?? ""),
				},
				{
					name: "maestro perform --json, the same warning left out",
					columns: 80,
					shown: beforeAnnouncement(documents[0]?.err ?? "") || "(nothing)",
				},
			],
		);
		expect(documents.map((result) => result.code)).toEqual([1, 1, 1]);
		expect(
			documents.map((result) =>
				result.err.split("\n").filter((line) => line.startsWith("warning:")),
			),
		).toEqual([[], [], []]);
	});

	test("draws the live block over itself as time passes, and the closing block in its place", async () => {
		const sections = [];
		for (const columns of [100, 40, 20]) {
			await fixed(async (run) => {
				const w = await world();
				let progress = () => {};
				const live = await held(
					w,
					["perform", ...GREET, "--title", "Live test"],
					{
						columns,
						env: { TERM: "xterm" },
						beforeHold: ({ emit }) => {
							progress = () =>
								emit({ kind: "tool", name: "bash", input: { command: "ls" } });
						},
					},
				);
				run.at(64_000);
				progress();
				// The live block cuts a narrow line, so the record's wide frame says when only the bash step runs.
				await until(async () =>
					/tool bash[\s\S]*── 1 running ·/.test(
						(await w.call(["watch", "rrsrssxk", "--frames", "", "--events"]))
							.out,
					),
				);
				await until(() => wrote(live.writes, "now   ● first   1m0"));
				const during = screenOf(live.writes);
				run.at(95_000);
				live.finish();
				await live.running;
				sections.push(
					{
						name: `perform on a ${columns}-column terminal, 1m04s in, while the first step runs`,
						columns,
						shown: during,
					},
					{
						name: `the same ${columns}-column terminal, after the concert settles at 1m35s`,
						columns,
						shown: screenOf(live.writes),
					},
				);
			});
		}
		const console_ = await fixed(() => printed("console"));
		const stdout = await fixed(() => printed("stdout"));
		const shrink = await fixed(shrunk);
		const ctrlC = await fixed(interrupted);
		sections.push(
			{
				name: "perform on a 100-column terminal while a code node prints: the block moves below it",
				columns: 100,
				shown: console_.during,
			},
			{
				name: "the same terminal after the concert settles: the printed line stays, the block is gone",
				columns: 100,
				shown: console_.settled,
			},
			{
				name: "a code node writing to process.stdout, after the concert settles",
				columns: 100,
				shown: stdout.settled,
			},
			{
				name: "the block redrawn at 20 columns by other output printing, after the terminal shrinks from 100",
				columns: 20,
				shown: shrink.screen,
			},
			{
				name: "perform on a 100-column terminal after a Ctrl-C",
				columns: 100,
				shown: ctrlC.screen,
			},
		);
		await transcript(
			new URL("./transcripts/perform-live.txt", import.meta.url),
			sections,
		);
	});

	test("redraws at the narrower width after the terminal shrinks, also after other output", async () => {
		const { writes, drawn, mark, end } = await fixed(shrunk);
		// The block drawn at 100 columns wraps at 20, so erasing it moves up past its own lines.
		const wide = stripVTControlCharacters(writes[drawn - 1] ?? "").split(
			"\n",
		).length;
		const up = new RegExp(`${ESC}\\[(\\d+)F`).exec(writes[drawn] ?? "");
		expect(Number(up?.[1])).toBeGreaterThan(wide);
		const after = stripVTControlCharacters(writes.slice(mark, end).join("\n"));
		const afterLines = after.split("\n");
		expect(afterLines.some((l) => l.trim() !== "")).toBe(true);
		expect(afterLines.filter((l) => Bun.stringWidth(l) > 20)).toEqual([]);
	});

	test("keeps redrawing the elapsed time after a host's progress text throws", async () => {
		await fixed(async (run) => {
			const w = await world();
			let progress = () => {};
			let threw = false;
			const live = await held(w, ["perform", ...GREET], {
				text: {
					progress: () => {
						threw = true;
						throw new Error("bad text");
					},
				},
				beforeHold: ({ emit }) => {
					progress = () => emit({ kind: "tool", name: "bash", input: {} });
				},
			});
			progress();
			await until(() => threw);
			const mark = live.writes.length;
			run.at(5000);
			await until(() => wrote(live.writes.slice(mark), "● demo.greet"));
			live.finish();
			await live.running;
		});
	});

	test("a Ctrl-C ends the foreground perform with exit 130 and leaves a second one to kill", async () => {
		const { code, during, left, kept } = await interrupted();
		expect(during).toBe(1);
		expect(left).toBe(0);
		expect(kept).toBe(0);
		expect(code).toBe(130);
	});

	test("a first Ctrl-C while the settled concert's live block closes exits 130", async () => {
		const w = await world();
		const erased = `${ESC}[J${ESC}[1F`;
		const closing = await w.call(["perform", ...GREET], {
			hosts: [hostOf()],
			env: { TERM: "xterm" },
			stderrTerminal: () => ({ columns: 120 }),
			stderr: (text) => {
				if (text.endsWith(erased)) process.emit("SIGINT");
			},
		});
		expect(closing.code).toBe(130);
	});

	test("ends the live block's poll wait at once when the concert settles", async () => {
		const sleep = Bun.sleep;
		let hung = false;
		let waiting = false;
		// Once `hung`, a poll's wait never ends by itself, so only a quit can end it; other sleeps run as they are.
		const wait = spyOn(Bun, "sleep").mockImplementation(((ms: number) => {
			if (!hung || ms !== 100) return sleep(ms);
			waiting = true;
			return new Promise(() => {});
		}) as never);
		try {
			const w = await world();
			const live = await held(w, ["perform", ...GREET]);
			hung = true;
			await until(() => waiting);
			live.finish();
			expect((await live.running).code).toBe(0);
		} finally {
			wait.mockRestore();
		}
	});

	test("colors the live block on a color terminal", async () => {
		const w = await world();
		const live = await held(w, ["perform", ...GREET], {
			env: { TERM: "xterm" },
		});
		const during = live.writes.join("\n");
		live.finish();
		await live.running;
		expect(during).toMatch(SGR);
	});

	test("prints a code node's output while a host's text hook prints and throws on redraw", async () => {
		const w = await world();
		const step = Promise.withResolvers<typeof ECHO>();
		const started = Promise.withResolvers<void>();
		const writes: string[] = [];
		const log = spyOn(console, "log").mockImplementation((text) => {
			writes.push(String(text));
		});
		let armed = false;
		let threw = false;
		const base = hostOf(ECHO, {
			steps: {
				first: [{ ...FIRST, enrichment: { session: "s" } }],
				"echo/echo": () => {
					started.resolve();
					return step.promise;
				},
			},
		});
		const host = Object.create(base, {
			text: {
				value: {
					actor: () => {
						if (!armed) return undefined;
						threw = true;
						// A print made while the block redraws goes straight out; it does not move the block again.
						console.log("hook says hi");
						throw new Error("bad text");
					},
				},
			},
		});
		try {
			const running = w.call(["perform", ...GREET], {
				hosts: [host],
				stderrTerminal: () => ({ columns: 120 }),
				env: { TERM: "xterm", NO_COLOR: "1" },
				stderr: (text) => writes.push(text),
			});
			await Promise.race([started.promise, running]);
			await until(() => wrote(writes, "● demo.greet"));
			armed = true;
			await until(() => threw);
			console.log("shout hey");
			step.resolve(ECHO);
			expect((await running).code).toBe(0);
			expect(screenOf(writes)).toContain("shout hey");
			expect(screenOf(writes)).toContain("hook says hi");
		} finally {
			log.mockRestore();
		}
	});

	test("leaves a piped stdout unread while the live block shows on stderr", async () => {
		const w = await world();
		const reads: string[] = [];
		const own = Object.getOwnPropertyDescriptor(process, "stdout");
		const value = process.stdout;
		Object.defineProperty(process, "stdout", {
			configurable: true,
			get: () => {
				reads.push("read");
				return value;
			},
		});
		try {
			const live = await held(w, ["perform", ...GREET]);
			live.finish();
			await live.running;
		} finally {
			if (own) Object.defineProperty(process, "stdout", own);
		}
		expect(reads).toEqual([]);
	});

	test.each([
		["--json", ["--json"], { TERM: "xterm" }],
		["TERM=dumb", [], { TERM: "dumb" }],
	])(
		"%s leaves the live block out while the concert runs",
		async (_mode, flags, env) => {
			const w = await world();
			const { writes, running, finish } = await held(
				w,
				["perform", ...GREET, ...flags],
				{ env, block: false },
			);
			const during = writes.join("\n");
			const id = idOf({ code: 0, out: "", err: during });
			finish();
			const result = await running;
			expect(result.code).toBe(0);
			expect(id).not.toBe("");
			expect(during).toBe(
				flags.length
					? `concert ${id}`
					: `concert ${id}\nFollow it: maestro watch ${shortOf(id)}`,
			);
			expect(wrote(writes, "now   ")).toBe(false);
		},
	);

	test("--no-color leaves the live block uncolored", async () => {
		const w = await world();
		const { writes, running, finish } = await held(
			w,
			["perform", ...GREET, "--no-color"],
			{ env: { TERM: "xterm" } },
		);
		const during = writes.join("\n");
		finish();
		await running;
		expect(during).not.toMatch(SGR);
	});

	test.each(["resume", "encore"])(
		"%s draws the live block on stderr while it waits",
		async (verb) => {
			const w = await world();
			const failed = await w.call(["perform", ...GREET], {
				hosts: [
					hostOf(ECHO, {
						steps: { first: [{ outcome: "failed", reason: "flaky" }] },
					}),
				],
			});
			const id = idOf(failed);
			const args =
				verb === "encore"
					? [verb, id, "Improve it", "-c", "concurrency=2"]
					: [verb, id];
			const live = await held(w, args);
			live.finish();
			expect((await live.running).code).toBe(0);
		},
	);

	test("a code node that prints prints once when performed, and never when composed", async () => {
		const w = await world();
		const log = spyOn(console, "log").mockImplementation(() => {});
		try {
			expect((await w.call(["compose", LOUD])).code).toBe(0);
			expect(log.mock.calls).toEqual([]);
			expect((await w.call(["perform", LOUD])).code).toBe(0);
			expect(log.mock.calls).toEqual([["shout hey"]]);
		} finally {
			log.mockRestore();
		}
	});

	test("prints each output on a line, an artifact as its absolute path when piped or under --json's artifacts, and keys a stdlib node on this engine's stdlib", async () => {
		const w = await world();
		await Bun.write(join(w.root, "write.ts"), WRITE);
		const file = join(w.root, "write.json");
		await Bun.write(file, JSON.stringify(writeIr(codeHashOf(WRITE))));
		const performed = await w.call(["perform", file]);
		expect(performed.code).toBe(0);
		const id = idOf(performed);
		const { outputs, artifacts: area } = json(
			await w.call(["wait", id, "--json"]),
		);
		expect(area).toBe(join(w.root, "data/maestro/concerts", id, "artifacts"));
		const a = join(area, outputs.file.path);
		const b = join(area, outputs.nested.files[0].path);
		expect(await Bun.file(a).text()).toBe("a.txt");
		const lines = [
			`file       ${a}`,
			`nested     {"files":["${b}"]}`,
			"n          2",
			"s          a b",
			'multi      "a\\nb"',
			'tab        "a\\tb"',
			'cr         "a\\rb"',
			'sep        "a\\u2028b"',
			"none       null",
		];
		expect(performed.out.split("\n")).toEqual(lines);
		const waited = await w.call(["wait", id], { env: { HOME: w.root } });
		expect(waited.out.split("\n")).toEqual(lines);
		expect(waited.err).toMatch(closingOf(id, "ok"));
		const record = openRecord(join(w.root, "data/maestro/record.db"));
		const [get] = record.find(id)?.ir.nodes ?? [];
		record.close();
		expect(get?.kind === "code" && get.worker.codeHash).toBe(STDLIB_HASH);
	});

	test("each stream of the closing block is colored and wrapped only on a terminal with color on, and home is ~ on a terminal stdout", async () => {
		const w = await world();
		await Bun.write(join(w.root, "write.ts"), WRITE);
		const file = join(w.root, "write.json");
		await Bun.write(file, JSON.stringify(writeIr(codeHashOf(WRITE))));
		const terminal = () => ({ columns: 40, rows: 24 });
		const env = { HOME: w.root };
		const id = idOf(await w.call(["perform", file]));
		const area = `data/maestro/concerts/${id}/artifacts/`;
		const both = await w.call(["wait", id], {
			terminal,
			stderrTerminal: terminal,
			env,
		});
		const unique = shortIds([id]).unique(id);
		expect(both.err).toContain(
			`${ESC}[1m${shortId(id).slice(0, unique)}${ESC}[22m${ESC}[2m${shortId(id).slice(unique, 8)}`,
		);
		expect(both.out).toContain(ESC);
		expect(stripVTControlCharacters(both.out)).toStartWith(
			`file       ~/${area}`,
		);
		const teed = await w.call(["wait", id], { stderrTerminal: terminal, env });
		expect(teed.err).toContain(ESC);
		expect(teed.out).not.toContain(ESC);
		expect(teed.out).toStartWith(`file       ${w.root}/${area}`);
		const logged = await w.call(["wait", id], { terminal, env });
		expect(logged.err).not.toContain(ESC);
		expect(logged.out).toContain(ESC);
		const colorOff = (env: Record<string, string>, flags: string[]) => ({
			env,
			flags,
		});
		for (const off of [
			colorOff({ NO_COLOR: "1" }, []),
			colorOff({ TERM: "dumb" }, []),
			colorOff({}, ["--no-color"]),
		])
			for (const verb of [
				["wait", id],
				["perform", file],
			]) {
				const plain = await w.call([...verb, ...off.flags], {
					terminal,
					stderrTerminal: terminal,
					env: { ...env, ...off.env },
				});
				expectPlainClosing(plain.err + plain.out, verb[0], off.env.TERM);
				expect(plain.out).toStartWith("file       ~/");
			}

		const reason =
			"a reason long enough to wrap on a terminal forty cells wide, and longer than any default width a piped stream could take";
		const broke = idOf(
			await w.call(["p", ...GREET], {
				hosts: [hostOf({ outcome: "failed", reason })],
			}),
		);
		const wrapped = await w.call(["wait", broke], { stderrTerminal: terminal });
		const rows = stripVTControlCharacters(wrapped.err).split("\n").slice(2);
		expect(rows[0]).toStartWith("reason     a reason");
		expect(rows.length).toBeGreaterThan(1);
		expect(rows.slice(1).filter((r) => !/^ {11}\S/.test(r))).toEqual([]);
		expect(rows.map((row) => row.slice(11)).join(" ")).toBe(reason);
		for (const piped of [{}, { terminal }])
			expect((await w.call(["wait", broke], piped)).err).toEndWith(
				`\nreason     ${reason}`,
			);
	});

	test("wait and foreground perform end with a dim details hint only on a terminal", async () => {
		const w = await world();
		const hosts = [hostOf()];
		const terminal = () => ({ columns: 120, rows: 24 });
		const performed = await w.call(["perform", ...GREET], { hosts, terminal });
		const id = idOf(performed);
		expect(performed.code).toBe(0);
		const hint = `${ESC}[2mDetails: maestro ls ${shortOf(id)} --json${ESC}[22m`;
		const waited = await w.call(["wait", id], { terminal });
		expect(waited.code).toBe(0);
		expect([
			performed.out.split("\n").at(-1),
			waited.out.split("\n").at(-1),
		]).toEqual([hint, hint]);
		expect((await w.call(["wait", id])).out).toBe("text       done");
		const piped = await w.call(["perform", ...GREET], { hosts });
		expect(piped.out).toBe("text       done");
	});

	test("the closing hint of a concert that ended inside a group is a shell command that names the step", async () => {
		const w = await world();
		const done = { outcome: "ok", outputs: { text: "done" } } as const;
		const host = fakeHost({
			steps: {
				init: [done],
				"rounds/fan/worker": [done],
				"rounds/finish": [{ outcome: "failed", reason: "flaky" }],
			},
		});
		const performed = await w.call(["perform", join(FIXTURES, "loop-fan.ts")], {
			hosts: [host],
		});
		const id = idOf(performed);
		const closed = await w.call(["wait", id], {
			hosts: [host],
			terminal: () => ({ columns: 80, rows: 24 }),
			env: { NO_COLOR: "1" },
		});
		expect(closed.code).toBe(1);
		const hint = closed.out.trim().split("\n").at(-1) ?? "";
		expect(hint.startsWith("Details: ")).toBe(true);
		const shell = shellWords(hint.slice("Details: ".length));
		expect(shell.exitCode).toBe(0);
		expect(shell.words).toEqual([
			"maestro",
			"ls",
			shortOf(id),
			"rounds[0]/finish",
			"--json",
		]);
		const detail = await w.call(shell.words.slice(1), { hosts: [host] });
		expect(detail.code).toBe(0);
		expect(json(detail)).toMatchObject({ status: "failed" });
	});

	test("ls on a terminal hints older concerts when the limit leaves some out, piped or --json never", async () => {
		const w = await world();
		for (let i = 0; i < 3; i++) await w.call(["p", ...GREET]);
		const terminal = () => ({ columns: 200, rows: 24 });
		const env = { NO_COLOR: "1" };
		const cut = await w.call(["ls", "--limit", "2"], { terminal, env });
		expect(cut.out).toEndWith("\nOlder concerts: maestro ls --limit 4");
		expect(cut.out.split("\n")).toHaveLength(4);
		const filtered = await w.call(
			["ls", "--limit", "2", "--status", "failed"],
			{
				terminal,
				env,
			},
		);
		expect(filtered.out).toEndWith(
			"Older concerts: maestro ls --status failed --limit 4",
		);
		const both = await w.call(
			["ls", "--limit", "1", "--workspace", "ws", "--status", "failed"],
			{ terminal, env },
		);
		expect(both.out).toEndWith(
			"Older concerts: maestro ls --status failed --workspace ws --limit 2",
		);
		const all = await w.call(["ls", "--limit", "3"], { terminal, env });
		expect(all.out).not.toContain("Older concerts");
		const piped = await w.call(["ls", "--limit", "2"]);
		expect(piped.out).not.toContain("Older concerts");
		const json = await w.call(["ls", "--limit", "2", "--json"], {
			terminal,
			env,
		});
		expect(JSON.parse(json.out)).toHaveLength(2);
		const colored = await w.call(["ls", "--limit", "2"], {
			terminal,
			env: { FORCE_COLOR: "1" },
		});
		expect(colored.out).toContain(
			`${ESC}[2mOlder concerts: maestro ls --limit 4${ESC}[22m`,
		);
	});

	test.each([
		["a shell-safe workspace", "ws%+=,", ["--status", "ok"], false],
		[
			"an apostrophe in the workspace, with a tour and a composition",
			"it's a ws",
			["--status", "ok", "--composition", "demo.greet", "--tour", "plain-1"],
			true,
		],
	])(
		"ls hints rebuild their commands for %s",
		async (_, workspace, filters, quoted) => {
			const w = await world();
			const cwd = join(w.root, workspace);
			await mkdir(join(cwd, ".maestro"), { recursive: true });
			await Bun.write(
				join(cwd, ".maestro/config.yaml"),
				`packs: [${w.pack}]\n`,
			);
			for (let i = 0; i < 2; i++) {
				const performed = await w.call(
					[
						"perform",
						...GREET,
						"--title",
						"a long concert title ".repeat(8),
						"--tour",
						"plain-1",
					],
					{ cwd, hosts: [hostOf()] },
				);
				expect(performed.code).toBe(0);
			}
			const listed = await w.call(
				[
					"ls",
					"--no-color",
					"--limit",
					"1",
					...filters,
					"--workspace",
					workspace,
				],
				{ terminal: () => ({ columns: 80, rows: 24 }) },
			);
			expect(listed.code).toBe(0);
			const lines = listed.out.split("\n");
			const older =
				lines.find((line) => line.startsWith("Older concerts:")) ?? "";
			const full = lines.find((line) => line.startsWith("Full values:")) ?? "";
			const scope = ["maestro", "ls", ...filters, "--workspace", workspace];
			expect(shellWords(older.slice("Older concerts: ".length)).words).toEqual([
				...scope,
				"--limit",
				"2",
			]);
			expect(shellWords(full.slice("Full values: ".length)).words).toEqual([
				...scope,
				"--limit",
				"1",
				"--json",
			]);
			expect(/['"]/.test(older)).toBe(quoted);
		},
	);

	test("a terminal stdout summarises a long output and ends with a hint, piped it keeps the value whole and nothing else", async () => {
		const w = await world();
		const text = Array.from({ length: 312 }, (_, i) => `line ${i}`).join("\n");
		const host = hostOf({ outcome: "ok", outputs: { text } });
		const id = idOf(await w.call(["p", ...GREET], { hosts: [host] }));
		const terminal = () => ({ columns: 40, rows: 24 });
		const on = await w.call(["wait", id], { terminal, env: { NO_COLOR: "1" } });
		expect(on.out).toBe(
			`text       text, 312 lines\nFull outputs: maestro wait ${shortOf(id)} --json | jq .outputs`,
		);
		expect((await w.call(["wait", id])).out).toBe(
			`text       ${JSON.stringify(text)}`,
		);
	});

	test.each([
		["ok", ECHO, 0, [], ["text       done"]],
		[
			"failed",
			{ outcome: "failed", reason: "flaky\nnow\u001b[2J" },
			1,
			[
				["at", "echo/echo"],
				["reason", "flaky now\\u001b[2J"],
			],
			[],
		],
		[
			"rejected",
			{ outcome: "rejected", reason: "not today", outputs: { text: "draft" } },
			3,
			[
				["at", "echo/echo"],
				["reason", "not today"],
			],
			["text       draft"],
		],
	] as const)(
		"a concert that settles %s prints only its outputs on stdout, its id and closing block on stderr, and exits %d",
		async (status, echo, code, rows, outputs) => {
			const w = await world();
			const performed = await w.call(["p", ...GREET], {
				hosts: [hostOf(echo)],
			});
			expect(performed.code).toBe(code);
			const id = idOf(performed);
			expect(performed.err).toMatch(closingOf(id, status, ...rows));
			expect(performed.err.split("\n")[0]).toBe(`concert ${id}`);
			expect(performed.out === "" ? [] : performed.out.split("\n")).toEqual([
				...outputs,
			]);
			const [, ...closing] = performed.err.split("\n");
			expect((await w.call(["wait", id])).err).toBe(closing.join("\n"));
			expect(json(await w.call(["ls", "--json"]))).toMatchObject([
				{ id, status },
			]);
			const doc = json(
				await w.call(["perform", ...GREET, "--json"], {
					hosts: [hostOf(echo)],
				}),
			);
			expect(doc).toMatchObject({
				id: expect.any(String),
				status,
				resultNode: "echo/echo",
			});
			expect(doc.outputs).toEqual("outputs" in echo ? echo.outputs : undefined);
		},
	);

	test("a compose error stops it before any node starts", async () => {
		const w = await world();
		const started: string[] = [];
		const host = fakeHost({
			steps: {
				clash: () => {
					started.push("x");
					return ECHO;
				},
			},
		});
		const performed = await w.call(["perform", join(FIXTURES, "twice.ts")], {
			hosts: [host],
		});
		expect(performed.code).toBe(1);
		expect(started).toEqual([]);
		expect(json(await w.call(["ls", "--json"]))).toEqual([]);
	});

	test("a golden IR file performs through the CLI", async () => {
		const w = await world();
		const performed = await w.call(["perform", join(GOLDEN, "minimal.json")], {
			hosts: [],
		});
		expect(performed).toMatchObject({
			code: 0,
			err: expect.stringMatching(/ {2}ok {2}\S+$/),
		});
	});

	test("a concert whose pack is rebuilt while it runs finishes from the start bytes, and a later concert uses the rebuild", async () => {
		const w = await world();
		let rebuilt = false;
		const host = fakeHost({
			steps: {
				first: async () => {
					if (!rebuilt) {
						rebuilt = true;
						await packOf(
							join(
								await demoSource((t) => t.replace('"v1"', '"v2"')),
								"index.ts",
							),
							w.pack,
						);
					}
					return FIRST;
				},
				"echo/echo": (_instance, inputs) => ({
					outcome: "ok",
					outputs: { text: String(inputs.text) },
				}),
			},
		});
		const during = await w.call(["perform", ...GREET, "--json"], {
			hosts: [host],
		});
		expect(during.code).toBe(0);
		expect(json(during)).toMatchObject({
			status: "ok",
			outputs: { text: "hi v1" },
		});

		const after = await w.call(["perform", ...GREET, "--json"], {
			hosts: [host],
		});
		expect(after.code).toBe(0);
		expect(json(after)).toMatchObject({
			status: "ok",
			outputs: { text: "hi v2" },
		});
	});

	test("perform refuses an IR file whose module bytes differ from codeHash before any node starts", async () => {
		const w = await world();
		const out = join(w.root, "greet.json");
		expect((await w.call(["compose", ...GREET, "--out", out])).code).toBe(0);
		await packOf(
			join(await demoSource((t) => t.replace('"v1"', '"v2"')), "index.ts"),
			w.pack,
		);
		const started: string[] = [];
		const host = fakeHost({
			steps: {
				first: () => {
					started.push("first");
					return FIRST;
				},
				"echo/echo": [ECHO],
			},
		});
		const refused = await w.call(["perform", out, "--json"], { hosts: [host] });
		expect(refused.code).toBe(1);
		expect(started).toEqual([]);
		expect(json(await w.call(["ls", "--json"]))).toEqual([]);
		expect(json(refused)).toMatchObject({
			ok: false,
			diagnostics: expect.arrayContaining([
				expect.objectContaining({
					code: "SCOPE.export",
					message: expect.stringContaining("pack/index.js"),
				}),
			]),
		});
	});
});

describe("compose --json", () => {
	test.each([
		["the full plan", ["compose", ...GREET, "--json"]],
		["the lean plan", ["compose", ...GREET, "--plan", "--json"]],
	] satisfies [string, string[]][])(
		"compose prints %s compact when piped and indented on a terminal",
		async (_, args) => {
			const w = await world();
			const hosts = [hostOf()];
			const terminal = () => ({ columns: 80, rows: 24 });
			const piped = await w.call(args, { hosts });
			const shown = await w.call(args, { hosts, terminal });
			expect(piped.code).toBe(0);
			expect(shown.code).toBe(0);
			const document = json(piped);
			expect(document.ok).toBe(true);
			expect(json(shown)).toEqual(document);
			expect(piped.out).toBe(JSON.stringify(document));
			expect(shown.out).toBe(JSON.stringify(document, null, 2));
		},
	);
});

describe("usage errors", () => {
	test.each([
		["perform", "a composition", HELLO],
		["config", "a composition", HELLO],
		["perform", "an IR file", join(GOLDEN, "minimal.json")],
		["config", "an IR file", join(GOLDEN, "minimal.json")],
	])("%s refuses unused words after %s", async (verb, _, target) => {
		const w = await world();
		const refused = await w.call([verb, target, "FirstUnused", "SecondUnused"]);
		expect(refused.code).toBe(2);
		expect(refused.err).toMatch(/\bFirstUnused\b/);
	});

	test.each([
		["a composition", HELLO],
		["an IR file", join(GOLDEN, "minimal.json")],
	])(
		"compose --out refuses unused words after %s without writing a file",
		async (_, target) => {
			const w = await world();
			const out = join(w.root, "refused.json");
			const refused = await w.call([
				"compose",
				target,
				"--out",
				out,
				"FirstUnused",
				"SecondUnused",
			]);
			expect(existsSync(out)).toBe(false);
			expect(refused.code).toBe(2);
			expect(refused.err).toMatch(/\bFirstUnused\b/);
		},
	);

	test.each([
		["foreground", ["extra"]],
		["detached after --", ["--detach", "--", "--detach"]],
		[
			"detached with a missing title",
			["--detach", "--title", "--detach", "false"],
		],
		["detached with a missing param value", ["--name", "--detach", "false"]],
	])("perform records no concert on refusal: %s", async (_, args) => {
		const w = await world();
		const refused = await w.call(["perform", HELLO, ...args]);
		expect(json(await w.call(["ls", "--all", "--json"]))).toEqual([]);
		expect(refused.code).toBe(2);
	});

	test.each([
		["a word other than true or false", ["--no-color", "extra"]],
		["false after a flag that took its value", ["--title", "x", "false"]],
		["false after --detach", ["--detach", "false"]],
	])("the fix names no flag form for %s", async (_, args) => {
		const w = await world();
		const refused = await w.call(["perform", HELLO, ...args]);
		expect(refused.code).toBe(2);
		expect(refused.err).not.toMatch(/--[a-z]/);
	});

	test("a refused yes-or-no flag value names the flag form that sets it, and another word the general fix, as transcripts/left-over-word.txt shows", async () => {
		const w = await world();
		const file = join(w.cwd, "word-choice.ts");
		await Bun.write(
			file,
			`import { Bool, code, composition } from "@maestro/sdk";
export const copy = ({ words }: { words: boolean }) => ({ words });
export const choice = composition(
	"choice", { params: { words: Bool({ default: true }) }, examples: [{}] },
	({ words }) => code(copy, { in: { words }, out: { words: Bool() } }),
);`,
		);
		const drawn = (name: string, ...args: string[]) =>
			w.section(name, 100, args);
		await transcript(
			new URL("./transcripts/left-over-word.txt", import.meta.url),
			[
				await drawn(
					"maestro perform word-choice.ts --words false, a value after a yes-or-no flag",
					"perform",
					file,
					"--words",
					"false",
				),
				await drawn(
					"maestro perform word-choice.ts extra, a word it has no use for",
					"perform",
					file,
					"extra",
				),
			],
		);
		const corrected = await w.call(["perform", file, "--no-words", "--json"]);
		expect(corrected.code).toBe(0);
		expect(json(corrected)).toMatchObject({ outputs: { words: false } });
		for (const [command, flag, word, fix] of [
			["perform", "--words", "false", "--no-words"],
			["compose", "--words", "true", "--words"],
			["config", "--no-words", "true", "--no-words"],
			["config", "--no-words", "false", "--words"],
			["compose", "--no-json", "true", "--no-json"],
		] as const) {
			const refused = await w.call([command, file, flag, word]);
			expect(refused.code).toBe(2);
			expect(refused.err.match(/(?<![\w-])--[a-z][\w-]*/g)).toContain(fix);
		}
	});

	test.each([
		["refusals", ["compose", "missing.ts", "--json"]],
		["diagnostics", ["compose", ...GREET, "-c", "concurrency=wrong", "--json"]],
	] satisfies [string, string[]][])(
		"JSON errors use stdout's terminal layout for %s",
		async (_, args) => {
			const w = await world();
			const terminal = () => ({ columns: 80, rows: 24 });
			const piped = await w.call(args, { stderrTerminal: terminal });
			const shown = await w.call(args, { terminal });
			expect(piped.code).not.toBe(0);
			expect(shown.code).toBe(piped.code);
			expect(piped.err).toBe("");
			expect(shown.err).toBe("");
			const document = json(piped);
			expect(document.ok).toBe(false);
			expect(json(shown)).toEqual(document);
			expect(piped.out).toBe(JSON.stringify(document));
			expect(shown.out).toBe(JSON.stringify(document, null, 2));
		},
	);

	test("ls --trace requires a concert and refuses instance and list arguments", async () => {
		const w = await world();
		const hosts = [hostOf()];
		const performed = await w.call(["perform", ...GREET], { hosts });
		expect(performed.code).toBe(0);
		const id = idOf(performed);
		const cases = [
			[],
			[id, "first"],
			[id, "--report", "summary"],
			[id, "--limit", "1"],
			[id, "--all"],
			[id, "--status", "ok"],
			[id, "--composition", "demo.greet"],
			[id, "--tour", "trace"],
			[id, "--workspace", "ws"],
		];
		const codes = await Promise.all(
			cases.map(async (args) => {
				const refused = await w.call(["ls", "--trace", ...args], { hosts });
				return refused.code;
			}),
		);
		expect(codes).toEqual([2, 2, 2, 2, 2, 2, 2, 2, 2]);
		expect((await w.call(["ls", id, "--trace"], { hosts })).code).toBe(0);
	});

	test("ls --report refuses an undeclared field and names the accepted fields", async () => {
		const w = await world();
		const host: Host = {
			...hostOf(),
			text: {
				reportFields: { summary: "What it did", findings: "What it found" },
			},
		};
		const refused = await w.call(["ls", "--report", "invented"], {
			hosts: [host],
		});
		expect(refused.code).toBe(2);
		expect(refused.err).toMatch(/\binvented\b/);
		expect(refused.err).toMatch(/\bsummary\b/);
		expect(refused.err).toMatch(/\bfindings\b/);
	});

	test("ls --report refuses a concert argument and points to the instance report command", async () => {
		const w = await world();
		const host: Host = {
			...hostOf(),
			text: { reportFields: { summary: "What it did" } },
		};
		const deps = { hosts: [host] };
		const id = idOf(await w.call(["perform", ...GREET], deps));
		const refused = await w.call(["ls", id, "--report", "summary"], deps);
		expect(refused.code).toBe(2);
		expect(refused.err).toContain("maestro ls <concert> <instance> --json");
	});

	test("tour refuses conflicting list flags and list flags on tour changes", async () => {
		const w = await world();
		for (const [args, flags] of [
			[[], ["--all", "--limit=1"]],
			[["set", "epic", "abc"], ["--all"]],
			[["set", "epic", "abc"], ["--limit=1"]],
			[["clear", "abc"], ["--all"]],
			[["clear", "abc"], ["--limit=1"]],
			[["set", "epic", "abc"], ["--tour=epic"]],
			[["clear", "abc"], ["--tour=epic"]],
		] as const) {
			const refused = await w.call(["tour", ...args, ...flags]);
			expect(refused).toMatchObject({ code: 2, out: "" });
			expect(refused.err.match(/--[a-z][a-z-]*/g)).toEqual(
				expect.arrayContaining(flags.map((flag) => flag.split("=")[0])),
			);
		}
	});

	test("an unknown tour action points to the bare list, set and clear", async () => {
		const w = await world();
		const refused = await w.call(["tour", "ls"]);
		expect(refused).toMatchObject({ code: 2, out: "" });
		const fix = refused.err
			.split("\n")
			.filter((line) => !/^usage:/i.test(line.trim()))
			.join("\n");
		expect(fix).toMatch(
			/\bmaestro tour\b(?![ \t]+(?:set\b|clear\b|ls\b|--|<))/,
		);
		expect(fix).toMatch(/\bset\b/);
		expect(fix).toMatch(/\bclear\b/);
	});

	test("ls refuses --all with --limit and names both flags", async () => {
		const w = await world();
		for (const flags of [
			["--all", "--limit", "1"],
			["--limit", "1", "--all"],
		]) {
			const refused = await w.call(["ls", ...flags]);
			expect(refused.code).toBe(2);
			expect(refused.out).toBe("");
			expect(refused.err.match(/--[a-z][a-z-]*/g)).toEqual(
				expect.arrayContaining(["--all", "--limit"]),
			);
		}
	});

	test("ls refuses --all with --limit=value and prune refuses a selection before --all", async () => {
		const w = await world();
		const ls = await w.call(["ls", "--limit=1", "--all"]);
		expect(ls.code).toBe(2);
		expect(ls.out).toBe("");
		const pruned = await w.call(["prune", "--status", "ok", "--all", "--yes"]);
		expect(pruned.code).toBe(2);
		expect(pruned.out).toBe("");
		expect(pruned.err.match(/--[a-z][a-z-]*/g)).toContain("--all");
	});

	test("prune refuses to mix retention limits with another selection", async () => {
		const w = await world();
		const id = idOf(await retentionPerform(w));
		expect(
			(await w.call(["prune", "--max-count", "1", "--dry-run"])).code,
		).toBe(0);
		for (const selection of [[id], ["--status", "ok"], ["--all"], ["--work"]]) {
			const result = await w.call([
				"prune",
				"--max-count",
				"1",
				...selection,
				"--yes",
			]);
			expect(result.code).toBe(2);
		}
	});

	test("prune without a selection names --all among its choices", async () => {
		const w = await world();
		const refused = await w.call(["prune"]);
		expect(refused.code).toBe(2);
		expect(refused.out).toBe("");
		expect(refused.err.match(/--[a-z][a-z-]*/g)).toContain("--all");
		expect(existsSync(w.env.XDG_DATA_HOME)).toBe(false);
		const document = await w.call(["prune", "--json"]);
		expect(document.code).toBe(2);
		expect(document.err).toBe("");
		expect(json(document)).toMatchObject({ ok: false });
		expect(json(document).error ?? json(document).diagnostics).toBeDefined();
	});

	test("prune refuses --all combined with ids or any selection filter", async () => {
		const w = await world();
		const performed = await w.call(["perform", ...GREET], {
			hosts: [hostOf()],
		});
		expect(performed.code).toBe(0);
		const id = idOf(performed);
		expect((await w.call(["prune", "--all", "--dry-run"])).code).toBe(0);
		for (const selection of [
			[id],
			["--before", "1d"],
			["--tour", "history"],
			["--workspace", "ws"],
			["--status", "ok"],
			["--composition", "demo.greet"],
		]) {
			const refused = await w.call(["prune", "--all", ...selection, "--yes"]);
			expect(refused.code).toBe(2);
			expect(refused.out).toBe("");
			expect(refused.err).not.toBe("");
		}
		expect(json(await w.call(["ls", "--json"]))).toMatchObject([{ id }]);
	});

	test("recorded commands refuse presets and readers refuse config overrides as usage errors", async () => {
		const w = await world();
		await Bun.write(join(w.cwd, ".maestro/presets/fast.yaml"), "{}\n");
		const id = idOf(await w.call(["perform", ...GREET], { hosts: [hostOf()] }));
		const readers = [
			["ls"],
			["ls", id],
			["compose", "--concert", id],
			["cs", "show", id],
			["cs", "apply", id],
		];
		const presets = [
			["resume", id],
			["encore", id, "Improve it"],
			...readers,
		].map((command) => ({
			command,
			flags: ["--preset", "fast"],
		}));
		const overrides = readers.flatMap((command) =>
			["-c", "--config"].map((flag) => ({
				command,
				flags: [flag, "concurrency=2"],
			})),
		);
		for (const { command, flags } of [...presets, ...overrides]) {
			expect((await w.call([...command, ...flags])).code).toBe(2);
			expect((await w.call([...flags, ...command])).code).toBe(2);
		}
	});

	// The words the message must carry: the verb, the offending word, the id.
	const USAGE: [string, string[], string[]][] = [
		["no command", [], ["Usage: maestro"]],
		["an unknown command", ["frobnicate"], ["frobnicate"]],
		["an unknown help topic", ["help", "nope"], ["unknown command", "'nope'"]],
		["no composition", ["perform"], ["maestro perform"]],
		[
			"no composition and no --concert",
			["compose", "--plan"],
			["maestro compose", "--concert"],
		],
		[
			"an unknown composition",
			["perform", "demo.nope"],
			["demo", "nope", "echo", "greet", "ticket"],
		],
		["a mistyped composition", ["rep", "demo.gret"], ["gret", "greet"]],
		["a mistyped pack", ["perform", "dmeo.greet"], ["dmeo", "demo"]],
		["an uninstalled pack", ["perform", "other.greet"], ["other"]],
		[
			"an unknown flag",
			["perform", ...GREET, "--nmae", "x"],
			["--nmae", "--name"],
		],
		[
			"a mistyped verb flag",
			["perform", ...GREET, "--titie", "x"],
			["--titie", "--title"],
		],
		[
			"the --profile that --preset replaced",
			["perform", ...GREET, "--profile", "stub"],
			["--profile"],
		],
		[
			"perform --resume, now the resume verb",
			["perform", ...GREET, "--resume", "x"],
			["--resume"],
		],
		["resume with a tour", ["resume", "x", "--tour", "t"], ["--tour"]],
		[
			"an unknown flag named like an Object member",
			["perform", ...GREET, "--constructor", "x"],
			["--constructor"],
		],
		[
			"an unknown flag with no near name",
			["perform", ...GREET, "--zzzzzz", "x"],
			["--zzzzzz"],
		],
		[
			"a tour that is not a slug",
			["perform", ...GREET, "--tour", "Bad Slug"],
			["--tour", "Bad Slug"],
		],
		[
			"a tour with an empty segment",
			["perform", ...GREET, "--tour", "epic..story"],
			["--tour", "epic..story"],
		],
		[
			"a tour with a leading dot",
			["perform", ...GREET, "--tour", ".epic"],
			["--tour"],
		],
		[
			"a tour with a trailing dot",
			["perform", ...GREET, "--tour", "epic."],
			["--tour"],
		],
		[
			"a tour too long",
			["perform", ...GREET, "--tour", "a".repeat(65)],
			["--tour"],
		],
		[
			"a bad duration",
			["wait", "nope", "--timeout", "5x"],
			["--timeout", "5x"],
		],
		["an unknown concert", ["wait", "nope"], ["no concert", "nope"]],
		["kill without a concert", ["kill"], ["maestro kill"]],
		[
			"approval of a concert without a ruling",
			["approval", "nope"],
			["maestro approval"],
		],
		[
			"approval with a word it does not take",
			["ap", "nope", "maybe"],
			["maestro approval", "maybe"],
		],
		[
			"approval ok with two answers",
			["approval", "nope", "ok", "plain", "bold"],
			["maestro approval ok", "bold"],
		],
		[
			"approval reject without a reason",
			["approval", "nope", "reject"],
			["maestro approval reject"],
		],
		[
			"approval reject with an empty reason",
			["approval", "nope", "reject", " "],
			["maestro approval reject"],
		],
		[
			"approval reject with two reasons",
			["approval", "nope", "reject", "a", "b"],
			["maestro approval reject"],
		],
		[
			"approval --instance without a concert",
			["approval", "--instance", "go"],
			["maestro approval", "--instance"],
		],
		["watch without a concert", ["watch"], ["maestro watch"]],
		["watch of an unknown concert", ["w", "nope"], ["nope"]],
		["keep with no concert", ["keep"], ["maestro keep", "--tour"]],
		["keep with ids and --tour", ["keep", "a", "--tour", "t"], ["--tour"]],
		[
			"prune with ids and --before",
			["prune", "a", "--before", "1d"],
			["prune"],
		],
		[
			"prune with ids and --status",
			["prune", "a", "--status", "ok"],
			["prune"],
		],
		[
			"prune --status running",
			["prune", "--status", "running"],
			["--status running"],
		],
		[
			"a bad prune --composition",
			["prune", "--composition", "greet"],
			["--composition", "greet"],
		],
		["a bad --before", ["prune", "--before", "1x"], ["--before"]],
		["tour with no concert", ["tour", "set", "slug"], ["maestro tour set"]],
		["tour clear with no concert", ["tour", "clear"], ["maestro tour clear"]],
		["tour with a bad slug", ["tour", "set", "BAD", "x"], ["slug"]],
		["the old tour form", ["tour", "slug", "x"], ["maestro tour set", "slug"]],
		["the old tour --clear", ["tour", "--clear", "x"], ["--clear"]],
		["ls with two concerts", ["ls", "a", "b", "c"], ["maestro ls"]],
		[
			"artifact show with too many arguments",
			["art", "show", "a", "b", "c", "d"],
			["maestro artifact show"],
		],
		["the old artifact form", ["art", "a", "b"], ["artifact", "'a'"]],
		["changeset with an unknown action", ["cs", "frob"], ["'frob'"]],
		[
			"changeset with --json, which it does not take",
			["cs", "show", "a", "--json"],
			["--json"],
		],
		[
			"watch with a key --frames does not name",
			["watch", "nope", "--frames", "zz"],
			["--frames", "zz"],
		],
		[
			"a status that is none",
			["ls", "--status", "bogus"],
			["--status", "bogus"],
		],
		["a tour that is none", ["ls", "--tour", "BAD"], ["--tour"]],
		["a limit of zero", ["ls", "--limit", "0"], ["--limit"]],
		[
			"resume with a composition",
			["resume", "x", "demo.greet"],
			["maestro resume"],
		],
		["resume with no concert", ["resume"], ["maestro resume"]],
		["encore with no concert", ["encore", "-c", "a=1"], ["maestro encore"]],
		["resume of an unknown concert", ["resume", "nope"], ["nope"]],
		[
			"a -c without '='",
			["perform", ...GREET, "-c", "concurrency"],
			["-c concurrency"],
		],
		[
			"a -c with an empty key",
			["perform", ...GREET, "--config", "=4"],
			["-c =4"],
		],
		[
			"a -c key nothing claims",
			["perform", ...GREET, "-c", "nope.x=1"],
			["nope", "-c nope.x"],
		],
		[
			"a -c value off its key's schema",
			["compose", ...GREET, "-c", "concurrency=x"],
			["concurrency", "-c concurrency"],
		],
		[
			"param flags on an IR file",
			["compose", join(GOLDEN, "minimal.json"), "--name", "x"],
			["--name"],
		],
		[
			"a param whose flag is a command's",
			["perform", CLASH],
			["tour", "clash.clash", "--tour"],
		],
		[
			"a param whose flag is one of compose's, for compose",
			["compose", CLASH_OUT],
			["out", "clash-out.clash-out", "--out"],
		],
		[
			"a boolean param whose --no- flag negates a common flag",
			["perform", CLASH_NO],
			["noColor", "clash-no.clash-no", "--no-color"],
		],
		[
			"a param whose flag is one of perform's, for compose",
			["compose", CLASH],
			["tour", "clash.clash", "--tour"],
		],
		[
			"a composition file whose name is not a pack id",
			["compose", join(FIXTURES, "Shout.ts")],
			["Shout.ts", "Shout"],
		],
		[
			"a composition file named as an installed pack",
			["perform", join(FIXTURES, "demo.ts")],
			["demo.ts", "demo"],
		],
		[
			"a composition file that declares no example input set",
			["compose", join(FIXTURES, "bare.ts")],
			["bare"],
		],
		[
			"a composition file that is not there",
			["compose", "missing.ts"],
			["missing.ts"],
		],
		[
			"an IR file that is not there",
			["perform", "missing.json"],
			["missing.json"],
		],
		[
			"a missing required param",
			["perform", "demo.ticket"],
			["handle", "--handle"],
		],
		[
			"a malformed typed param",
			["perform", "demo.ticket", "--handle", "nonsense"],
			["handle", "--handle", "demo.ticket", "nonsense"],
		],
	];

	const NEEDS_STORE = [
		"an unknown concert",
		"watch of an unknown concert",
		"resume of an unknown concert",
	];

	// Diagnostics of a build or the config exit 1; the rest are bad arguments, which exit 2.
	const DIAGNOSED = [
		"a composition file that declares no example input set",
		"a composition file whose name is not a pack id",
		"a composition file named as an installed pack",
	];
	const exitOfRow = (what: string) => (DIAGNOSED.includes(what) ? 1 : 2);

	test.each(USAGE)(
		"%s exits 1 for a build diagnostic and 2 for bad arguments, and says what to do",
		async (_what, args, carried) => {
			const w = await world();
			const outcome = await w.call(args);
			expect(outcome.out).toBe("");
			expect(outcome.err).toMatch(/^error: /);
			// The refusal ends with what to do next, on an indented line.
			expect(outcome.err).toMatch(/\n {2}\S/);
			expect(carried.filter((word) => !outcome.err.includes(word))).toEqual([]);
			expect(outcome.code).toBe(exitOfRow(_what));
		},
	);

	test.each(USAGE.filter(([what]) => !NEEDS_STORE.includes(what)))(
		"%s refuses before it opens the record store",
		async (_what, args) => {
			const w = await world();
			await w.call(args);
			expect(existsSync(w.env.XDG_DATA_HOME)).toBe(false);
		},
	);

	test.each(USAGE.filter(([, args]) => args.length > 0 && args[0] !== "cs"))(
		"%s with --json prints one document on stdout and nothing on stderr",
		async (_what, args) => {
			const w = await world();
			const outcome = await w.call([...args, "--json"]);
			expect(outcome.err).toBe("");
			expect(outcome.code).toBe(exitOfRow(_what));
			const doc = json(outcome);
			expect(doc.ok).toBe(false);
			expect(doc.error ?? doc.diagnostics).toBeDefined();
		},
	);

	const wrongFlagVerbs = async (
		w: { call: (args: string[]) => Promise<{ out: string }> },
		verbs: string[],
		reads: string[],
	) => {
		const wrong: string[] = [];
		for (const verb of verbs) {
			const flags = flagsOf((await w.call([verb, "--help"])).out);
			const takesPreset = !["resume", "encore", ...reads].includes(verb);
			const takesConfig = !reads.includes(verb);
			const ok =
				flags.includes("--preset") === takesPreset &&
				flags.includes("--config") === takesConfig;
			if (!ok) wrong.push(verb);
		}
		return wrong;
	};
	const flagsOf = (out: string): string[] => out.match(/--[a-z][a-z-]*/g) ?? [];

	test("--help advertises preset and config flags only on commands that accept them", async () => {
		const w = await world();
		for (const args of [["--help"], ["p", "-h"], ["w", "-h"]])
			expect(await w.call(args)).toMatchObject({
				code: 0,
				out: expect.stringContaining("Usage: maestro"),
				err: "",
			});
		for (const [alias, verb] of [
			["r", "resume"] as const,
			["e", "encore"] as const,
			["ag", "agent"] as const,
		]) {
			expect((await w.call([alias, "--help"])).out).toBe(
				(await w.call([verb, "--help"])).out,
			);
		}
		const verbs = verbsOf((await w.call(["--help"])).out);
		const reads = [
			"ls",
			"wait",
			"watch",
			"kill",
			"approval",
			"tour",
			"keep",
			"prune",
			"artifact",
		];
		const offenders = await wrongFlagVerbs(w, verbs, reads);
		expect(verbs.length).toBeGreaterThan(0);
		expect(offenders).toEqual([]);
		for (const [form, takes] of [
			[["compose", "--concert", "x"], false] as const,
			[["compose", "demo.greet"], true] as const,
			[["cs", "show"], false] as const,
			[["cs", "apply"], false] as const,
			[["cs", "drop"], true] as const,
		]) {
			const flags = flagsOf((await w.call([...form, "--help"])).out);
			expect([
				form,
				flags.includes("--preset"),
				flags.includes("--config"),
			]).toEqual([form, takes, takes]);
		}
	});

	test("prints the help of maestro and of each command, at 100 columns and the wrapped help at 40", async () => {
		const w = await world();
		const help = (columns: number, ...args: string[]) =>
			w.section(
				`${["maestro", ...args, "--help"].join(" ")}${columns === 100 ? "" : `, ${columns} columns`}`,
				columns,
				[...args, "--help"],
			);
		const root = await help(100);
		const sections = [root];
		for (const verb of verbsOf(stripVTControlCharacters(root.shown)))
			sections.push(await help(100, verb));
		sections.push(await help(100, "tour", "set"));
		// At 40 columns the tables wrap their descriptions under their column.
		sections.push(await help(40), await help(40, "prune"));
		const reporting: Host = {
			...hostOf(),
			text: { reportFields: { summary: "What the step did" } },
		};
		sections.push(
			await w.section(
				"maestro ls --help, with a host that declares report fields",
				100,
				["ls", "--help"],
				{ hosts: [reporting] },
			),
		);
		await transcript(
			new URL("./transcripts/help.txt", import.meta.url),
			sections,
		);
	});

	test("prints --json documents of these shapes, and these config keys", async () => {
		const w = await world();
		const hosts = [hostOf()];
		const id = json(
			await w.call(["perform", ...GREET, "--json"], { hosts }),
		).id;
		const shape = async (shown: string, ...args: string[]) => ({
			name: `the shape of maestro ${shown} --json`,
			columns: 100,
			shown: shapeOf(json(await w.call([...args, "--json"], { hosts }))).join(
				"\n",
			),
		});
		const ok = { outcome: "ok", outputs: { text: "t" } } as const;
		const stoppedHost = fakeHost({
			steps: {
				seed: [{ outcome: "rejected", reason: "no" }],
				"rounds/draft": [ok, { ...ok, metrics: { tokens_in: 10 } }],
				"rounds/check": [{ outcome: "rejected", reason: "no" }],
			},
		});
		const stopped = idOf(
			await w.call(
				["perform", join(FIXTURES, "loop-two.ts"), "-c", "limits.tokens=5"],
				{ hosts: [stoppedHost] },
			),
		);
		const config = await w.call(["config", "demo.greet", "--json"], { hosts });
		const unmeasurable = hostOf(ECHO, {
			usage: () => Promise.reject(new Error("usage unavailable")),
		});
		const broken = join(w.root, "broken.ts");
		await Bun.write(broken, THROWS_AT_LOAD);
		await transcript(new URL("./transcripts/json.txt", import.meta.url), [
			await shape("compose demo.greet --name x", "compose", ...GREET),
			await shape(
				"compose demo.greet --name x --plan",
				"compose",
				...GREET,
				"--plan",
			),
			await shape(
				"compose broken.ts, which throws at load,",
				"compose",
				broken,
			),
			await shape("perform demo.greet --name x", "perform", ...GREET),
			await shape("wait <concert>", "wait", id),
			await shape("ls", "ls"),
			await shape("ls <concert>", "ls", id),
			await shape("ls <concert> first", "ls", id, "first"),
			{
				name: "the shape of maestro ls <concert> --json of a concert with nodes to come",
				columns: 100,
				shown: shapeOf(
					json(
						await w.call(["ls", stopped, "--json"], { hosts: [stoppedHost] }),
					),
				).join("\n"),
			},
			await shape("config <concert>", "config", id),
			await encoreSection(),
			await movedParamSection(),
			await shape("ls nope", "ls", "nope"),
			{
				name: "the shape of maestro ls --report findings --json",
				columns: 100,
				shown: shapeOf(json(await reportsOf(w))).join("\n"),
			},
			{
				name: "the config keys of maestro config demo.greet --json",
				columns: 100,
				shown: Object.keys(configValues(config)).join("\n"),
			},
			await shape("prune --all -n", "prune", "--all", "-n"),
			await shape("prune --max-count 1 -n", "prune", "--max-count", "1", "-n"),
			await shape(
				"prune --max-count 9 --yes",
				"prune",
				"--max-count",
				"9",
				"--yes",
			),
			await shape("keep <concert>", "keep", id),
			await shape(
				"prune --work <concert> --yes",
				"prune",
				"--work",
				id,
				"--yes",
			),
			{
				name: "the shape of maestro prune --work <concert> --yes --json of a concert that cannot be measured whole",
				columns: 100,
				shown: shapeOf(
					json(
						await w.call(["prune", "--work", id, "--yes", "--json"], {
							hosts: [unmeasurable],
						}),
					),
				).join("\n"),
			},
			...(await judgedSections()),
			await fileInputsSection(),
			await loopSection(),
			...(await ranOnSections()),
			...(await keptSections()),
		]);
	});

	test("root help colors command names on a terminal and leaves piped help plain", async () => {
		const w = await world();
		const terminal = () => ({ columns: 200, rows: 24 });
		const on = await w.call(["--help", "--color"], { terminal });
		expect(on.code).toBe(0);
		expect(on.out).toContain(`${ESC}[36mrepertoire${ESC}[39m`);
		expect(on.out).toContain(`${ESC}[36mperform${ESC}[39m`);
		const piped = await w.call(["--help"]);
		expect(piped.code).toBe(0);
		expect(stripVTControlCharacters(on.out)).toBe(piped.out);
	});

	test("--help bolds headings and colors flags, and a table header is bold, only on a terminal with color on", async () => {
		const w = await world();
		const terminal = () => ({ columns: 80, rows: 24 });
		for (const args of [["--help"], ["ls", "--help"]]) {
			const on = (await w.call(args, { terminal })).out;
			expect(on).toContain(`${ESC}[1mFlags:${ESC}[22m`);
			expect(on).toContain(`${ESC}[36m--`);
			expect(on).toContain(`${ESC}[36m`);
			const off = (await w.call([...args, "--no-color"], { terminal })).out;
			expect(off).not.toContain(ESC);
			expect(stripVTControlCharacters(on)).toBe(off);
		}
		await w.call(["perform", ...GREET]);
		const header = (await w.call(["ls"], { terminal })).out;
		expect(header).toStartWith(`${ESC}[1mid${ESC}[22m`);
		expect((await w.call(["ls"])).out).toStartWith("id ");
	});

	test("--help given a composition adds its params after the flags, and not without one", async () => {
		const w = await world();
		const PARAMS =
			/\n\nParams\n {2}--name <text> +required\n {2}--loud <integer> +0\n\n/;
		expect((await w.call(["compose", "demo.greet", "--help"])).out).toMatch(
			PARAMS,
		);
		expect((await w.call(["p", HELLO, "-h"])).out).toMatch(/\n\nParams\n/);
		const colored = await w.call(["compose", "demo.greet", "--help"], {
			terminal: () => ({ columns: 80, rows: 24 }),
		});
		expect(colored.out).toContain(
			`${ESC}[1mParams${ESC}[22m\n  ${ESC}[36m--name <text>${ESC}[39m`,
		);
		expect((await w.call(["compose", "--help"])).out).not.toContain("Params");
		expect(await w.call(["compose", "demo.nope", "--help"])).toMatchObject({
			code: 0,
			out: expect.stringMatching(
				/^Build a composition[\s\S]*--graph +\S[^\n]*\n +--flow +\S[^\n]*\(experimental\)\n\nExamples:\n[\s\S]*\n\nCommon flags: /,
			),
			err: expect.stringMatching(/^params not shown.*'demo'.*'nope'/),
		});
	});
});

describe("help and color", () => {
	test("--help prints command help despite unused words", async () => {
		const w = await world();
		const id = idOf(await w.call(["perform", HELLO]));
		for (const [verb, ...target] of [
			["perform", HELLO],
			["compose", HELLO],
			["config", HELLO],
			["encore", id, "Improve it"],
		] as const) {
			const help = await w.call([verb, ...target, "extra", "--help"]);
			expect(help.code).toBe(0);
			expect(help.out).toContain(`Usage: maestro ${verb} `);
		}
	});

	test("prune help shows --all as a selection beside concert ids and filters", async () => {
		const w = await world();
		const help = await w.call(["prune", "--help"]);
		expect(help.code).toBe(0);
		const usage = help.out.match(/Usage:[\s\S]*?(?=\n\n|$)/)?.[0] ?? "";
		expect(usage.match(/--[a-z][a-z-]*/g) ?? []).toContain("--all");
	});

	test("--help on a 40-column terminal keeps every line within the width", async () => {
		const w = await world();
		const terminal = () => ({ columns: 40, rows: 24 });
		const root = stripVTControlCharacters(
			(await w.call(["--help"], { terminal })).out,
		);
		expect(
			root.split("\n").filter((line) => Bun.stringWidth(line) > 40),
		).toEqual([]);
		const help = stripVTControlCharacters(
			(await w.call(["prune", "--help"], { terminal })).out,
		);
		// Only the tables are checked: the usage line and the examples are prose and do not wrap.
		const flags = help
			.split("\n")
			.slice(
				help.split("\n").indexOf("Flags:"),
				help.split("\n").indexOf("Examples:"),
			);
		expect(flags.some((l) => l.trim() !== "")).toBe(true);
		expect(flags.filter((l) => Bun.stringWidth(l) > 40)).toEqual([]);

		const piped = (await w.call(["--help"])).out;
		const closing = (text: string) =>
			text.split("\n\n").at(-1)?.replace(/\s+/g, " ").trim();
		expect(closing(root)).toBe(closing(piped));
		const root80 = stripVTControlCharacters(
			(
				await w.call(["--help"], {
					terminal: () => ({ columns: 80, rows: 24 }),
				})
			).out,
		);
		expect(
			root80.split("\n").filter((line) => Bun.stringWidth(line) > 80),
		).toEqual([]);
		expect(closing(root80)).toBe(closing(piped));
		const lines = piped.split("\n");
		const heading = lines.indexOf("Common flags:");
		expect(heading).toBeGreaterThanOrEqual(0);
		expect(lines[heading + 1]?.trim()).toBeTruthy();
	});

	const readBack = (lines: readonly string[], at: number, column: number) => {
		const rows = [lines[at]?.slice(column) ?? ""];
		for (const line of lines.slice(at + 1)) {
			if (!line.startsWith(" ".repeat(column))) break;
			rows.push(line.slice(column));
		}
		return rows.join(" ").replace(/\s+/g, " ").trim();
	};
	const linesOf = (out: string) => stripVTControlCharacters(out).split("\n");

	test("compose --help wraps a param's description under its column on a 40-column terminal, and piped keeps it whole", async () => {
		const w = await world();
		const DESC = "Who to greet, by the name the greeting uses in its one line";
		const terminal = () => ({ columns: 40, rows: 24 });
		const lines = linesOf(
			(await w.call(["compose", DESCRIBED, "--help"], { terminal })).out,
		);
		const at = lines.findIndex((line) => line.includes("--name"));
		const column = lines[at]?.indexOf("Who") ?? -1;
		expect(column).toBeGreaterThan(0);
		expect(Bun.stringWidth(lines[at] ?? "")).toBeLessThanOrEqual(40);
		expect(readBack(lines, at, column)).toBe(DESC);
		const piped = (await w.call(["compose", DESCRIBED, "--help"])).out;
		expect(piped).toContain(DESC);
	});

	test("--help prints a list param's default as repeated flags in list order, text as typed and non-text as JSON", async () => {
		const w = await world();
		const file = join(await scratch(), "lists.ts");
		await Bun.write(
			file,
			`import { composition, Enum, Int, Json, List, Struct, Text } from "@maestro/sdk";
import { hostNode } from "@maestro/sdk/host";

export const lists = composition(
	"lists",
	{
		params: {
			lenses: List(Enum(["correctness", "spec", "tests"]), {
				default: ["spec", "correctness"],
			}),
			counts: List(Int(), { default: [2, 1] }),
			items: List(Struct({ name: Text() }), {
				default: [{ name: "a" }, { name: "b" }],
			}),
			none: List(Text(), { default: [] }),
			blank: List(Text(), { default: [""] }),
			data: Json(
				{
					oneOf: [
						{ type: "array", items: { type: "object" } },
						{ type: "null" },
					],
				},
				{ default: [{ name: "a" }, { name: "b" }] },
			),
		},
		examples: [{}],
	},
	({ lenses, counts, items }) =>
		hostNode("fake.task", { label: "run", in: { lenses, counts, items } }),
);
`,
		);
		const terminal = () => ({ columns: 100, rows: 40 });
		const shown = (verb: string) =>
			w.section(`maestro ${verb} lists.ts --help`, 100, [verb, file, "--help"]);
		await transcript(
			new URL("./transcripts/list-defaults.txt", import.meta.url),
			[await shown("compose"), await shown("perform")],
		);
		const colored = (await w.call(["compose", file, "--help"], { terminal }))
			.out;
		expect(colored).toContain(
			`${ESC}[36m--lenses${ESC}[39m spec ${ESC}[36m--lenses${ESC}[39m correctness`,
		);
		const helpLines = (await w.call(["compose", file, "--help"])).out.split(
			"\n",
		);
		const pasted = ["--lenses", "--counts", "--items"].flatMap((flag) => {
			const line =
				helpLines.find((row) => row.startsWith(`  ${flag} <list>`)) ?? "";
			return line.replace(/^ {2}--\S+ <list>\s+/, "").split(" ");
		});
		const composed = await w.call(["compose", file, ...pasted, "--json"]);
		expect(composed.code).toBe(0);
		expect(json(composed).plan.ir.nodes[0].literals).toEqual({
			lenses: ["spec", "correctness"],
			counts: [2, 1],
			items: [{ name: "a" }, { name: "b" }],
		});
	});

	test("ls --help wraps a report field's description under its column on a 40-column terminal", async () => {
		const w = await world();
		const DESC =
			"a short line on what the agent did in this step, for the whole run to read back";
		const host: Host = {
			...hostOf(),
			text: { reportFields: { summary: DESC } },
		};
		const terminal = () => ({ columns: 40, rows: 24 });
		const lines = linesOf(
			(await w.call(["ls", "--help"], { hosts: [host], terminal })).out,
		);
		const at = lines.findIndex((line) => line.startsWith("  summary"));
		expect(lines[at]?.indexOf("a short")).toBe(11);
		expect(Bun.stringWidth(lines[at] ?? "")).toBeLessThanOrEqual(40);
		expect(readBack(lines, at, 11)).toBe(DESC);
	});

	const TERMINAL = () => ({ columns: 80, rows: 24 });
	test("help and help <command> show the root help and that command's", async () => {
		const w = await world();
		expect((await w.call(["help"])).out).toBe((await w.call(["--help"])).out);
		expect((await w.call(["help", "kill"])).out).toBe(
			(await w.call(["kill", "--help"])).out,
		);
	});

	test("the common flags come before the command", async () => {
		const w = await world();
		const colored = await w.call(["--color", "kill", "--help"]);
		expect(colored.out).toContain(ESC);
		expect(
			(await w.call(["--no-color", "ls"], { terminal: TERMINAL })).out,
		).not.toContain(ESC);
		const refused = await w.call(["--debug", "kill"]);
		expect(refused).toMatchObject({
			code: 2,
			err: expect.stringContaining("at only"),
		});
	});

	test("leading common flags reach every command as trailing ones would", async () => {
		const w = await world();
		const trailing = json(await w.call(["compose", ...GREET, "--json"]));
		expect(json(await w.call(["--json", "compose", ...GREET]))).toEqual(
			trailing,
		);
		expect(
			json(await w.call(["--json", "-c", "concurrency=2", "config", ...GREET])),
		).toHaveProperty("values");
		const id = idOf(await w.call(["perform", ...GREET], { hosts: [hostOf()] }));
		expect(json(await w.call(["--json", "art", "ls", id]))).toEqual([]);
	});

	test("an unknown leading flag is named with its did-you-mean, and a bare maestro or --json lists no help", async () => {
		const w = await world();
		expect((await w.call(["--frobnicate"])).err).toContain("--frobnicate");
		const near = (await w.call(["--colr"])).err;
		expect(near).toContain("--colr");
		expect(near).toContain("--color");
		expect(json(await w.call(["--json"]))).toMatchObject({
			ok: false,
			error: expect.any(String),
		});
		expect((await w.call([])).err).toContain("Commands:");
	});

	test("help <command> <args> adds that command's params, as --help does", async () => {
		const w = await world();
		const asked = await w.call(["help", "compose", "demo.greet"]);
		expect(asked.out).toBe(
			(await w.call(["compose", "demo.greet", "--help"])).out,
		);
		expect(asked.out).toContain("Params");
	});

	test("a mistyped command or alias is met with the verb it is near", async () => {
		const refused = await (await world()).call(["arr"]);
		expect(refused.code).toBe(2);
		expect(refused.err).toContain("'arr'");
		expect(refused.err).toContain("'artifact'");
		const named = await (await world()).call(["perfrom"]);
		expect(named.code).toBe(2);
		expect(named.err).toContain("'perfrom'");
		expect(named.err).toContain("'perform'");
	});

	test("a flag given no value because another flag follows is not one that takes none", async () => {
		const w = await world();
		const limit = await w.call(["ls", "--limit", "--json"]);
		expect(limit.code).toBe(2);
		expect(limit.err).toStartWith("error: --limit needs a value");
		const config = await w.call(["resume", "-c"]);
		expect(config.code).toBe(2);
		expect(config.err).toStartWith("error: --config needs a value");
	});

	test("an argument error points to the help for examples only when the command has some", async () => {
		const w = await world();
		const bare = await w.call(["kill"]);
		expect(bare.code).toBe(2);
		expect(bare.err).not.toContain("--help' for examples");
		const withExamples = await w.call(["encore"]);
		expect(withExamples.code).toBe(2);
		expect(withExamples.err).toContain("'maestro encore --help' for examples");
	});

	test("the parser's errors read as maestro's", async () => {
		const w = await world();
		const flag = (await w.call(["ls", "-x"])).err;
		expect(flag).toStartWith("error: ");
		expect(flag).toContain("-x");
		expect(flag).toContain("maestro ls --help");
		const value = (await w.call(["ls", "--limit"])).err;
		expect(value).toStartWith("error: ");
		expect(value).toContain("--limit");
		expect(value).toContain("maestro ls --help");
		const valued = await w.call(["ls", "--json=1"]);
		expect(valued.code).toBe(2);
		expect(valued.err).toStartWith("error: --json takes no value");
	});

	test.each([
		["off a terminal by default", [], {}, false],
		["off a terminal with --color", ["--color"], {}, true],
		["off a terminal with FORCE_COLOR", [], { FORCE_COLOR: "1" }, true],
		["with an empty FORCE_COLOR, not", [], { FORCE_COLOR: "" }, false],
		["--no-color over --color", ["--color", "--no-color"], {}, false],
		[
			"--no-color over FORCE_COLOR",
			["--no-color"],
			{ FORCE_COLOR: "1" },
			false,
		],
		["NO_COLOR over --color", ["--color"], { NO_COLOR: "1" }, false],
		[
			"NO_COLOR over FORCE_COLOR",
			[],
			{ NO_COLOR: "1", FORCE_COLOR: "1" },
			false,
		],
		[
			"TERM=dumb over FORCE_COLOR",
			[],
			{ TERM: "dumb", FORCE_COLOR: "1" },
			false,
		],
	])("color %s", async (_what, flags, env, colored) => {
		const w = await world();
		const { out, err } = await w.call(["kill", "--help", ...flags], { env });
		expect(out.includes(ESC)).toBe(colored);
		expect(
			(await w.call(["kill", "nope", ...flags], { env })).err.includes(ESC),
		).toBe(colored);
		expect(err).toBe("");
	});
});

test("--data-root prints the resolved data root and appears in root help", async () => {
	const w = await world();
	const result = await w.call(["--data-root"]);
	expect(result).toEqual({
		code: 0,
		out: join(w.root, "data/maestro"),
		err: "",
	});
	const help = await w.call(["--help"]);
	expect(help.code).toBe(0);
	expect(help.out.match(/--[a-z][a-z-]*/g)).toContain("--data-root");
});

test("--data-root uses the data home loaded from the user .env", async () => {
	const w = await world();
	const data = join(w.root, "data from env");
	await mkdir(join(w.env.XDG_CONFIG_HOME, "maestro"), { recursive: true });
	await Bun.write(
		join(w.env.XDG_CONFIG_HOME, "maestro/.env"),
		`XDG_DATA_HOME="${data}"\n`,
	);
	const child = Bun.spawn(
		[process.execPath, join(import.meta.dir, "maestro.ts"), "--data-root"],
		{
			cwd: w.cwd,
			env: { ...process.env, ...w.env, XDG_DATA_HOME: undefined },
			stdout: "pipe",
			stderr: "pipe",
		},
	);
	const [out, err, code] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited,
	]);
	expect(code).toBe(0);
	expect(out).toBe(`${data}/maestro\n`);
	expect(err).toBe("");
});

describe("--version", () => {
	test("prints one line with the CLI, SDK, IR and Bun versions on stdout and exits 0", async () => {
		const w = await world();
		expect(await w.call(["--version"])).toEqual({
			code: 0,
			out: `maestro ${pkg.version} (sdk ${SDK_VERSION}, ir ${IR_VERSION}, bun ${Bun.version})`,
			err: "",
		});
	});
});

async function inZone<T>(zone: string, body: () => Promise<T>): Promise<T> {
	const original = process.env.TZ;
	process.env.TZ = zone;
	try {
		return await body();
	} finally {
		if (original === undefined) delete process.env.TZ;
		else process.env.TZ = original;
	}
}

const tourCells = (line: string) => line.trim().split(/ {2,}/);

describe("the record", () => {
	test("ls --trace points to ordinary ls for running and cancelled concerts", async () => {
		const w = await world();
		const live = await held(w, ["perform", ...GREET]);
		try {
			const [running] = json(
				await w.call(["ls", "--status", "running", "--json"]),
			);
			const refused = await w.call(["ls", running.short, "--trace"]);
			expect(refused.code).toBe(1);
			expect(refused.err).toMatch(
				new RegExp(
					`\\bmaestro ls (?:${running.short}|${running.id})(?=\\s|[.'"\x60]|$)`,
				),
			);
		} finally {
			live.finish();
			await live.running;
		}
		const cancelled = await w.call(["perform", ...GREET], {
			hosts: [
				hostOf(ECHO, {
					steps: {
						first: () => {
							setTimeout(() => process.emit("SIGINT"), 20);
							return new Promise<never>(() => {});
						},
					},
				}),
			],
		});
		expect(cancelled.code).toBe(130);
		const id = idOf(cancelled);
		const refused = await w.call(["ls", shortOf(id), "--trace"]);
		expect(refused.code).toBe(1);
		expect(refused.err).toMatch(
			new RegExp(`\\bmaestro ls (?:${shortOf(id)}|${id})(?=\\s|[.'"\x60]|$)`),
		);
	});

	test("ls --all lists every match newest first without an older-concerts hint", async () => {
		const w = await world();
		const host: Host = {
			...fakeHost({
				steps: {
					first: [{ ...FIRST, enrichment: { summary: "Checked" } }],
					"echo/echo": [{ outcome: "failed", reason: "flaky" }],
				},
			}),
			text: {
				report: (e) =>
					e.summary === undefined ? undefined : { summary: e.summary },
				reportFields: { summary: "What the step did" },
			},
		};
		const failed: string[] = [];
		for (let i = 0; i < 21; i++) {
			const performed = await w.call(
				["perform", ...GREET, "--tour", "history"],
				{ hosts: [host] },
			);
			expect(performed.code).toBe(1);
			failed.unshift(idOf(performed));
		}
		const done = await w.call(["perform", ...GREET], { hosts: [hostOf()] });
		expect(done.code).toBe(0);
		const every = [idOf(done), ...failed];
		for (const [flags, expected] of [
			[[], every] as const,
			[["--status", "failed"], failed] as const,
		]) {
			const table = await w.call(["ls", "--all", ...flags], {
				terminal: () => ({ columns: 200, rows: 24 }),
				env: { NO_COLOR: "1" },
			});
			expect(table.code).toBe(0);
			expect(
				table.out
					.split("\n")
					.slice(1)
					.map((line) => line.split(/\s+/)[0]),
			).toEqual(expected.map(shortOf));
			const listed = await w.call(["ls", "--all", ...flags, "--json"]);
			expect(listed.code).toBe(0);
			expect(listed.err).toBe("");
			const rows: { id: string }[] = json(listed);
			expect(Array.isArray(rows)).toBe(true);
			expect(rows.map((row) => row.id)).toEqual(expected);
		}
		const report = [
			"ls",
			"--status",
			"failed",
			"--report",
			"summary",
			"--json",
		];
		for (const [flags, expected] of [
			[[], failed.slice(0, 20)] as const,
			[["--all"], failed] as const,
		]) {
			const listed = await w.call([...report, ...flags], { hosts: [host] });
			expect(listed.code).toBe(0);
			expect(
				json(listed).map((item: { concert: string }) => item.concert),
			).toEqual(expected);
		}
	});

	test("ls lists every concert without the record's weight, and omits an unreadable snapshot", async () => {
		const w = await world();
		const perform = async () => {
			const result = await w.call(["perform", ...GREET], {
				hosts: [hostOf()],
			});
			expect(result.code).toBe(0);
			return idOf(result);
		};
		const before = await perform();
		const unreadable = await perform();
		const after = await perform();
		const db = new Database(join(w.env.XDG_DATA_HOME, "maestro/record.db"));
		db.run("UPDATE concerts SET snapshot = ? WHERE id = ?", ["[", unreadable]);
		db.run("DROP TABLE IF EXISTS encores");
		db.close();
		const outside = { cwd: await scratch(), hosts: [hostOf()] };
		const listed = await w.call(["ls", "--json"], outside);
		expect(listed.code).toBe(0);
		const rows = json(listed);
		expect(rows.map((row: { id: string }) => row.id).sort()).toEqual(
			[before, unreadable, after].sort(),
		);
		expect(
			rows.filter((row: { status: string }) => row.status !== "ok"),
		).toEqual([]);
		expect(
			rows
				.flatMap((row: object) => Object.keys(row))
				.filter((key: string) => !LIST_ROW.includes(key)),
		).toEqual([]);
		expect(
			configValues(await w.call(["config", before, "--json"], outside)),
		).toMatchObject({ workspace: "ws" });
		const all = await w.call(["ls", "--all", "--json"], outside);
		expect(all.code).toBe(0);
		expect(
			json(all)
				.map((row: { id: string }) => row.id)
				.sort(),
		).toEqual([before, unreadable, after].sort());
		const single = await w.call(["ls", unreadable, "--json"], outside);
		expect(single.code).toBe(0);
		expect(json(single)).toMatchObject({ id: unreadable, status: "ok" });
		const table = await w.call(["ls"], outside);
		expect(table.code).toBe(0);
		expect(
			table.out
				.split("\n")
				.slice(1)
				.map((line) => line.split(/\s+/)[0])
				.sort(),
		).toEqual([shortOf(before), shortOf(unreadable), shortOf(after)].sort());
		const plan = await w.call(
			["compose", "--concert", before, "--plan"],
			outside,
		);
		const shown = await w.call(
			["compose", "--concert", unreadable, "--plan"],
			outside,
		);
		expect(shown.code).toBe(0);
		expect(shown.out).toBe(plan.out);
		expect(shown.err).toContain("snapshot");
	});

	test.each(["params", "config", "presets", "limits"])(
		"ls lists both concerts when one has damaged stored %s",
		async (value) => {
			const w = await world();
			const deps = { hosts: [hostOf()] };
			const damaged = idOf(await w.call(["perform", ...GREET], deps));
			const healthy = idOf(await w.call(["perform", ...GREET], deps));
			using db = new Database(join(w.env.XDG_DATA_HOME, "maestro/record.db"));
			db.run(`UPDATE concerts SET ${value} = ? WHERE id = ?`, ["{", damaged]);
			const listed = await w.call(["ls", "--json"], deps);
			expect(listed.code).toBe(0);
			expect(
				json(listed)
					.map((row: { id: string }) => row.id)
					.sort(),
			).toEqual([damaged, healthy].sort());
		},
	);

	test("tour lists exact slugs newest first with their concert totals", async () => {
		const w = await world();
		const parent = "release-recorded-before-the-new-season";
		const child = `${parent}.story`;
		const perform = async (slug: string | undefined, reply: object) => {
			const flags = slug === undefined ? [] : ["--tour", slug];
			return idOf(
				await w.call(["perform", ...GREET, ...flags], {
					hosts: [hostOf(reply)],
				}),
			);
		};
		const a = await perform(parent, { ...ECHO, metrics: { tokens_in: 12 } });
		const b = await perform(parent, { ...ECHO, metrics: { tokens_out: 8 } });
		const c = await perform(child, ECHO);
		const off = await perform(undefined, ECHO);
		const db = new Database(join(w.env.XDG_DATA_HOME, "maestro/record.db"));
		try {
			// NULL wait times model a record whose split was lost before a resume.
			const sizeAndTimes = db.prepare(`UPDATE concerts
				SET started_at = ?, settled_at = ?, disk_use = ?, held_ms = ?, stopped_ms = ? WHERE id = ?`);
			sizeAndTimes.run(START, START + 10_000, 1024, 900, 2600, a);
			sizeAndTimes.run(START + 1000, START + 11_000, 2048, null, null, b);
			sizeAndTimes.run(START + 2000, START + 6000, null, null, null, c);
			sizeAndTimes.run(START + 3000, START + 8000, 4096, 0, 0, off);
			db.run("UPDATE concerts SET status = 'failed' WHERE id = ?", [b]);
		} finally {
			db.close();
		}

		const table = await w.call(["tour"]);
		expect(table.code).toBe(0);
		const [head = [], ...rows] = table.out.split("\n").map(tourCells);
		expect(head).toEqual([
			"tour",
			"concerts",
			"newest",
			"time",
			"tokens",
			"disk",
		]);
		expect(rows.map(([slug]) => slug)).toEqual([child, parent]);
		expect(rows[0]?.[1]).toBe("1 ok");
		expect(rows[0]?.[5]).toBe("-");
		expect(rows[1]?.[1]?.split(", ").sort()).toEqual(["1 failed", "1 ok"]);
		expect(rows[1]?.slice(3)).toEqual(["16s", "52", "3.0 KiB"]);

		const document = await w.call(["tour", "--json"]);
		expect(document.code).toBe(0);
		expect(json(document)).toStrictEqual([
			{
				tour: child,
				statuses: { ok: 1 },
				newestAt: START + 2000,
				elapsedMs: 4000,
				heldMs: 0,
				stoppedMs: 0,
				tokens: 0,
			},
			{
				tour: parent,
				statuses: { ok: 1, failed: 1 },
				newestAt: START + 1000,
				elapsedMs: 20_000,
				heldMs: 900,
				stoppedMs: 2600,
				tokens: 52,
				diskUse: 3072,
			},
		]);
		const concerts = await w.call([
			"ls",
			"--tour",
			rows[0]?.[0] ?? "",
			"--json",
		]);
		expect(concerts.code).toBe(0);
		expect(json(concerts)).toEqual([expect.objectContaining({ id: c })]);
	});

	test("tour --tour lists only that tour and those under it", async () => {
		const w = await world();
		for (const slug of ["epic", "epic.story", "other", "epical"])
			await w.call(["perform", ...GREET, "--tour", slug], {
				hosts: [hostOf()],
			});
		const slugs = async (...flags: string[]) =>
			json(await w.call(["tour", ...flags, "--json"]))
				.map((row: { tour: string }) => row.tour)
				.sort();
		expect(await slugs("--tour", "epic")).toEqual(["epic", "epic.story"]);
		expect(await slugs("--tour", "none")).toEqual([]);
	});

	test("tour shows the newest start in local time", async () => {
		const w = await world();
		await fixed(async () => {
			const performed = await w.call(["perform", ...GREET, "--tour", "epic"], {
				hosts: [hostOf()],
			});
			expect(performed.code).toBe(0);
		});
		const newest = async () => {
			const command = w.spawn(["tour"]);
			const out = await new Response(command.stdout).text();
			expect(await command.exited).toBe(0);
			return tourCells(out.split("\n")[1] ?? "")[2];
		};
		const utc = await inZone("UTC", newest);
		const other = await inZone("Pacific/Honolulu", newest);
		expect(utc).toBeTruthy();
		expect(other).toBeTruthy();
		expect(other).not.toBe(utc);
	});

	test("tour lists the newest 20 tours, as many as --limit says, or every one with --all", async () => {
		const w = await world();
		const slugs = Array.from({ length: 22 }, (_, i) => `release-${22 - i}`);
		await fixed(async (run) => {
			const failures: string[] = [];
			for (const [i, slug] of slugs.entries()) {
				run.at(i * 1000);
				const result = await w.call(["perform", ...GREET, "--tour", slug], {
					hosts: [hostOf()],
				});
				if (result.code !== 0) failures.push(result.err);
			}
			expect(failures).toEqual([]);
		});
		const newestFirst = slugs.toReversed();
		const listed = async (flags: string[]) => {
			const result = await w.call(["tour", ...flags]);
			expect(result.code).toBe(0);
			return result.out
				.split("\n")
				.slice(1)
				.map((line) => tourCells(line)[0]);
		};
		expect(await listed([])).toEqual(newestFirst.slice(0, 20));
		expect(await listed(["--limit", "2"])).toEqual(["release-1", "release-2"]);
		expect(await listed(["--all"])).toEqual(newestFirst);
	});

	test("tour prints its list as transcripts/tour.txt shows", async () => {
		const w = await world();
		const draw = async (run: ReturnType<typeof fixedRun>) => {
			const shown = (columns: number, ...flags: string[]) =>
				w.section(
					`${["maestro tour", ...flags].join(" ")}, ${columns} columns`,
					columns,
					["tour", ...flags],
					{ env: { PAGER: "" } },
				);
			const none = {
				...(await shown(100)),
				name: "maestro tour, no concert on a tour",
			};
			const metrics = { tokens_in: 1_800_000 };
			const perform = (slug: string, reply: object) =>
				w.call(["perform", ...GREET, "--tour", slug], {
					hosts: [hostOf({ ...ECHO, metrics, ...reply })],
				});
			await perform("epic-8.s17", {});
			run.at(3_600_000);
			const mixed = "epic-9.i1534";
			await perform(mixed, {});
			await perform(mixed, {});
			await perform(mixed, { outcome: "failed", reason: "flaky" });
			await perform(mixed, { outcome: "rejected", reason: "no" });
			const live = await held(w, ["perform", ...GREET, "--tour", mixed], {
				block: false,
			});
			run.at(3_600_000 + 35 * 60_000);
			const drawn = [
				none,
				await shown(100),
				await shown(80, "--all"),
				await shown(80, "--limit", "1"),
				await shown(60),
				await shown(100, "--tour", "epic-7"),
			];
			live.finish();
			await live.running;
			await perform("epic-9.i1535", {});
			drawn.push(await shown(40, "--tour", "epic-9", "--limit", "1"));
			const document = json(await w.call(["tour", "--json"]));
			await perform("epic-9.i1535", {});
			await perform("epic-9.i1535", {});
			const ids: string[] = json(await w.call(["ls", "--json"])).map(
				(r: { id: string }) => r.id,
			);
			const changed = async (...args: string[]) => ({
				name: `maestro tour ${args.join(" ")} <concert>..., 80 columns`,
				columns: 80,
				shown: (await w.call(["tour", ...args, ...ids], terminals(80))).err,
			});
			const changes = [
				await changed("set", "epic.story"),
				await changed("clear"),
				{
					name: "maestro tour set <a concert's id> <that concert>, 80 columns",
					columns: 80,
					shown: (
						await w.call(
							["tour", "set", ids[0] ?? "", ids[0] ?? ""],
							terminals(80),
						)
					).err,
				},
			];
			return [
				...drawn,
				{
					name: "the shape of maestro tour --json",
					columns: 100,
					shown: shapeOf(document).join("\n"),
				},
				...changes,
			];
		};
		const sections = await inZone("UTC", () => fixed(draw));
		await transcript(
			new URL("./transcripts/tour.txt", import.meta.url),
			sections,
		);
	});

	test("tour tells an operator when no concert has a tour and gives scripts an empty array", async () => {
		const w = await world();
		expect(
			(await w.call(["perform", ...GREET], { hosts: [hostOf()] })).code,
		).toBe(0);
		const plain = await w.call(["tour"]);
		expect(plain).toMatchObject({ code: 0, out: "" });
		expect(plain.err.trim()).not.toBe("");
		const document = await w.call(["tour", "--json"]);
		expect(document.code).toBe(0);
		expect(json(document)).toEqual([]);
	});

	test("tours and titles are set at perform, changed by tour, filtered by ls, and the flag beats MAESTRO_TOUR", async () => {
		const w = await world();
		const perform = async (args: string[], env: Record<string, string> = {}) =>
			idOf(
				await w.call(["perform", ...GREET, ...args], {
					hosts: [hostOf()],
					env,
				}),
			);
		const a = await perform(["--tour", "release-1", "--title", "first try"]);
		const b = await perform([], { MAESTRO_TOUR: "from.env" });
		const c = await perform(["--tour", "release-1"], {
			MAESTRO_TOUR: "from.env",
		});
		const rows = async (...flags: string[]) =>
			json(await w.call(["ls", "--json", ...flags])).map(
				(r: { id: string }) => r.id,
			);
		expect(await rows("--tour", "release-1")).toEqual([c, a]);
		expect(await rows("--tour", "from")).toEqual([b]);
		expect(
			json(await w.call(["ls", "--json", "--tour", "release-1"]))[1],
		).toMatchObject({
			title: "first try",
			workspace: "ws",
		});

		const moved = await w.call(["tour", "set", "release-2", a, b]);
		expect(moved).toMatchObject({
			out: "",
			err: `release-2: ${a} ${b}`,
		});
		expect(await rows("--tour", "release-2")).toEqual([b, a]);
		expect(json(await w.call(["t", "clear", a, "--json"]))).toEqual({
			tour: null,
			concerts: [a],
		});
		expect(await rows("--tour", "release-2")).toEqual([b]);
	});

	test("ls filters by status, composition, workspace and limit, and lists a concert's node instances", async () => {
		const w = await world();
		const failing = { outcome: "failed", reason: "flaky" };
		const done = idOf(
			await w.call(["perform", ...GREET], { hosts: [hostOf()] }),
		);
		const broke = idOf(
			await w.call(["perform", ...GREET], { hosts: [hostOf(failing)] }),
		);
		const rows = async (...flags: string[]) =>
			json(await w.call(["ls", "--json", ...flags])).map(
				(r: { id: string }) => r.id,
			);
		expect(await rows("--status", "failed")).toEqual([broke]);
		expect(
			await rows("--composition", "demo.greet", "--workspace", "ws"),
		).toEqual([broke, done]);
		expect(await rows("--composition", "other.greet")).toEqual([]);
		const bare = await w.call(["ls", "--composition", "greet"]);
		expect(bare.code).toBe(2);
		expect(bare.err).toContain("--composition takes <pack>.<composition>");
		expect(bare.err).toContain("'greet'");
		expect((await w.call(["ls"])).out).toMatch(/\sfailed\s.*\sdemo\.greet\s/);
		expect(await rows("--limit", "1")).toEqual([broke]);
		const short = shortIds([done, broke]);
		expect(
			json(await w.call(["ls", "--json"])).map(
				(r: { short: string }) => r.short,
			),
		).toEqual([broke, done].map((id) => short.label(id, false)));
		const table = await w.call(["ls", broke]);
		expect(table.out).toMatch(/^echo\/echo\s+failed\s+flaky$/m);
		expect(json(await w.call(["ls", broke, "--json"]))).toMatchObject({
			id: broke,
			short: short.label(broke, false),
			instances: expect.arrayContaining([
				expect.objectContaining({ node: "echo/echo", status: "failed" }),
			]),
		});
	});

	test("ls fits a long title and tour on a terminal and keeps them whole when piped or as --json", async () => {
		const w = await world();
		const title = "a long concert title ".repeat(8).trim();
		const tour = "release-one";
		const performed = await w.call(
			["perform", ...GREET, "--title", title, "--tour", tour],
			{ hosts: [hostOf()] },
		);
		expect(performed.code).toBe(0);
		const id = idOf(performed);
		const terminal = () => ({ columns: 80, rows: 24 });
		const on = await w.call(["ls", "--no-color"], { terminal });
		expect(on.code).toBe(0);
		expect((await w.call(["ls"])).out).toContain(title);
		const document = await w.call(["ls", "--json"], { terminal });
		expect(json(document)[0]).toMatchObject({ id, title, tour });
		expect(json(document)).toEqual(json(await w.call(["ls", "--json"])));
		expect(
			on.out.split("\n").every((line) => Bun.stringWidth(line) <= 80),
		).toBe(true);
	});

	test("ls concert fits agent and reason without cutting instance names", async () => {
		const w = await world();
		const actor = "agent-model-".repeat(12);
		const reason = "the failure reason is too long to fit ".repeat(5).trim();
		const host: Host = {
			...hostOf({ outcome: "failed", reason, enrichment: { session: "s" } }),
			text: { actor: () => actor },
		};
		let id = "";
		await fixed(async () => {
			id = idOf(await w.call(["perform", ...GREET], { hosts: [host] }));
		});
		const terminal = () => ({ columns: 80, rows: 24 });
		const on = await w.section(
			"maestro ls <concert>, 80 columns, a long agent text and a long reason",
			80,
			["ls", id],
			{ hosts: [host] },
		);
		expect(on.code).toBe(0);
		const piped = await w.call(["ls", id], { hosts: [host] });
		expect(piped.out).toContain(actor);
		expect(piped.out).toContain(reason);
		const args = ["ls", id, "--json"];
		expect(json(await w.call(args, { terminal, hosts: [host] }))).toEqual(
			json(await w.call(args, { hosts: [host] })),
		);
		expect(
			on.out.split("\n").every((line) => Bun.stringWidth(line) <= 80),
		).toBe(true);
		await transcript(
			new URL("./transcripts/shared-room.txt", import.meta.url),
			[on],
		);
	});

	test("ls hints at the listing with its filters and limit, or --all", async () => {
		const w = await world();
		const title = "a long concert title ".repeat(8).trim();
		await w.call(["perform", ...GREET, "--title", title], {
			hosts: [hostOf()],
		});
		const terminal = () => ({ columns: 80, rows: 24 });
		const all = await w.call(["ls", "--all", "--status", "ok"], { terminal });
		expect(all.out).toContain("maestro ls --status ok --all --json");
		const limited = await w.call(["ls", "--limit", "5"], { terminal });
		expect(limited.out).toContain("maestro ls --limit 5 --json");
	});

	test("ls concert cuts the agent and leaves a short reason whole", async () => {
		const w = await world();
		const actor = "agent-model-".repeat(12);
		const reason = "short reason";
		const host: Host = {
			...hostOf({ outcome: "failed", reason, enrichment: { session: "s" } }),
			text: { actor: () => actor },
		};
		const id = idOf(await w.call(["perform", ...GREET], { hosts: [host] }));
		const on = await w.call(["ls", id, "--no-color"], {
			terminal: () => ({ columns: 80, rows: 24 }),
			hosts: [host],
		});
		const row =
			on.out.split("\n").find((line) => line.startsWith("echo/echo")) ?? "";
		expect(row).toContain(reason);
		expect(row.split("…").length).toBe(2);
		expect(on.out).toContain(`maestro ls ${shortOf(id)} --json`);
	});

	test("ls dims absent table values on a terminal and leaves piped dashes plain", async () => {
		const w = await world();
		const performed = await w.call(["perform", ...GREET], {
			hosts: [hostOf()],
		});
		expect(performed.code).toBe(0);
		const terminal = () => ({ columns: 200, rows: 24 });
		const on = await w.call(["ls", "--color"], { terminal });
		expect(on.code).toBe(0);
		const dash = RegExp.escape(`${ESC}[2m-${ESC}[22m`);
		expect(on.out).toMatch(
			new RegExp(` +${dash} +${dash} +ws +demo\\.greet +${dash}`),
		);
		const piped = await w.call(["ls"]);
		expect(piped.code).toBe(0);
		expect(piped.out).toMatch(/ - +- +/);
		expect(piped.out).not.toContain(ESC);
	});

	test("ls colors its status column on a terminal stdout only, with color on, and its table stays aligned", async () => {
		const w = await world();
		const done = idOf(
			await w.call(["perform", ...GREET], { hosts: [hostOf()] }),
		);
		const broke = idOf(
			await w.call(["perform", ...GREET], {
				hosts: [hostOf({ outcome: "failed", reason: "flaky" })],
			}),
		);
		const terminal = () => ({ columns: 80, rows: 24 });
		const plain = await w.call(["ls"]);
		const listed = await w.call(["ls"], { terminal });
		expect(listed.out).toContain(stateWord("failed", true));
		expect(listed.out).toContain(stateWord("ok", true));
		expect(stripVTControlCharacters(listed.out)).toBe(plain.out);
		const instances = await w.call(["ls", broke], { terminal });
		expect(instances.out).toContain(stateWord("failed", true));
		expect(stripVTControlCharacters(instances.out)).toBe(
			(await w.call(["ls", broke])).out,
		);
		for (const { args, env } of [
			{ args: ["--no-color"], env: {} },
			{ args: [], env: { NO_COLOR: "1" } },
			{ args: [], env: { TERM: "dumb" } },
		])
			for (const target of [[], [done]])
				expect(
					(await w.call(["ls", ...target, ...args], { terminal, env })).out,
				).not.toContain(ESC);
		expect(
			(await w.call(["ls"], { stderrTerminal: terminal })).out,
		).not.toContain(ESC);
		expect((await w.call(["ls", "--json"], { terminal })).out).not.toContain(
			ESC,
		);
	});

	test("an error on a terminal stderr colors the severity of a diagnostic and dims the hint, off a terminal or with color off it is plain", async () => {
		const w = await world();
		const terminal = () => ({ columns: 80, rows: 24 });
		const code = `${ESC}[31merror${ESC}[39m`;
		const hint = (text: string) => `${ESC}[2m${text}${ESC}[22m`;
		const diagnosed = ["perform", ...GREET, "-c", "nope.x=1"];
		const bad = await w.call(diagnosed, { stderrTerminal: terminal });
		expect(bad.err).toStartWith(code);
		expect(bad.err).toContain(`\n  ${ESC}[2m`);
		const usage = await w.call(["ls", "--status", "bogus"], {
			stderrTerminal: terminal,
		});
		expect(usage.err).toStartWith(code);
		expect(usage.err).toContain("--status");
		expect(usage.err).toContain("bogus");
		expect(usage.err).toContain(`\n  ${ESC}[2m`);
		expect(usage.err).toEndWith(`${ESC}[22m`);
		const both = { terminal, stderrTerminal: terminal };
		const none = await w.call([], both);
		expect(none.code).toBe(2);
		expect(none.err).toStartWith(`${code}: no command given`);
		for (const off of [
			[...diagnosed, "--no-color"],
			[...diagnosed, "--json"],
			["ls", "--status", "bogus", "--no-color"],
		]) {
			const plain = await w.call(off, both);
			expect(plain.err + plain.out).not.toContain(ESC);
		}
		for (const piped of [
			{},
			{ terminal },
			{ stderrTerminal: terminal, env: { TERM: "dumb" } },
		])
			expect((await w.call(diagnosed, piped)).err).not.toContain(ESC);
		expect(
			renderDiagnostic(
				{ code: "X.y", severity: "warning", message: "m", hint: "h" },
				{ color: true, columns: 0 },
			),
		).toBe(`${ESC}[33mwarning${ESC}[39m: m\n  ${hint("h")}`);
		expect(renderWarning("m", { color: true, columns: 0 })).toBe(
			`${ESC}[33mwarning${ESC}[39m: m`,
		);
	});

	test("at any width, every wrapped line fits the stderr terminal and color moves no break, the whole severity word staying colored", () => {
		const message = "a\nbb\tcc\tdd\tee\tff\tgg\thh or so";
		const located = {
			code: "X.y",
			severity: "error",
			message,
			hint: "",
			source: { file: "c", line: 1 },
		} as const;
		const drawn = [
			(look: Look) => renderDiagnostic(located, look),
			(look: Look) => renderDiagnostic({ ...located, source: undefined }, look),
			(look: Look) => renderWarning(message, look, { lines: [message] }),
			(look: Look) => hinted(message.replace("\n", " "), look),
		];
		// Red and yellow; the hint is dim, which this leaves out.
		const severityColored = new RegExp(`${ESC}\\[3[13]m([a-z]+)`, "g");
		const broken = (draw: (look: Look) => string, columns: number) => {
			const plain = draw({ color: false, columns });
			const colored = draw({ color: true, columns });
			const lines = plain.split("\n");
			const severity = [...colored.matchAll(severityColored)]
				.map(([, letters]) => letters)
				.join("");
			return [
				stripVTControlCharacters(colored) !== plain && "color moves a break",
				plain.includes("\t") && "a tab",
				lines.some((line) => line.trim() === "") && "a blank line",
				// A location is never broken, however narrow the terminal.
				lines.some(
					(line) => !line.startsWith("c:1:") && Bun.stringWidth(line) > columns,
				) && "a line too wide",
				!/^(error|warning)$/.test(severity) && "the severity not colored",
			].filter(Boolean);
		};
		const widths = Array.from({ length: 38 }, (_, i) => i + 3);
		expect(
			widths.flatMap((columns) =>
				drawn.flatMap((draw, form) =>
					broken(draw, columns).map((what) => ({ columns, form, what })),
				),
			),
		).toEqual([]);
	});

	test("diagnostics, errors and warnings wrap on a narrow stderr as transcripts/stderr-wrap.txt shows", async () => {
		const w = await world();
		const columns = 40;
		const stderrTerminal = () => ({ columns });
		const spec = join(w.cwd, "spec.md");
		const stop = join(w.root, "stop");
		await Bun.write(spec, "v1");
		await Bun.write(stop, "");
		const hint =
			"Remove 'nonsense' from the config, or install the pack that claims it";
		const unclaimed = {
			code: "CFG.unclaimed",
			severity: "error",
			message: "config key 'nonsense' is claimed by no installed host",
			hint,
			source: { file: "/home/me/app/.maestro/config.yaml", line: 1 },
		} as const;
		const misspelled = {
			code: "fake",
			severity: "warning",
			message:
				"'nonsense' may be misspelled\nit is spelled as no key of an installed pack is",
			hint: "Check its spelling",
			source: { file: "c.yaml", line: 3 },
		} as const;
		const refusing = fakeHost({ validate: () => [unclaimed, misspelled] });
		const section = (name: string, shown: string) => ({
			name,
			columns,
			shown,
		});
		await fixed(async () => {
			const status = await w.call(
				["ls", "--status", "bogus-status-long-name"],
				{ stderrTerminal },
			);
			const usage = await w.call(["ls", "one", "two", "three"], {
				stderrTerminal,
			});
			const id = idOf(
				await w.call([
					"perform",
					join(FIXTURES, "spec.ts"),
					"--spec",
					"spec.md",
					"--stop",
					stop,
				]),
			);
			await Bun.write(spec, "v2");
			await rm(stop);
			const resumed = await w.call(["resume", id], { stderrTerminal });
			const tabbed = await w.call(["ls", "--status", "aaa\tbbb"], {
				stderrTerminal,
			});
			const refused = await w.call(["perform", ...GREET], {
				hosts: [refusing],
				stderrTerminal,
			});
			const bare = await w.call([], { stderrTerminal });
			await transcript(
				new URL("./transcripts/stderr-wrap.txt", import.meta.url),
				[
					section("maestro ls --status bogus-status-long-name", status.err),
					section("maestro ls --status, its value holding a tab", tabbed.err),
					section("maestro ls one two three, an argument error", usage.err),
					section(
						"maestro resume, after an edit that keeps a finished step",
						beforeAnnouncement(resumed.err),
					),
					section(
						"maestro perform, refused with diagnostics at a long and a short location",
						refused.err,
					),
					section(
						"maestro, with no command: the first lines of a long error",
						bare.err.split("\n").slice(0, 6).join("\n"),
					),
				],
			);
		});
	});

	test("a diagnostic renders as its severity word and message, led by its file location, then the hint", () => {
		const d = { code: "X.y", message: "m", hint: "h" } as const;
		const plain = { color: false, columns: 0 };
		expect(renderDiagnostic({ ...d, severity: "error" }, plain)).toBe(
			"error: m\n  h",
		);
		expect(renderDiagnostic({ ...d, severity: "warning" }, plain)).toBe(
			"warning: m\n  h",
		);
		expect(
			renderDiagnostic(
				{ ...d, severity: "error", source: { file: "c.yaml", line: 12 } },
				plain,
			),
		).toBe("c.yaml:12: error: m\n  h");
		expect(
			renderDiagnostic(
				{
					code: "CFG.yaml",
					severity: "error",
					message: "bad yaml",
					hint: "h",
					source: { file: "/w/c.yaml", line: 3 },
				},
				plain,
			),
		).toBe("/w/c.yaml:3: error: bad yaml\n  h");
	});

	test("ls lists a concert's node instances in graph order, one node's expansions by their first event, whatever order the record holds them", async () => {
		const w = await world();
		const id = idOf(
			await w.call(["perform", join(GOLDEN, "fanout-fanin-loop.json")]),
		);
		const drafts = async () =>
			json(await w.call(["ls", id, "--json"])).instances.flatMap(
				(i: { node: string; expansion: string }) =>
					i.node === "topics/draft" ? [i.expansion] : [],
			);
		const first = await drafts();
		expect(first).toHaveLength(3);
		const db = new Database(join(w.root, "data/maestro/record.db"));
		db.run(
			"UPDATE instances SET rowid = rowid + 100 WHERE node = 'topics/draft' AND expansion = ?",
			[first[0] ?? ""],
		);
		db.close();
		expect(await drafts()).toEqual(first);
	});

	test("ls <concert> --json contains only the concert row, metrics, step rows and pending nodes", async () => {
		const w = await world();
		const notes = { Lessons: ["keep the listing small"] };
		const host: Host = {
			...hostOf({
				...ECHO,
				metrics: { tokens_in: 12, tokens_out: 3, cost: 7 },
				enrichment: { report: { summary: "full report" } },
			}),
			text: { notes: () => notes, report: () => ({ summary: "full report" }) },
		};
		const first = await w.call(["perform", ...GREET], { hosts: [host] });
		expect(first.code).toBe(0);
		const previous = idOf(first);
		const encore = await w.call(
			[
				"encore",
				previous,
				"Improve it",
				"-c",
				"concurrency=2",
				"--tour",
				"listing",
				"--title",
				"small listing",
			],
			{ hosts: [host] },
		);
		expect(encore.code).toBe(0);
		const id = idOf(encore);
		const shown = await w.call(["ls", id, "--json"], { hosts: [host] });
		expect(shown.code).toBe(0);
		expect(shown.err).toBe("");
		const doc = json(shown);
		expect(Object.keys(doc).sort()).toEqual(
			[...LIST_ROW, "metrics", "instances", "pending"].sort(),
		);
		expect(doc).toMatchObject({
			id,
			short: shortOf(id),
			status: "ok",
			pack: "demo",
			composition: "greet",
			workspace: "ws",
			tour: "listing",
			title: "small listing",
			encoreOf: previous,
			metrics: { tokens_in: 12, tokens_out: 3, cost: 7 },
			tokens: 27,
			notes: { Lessons: 1 },
		});
		expect(doc.instances.map((row: { name: string }) => row.name)).toEqual([
			"first",
			"helpers_exclaim",
			"shape",
			"echo/echo",
		]);
		const step = doc.instances.find(
			(row: { name: string }) => row.name === "echo/echo",
		);
		expect(Object.keys(step).sort()).toEqual(
			[
				"name",
				"node",
				"kind",
				"expansion",
				"status",
				"stale",
				"startedAt",
				"settledAt",
				"elapsedMs",
				"tokens",
				"notes",
			].sort(),
		);
		expect(step).toMatchObject({
			name: "echo/echo",
			node: "echo/echo",
			expansion: "",
			status: "ok",
			stale: false,
			startedAt: expect.any(Number),
			settledAt: expect.any(Number),
			elapsedMs: expect.any(Number),
			tokens: 27,
			notes,
		});
		const code = doc.instances.find(
			(row: { name: string }) => row.name === "shape",
		);
		expect(Object.keys(code).sort()).toEqual(
			[
				"name",
				"node",
				"kind",
				"expansion",
				"status",
				"stale",
				"startedAt",
				"settledAt",
				"elapsedMs",
				"tokens",
			].sort(),
		);
	});

	test("ls counts notes from instances when the stored note counts are damaged", async () => {
		const w = await world();
		const host: Host = {
			...hostOf({
				...ECHO,
				enrichment: { report: { summary: "full report" } },
			}),
			text: {
				notes: () => ({ Lessons: ["check the inputs", "keep the result"] }),
			},
		};
		const deps = { hosts: [host] };
		const id = idOf(await w.call(["perform", ...GREET], deps));
		using db = new Database(join(w.env.XDG_DATA_HOME, "maestro/record.db"));
		db.run("UPDATE concerts SET notes = ? WHERE id = ?", ["{", id]);

		const listed = await w.call(["ls", "--json"], deps);
		expect(listed.code).toBe(0);
		expect(json(listed)).toMatchObject([{ id, notes: { Lessons: 2 } }]);
	});

	test("ls --json and ls <concert> --json give a failed or rejected concert its reason and resultNode, and null while running or when ok", async () => {
		const w = await world();
		const perform = async (echo: object) =>
			idOf(
				await w.call(["perform", ...GREET, "--tour", "verdicts"], {
					hosts: [hostOf(echo)],
				}),
			);
		const failed = await perform({ outcome: "failed", reason: "flaky" });
		const rejected = await perform({
			outcome: "rejected",
			reason: "not ready",
			outputs: { text: "draft" },
		});
		const ok = await perform(ECHO);
		const live = await held(w, ["perform", ...GREET, "--tour", "verdicts"]);
		try {
			const running = json(
				await w.call(["ls", "--status", "running", "--json"]),
			)[0].id;
			const expected = [
				{
					id: failed,
					status: "failed",
					reason: "flaky",
					resultNode: "echo/echo",
				},
				{
					id: rejected,
					status: "rejected",
					reason: "not ready",
					resultNode: "echo/echo",
				},
				{ id: ok, status: "ok", reason: null, resultNode: null },
				{ id: running, status: "running", reason: null, resultNode: null },
			];
			const byId = (rows: { id: string }[]) =>
				expected.map((want) => rows.find((r) => r.id === want.id));
			expect(byId(json(await w.call(["ls", "--json"])))).toMatchObject(
				expected,
			);
			expect(
				byId(json(await w.call(["ls", "--tour", "verdicts", "--json"]))),
			).toMatchObject(expected);
			const singles = await Promise.all(
				expected.map((want) => w.call(["ls", want.id, "--json"])),
			);
			expect(singles.map((s) => s.code)).toEqual([0, 0, 0, 0]);
			expect(singles.map(json)).toMatchObject(expected);
		} finally {
			live.finish();
			await live.running;
		}
	});

	test("ls --json and ls <concert> --json give a cancelled concert its reason and a null resultNode", async () => {
		const w = await world();
		const id = idOf(
			await w.call(["perform", ...GREET], {
				hosts: [
					hostOf(ECHO, {
						steps: {
							first: () => {
								setTimeout(() => process.emit("SIGINT"), 20);
								return new Promise<never>(() => {});
							},
						},
					}),
				],
			}),
		);
		const row = json(await w.call(["ls", id, "--json"]));
		expect(row.resultNode).toBeNull();
		expect(typeof row.reason).toBe("string");
		expect(json(await w.call(["ls", "--json"]))).toMatchObject([
			{ id, reason: row.reason, resultNode: null },
		]);
	});

	test("ls <concert> --json keeps each step row's own reason when it differs from the concert's", async () => {
		const w = await world();
		const file = join(await scratch(), "differing-reasons.ts");
		await Bun.write(
			file,
			`import { code, composition, reject, Text } from "@maestro/sdk";

export function step() {
	return reject("step rejected");
}

export function verdict(inputs: { ok: boolean }) {
	return inputs.ok ? { text: "ok" } : reject("verdict rejected");
}

export const differingReasons = composition(
	"differing_reasons",
	{ examples: [{}] },
	() => {
		const first = code(step, { out: { text: Text() } });
		return code(verdict, {
			in: { ok: first.ok },
			out: { text: Text() },
			tolerate: "rejected",
		});
	},
);
`,
		);
		const performed = await w.call(["perform", file]);
		expect(performed.code).toBe(3);
		const id = idOf(performed);
		const listed = json(await w.call(["ls", "--json"]));
		expect(listed.find((r: { id: string }) => r.id === id)).toMatchObject({
			id,
			status: "rejected",
			reason: "verdict rejected",
			resultNode: "verdict",
		});
		const doc = json(await w.call(["ls", id, "--json"]));
		expect(doc).toMatchObject({
			id,
			status: "rejected",
			reason: "verdict rejected",
			resultNode: "verdict",
		});
		expect(doc.instances).toMatchObject([
			{ node: "step", status: "rejected", reason: "step rejected" },
			{ node: "verdict", status: "rejected", reason: "verdict rejected" },
		]);
	});

	async function loopFanConcert() {
		const w = await world();
		const done = {
			outcome: "ok",
			outputs: { text: "done" },
			enrichment: { summary: "reviewed" },
		} as const;
		const host: Host = {
			...fakeHost({
				steps: {
					init: [done],
					"rounds/fan/worker": [done],
					"rounds/finish": [done],
				},
			}),
			text: { report: (e) => ({ summary: e.summary }) },
		};
		const performed = await w.call(["perform", join(FIXTURES, "loop-fan.ts")], {
			hosts: [host],
		});
		expect(performed.code).toBe(0);
		return { w, host, id: idOf(performed) };
	}

	test.each([
		["checked", ""],
		["claimed", ", flag: true"],
	] as const)(
		"ls --trace follows %s loop state back through earlier rounds of a failure",
		async (basis, literal) => {
			const w = await repoWorld();
			const file = join(w.cwd, "retry.ts");
			await Bun.write(
				file,
				`import { Bool, code, composition, loop, not, reject } from "@maestro/sdk";
			import { check, fresh } from "@maestro/host-repo-sdk";
			export const copy = ({ value, flag = true }) => ({ value: value && flag });
			export function retry({ value }) {
				if (value) return reject("try again", { value: false });
				throw new Error("cannot retry");
			}
			export const flow = composition("retry", { examples: [{}] }, () => {
				const signal = check(fresh(), { run: "true" }, { label: "signal" });
				const init = code(copy, { in: { value: signal.ok${literal} }, out: { value: Bool() } });
				return loop.doWhile(r => not(r.ok), {
					label: "rounds", init, max: 2, tolerate: "rejected",
					step: state => code(retry, {
						in: { value: state.out.value }, out: { value: Bool() },
					}),
				});
			});`,
			);
			const performed = await w.call(["perform", file]);
			expect(performed.code).toBe(1);
			const id = idOf(performed);
			const plain = await w.call(["ls", id, "--json"]);
			expect(plain.code).toBe(0);
			const traced = await w.call(["ls", id, "--trace", "--json"]);
			expect(traced.code).toBe(0);
			const rows = json(plain).instances;
			const expected = ["signal", "rounds[0]/retry", "rounds[1]/retry"].map(
				(name) => ({
					...rows.find((row: { name: string }) => row.name === name),
					name,
					basis: name === "signal" ? "checked" : basis,
				}),
			);
			expect(json(traced)).toMatchObject({
				id,
				status: "failed",
				steps: expected,
			});
			expect(
				json(traced).steps.map((row: { status: string }) => row.status),
			).toEqual(["ok", "rejected", "failed"]);
		},
	);

	test.each([
		[true, 0, "ok", "ok", "checked"],
		[false, 3, "rejected", "skipped", "claimed"],
	] as const)(
		"ls --trace classes a result guarded by %s according to whether it ran",
		async (pass, exit, status, stepStatus, basis) => {
			const w = await world();
			const file = join(w.cwd, "guard.ts");
			await Bun.write(
				file,
				`import { Bool, code, composition } from "@maestro/sdk";
			import { hostNode } from "@maestro/sdk/host";
			export const finish = () => ({});
			export const flow = composition("guard", { examples: [{}] }, () => {
				const decision = hostNode("fake.task", { label: "decision", out: { pass: Bool() } });
				return code(finish, { when: decision.out.pass, tolerate: "rejected" });
			});`,
			);
			const hosts = [
				fakeHost({
					steps: { decision: [{ outcome: "ok", outputs: { pass } }] },
				}),
			];
			const performed = await w.call(["perform", file], { hosts });
			expect(performed.code, performed.err).toBe(exit);
			const id = idOf(performed);
			const traced = await w.call(["ls", id, "--trace", "--json"], { hosts });
			expect(traced.code).toBe(0);
			expect(json(traced)).toMatchObject({
				id,
				status,
				steps: [
					{ name: "decision", status: "ok", basis: "claimed" },
					{ name: "finish", status: stepStatus, basis },
				],
			});
		},
	);

	test.each([
		[1, "fan"],
		[2, "fan[0]/work"],
	] as const)(
		"ls --trace classes the failure with an item bound of %i by the supplied items",
		async (bound, cause) => {
			const w = await world();
			const file = join(w.cwd, "items.ts");
			await Bun.write(
				file,
				`import { code, composition, iter, List, Text } from "@maestro/sdk";
				export const items = ({ values }) => ({ values });
				export function work({ item }) { throw new Error("cannot work on " + item); }
				export const flow = composition("items", { examples: [{}] }, () => {
					const list = code(items, { in: { values: ["eu", "us"] }, out: { values: List(Text()) } });
					return iter.map(list.out.values, item => code(work, { in: { item } }), { label: "fan", max: ${bound}, onError: "stop" });
				});`,
			);
			const performed = await w.call(["perform", file]);
			expect(performed.code, performed.err).toBe(1);
			const id = idOf(performed);
			const traced = await w.call(["ls", id, "--trace", "--json"]);
			expect(traced.code).toBe(0);
			expect(json(traced)).toMatchObject({
				id,
				status: "failed",
				steps: [{ name: cause, status: "failed", basis: "claimed" }],
			});
		},
	);

	test.each([
		["lane", "agent.out.lane", "checked"],
		["session", "agent.out.session", "checked"],
		["outcome", "agent.ok", "claimed"],
		["settled session", "firstOk([agent.out.session]).out.value", "claimed"],
	] as const)(
		"ls --trace distinguishes the agent's %s from the changeset it produces",
		async (_read, value, basis) => {
			const w = await repoWorld(SMOKE_RUNTIME("stub"));
			const file = join(w.cwd, "review.ts");
			await Bun.write(
				file,
				`import { code, composition, firstOk } from "@maestro/sdk";
			import { changeset, fresh, seat } from "@maestro/host-repo-sdk";
			export const finish = () => ({});
			export const flow = composition("review", { examples: [{}] }, () => {
				const agent = seat("smoke")({ label: "review", lane: fresh(), task: "Review" });
				const patch = changeset(agent.out.lane);
				return code(finish, { in: { value: ${value}, patch: patch.out.changeset } });
			});`,
			);
			const performed = await w.call(["perform", file]);
			expect(performed.code, performed.err).toBe(0);
			const id = idOf(performed);
			const traced = await w.call(["ls", id, "--trace", "--json"]);
			expect(traced.code).toBe(0);
			expect(json(traced)).toMatchObject({
				id,
				status: "ok",
				steps: [
					{ name: "review", status: "ok", basis: "claimed" },
					{ name: "finish", status: "ok", basis },
				],
			});
		},
	);

	test.each([
		["kept", [], "claimed"],
		["rerun", ["--from", "signal"], "checked"],
	] as const)(
		"ls --trace classes a resumed result when its inputs were %s",
		async (attempt, args, basis) => {
			const w = await repoWorld();
			const host = fakeHost({
				steps: {
					gate: [
						{ outcome: "rejected", reason: "try again" },
						{ outcome: "ok", outputs: {} },
					],
				},
			});
			const file = join(w.cwd, "review.ts");
			await Bun.write(
				file,
				`import { Bool, code, composition } from "@maestro/sdk";
			import { check, fresh } from "@maestro/host-repo-sdk";
			import { hostNode } from "@maestro/sdk/host";
			export const copy = ({ value }) => ({ value });
			export const flow = composition("review", { examples: [{}] }, () => {
				const signal = check(fresh(), { run: "true" }, { label: "signal" });
				const kept = code(copy, { label: "kept", in: { value: signal.ok }, out: { value: Bool() } });
				const gate = hostNode("fake.task", { label: "gate", in: { value: kept.out.value } });
				return code(copy, { label: "result", when: gate.ok, in: { value: kept.out.value }, out: { value: Bool() } });
			});`,
			);
			const hosts = [repoHost({ harnesses: [] }), host];
			const performed = await w.call(["perform", file], { hosts });
			expect(performed.code).toBe(3);
			const id = idOf(performed);
			const resumed = await w.call(["resume", id, ...args], { hosts });
			expect(resumed.code, resumed.err).toBe(0);
			const traced = await w.call(["ls", id, "--trace", "--json"], { hosts });
			expect(traced.code).toBe(0);
			expect(traced.err).toBe("");
			expect(json(traced)).toMatchObject({
				id,
				status: "ok",
				steps: [
					{ name: "signal", status: "ok", basis: "checked" },
					{ name: "gate", status: "ok", basis: "claimed" },
					{ name: "result", status: "ok", basis },
				],
			});
			const shown = await w.call(["ls", id, "--trace"], { hosts });
			expect(shown.code).toBe(0);
			expect(/^warning:/m.test(shown.err)).toBe(attempt === "kept");
		},
	);

	test("ls --trace shows a rejected release, then its resume, as transcripts/ls-trace.txt shows", async () => {
		const w = await repoWorld();
		const file = join(w.cwd, "release.ts");
		await Bun.write(
			file,
			`import { approval, Bool, code, composition, reject, Text } from "@maestro/sdk";
			import { check, fresh } from "@maestro/host-repo-sdk";
			import { hostNode } from "@maestro/sdk/host";
			export const review = () => reject("the notes miss a fix");
			export const publish = ({ channel }) => ({ channel });
			export const flow = composition("release", { examples: [{}] }, () => {
				const tested = check(fresh(), { run: "true" }, { label: "release_check" });
				const notes = hostNode("fake.task", { label: "notes", in: { tested: tested.ok } });
				const reviewed = code(review, { in: { notes: notes.ok } });
				const pick = approval("Publish the release?", {
					label: "publish", tolerate: "rejected",
					in: { reviewed: reviewed.ok }, answer: ["stable", "beta"],
				});
				return code(publish, { label: "published", in: { channel: pick.out.answer }, out: { channel: Text() } });
			});`,
		);
		const hosts = [repoHost({ harnesses: [] }), fakeHost()];
		const held = async (args: string[], ruling: string[]) => {
			const running = w.call(args, { hosts });
			const open = async () => json(await w.call(["approval", "--json"]))[0];
			await until(async () => Boolean(await open()), 5000);
			const { concert } = await open();
			await w.call(["approval", concert, ...ruling]);
			const { code } = await running;
			return { concert, code };
		};
		const sections = await fixed(async () => {
			const drawn: Section[] = [];
			const show = async (moment: string, columns: number, id: string) => {
				const name = `maestro ls <concert> --trace, ${moment}, ${columns} columns`;
				const over = { env: { HOME: w.root }, hosts };
				drawn.push(await w.section(name, columns, ["ls", id, "--trace"], over));
			};
			const reason =
				"Two upheld findings are fixed on main first, then ask again";
			const rejected = await held(["perform", file], ["reject", reason]);
			expect(rejected.code).toBe(3);
			const id = rejected.concert;
			await show("its approval rejected", 100, id);
			await show("its approval rejected", 50, id);
			const resumed = await held(["resume", id], ["ok", "beta"]);
			expect(resumed.code).toBe(0);
			await show("resumed and approved", 100, id);
			const traced = await w.call(["ls", id, "--trace", "--json"], { hosts });
			drawn.push({
				name: "the shape of maestro ls <concert> --trace --json",
				columns: 100,
				shown: shapeOf(json(traced)).join("\n"),
			});
			return drawn;
		});
		await transcript(
			new URL("./transcripts/ls-trace.txt", import.meta.url),
			sections,
		);
	});

	test("ls --trace shows an unclassified host kind without leaking reserved host fields", async () => {
		const w = await world();
		const host: Host = {
			...hostOf({
				outcome: "failed",
				reason: "tool unavailable",
				enrichment: { profile: "review" },
			}),
			text: {
				actorFields: () => ({
					profile: "review",
					basis: "checked",
					answer: "forged",
				}),
			},
		};
		const hosts = [host];
		const performed = await w.call(["perform", ...GREET], { hosts });
		expect(performed.code).toBe(1);
		const id = idOf(performed);
		const listed = await w.call(["ls", id, "--json"], { hosts });
		expect(
			json(listed).instances.filter(
				(row: object) =>
					Object.hasOwn(row, "basis") || Object.hasOwn(row, "answer"),
			),
		).toEqual([]);
		const traced = await w.call(["ls", id, "--trace", "--json"], { hosts });
		expect(traced.code).toBe(0);
		const cause = json(traced).steps.find(
			(row: { name: string }) => row.name === "echo/echo",
		);
		expect(cause).toMatchObject({
			status: "failed",
			basis: "claimed",
			profile: "review",
		});
		expect(cause).not.toHaveProperty("answer");
	});

	test("ls <concert> --json gives each instance its recorded node kind", async () => {
		const { w, host, id } = await loopFanConcert();
		const shown = await w.call(["ls", id, "--json"], { hosts: [host] });
		expect(shown.code).toBe(0);
		expect(json(shown).instances).toMatchObject([
			{ node: "init", kind: "fake.task" },
			{ node: "rounds", kind: "loop" },
			{ node: "rounds/fan", kind: "parMap" },
			{ node: "rounds/fan/worker", kind: "fake.task" },
			{ node: "rounds/fan/worker", kind: "fake.task" },
			{ node: "rounds/firstOk", kind: "code" },
			{ node: "rounds/firstOk_text", kind: "code" },
			{ node: "rounds/finish", kind: "fake.task" },
			{ node: "rounds/finish_not", kind: "code" },
		]);
		expect(json(shown).pending).toEqual([]);
	});

	test("ls <concert> --json lists uninstantiated nodes in layout order with after, or an empty array", async () => {
		const w = await world();
		const failed = await w.call(["perform", join(FIXTURES, "loop-fan.ts")]);
		expect(failed.code).toBe(1);
		const partial = await w.call(["ls", idOf(failed), "--json"]);
		expect(partial.code).toBe(0);
		const doc = json(partial);
		expect(doc.instances).toMatchObject([
			{ node: "init", status: "failed" },
			{ node: "rounds", status: "skipped" },
		]);
		expect(doc.pending).toEqual([
			{ id: "rounds/fan", kind: "parMap", after: "rounds" },
			{ id: "rounds/fan/worker", kind: "fake.task", after: "rounds/fan" },
			{ id: "rounds/firstOk", kind: "code", after: "rounds/fan/worker" },
			{ id: "rounds/firstOk_text", kind: "code", after: "rounds/firstOk" },
			{ id: "rounds/finish", kind: "fake.task", after: "rounds/firstOk_text" },
			{ id: "rounds/finish_not", kind: "code", after: "rounds/finish" },
		]);

		const completed = await w.call(["perform", ...GREET], {
			hosts: [hostOf()],
		});
		expect(completed.code).toBe(0);
		const shown = await w.call(["ls", idOf(completed), "--json"]);
		expect(shown.code).toBe(0);
		expect(json(shown).pending).toEqual([]);
	});

	test("ls <concert> --json orders pending nodes by layout with after naming the previous instance or pending node", async () => {
		const w = await world();
		const file = join(await scratch(), "mid-plan.json");
		const results = {
			type: "array",
			items: {
				type: "object",
				required: ["outcome"],
				additionalProperties: false,
				properties: {
					outcome: { enum: ["ok", "skipped", "rejected", "failed"] },
					value: { type: "object" },
					reason: { type: "string" },
				},
			},
		};
		const text = { type: "string" };
		await Bun.write(
			file,
			JSON.stringify({
				irVersion: "1.2",
				composition: { id: "mid-plan", version: "0.1.0", pack: "fixtures" },
				emitter: { name: "hand", version: "1" },
				scopes: [{ id: "panel", composition: "panel", ports: {} }],
				nodes: [
					{
						id: "fan",
						kind: "parMap",
						items: ["alpha"],
						cardinality: { exact: 1 },
						onError: "stop",
						inner: { item: text },
						out: { results },
						members: { result: "fan/draft" },
					},
					{
						id: "fan/draft",
						kind: "fake.task",
						in: { prompt: text },
						out: { text },
					},
					{
						id: "panel/consolidator",
						kind: "fake.task",
						in: { results },
						out: { text },
					},
					{
						id: "after",
						kind: "fake.task",
						in: { text },
						out: { text },
					},
					{
						id: "panel/report",
						kind: "fake.task",
						in: { text },
						out: { text },
					},
				],
				edges: [
					{
						kind: "data",
						from: { node: "fan", port: "item" },
						to: { node: "fan/draft", port: "prompt" },
					},
					{
						kind: "collect",
						from: { node: "fan", port: "results" },
						to: { node: "panel/consolidator", port: "results" },
					},
					{
						kind: "data",
						from: { node: "panel/consolidator", port: "text" },
						to: { node: "panel/report", port: "text" },
					},
					{
						kind: "data",
						from: { node: "panel/report", port: "text" },
						to: { node: "after", port: "text" },
					},
				],
				result: { node: "after" },
			}),
		);
		const host = fakeHost({
			steps: {
				"fan/draft": [
					{
						outcome: "ok",
						metrics: { tokens_in: 10 },
						outputs: { text: "alpha" },
					},
				],
			},
		});
		const performed = await w.call(["perform", file, "-c", "limits.tokens=5"], {
			hosts: [host],
		});
		expect(performed.code).toBe(1);
		const shown = await w.call(["ls", idOf(performed), "--json"]);
		expect(shown.code).toBe(0);
		const doc = json(shown);
		expect(doc.instances).toMatchObject([
			{ name: "fan", status: "failed" },
			{ name: "fan[alpha]/draft", status: "ok" },
		]);
		expect(doc.pending).toEqual([
			{
				id: "panel/consolidator",
				kind: "fake.task",
				after: "fan[alpha]/draft",
			},
			{ id: "panel/report", kind: "fake.task", after: "panel/consolidator" },
			{ id: "after", kind: "fake.task", after: "panel/report" },
		]);
	});

	test("ls <concert> --json lists a node once however many rounds lay it out, and none that ran in an earlier round", async () => {
		const w = await world();
		const ok = { outcome: "ok", outputs: { text: "t" } } as const;
		const host = fakeHost({
			steps: {
				seed: [{ ...ok, outcome: "rejected", reason: "no" }],
				"rounds/draft": [ok, { ...ok, metrics: { tokens_in: 10 } }],
				"rounds/check": [{ outcome: "rejected", reason: "no" }],
			},
		});
		const performed = await w.call(
			["perform", join(FIXTURES, "loop-two.ts"), "-c", "limits.tokens=5"],
			{
				hosts: [host],
			},
		);
		const doc = json(
			await w.call(["ls", idOf(performed), "--json"], { hosts: [host] }),
		);
		expect(doc.instances.map((i: { name: string }) => i.name)).toContain(
			"rounds[0]/check",
		);
		expect(doc.pending).toEqual([
			{ id: "rounds/fan/worker", kind: "fake.task", after: "rounds[0]/fan" },
			{ id: "after", kind: "fake.task", after: "rounds[1]/fan" },
		]);
	});

	test("ls <concert> --json gives after: null when a pending node comes first in the layout", async () => {
		const w = await world();
		const file = join(await scratch(), "first-pending.json");
		const text = { type: "string" };
		await Bun.write(
			file,
			JSON.stringify({
				irVersion: "1.2",
				composition: {
					id: "first-pending",
					version: "0.1.0",
					pack: "fixtures",
				},
				emitter: { name: "hand", version: "1" },
				scopes: [{ id: "panel", composition: "panel", ports: {} }],
				nodes: [
					{
						id: "panel/first",
						kind: "fake.task",
						in: { text },
						out: { text },
					},
					{
						id: "start",
						kind: "fake.task",
						out: { text },
					},
					{
						id: "panel/second",
						kind: "fake.task",
						in: { text },
						out: { text },
					},
					{
						id: "tail",
						kind: "fake.task",
						in: { text },
						out: { text },
					},
				],
				edges: [
					{
						kind: "data",
						from: { node: "start", port: "text" },
						to: { node: "panel/first", port: "text" },
					},
					{
						kind: "data",
						from: { node: "panel/first", port: "text" },
						to: { node: "panel/second", port: "text" },
					},
					{
						kind: "data",
						from: { node: "start", port: "text" },
						to: { node: "tail", port: "text" },
					},
				],
				result: { node: "tail" },
			}),
		);
		const host = fakeHost({
			steps: {
				start: [
					{
						outcome: "ok",
						metrics: { tokens_in: 10 },
						outputs: { text: "go" },
					},
				],
			},
		});
		const performed = await w.call(["perform", file, "-c", "limits.tokens=5"], {
			hosts: [host],
		});
		expect(performed.code).toBe(1);
		const shown = await w.call(["ls", idOf(performed), "--json"]);
		expect(shown.code).toBe(0);
		const doc = json(shown);
		expect(doc.instances).toMatchObject([{ name: "start", status: "ok" }]);
		expect(doc.pending).toEqual([
			{ id: "panel/first", kind: "fake.task", after: null },
			{ id: "panel/second", kind: "fake.task", after: "panel/first" },
			{ id: "tail", kind: "fake.task", after: "start" },
		]);
	});

	test("ls <concert> --json keeps the recorded node kind when a host's actor fields name a kind", async () => {
		const { w, host, id } = await loopFanConcert();
		const actor: Host = {
			...host,
			text: {
				...host.text,
				actorFields: () => ({
					kind: "assistant",
					status: "host",
					metrics: "host",
					profile: "reviewer",
				}),
				details: () => ({ kind: "assistant", profile: "other" }),
			},
		};
		const listing = await w.call(["ls", id, "--json"], { hosts: [actor] });
		expect(listing.code).toBe(0);
		const init = json(listing).instances.find(
			(i: { node: string }) => i.node === "init",
		);
		expect(init.kind).toBe("fake.task");
		expect(init.status).toBe("ok");
		expect(init).not.toHaveProperty("metrics");
		expect(init.profile).toBe("reviewer");
		expect(
			Object.keys(init).filter((key) => ["profile", "kind"].includes(key)),
		).toEqual(["profile", "kind"]);
		const detail = await w.call(["ls", id, "init", "--json"], {
			hosts: [actor],
		});
		expect(detail.code).toBe(0);
		expect(json(detail).kind).toBe("fake.task");
		expect(json(detail).status).toBe("ok");
		expect(json(detail).metrics).toEqual({});
		expect(json(detail).profile).toBe("reviewer");
		expect(listing.err).toBe("");
		expect(detail.err).toBe("");
	});

	test("ls JSON gives a running group a row and drops the reserved fields a host gives", async () => {
		const w = await world();
		const step = Promise.withResolvers<typeof ECHO>();
		const started = Promise.withResolvers<void>();
		const startedIds = new Set<string>();
		const base = fakeHost({
			steps: {
				init: [ECHO],
				"rounds/fan/worker": ({ id }) => {
					startedIds.add(id);
					if (startedIds.size === 2) started.resolve();
					return step.promise;
				},
			},
		});
		const reserved = { limits: "host", last: "host", repeats: "host" };
		const host: Host = {
			...base,
			running: ({ id }) => ({
				fields: { ...reserved, own: id },
				...(id.endsWith("[lens]/worker") && { usage: { tokens_out: 3 } }),
			}),
		};
		const performing = w.call(["perform", join(FIXTURES, "loop-fan.ts")], {
			hosts: [host],
		});
		await Promise.race([started.promise, performing]);
		const [{ id }] = json(await w.call(["ls", "--json"], { hosts: [host] }));
		const listed = await w.call(["ls", id, "--json"], { hosts: [host] });
		step.resolve(ECHO);
		await performing;

		expect(listed.code).toBe(0);
		const running = json(listed).instances.filter(
			(i: { status: string }) => i.status === "running",
		);
		const row = (name: string, tokens: number) => ({
			name,
			tokens,
			limits: {},
			last: { at: expect.any(Number), kind: "running", text: "" },
			repeats: null,
			own: name,
		});
		expect(running).toMatchObject([
			row("rounds", 0),
			row("rounds[0]/fan", 0),
			row("rounds[0]/fan[lens]/worker", 15),
			row("rounds[0]/fan[risk]/worker", 0),
		]);
	});

	test("ls shows live activity when the installed packs folder cannot be listed", async () => {
		const w = await world();
		const live = await held(w, ["perform", ...GREET], { block: false });
		const hosts = [{ ...live.host, running: () => RUNNING_READ }];
		const packs = join(w.env.XDG_DATA_HOME, "maestro/packs");
		try {
			const [{ id }] = json(await w.call(["ls", "--json"], { hosts }));
			await rm(packs, { force: true, recursive: true });
			await Bun.write(packs, "not a directory");
			const listed = await w.call(["ls", id, "--json"], { hosts });
			expect(listed.code).toBe(0);
			expect(json(listed).instances).toContainEqual(
				expect.objectContaining({
					name: "first",
					status: "running",
					files: 12,
				}),
			);
		} finally {
			await rm(packs, { force: true, recursive: true });
			live.finish();
			await live.running;
		}
	});

	test("ls JSON drops actor fields reserved for either instance document even when absent", async () => {
		const { w, host, id } = await loopFanConcert();
		const actor: Host = {
			...host,
			text: {
				...host.text,
				actorFields: () => ({
					name: "host",
					node: "host",
					expansion: "host",
					status: "host",
					stale: "host",
					startedAt: "host",
					settledAt: "host",
					elapsedMs: "host",
					tokens: "host",
					reason: "host",
					kind: "host",
					notes: "host",
					metrics: "host",
					report: "host",
					outputs: "host",
					inputs: "host",
					artifacts: "host",
					limits: "host",
					last: "host",
					repeats: "host",
				}),
			},
		};
		const listing = await w.call(["ls", id, "--json"], { hosts: [actor] });
		expect(listing.code).toBe(0);
		const init = json(listing).instances[0];
		expect(init).toMatchObject({
			name: "init",
			node: "init",
			expansion: "",
			status: "ok",
			stale: false,
			startedAt: expect.any(Number),
			settledAt: expect.any(Number),
			elapsedMs: expect.any(Number),
			tokens: 0,
			kind: "fake.task",
		});
		for (const key of [
			"reason",
			"notes",
			"metrics",
			"report",
			"outputs",
			"inputs",
			"artifacts",
			"limits",
			"last",
			"repeats",
		])
			expect(init).not.toHaveProperty(key);
		const detail = await w.call(["ls", id, "init", "--json"], {
			hosts: [actor],
		});
		expect(detail.code).toBe(0);
		expect(json(detail)).toMatchObject({
			name: "init",
			node: "init",
			expansion: "",
			status: "ok",
			stale: false,
			startedAt: expect.any(Number),
			settledAt: expect.any(Number),
			elapsedMs: expect.any(Number),
			tokens: 0,
			kind: "fake.task",
			metrics: {},
			report: { summary: "reviewed" },
			outputs: { text: "done" },
			inputs: {},
		});
		for (const key of ["reason", "notes", "artifacts"])
			expect(json(detail)).not.toHaveProperty(key);
	});

	test("ls instance JSON drops host details reserved for either document or held by its actor", async () => {
		const { w, host, id } = await loopFanConcert();
		const actor: Host = {
			...host,
			text: {
				...host.text,
				actorFields: () => ({ profile: "reviewer" }),
				details: () => ({
					name: "host",
					node: "host",
					expansion: "host",
					status: "host",
					stale: "host",
					startedAt: "host",
					settledAt: "host",
					elapsedMs: "host",
					tokens: "host",
					reason: "host",
					kind: "host",
					notes: "host",
					metrics: "host",
					report: "host",
					outputs: "host",
					inputs: "host",
					artifacts: "host",
					profile: "other",
					session: "session-1",
				}),
			},
		};
		const shown = await w.call(["ls", id, "init", "--json"], {
			hosts: [actor],
		});
		expect(shown.code).toBe(0);
		const detail = json(shown);
		expect(detail).toMatchObject({
			name: "init",
			node: "init",
			expansion: "",
			status: "ok",
			stale: false,
			startedAt: expect.any(Number),
			settledAt: expect.any(Number),
			elapsedMs: expect.any(Number),
			tokens: 0,
			kind: "fake.task",
			metrics: {},
			report: { summary: "reviewed" },
			outputs: { text: "done" },
			inputs: {},
			profile: "reviewer",
			session: "session-1",
		});
		for (const key of ["reason", "notes", "artifacts"])
			expect(detail).not.toHaveProperty(key);
		expect(shown.err).toBe("");
	});

	test("ls JSON keeps row and detail field order when host keys do not collide", async () => {
		const { w, host, id } = await loopFanConcert();
		const actor: Host = {
			...host,
			text: {
				...host.text,
				actorFields: () => ({ harness: "fake", profile: "reviewer" }),
				details: () => ({ session: "session-1" }),
			},
		};
		const listing = await w.call(["ls", id, "--json"], { hosts: [actor] });
		expect(listing.code).toBe(0);
		const init = json(listing).instances.find(
			(i: { node: string }) => i.node === "init",
		);
		expect(Object.keys(init)).toEqual([
			"name",
			"node",
			"expansion",
			"status",
			"stale",
			"startedAt",
			"settledAt",
			"elapsedMs",
			"tokens",
			"harness",
			"profile",
			"kind",
		]);
		const shown = await w.call(["ls", id, "init", "--json"], {
			hosts: [actor],
		});
		expect(shown.code).toBe(0);
		expect(Object.keys(json(shown))).toEqual([
			"name",
			"node",
			"expansion",
			"status",
			"stale",
			"startedAt",
			"settledAt",
			"elapsedMs",
			"tokens",
			"harness",
			"profile",
			"kind",
			"metrics",
			"report",
			"outputs",
			"inputs",
			"session",
		]);
		expect(json(shown)).toMatchObject({
			metrics: {},
			report: { summary: "reviewed" },
			outputs: { text: "done" },
			inputs: {},
		});
	});

	test("ls <concert> <instance> --json gives the same node kind as its listing row", async () => {
		const { w, host, id } = await loopFanConcert();
		const listing = await w.call(["ls", id, "--json"], { hosts: [host] });
		expect(listing.code).toBe(0);
		const instances = json(listing).instances;
		for (const [name, kind] of [
			["rounds", "loop"] as const,
			["rounds[0]/fan", "parMap"] as const,
			["rounds[0]/fan[lens]/worker", "fake.task"] as const,
			["rounds[0]/firstOk", "code"] as const,
		]) {
			const row = instances.find((i: { name: string }) => i.name === name);
			const result = await w.call(["ls", id, name, "--json"], {
				hosts: [host],
			});
			expect(result.code).toBe(0);
			expect(json(result).kind).toBe(kind);
			expect(row.kind).toBe(kind);
		}
	});

	test("ls --json names each instance as ls <concert> <instance> takes it, including a fan-out inside a loop", async () => {
		const { w, host, id } = await loopFanConcert();
		const result = await w.call(["ls", id, "--json"], { hosts: [host] });
		expect(result.code).toBe(0);
		const doc = json(result);
		const workers = doc.instances.filter(
			(i: { node: string }) => i.node === "rounds/fan/worker",
		);
		expect(
			workers.map((i: { expansion: string }) => i.expansion).sort(),
		).toEqual(["[0][lens]", "[0][risk]"]);
		for (const name of [
			"rounds[0]/fan[lens]/worker",
			"rounds[0]/fan[risk]/worker",
		]) {
			const detail = json(
				await w.call(["ls", id, name, "--json"], { hosts: [host] }),
			);
			expect(detail.report).toEqual({ summary: "reviewed" });
			expect(detail.outputs).toEqual({ text: "done" });
		}
		expect(workers.map((i: { name: string }) => i.name).sort()).toEqual([
			"rounds[0]/fan[lens]/worker",
			"rounds[0]/fan[risk]/worker",
		]);
		// The two parallel workers sit together at graph position 3, in either order;
		// every other instance keeps its graph order.
		expect(
			doc.instances.slice(3, 5).map((i: { node: string }) => i.node),
		).toEqual(["rounds/fan/worker", "rounds/fan/worker"]);
		expect(
			doc.instances.filter(
				(i: { node: string }) => i.node !== "rounds/fan/worker",
			),
		).toMatchObject([
			{ node: "init", name: "init" },
			{ node: "rounds", name: "rounds" },
			{ node: "rounds/fan", name: "rounds[0]/fan" },
			{ node: "rounds/firstOk", name: "rounds[0]/firstOk" },
			{ node: "rounds/firstOk_text", name: "rounds[0]/firstOk_text" },
			{ node: "rounds/finish", name: "rounds[0]/finish" },
			{ node: "rounds/finish_not", name: "rounds[0]/finish_not" },
		]);
		const reports = await w.call(["ls", "--report", "summary", "--json"], {
			hosts: [
				{
					...host,
					text: {
						...host.text,
						reportFields: { summary: "What the step did" },
					},
				},
			],
		});
		expect(reports.code).toBe(0);
		expect(
			json(reports)
				.filter((item: { node: string }) => item.node === "rounds/fan/worker")
				.map((item: { concert: string; instance: string }) => [
					item.concert,
					item.instance,
				])
				.sort(),
		).toEqual([
			[id, "rounds[0]/fan[lens]/worker"],
			[id, "rounds[0]/fan[risk]/worker"],
		]);
	});

	test("ls --json accepts an instance name from the listing and details only that named instance", async () => {
		const { w, host, id } = await loopFanConcert();
		const doc = json(await w.call(["ls", id, "--json"], { hosts: [host] }));
		const worker = doc.instances.find(
			(i: { node: string; expansion: string }) =>
				i.node === "rounds/fan/worker" && i.expansion === "[0][lens]",
		);
		expect(worker.name).toBe("rounds[0]/fan[lens]/worker");
		const result = await w.call(["ls", id, worker.name, "--json"], {
			hosts: [host],
		});
		expect(result.code).toBe(0);
		const detail = json(result);
		expect(detail).toMatchObject(worker);
		expect(detail.report).toEqual({ summary: "reviewed" });
		expect(detail.outputs).toEqual({ text: "done" });
	});

	test("ls <concert> <instance> --json gives an instance's wired inputs, and leaves the field out for one that has none", async () => {
		const w = await world();
		const id = idOf(
			await w.call(["perform", join(GOLDEN, "fanout-fanin-loop.json")]),
		);
		const instances = json(await w.call(["ls", id, "--json"])).instances;
		const detail = async (node: string) => {
			const { name } = instances.find((i: { node: string }) => i.node === node);
			return json(await w.call(["ls", id, name, "--json"]));
		};
		expect((await detail("topics/draft")).inputs).toEqual({
			prompt: expect.any(String),
		});
		expect(await detail("topics")).not.toHaveProperty("inputs");
	});

	test("ls shows the disk a concert held as it settled, and none for one the record holds no size for", async () => {
		const w = await world();
		let usage = 2048;
		const host = hostOf(ECHO, { usage: () => usage });
		const id = idOf(await w.call(["perform", ...GREET], { hosts: [host] }));
		const diskUse = async () =>
			json(await w.call(["ls", "--json"], { hosts: [host] }))[0].diskUse;
		const settled = await diskUse();
		expect(settled).toBeGreaterThanOrEqual(2048);
		expect((await w.call(["ls"], { hosts: [host] })).out).toMatch(
			/ok\s.*\s-\s+2\.\d KiB$/m,
		);
		await Bun.write(
			join(w.env.XDG_DATA_HOME, "maestro/concerts", id, "artifacts/a.txt"),
			"x".repeat(100),
		);
		usage = 0;
		expect(await diskUse()).toBe(settled);
		unmeasured(w, id);
		expect(await diskUse()).toBeUndefined();
		expect((await w.call(["ls"], { hosts: [host] })).out).toMatch(
			/ok\s.*\s-\s+-$/m,
		);
	});

	test("ls gives no disk size for a concert a host cannot measure again as an encore of it settles", async () => {
		const w = await world();
		let refused: string | undefined;
		const host = hostOf(ECHO, {
			usage: (id: string) => {
				if (id === refused) throw new Error("usage unavailable");
				return 2048;
			},
		});
		const deps = { hosts: [host] };
		const first = idOf(await w.call(["perform", ...GREET], deps));
		const sizes = async () =>
			json(await w.call(["ls", "--json"], deps)).map(
				(r: { id: string; diskUse?: number }) => [r.id, r.diskUse],
			);
		expect(await sizes()).toEqual([[first, expect.any(Number)]]);
		refused = first;
		const encore = idOf(
			await w.call(
				["encore", first, "Improve it", "-c", "concurrency=2"],
				deps,
			),
		);
		expect(await sizes()).toEqual([
			[encore, expect.any(Number)],
			[first, undefined],
		]);
	});

	test("a host that cannot drop a concert's work as it settles leaves its outcome and keeps its disk use", async () => {
		const w = await world();
		const host = hostOf(ECHO, {
			usage: () => 2048,
			dropWork: () => Promise.reject(new Error("EBUSY")),
		});
		const performed = await w.call(["perform", ...GREET], { hosts: [host] });
		expect(performed.code).toBe(0);
		const [row] = json(await w.call(["ls", "--json"], { hosts: [host] }));
		expect(row).toMatchObject({ status: "ok" });
		expect(row.diskUse).toBeGreaterThanOrEqual(2048);
	});

	test.skipIf(process.getuid?.() === 0)(
		"ls has no disk size when a settling concert's directory cannot be read",
		async () => {
			const w = await world();
			let blockedDir: string | undefined;
			const host = hostOf(ECHO, {
				usage: () => 2048,
				dropWork: async (id: string) => {
					blockedDir = join(w.env.XDG_DATA_HOME, "maestro/concerts", id);
					await chmod(blockedDir, 0o000);
				},
			});
			try {
				const performed = await w.call(["perform", ...GREET], {
					hosts: [host],
				});
				expect(performed.code).toBe(0);
				const listed = await w.call(["ls", "--json"]);
				expect(listed.code).toBe(0);
				const [row] = json(listed);
				expect(row).toMatchObject({ id: idOf(performed), status: "ok" });
				expect(row.diskUse).toBeUndefined();
			} finally {
				if (blockedDir !== undefined) await chmod(blockedDir, 0o700);
			}
		},
	);

	test("a host that cannot measure a concert leaves ls and prune working, and prune says why", async () => {
		const w = await world();
		const host = hostOf(ECHO, {
			usage: () => Promise.reject(new Error("record '/x' is malformed")),
		});
		const id = idOf(await w.call(["perform", ...GREET], { hosts: [host] }));
		const listed = await w.call(["ls"], { hosts: [host] });
		expect(listed).toMatchObject({ code: 0, err: "" });
		expect(listed.out).toContain(shortOf(id));
		const pruned = await w.call(["prune", id, "--yes"], { hosts: [host] });
		expect(pruned).toMatchObject({ code: 0 });
		expect(pruned.err).toContain(
			`warning: host 'fake' cannot measure concert ${id}: record '/x'`,
		);
	});

	test("wait exits with the concert's outcome and prints its result's outputs, and 0 for one that is already settled", async () => {
		const w = await world();
		const done = idOf(
			await w.call(["perform", ...GREET], { hosts: [hostOf()] }),
		);
		const broke = idOf(
			await w.call(["perform", ...GREET], {
				hosts: [hostOf({ outcome: "failed", reason: "flaky" })],
			}),
		);
		const refused = idOf(
			await w.call(["perform", ...GREET], {
				hosts: [
					hostOf({
						outcome: "rejected",
						reason: "no",
						outputs: { text: "draft" },
					}),
				],
			}),
		);
		expect(await w.call(["wt", done])).toMatchObject({
			code: 0,
			out: "text       done",
			err: expect.stringMatching(closingOf(done, "ok")),
		});
		expect(json(await w.call(["wait", done, "--json"]))).toMatchObject({
			status: "ok",
			outputs: { text: "done" },
		});
		expect(await w.call(["wait", broke])).toMatchObject({
			code: 1,
			out: "",
			err: expect.stringMatching(
				closingOf(broke, "failed", ["at", "echo/echo"], ["reason", "flaky"]),
			),
		});
		expect(await w.call(["wait", refused, "--timeout", "5s"])).toMatchObject({
			code: 3,
			out: "text       draft",
			err: expect.stringMatching(
				closingOf(refused, "rejected", ["at", "echo/echo"], ["reason", "no"]),
			),
		});
		expect(json(await w.call(["wait", refused, "--json"]))).toEqual({
			id: refused,
			status: "rejected",
			resultNode: "echo/echo",
			resultExpansion: "",
			reason: "no",
			outputs: { text: "draft" },
			metrics: {},
			tokens: 0,
			artifacts: join(w.root, "data/maestro/concerts", refused, "artifacts"),
			approvals: [],
		});
	});

	test("spend: ls and ls <concert> show the agent and its tokens, ls the concert's total, and the --json documents the metrics and their total", async () => {
		const w = await world();
		const agent = {
			...ECHO,
			metrics: { tokens_in: 12_000, tokens_out: 3_500, cost: 7 },
			enrichment: {
				session: "s",
				harness: "pi",
				model: "github-copilot/claude-haiku-5.5",
				thinking: "medium",
			},
		};
		const host: Host = {
			...hostOf(agent),
			text: {
				actor: () => "pi · claude-haiku-5.5 · medium",
			},
		};
		const spent = await w.call(["perform", ...GREET, "--json"], {
			hosts: [host],
		});
		const metrics = { cost: 7, tokens_in: 12_000, tokens_out: 3_500 };
		expect(json(spent)).toMatchObject({ metrics, tokens: 29_500 });
		const id = json(spent).id;
		const bare = idOf(
			await w.call(["perform", ...GREET], { hosts: [hostOf()] }),
		);
		expect(json(await w.call(["wait", id, "--json"]))).toMatchObject({
			metrics,
			tokens: 29_500,
		});
		expect((await w.call(["wait", id])).err).toMatch(/ · 29\.5k tok$/m);
		expect((await w.call(["wait", bare])).err).not.toMatch(/ · [\d.]+k? tok$/m);
		const row = json(await w.call(["ls", "--json"])).find(
			(r: { id: string }) => r.id === id,
		);
		expect(row).toMatchObject({ tokens: 29_500 });
		expect(row.elapsedMs).toBe(row.settledAt - row.startedAt);
		const single = json(await w.call(["ls", id, "--json"]));
		expect(single).toMatchObject({ metrics, tokens: 29_500 });
		expect(single.elapsedMs).toBe(row.elapsedMs);
		const listed = (await w.call(["ls"])).out.split("\n");
		expect(listed[0]).toMatch(
			/^id +status +time +title +tour +workspace +composition +tokens +disk$/,
		);
		expect(listed.find((l) => l.startsWith(shortOf(id)))).toMatch(
			/ok .* 29\.5k +/,
		);
		expect(listed.find((l) => l.startsWith(shortOf(bare)))).toMatch(
			/ok +\S+ +- +/,
		);
		expect((await w.call(["ls", id], { hosts: [host] })).out).toContain(
			"pi · claude-haiku-5.5 · medium  29.5k tok",
		);
	});

	test("ls cuts notes entries without cutting instance names", async () => {
		const w = await world();
		const notes = { Lessons: ["an entry that needs cutting"] };
		const host: Host = {
			...hostOf({ ...ECHO, enrichment: { notes } }),
			text: { notes: (e) => (e.notes ?? {}) as Record<string, string[]> },
		};
		const id = idOf(await w.call(["perform", ...GREET], { hosts: [host] }));
		const result = await w.call(["ls", id, "--color"], {
			hosts: [host],
			terminal: () => ({ columns: 8, rows: 24 }),
		});
		expect(result.code).toBe(0);
		const lines = result.out.split("\n");
		const heading = lines.indexOf(`${ESC}[1mLessons${ESC}[22m`);
		expect(heading).toBeGreaterThanOrEqual(0);
		expect(lines[heading + 1]?.startsWith("echo/echo")).toBe(true);
		expect(lines[heading + 1]).not.toContain(notes.Lessons[0]);
		expect(result.out).toContain(
			`Full notes: maestro ls ${shortOf(id)} --json | jq '.instances[].notes'`,
		);
	});

	test("a concert whose host cannot word its notes settles all the same", async () => {
		const w = await world();
		const host: Host = {
			...hostOf({ ...ECHO, enrichment: { notes: {} } }),
			text: {
				notes: () => {
					throw new Error("no words");
				},
			},
		};
		const run = await w.call(["perform", ...GREET], { hosts: [host] });
		expect(run.code).toBe(0);
	});

	test("ls <concert> lists its instances' notes under their headings, cut to a terminal's width, and ls marks and counts them", async () => {
		const w = await world();
		const lesson = `the lesson ${"is long ".repeat(10)}`.trim();
		const notes = { Obstacles: ["no rg on PATH"], Lessons: [lesson] };
		const host: Host = {
			...hostOf({ ...ECHO, enrichment: { notes } }),
			text: {
				notes: (e) => (e.notes ?? {}) as Record<string, string[]>,
				report: (e) => (e.notes ? { summary: "s", ...e } : undefined),
				reportFields: { summary: "what it did" },
			},
		};
		const id = idOf(await w.call(["perform", ...GREET], { hosts: [host] }));
		const bare = idOf(
			await w.call(["perform", ...GREET], { hosts: [hostOf()] }),
		);
		const sections = `\n\nObstacles\necho/echo  no rg on PATH\n\nLessons\necho/echo  ${lesson}`;
		expect((await w.call(["ls", id], { hosts: [host] })).out).toEndWith(
			sections,
		);
		const one = await w.call(["ls", id, "echo"], { hosts: [host] });
		expect(one.code).toBe(0);
		expect(one.out).toEndWith(sections);
		expect(one.out.split("\n")[0]).toMatch(/^instance +status/);
		expect(
			json(await w.call(["ls", id, "echo", "--json"], { hosts: [host] })).name,
		).toBe("echo/echo");
		const missing = await w.call(["ls", id, "zzz"], { hosts: [host] });
		expect(missing.code).toBe(2);
		expect(missing.err).toContain("no instance 'zzz'");
		expect(missing.err).toContain(id);
		const narrow = () => ({ columns: 40, rows: 24 });
		const full = `Full notes: maestro ls ${shortOf(id)} --json | jq '.instances[].notes'`;
		const cut = (
			await w.call(["ls", id], {
				hosts: [host],
				terminal: narrow,
				env: { NO_COLOR: "1" },
			})
		).out.split("\n");
		expect(
			(await w.call(["ls", id], { hosts: [host], terminal: narrow })).out,
		).toEndWith(`${ESC}[2m${full}${ESC}[22m`);
		expect(
			(
				await w.call(["ls", id, "echo"], {
					hosts: [host],
					terminal: narrow,
					env: { NO_COLOR: "1" },
				})
			).out,
		).toEndWith(
			`Full notes: maestro ls ${shortOf(id)} echo/echo --json | jq .notes`,
		);
		expect(cut.slice(-6)).toEqual([
			"Obstacles",
			"echo/echo  no rg on PATH",
			"",
			"Lessons",
			`echo/echo  ${lesson.slice(0, 28)}…`,
			full,
		]);
		const detail = (hosts: Host[]) =>
			w.call(["ls", id, "echo", "--json"], { hosts }).then(json);
		expect((await detail([host])).report).toEqual({ summary: "s", notes });
		const doc = json(await w.call(["ls", id, "--json"], { hosts: [host] }));
		expect(doc.instances[0]).not.toHaveProperty("notes");
		expect(await detail([hostOf()])).not.toHaveProperty("report");
		const counted = async (hosts: Host[]) =>
			json(await w.call(["ls", "--json"], { hosts })).map(
				(r: { notes: object }) => r.notes,
			);
		const counts = [{}, { Obstacles: 1, Lessons: 1 }];
		// The record holds the counts, so a listing needs no host to word them.
		expect(await counted([hostOf()])).toEqual(counts);
		const old = new Database(join(w.root, "data/maestro/record.db"));
		old.run("UPDATE concerts SET notes = NULL");
		old.close();
		expect(await counted([host])).toEqual(counts);
		const piped = (await w.call(["ls"], { hosts: [host] })).out;
		expect(piped).not.toContain("•");
		const listed = (
			await w.call(["ls"], {
				hosts: [host],
				terminal: narrow,
				env: { NO_COLOR: "1" },
			})
		).out.split("\n");
		expect(listed.find((l) => l.startsWith(shortOf(id)))).toContain(" ok • ");
		expect(listed.find((l) => l.startsWith(shortOf(bare)))).not.toContain("•");
		expect(
			(await w.call(["ls"], { hosts: [host], terminal: narrow })).out,
		).toContain(stateWord("ok", true, "ok •"));
		expect((await w.call(["ls", "--help"], { hosts: [host] })).out).toContain(
			"• after a status: its instances left notes ('maestro ls <concert>' shows them)",
		);
		const db = new Database(join(w.root, "data/maestro/record.db"));
		db.run("UPDATE instances SET stale = 1");
		db.close();
		const stale = await detail([host]);
		expect(stale).not.toHaveProperty("report");
		expect(stale).not.toHaveProperty("outputs");
	});

	test("ls --report lists entries from the selected concerts in concert, graph and report order", async () => {
		const w = await world();
		const first = {
			text: "Review this first",
			node: "host value",
			extra: [null, 3],
		};
		const second = { text: "Also review this" };
		const echo = { text: "Last step" };
		const host: Host = {
			...fakeHost({
				steps: {
					first: [{ ...FIRST, enrichment: { findings: [first, second] } }],
					"echo/echo": [{ ...ECHO, enrichment: { findings: [echo] } }],
				},
			}),
			text: {
				report: (e) => ({ findings: e.findings }),
				reportFields: { findings: "What the step found" },
			},
		};
		const deps = { hosts: [host] };
		const perform = async (tour: string) => {
			const result = await w.call(["perform", ...GREET, "--tour", tour], deps);
			expect(result.code).toBe(0);
			return idOf(result);
		};
		const older = await perform("epic");
		const newer = await perform("epic");
		await perform("other");
		const db = new Database(join(w.root, "data/maestro/record.db"));
		db.run(
			"UPDATE instances SET stale = 1 WHERE concert = ? AND node = 'echo/echo'",
			[older],
		);
		db.close();

		const args = ["ls", "--tour", "epic", "--report", "findings", "--json"];
		const newestEntries = [
			{ concert: newer, node: "first", instance: "first", entry: first },
			{ concert: newer, node: "first", instance: "first", entry: second },
			{ concert: newer, node: "echo/echo", instance: "echo/echo", entry: echo },
		];
		const all = await w.call([...args, "--all"], deps);
		expect(all.code).toBe(0);
		expect(json(all)).toEqual([
			...newestEntries,
			{ concert: older, node: "first", instance: "first", entry: first },
			{ concert: older, node: "first", instance: "first", entry: second },
		]);
		const limited = await w.call([...args, "--limit", "1"], deps);
		expect(limited.code).toBe(0);
		expect(json(limited)).toEqual(newestEntries);
	});

	test("ls --report lists a single value once and leaves out absent reports and fields", async () => {
		const w = await world();
		const host: Host = {
			...hostOf({ ...ECHO, enrichment: { summary: "Checked the record" } }),
			text: {
				report: (e) =>
					e.summary === undefined ? undefined : { summary: e.summary },
				reportFields: {
					summary: "What the step did",
					findings: "What it found",
				},
			},
		};
		const deps = { hosts: [host] };
		const concert = idOf(await w.call(["perform", ...GREET], deps));
		const summary = await w.call(["ls", "--report", "summary", "--json"], deps);
		expect(summary.code).toBe(0);
		expect(json(summary)).toEqual([
			{
				concert,
				node: "echo/echo",
				instance: "echo/echo",
				entry: "Checked the record",
			},
		]);
		const args = ["ls", "--report", "findings"];
		const empty = await w.call([...args, "--json"], deps);
		expect(empty.code).toBe(0);
		expect(json(empty)).toEqual([]);
		const human = await w.call(args, deps);
		expect(human.code).toBe(0);
		expect(human.err.trim()).not.toBe("");
	});

	test("ls --report prints one line per entry and a dim command to read cut entries whole", async () => {
		const w = await world();
		const finding = { text: `${"A finding with detail. ".repeat(12)}\nEnd.` };
		const host: Host = {
			...hostOf({ ...ECHO, enrichment: { findings: ["Checked", finding] } }),
			text: {
				report: (e) =>
					e.findings === undefined ? undefined : { findings: e.findings },
				reportFields: { findings: "What the step found" },
			},
		};
		const deps = { hosts: [host] };
		const id = idOf(
			await w.call(["perform", ...GREET, "--tour", "epic"], deps),
		);
		await w.call(["perform", ...GREET, "--tour", "other"], deps);
		const args = ["ls", "--report", "findings", "--tour", "epic", "--all"];
		const piped = await w.call(args, deps);
		expect(piped.code).toBe(0);
		const row = new RegExp(
			`^${RegExp.escape(shortOf(id))}\\s+echo/echo\\s+(.+)$`,
		);
		const rows = piped.out.split("\n").slice(1);
		expect(rows.map((line) => row.exec(line.trimEnd())?.[1])).toEqual([
			"Checked",
			JSON.stringify(finding),
		]);

		const terminal = () => ({ columns: 80, rows: 24 });
		const cut = await w.call([...args, "--color"], { ...deps, terminal });
		expect(cut.code).toBe(0);
		const lines = cut.out.split("\n");
		const cutRow = stripVTControlCharacters(lines[2] ?? "");
		expect(Bun.stringWidth(cutRow)).toBeLessThanOrEqual(80);
		const hint = cut.out.trimEnd().split("\n").at(-1)?.trimStart() ?? "";
		expect(hint).toStartWith(`${ESC}[2m`);
		const command =
			stripVTControlCharacters(hint).match(/\bmaestro\s+.+$/)?.[0] ?? "";
		const {
			exitCode,
			words: [program, ...flags],
		} = shellWords(command);
		expect(exitCode).toBe(0);
		expect(program).toBe("maestro");
		expect(flags).toContain("--json");
		const full = await w.call(flags, deps);
		expect(full.code).toBe(0);
		expect(json(full)).toEqual([
			{
				concert: id,
				node: "echo/echo",
				instance: "echo/echo",
				entry: "Checked",
			},
			{ concert: id, node: "echo/echo", instance: "echo/echo", entry: finding },
		]);
	});

	test("ls --report prints its table as transcripts/ls-report.txt shows", async () => {
		const w = await world();
		const host: Host = {
			...hostOf({
				...ECHO,
				enrichment: {
					findings: [
						"The spec names a flag the code no longer has",
						{ text: "A sighting", path: "packages/cli/src/records.ts" },
					],
				},
			}),
			text: {
				report: (e) => ({ findings: e.findings }),
				reportFields: {
					findings: "What the step found",
					gaps: "What the step lacked",
				},
			},
		};
		const shown = (columns: number) =>
			w.section(
				`maestro ls --report findings --tour epic, ${columns} columns`,
				columns,
				["ls", "--report", "findings", "--tour", "epic"],
				{ hosts: [host] },
			);
		const sections = await fixed(async () => {
			await w.call(["perform", ...GREET, "--tour", "epic"], { hosts: [host] });
			const none = (field: string, args: string[]) =>
				w.section(
					`maestro ls --report ${[field, ...args].join(" ")}, none held`,
					80,
					["ls", "--report", field, ...args],
					{ hosts: [host] },
				);
			const drawn = [
				await shown(120),
				await shown(60),
				await none("gaps", []),
				await none("gaps", ["--all"]),
				await none("findings", ["--tour", "other"]),
			];
			await w.call(["perform", ...GREET, "--tour", "epic"], { hosts: [host] });
			return [
				...drawn,
				await none("gaps", ["--limit", "1"]),
				await none("gaps", ["--tour", "epic", "--limit", "1"]),
			];
		});
		await transcript(
			new URL("./transcripts/ls-report.txt", import.meta.url),
			sections,
		);
	});

	test("an ambiguous prefix of the id or of the short id lists at most five short ids, then how many more", async () => {
		const w = await world();
		const ids: string[] = [];
		for (let i = 0; i < 7; i++)
			ids.push(
				idOf(await w.call(["perform", ...GREET], { hosts: [hostOf()] })),
			);
		const { code, err } = await w.call(["wait", "0"]);
		expect(code).toBe(2);
		expect(err.split("\n")).toEqual([
			`error: '0' starts 7 concerts: ${ids.slice(0, 5).map(shortOf).join(", ")} and 2 more`,
			"  Give more characters of the id",
		]);
		// Copies of a performed concert under ids whose short ids share all but their last letter.
		const twins = [
			"01a10000-0000-7000-8000-000000000001",
			"01a10000-0000-7000-8000-000000000002",
		];
		const db = new Database(join(w.env.XDG_DATA_HOME, "maestro/record.db"));
		for (const twin of twins)
			db.run(
				`INSERT INTO concerts (id, composition, pack, ir_zstd, pid, status, started_at, settled_at, result_node, result_expansion, reason, workspace, tour, title, module_dir, file, presets, config, params, encore_of, limits, disk_use, snapshot)
				SELECT ?, composition, pack, ir_zstd, pid, status, started_at, settled_at, result_node, result_expansion, reason, workspace, tour, title, module_dir, file, presets, config, params, encore_of, limits, disk_use, snapshot FROM concerts WHERE id = ?`,
				[twin, ids[0] ?? ""],
			);
		db.close();
		const prefixed = await w.call(["wait", "zzzz"]);
		expect(prefixed.code).toBe(2);
		expect(prefixed.err.split("\n")).toEqual([
			`error: 'zzzz' starts 2 concerts: ${twins.map(shortId).join(", ")}`,
			"  Give more characters of the id",
		]);
		expect(twins.map(shortId)).toEqual(["zzzzzzzzzzzzzzy", "zzzzzzzzzzzzzzx"]);
	});

	test("every command takes a unique prefix of a concert id; an ambiguous one is a usage error naming the matches, an unknown one is refused", async () => {
		const w = await world();
		const a = idOf(await w.call(["perform", ...GREET], { hosts: [hostOf()] }));
		const b = idOf(await w.call(["perform", ...GREET], { hosts: [hostOf()] }));
		const shared = [...a].findIndex((c, i) => c !== b[i]);
		const ambiguous = a.slice(0, shared);
		const tied = await w.call(["wait", ambiguous]);
		expect(tied).toMatchObject({ code: 2, out: "" });
		expect(tied.err).toContain(`'${ambiguous}' starts 2 concerts`);
		expect(tied.err).toContain(shortOf(a));
		expect(tied.err).toContain(shortOf(b));
		const prefix = a.slice(0, shared + 1);
		expect(json(await w.call(["wait", prefix, "--json"])).id).toBe(a);
		expect(json(await w.call(["ls", prefix, "--json"])).id).toBe(a);
		expect(json(await w.call(["wait", shortOf(a), "--json"])).id).toBe(a);
		expect(json(await w.call(["ls", shortId(a), "--json"])).id).toBe(a);
		expect((await w.call(["watch", prefix])).code).toBe(0);
		expect(await w.call(["kill", prefix])).toMatchObject({
			code: 0,
			err: `concert ${a} already settled ok`,
		});
		expect(json(await w.call(["kill", prefix, "--json"]))).toMatchObject({
			id: a,
			status: "ok",
		});
		expect(await w.call(["resume", prefix])).toMatchObject({
			err: expect.stringContaining(`concert ${a} finished ok`),
		});
		expect(await w.call(["tour", "set", "t1", prefix, a])).toMatchObject({
			err: `t1: ${a}`,
		});
		expect(
			await w.call(["prune", prefix, a.slice(0, shared + 2), "--yes"]),
		).toMatchObject({ code: 0 });
		expect(
			json(await w.call(["ls", "--json"])).map((r: { id: string }) => r.id),
		).toEqual([b]);
	});
});

// Seam: every command on a recorded concert opens the record store alone, so broken config files cannot stop it.
test("wait, watch, kill, tour, artifact and prune run on a recorded concert when the config files are broken", async () => {
	const w = await world();
	const id = idOf(await w.call(["perform", ...GREET], { hosts: [hostOf()] }));
	await Bun.write(join(w.cwd, ".maestro/config.yaml"), "[broken YAML");
	await Bun.write(
		join(w.env.XDG_CONFIG_HOME, "maestro/config.yaml"),
		"[broken YAML",
	);
	for (const args of [
		["wait", id],
		["watch", id],
		["kill", id],
		["tour", "set", "t", id],
		["artifact", "ls", id],
		["prune", id, "--yes"],
	])
		expect([args[0], (await w.call(args, { hosts: [hostOf()] })).code]).toEqual(
			[args[0], 0],
		);
});

describe("keep", () => {
	test("prints a mark, its concert and what a broad prune left out as transcripts/keep.txt shows", async () => {
		await fixed(async () => {
			const w = await world();
			const deps = { hosts: [hostOf()] };
			const perform = async () =>
				idOf(await w.call(["perform", ...GREET], { hosts: [hostOf()] }));
			const [a, b] = [await perform(), await perform()];
			const narrow = await w.section(
				"maestro keep <concert> <concert>, 30 columns",
				30,
				["keep", a, b],
			);
			expect(narrow.err).toContain(shortIds([a, b]).label(b, true));
			await w.call(["keep", "--clear", a, b]);
			const shown = (name: string, ...args: string[]) =>
				w.section(name, 80, args, deps);
			await transcript(new URL("./transcripts/keep.txt", import.meta.url), [
				narrow,
				await shown("maestro keep <concert>", "keep", a),
				await shown("maestro ls <concert> of a marked concert", "ls", a),
				await shown(
					"maestro ls <concert> <instance> of a marked concert",
					"ls",
					a,
					"first",
				),
				{
					name: "maestro prune --all -n, on stderr",
					columns: 80,
					shown: (
						await w.call(["prune", "--all", "-n"], {
							...deps,
							...terminals(80),
						})
					).err,
				},
				await shown("maestro keep --clear <concert>", "keep", "--clear", a, b),
				await shown(
					"maestro keep --tour, no concert on the tour",
					"keep",
					"--tour",
					"epic",
				),
				await shown(
					"maestro keep --tour <long slug>, no concert on the tour",
					"keep",
					"--tour",
					"epic.fit-the-concerts-of-tour-set-and-tour-clear-to-the-terminal",
				),
			]);
		});
	});

	test("keep names running and settled concerts on stderr and ls reports both marks", async () => {
		const w = await world();
		const settled = idOf(
			await w.call(["perform", ...GREET], { hosts: [hostOf()] }),
		);
		const started = Promise.withResolvers<void>();
		const finish = Promise.withResolvers<typeof FIRST>();
		const performing = w.call(["perform", ...GREET], {
			hosts: [
				hostOf(ECHO, {
					steps: {
						first: () => {
							started.resolve();
							return finish.promise;
						},
					},
				}),
			],
		});
		try {
			await started.promise;
			const before = json(await w.call(["ls", "--json"]));
			const running = before.find(
				(row: { status: string }) => row.status === "running",
			);
			const ids = [settled, running.id];
			const marked = await w.call(["keep", ...ids]);
			expect(marked.code).toBe(0);
			expect(before).toMatchObject([{ keep: false }, { keep: false }]);
			const unnamed = before.filter(
				(row: { id: string; short: string }) =>
					!marked.err.includes(row.id) && !marked.err.includes(row.short),
			);
			expect(unnamed).toEqual([]);
			expect(json(await w.call(["ls", "--json"]))).toEqual(
				expect.arrayContaining(
					ids.map((id) => expect.objectContaining({ id, keep: true })),
				),
			);
		} finally {
			finish.resolve(FIRST);
			await performing;
		}
	});

	test("clearing concerts' marks shows in JSON, and piped stderr names each full id", async () => {
		const w = await world();
		const deps = { hosts: [hostOf()] };
		const perform = async () => idOf(await w.call(["perform", ...GREET], deps));
		const id = await perform();
		const other = await perform();
		expect((await w.call(["keep", id, other])).code).toBe(0);
		const listing = async () => json(await w.call(["ls", "--json"]));
		const both = (keep: boolean) =>
			expect.arrayContaining([
				expect.objectContaining({ id, keep }),
				expect.objectContaining({ id: other, keep }),
			]);
		expect(await listing()).toEqual(both(true));
		const cleared = await w.call(["keep", "--clear", id, other]);
		expect(cleared.code).toBe(0);
		expect(cleared.err).toContain(`${id} ${other}`);
		expect(await listing()).toEqual(both(false));
	});

	test("keep by tour marks current descendants but neither neighbouring tours nor future concerts", async () => {
		const w = await world();
		const perform = async (tour: string) =>
			idOf(
				await w.call(["perform", ...GREET, "--tour", tour], {
					hosts: [hostOf()],
				}),
			);
		const parent = await perform("epic.story");
		const child = await perform("epic.story.chapter.scene");
		const neighbour = await perform("epic.storyboard");
		expect((await w.call(["keep", "--tour", "epic.story"])).code).toBe(0);
		const later = await perform("epic.story");
		expect(json(await w.call(["ls", "--json"]))).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ id: parent, keep: true }),
				expect.objectContaining({ id: child, keep: true }),
				expect.objectContaining({ id: neighbour, keep: false }),
				expect.objectContaining({ id: later, keep: false }),
			]),
		);
	});

	test("keep refuses an absent concert without marking the other named concert", async () => {
		const w = await world();
		const deps = { hosts: [hostOf()] };
		const perform = async () => idOf(await w.call(["perform", ...GREET], deps));
		const present = await perform();
		const absent = await perform();
		expect((await w.call(["prune", absent, "--yes"], deps)).code).toBe(0);
		expect((await w.call(["keep", present, absent])).code).toBe(2);
		expect(json(await w.call(["ls", "--json"]))).toMatchObject([
			{ id: present, keep: false },
		]);
	});
});

function ageForRetention(
	w: Awaited<ReturnType<typeof world>>,
	...concerts: [id: string, days: number][]
) {
	using db = new Database(join(w.env.XDG_DATA_HOME, "maestro/record.db"));
	const now = Date.now();
	for (const [id, days] of concerts) {
		const settled = now - days * 86_400_000;
		db.run("UPDATE concerts SET started_at = ?, settled_at = ? WHERE id = ?", [
			settled - 1000,
			settled,
			id,
		]);
	}
}

function sizeForRetention(
	w: Awaited<ReturnType<typeof world>>,
	...concerts: [id: string, bytes: number][]
) {
	using db = new Database(join(w.env.XDG_DATA_HOME, "maestro/record.db"));
	for (const [id, bytes] of concerts)
		db.run("UPDATE concerts SET disk_use = ? WHERE id = ?", [bytes, id]);
}

const encoreOf = async (w: Awaited<ReturnType<typeof world>>, id: string) =>
	idOf(
		await w.call(["encore", id, "Improve it", "--name", "y"], {
			hosts: [hostOf()],
		}),
	);

const retentionRows = async (w: Awaited<ReturnType<typeof world>>) =>
	json(await w.call(["ls", "--all", "--json"])).map(
		(row: { id: string }) => row.id,
	);

const userRuleFile = (w: Awaited<ReturnType<typeof world>>) =>
	join(w.env.XDG_CONFIG_HOME, "maestro/config.yaml");

const retentionPerform = (
	w: Awaited<ReturnType<typeof world>>,
	...flags: string[]
) => w.call(["perform", ...GREET, ...flags], { hosts: [hostOf()] });

async function reservedPack(
	w: Awaited<ReturnType<typeof world>>,
	over: { sdk?: string } = {},
) {
	const source = await demoSource((text) =>
		text.replaceAll('pack: "demo"', 'pack: "retention"'),
	);
	const dir = join(w.env.XDG_DATA_HOME, "maestro/packs/retention");
	return packOf(join(source, "index.ts"), dir, { id: "retention", ...over });
}

describe("retention", () => {
	test("prints what a rule did, asks and refuses as transcripts/retention.txt shows", async () => {
		await fixed(async () => {
			const w = await world();
			const drawn = (
				name: string,
				args: string[],
				deps: Parameters<typeof w.call>[1] = {},
				columns = 80,
			) => w.section(name, columns, args, { hosts: [hostOf()], ...deps });
			const aged = async (days: number) => {
				const id = idOf(await retentionPerform(w));
				ageForRetention(w, [id, days]);
				sizeForRetention(w, [id, 1024]);
				return id;
			};
			await aged(9);
			await aged(8);
			const stuck = await aged(7);
			const marked = await aged(6);
			await w.call(["keep", marked]);
			await Bun.write(
				userRuleFile(w),
				"retention:\n  maxAge: 5d\n  maxCount: 1\n",
			);
			const busy = hostOf(ECHO, {
				release: async (id: string) => {
					if (id === stuck) throw new Error("the lane is busy");
				},
				usage: () => 1024,
				sweep: () => [
					{
						message: "cannot remove the unused folder 7c1e: permission denied",
						hint: "Check that it is writable",
					},
				],
			});
			const writes: string[] = [];
			const write = (text: string) => void writes.push(text);
			await w.call(["perform", ...GREET], {
				hosts: [busy],
				...terminals(80),
				stdout: write,
				stderr: write,
			});
			const settled = {
				name: "maestro perform, the rule deletes two concerts, keeps one and cannot meet a limit",
				columns: 80,
				shown: screenOf(writes).trimEnd(),
			};
			await Bun.write(userRuleFile(w), "");

			const age = ["prune", "--max-age", "5d"];
			const count = ["prune", "--max-count", "3"];
			const dry = await drawn("maestro prune --max-age 5d -n", [...age, "-n"]);
			const free = takeLock(
				join(w.env.XDG_DATA_HOME, "maestro/retention.lock"),
			);
			const locked = await drawn(
				"maestro prune --max-age 5d --yes, while another process applies a rule",
				[...age, "--yes"],
			);
			free?.();
			const unshown = await aged(4);
			const asks = async (
				name: string,
				args: string[],
				columns: number,
				answer: () => Promise<Answer>,
			) => {
				const err: string[] = [];
				const deps = {
					stderr: (line: string) => void err.push(line),
					confirm: async (question: string) => {
						err.push(question);
						return answer();
					},
				};
				await drawn(name, args, deps, columns);
				return { name, columns, shown: err.join("\n") };
			};
			const narrow = await asks(
				"maestro prune --max-age 5d, 30 columns, answered no",
				age,
				30,
				async () => "no",
			);
			const asked = await asks(
				"maestro prune --max-count 3, a listed concert is marked before the yes",
				count,
				80,
				async () => {
					await w.call(["keep", stuck]);
					return "yes";
				},
			);
			unmeasured(w, unshown);
			const rehearsed = await drawn(
				"maestro prune <concert> -n, 30 columns",
				["prune", stuck, "-n"],
				{},
				30,
			);
			const byHand = await asks(
				"maestro prune <concert>, 30 columns, answered no",
				["prune", stuck],
				30,
				async () => "no",
			);
			const work = await asks(
				"maestro prune --work <concert>, 30 columns, answered no",
				["prune", "--work", stuck],
				30,
				async () => "no",
			);
			const unknown = await drawn(
				"maestro prune --max-size 1GiB -n, a host cannot measure a concert",
				["prune", "--max-size", "1GiB", "-n"],
				{
					hosts: [
						hostOf(ECHO, {
							usage: () => Promise.reject(new Error("usage unavailable")),
						}),
					],
				},
			);
			await w.call(["keep", "--clear", stuck]);
			const failed = await drawn(
				"maestro prune --max-count 2 --yes, a concert cannot be deleted",
				["prune", "--max-count", "2", "--yes"],
				{ hosts: [busy] },
			);
			unmeasured(w, stuck);
			const immeasurable = await drawn(
				"maestro prune <concert> --yes, a host can neither measure nor release it",
				["prune", stuck, "--yes"],
				{
					hosts: [
						hostOf(ECHO, {
							release: () => Promise.reject(new Error("the lane is busy")),
							usage: () => Promise.reject(new Error("usage unavailable")),
						}),
					],
				},
			);
			sizeForRetention(w, [stuck, 1024]);
			using db = new Database(join(w.env.XDG_DATA_HOME, "maestro/record.db"));
			const [graph] = db
				.query<{ ir_zstd: Uint8Array }, [string]>(
					"SELECT ir_zstd FROM concerts WHERE id = ?",
				)
				.all(stuck);
			const setGraph = (graph: Uint8Array) =>
				db.run("UPDATE concerts SET ir_zstd = ? WHERE id = ?", [graph, stuck]);
			setGraph(new Uint8Array(1));
			const unreadable = await drawn(
				"maestro prune --max-age 5d -n, the graph of a concert cannot be read",
				[...age, "-n"],
			);
			if (graph) setGraph(graph.ir_zstd);
			const taken = await drawn(
				"maestro prune --max-age 3d --yes, 40 columns, another prune takes a concert first",
				["prune", "--max-age", "3d", "--yes"],
				{
					hosts: [
						hostOf(ECHO, {
							release: async (id: string) => {
								if (id === stuck)
									await w.call(["prune", unshown, "--yes"], {
										hosts: [hostOf()],
									});
							},
						}),
					],
				},
				40,
			);
			// Process 1 always runs, and its id is the same on each machine.
			db.run("UPDATE concerts SET pruner = 1 WHERE id = ?", [marked]);
			const pruning = await drawn(
				"maestro encore <concert>, while a prune has the concert",
				["encore", marked, "Improve it"],
			);
			db.run(
				"UPDATE concerts SET pruner = NULL, pack = 'retention', snapshot = ? WHERE id = ?",
				[
					JSON.stringify({
						layers: [
							{
								text: "retention: { greet: { name: x } }",
								from: { layer: "user", file: "/u/config.yaml" },
							},
						],
					}),
					marked,
				],
			);
			const params = await drawn(
				"maestro encore <concert>, which has params of a pack named retention",
				["encore", marked, "Improve it"],
			);
			const refuses = (flag: string, value: string) =>
				drawn(`maestro prune ${flag} ${value}`, ["prune", flag, value]);
			const badAge = await refuses("--max-age", "0d");
			const badSize = await refuses("--max-size", "0KiB");
			const badCount = await refuses("--max-count", "0");
			// An error below names this path, so it is a fixed one. Runs that overlap share it: it is never removed, and a
			// rename puts the file there whole.
			const writeFixed = async (file: string, text: string) => {
				const next = `${file}.${crypto.randomUUID()}`;
				await Bun.write(next, text);
				await rename(next, file);
			};
			const configHome = "/tmp/maestro-bad-rule";
			await writeFixed(
				join(configHome, "maestro/config.yaml"),
				"retention:\n  maxAge: 0d\n",
			);
			const badKey = await drawn(
				"maestro perform, the user config sets maxAge to 0d",
				["perform", ...GREET],
				{ env: { XDG_CONFIG_HOME: configHome } },
			);
			await Bun.write(join(w.cwd, "retention.ts"), ONE_COMPOSITION);
			const pack = "/tmp/maestro-reserved-pack";
			await writeFixed(
				join(pack, "maestro-pack.json"),
				JSON.stringify({
					id: "retention",
					version: "1.0.0",
					entry: "index.js",
					sdk: `^${SDK_VERSION}`,
				}),
			);
			await Bun.write(
				join(w.cwd, ".maestro/config.yaml"),
				`packs:\n  - ${pack}\n`,
			);
			const reserved = await drawn(
				"maestro compose retention.ts, a pack named retention is installed",
				["compose", "retention.ts"],
			);
			await transcript(
				new URL("./transcripts/retention.txt", import.meta.url),
				[
					settled,
					dry,
					locked,
					narrow,
					asked,
					rehearsed,
					byHand,
					work,
					unknown,
					failed,
					immeasurable,
					unreadable,
					taken,
					pruning,
					params,
					badAge,
					badSize,
					badCount,
					badKey,
					reserved,
				],
			);
		});
	});

	test("retention outside the user file is refused with the path to the user file", async () => {
		const w = await world();
		const rule = "retention:\n  maxCount: 2\n";
		const workspace = join(w.cwd, ".maestro");
		await Bun.write(join(workspace, "presets/local.yaml"), rule);
		await Bun.write(
			join(w.env.XDG_CONFIG_HOME, "maestro/presets/global.yaml"),
			rule,
		);
		const refuses = async (...flags: string[]) => {
			const result = await retentionPerform(w, ...flags);
			expect(result.code).not.toBe(0);
			expect(result.err).toContain(userRuleFile(w));
		};
		await refuses("--preset", "local");
		await refuses("--preset", "global");
		await refuses("-c", "retention.maxCount=2");
		await Bun.write(
			join(workspace, "config.yaml"),
			`packs: [${w.pack}]\n${rule}`,
		);
		await refuses();
	});

	test("malformed retention limits name the user key or prune flag", async () => {
		const w = await world();
		for (const [key, flag, valid, invalid] of [
			["maxAge", "--max-age", "90d", "1.5d"],
			["maxSize", "--max-size", "50GiB", "50GB"],
			["maxCount", "--max-count", "2", "0"],
			["maxAge", "--max-age", "1d", "0d"],
			["maxSize", "--max-size", "1KiB", "0KiB"],
			["maxCount", "--max-count", "100", "9".repeat(310)],
		] as const) {
			const args = ["prune", "--dry-run", flag];
			expect((await w.call([...args, valid])).code, flag).toBe(0);
			const badFlag = await w.call([...args, invalid]);
			expect(badFlag.code, flag).not.toBe(0);
			expect(badFlag.err).toContain(flag);
			await Bun.write(userRuleFile(w), `retention:\n  ${key}: ${invalid}\n`);
			const badKey = await retentionPerform(w);
			expect(badKey.code, key).not.toBe(0);
			expect(badKey.err).toContain(key);
			await Bun.write(userRuleFile(w), `retention:\n  ${key}: ${valid}\n`);
			expect((await retentionPerform(w)).code, key).toBe(0);
		}
	});

	test("compose and perform refuse an installed pack named retention", async () => {
		const w = await world();
		const dir = await reservedPack(w);
		const file = join(w.cwd, "retention.ts");
		await Bun.write(file, ONE_COMPOSITION);
		for (const args of [
			["compose", ...GREET],
			["perform", ...GREET],
			["compose", file],
		]) {
			const result = await w.call([...args, "--json"], {
				hosts: [hostOf()],
				env: { HOME: w.root },
				stderrTerminal: () => ({ columns: 80, rows: 24 }),
			});
			expect(result.code, args.join(" ")).not.toBe(0);
			expect(json(result).error).toContain(dir);
		}
		const refused = await w.call(["compose", ...GREET]);
		await reservedPack(w, { sdk: "<0.0.1" });
		expect(await w.call(["compose", ...GREET])).toEqual(refused);
	});

	test("resume and encore settle under the current user rule", async () => {
		const w = await world();
		const deps = { hosts: [hostOf()] };
		const failed = await w.call(["perform", ...GREET], {
			hosts: [hostOf({ outcome: "failed", reason: "flaky" })],
		});
		expect(failed.code).toBe(1);
		const id = idOf(failed);
		const old = idOf(await retentionPerform(w));
		const other = idOf(await retentionPerform(w));
		ageForRetention(w, [old, 10], [other, 2]);
		await Bun.write(userRuleFile(w), "retention:\n  maxAge: 5d\n");
		const resumed = await w.call(["resume", id], deps);
		expect(resumed.code).toBe(0);
		expect((await retentionRows(w)).sort()).toEqual([id, other].sort());
		await Bun.write(userRuleFile(w), "retention:\n  maxAge: 1d\n");
		const encore = await w.call(
			["encore", id, "Improve it", "--name", "y"],
			deps,
		);
		expect(encore.code).toBe(0);
		expect((await retentionRows(w)).sort()).toEqual([id, idOf(encore)].sort());
	});
	test("a bad rule warns without changing a resumed concert's outcome", async () => {
		const w = await world();
		const failed = await w.call(["perform", ...GREET], {
			hosts: [hostOf({ outcome: "failed", reason: "flaky" })],
		});
		expect(failed.code).toBe(1);
		const id = idOf(failed);
		await Bun.write(userRuleFile(w), "retention:\n  maxCount: 0\n");
		const resumed = await w.call(["resume", id], { hosts: [hostOf()] });
		expect(resumed.code).toBe(0);
		expect(resumed.err).toContain("maxCount");
		expect(json(await w.call(["ls", "--json"]))).toMatchObject([
			{ id, status: "ok" },
		]);
	});

	test("a perform uses the user rule at settle without recording it", async () => {
		const w = await world();
		const oldest = idOf(await retentionPerform(w));
		const newer = idOf(await retentionPerform(w));
		ageForRetention(w, [oldest, 10], [newer, 5]);
		const withoutRule = await retentionPerform(w);
		expect(withoutRule.code).toBe(0);
		expect((await retentionRows(w)).sort()).toEqual(
			[oldest, newer, idOf(withoutRule)].sort(),
		);
		ageForRetention(w, [idOf(withoutRule), 3]);
		await Bun.write(userRuleFile(w), "retention:\n  maxCount: 3\n");
		const host = fakeHost({
			steps: {
				first: () => {
					writeFileSync(userRuleFile(w), "retention:\n  maxCount: 2\n");
					return FIRST;
				},
				"echo/echo": [ECHO],
			},
		});
		const settled = await w.call(["perform", ...GREET], { hosts: [host] });
		expect(settled.code).toBe(0);
		const id = idOf(settled);
		expect((await retentionRows(w)).sort()).toEqual(
			[id, idOf(withoutRule)].sort(),
		);
		const record = openRecord(join(w.env.XDG_DATA_HOME, "maestro/record.db"));
		try {
			const concert = record.find(id);
			expect(JSON.stringify(concert?.config ?? [])).not.toContain("retention");
			const snapshot = concert?.snapshot;
			expect(snapshot).toHaveProperty("layers");
			const texts =
				snapshot && snapshot !== "unreadable"
					? snapshot.layers.map((layer) => layer.text)
					: [];
			expect(texts.join("\n")).not.toContain("retention");
		} finally {
			record.close();
		}
	});

	test("a count rule previews only the oldest eligible concert and ignores the user age rule", async () => {
		const w = await world();
		const kept = idOf(await retentionPerform(w));
		const oldest = idOf(await retentionPerform(w));
		const newer = idOf(await retentionPerform(w));
		const fresh = idOf(await retentionPerform(w));
		ageForRetention(w, [kept, 10], [oldest, 9], [newer, 5]);
		expect((await w.call(["keep", kept])).code).toBe(0);
		await Bun.write(userRuleFile(w), "retention:\n  maxAge: 1d\n");
		const args = ["prune", "--max-count", "3"];
		const dry = await w.call([...args, "--dry-run", "--json"], {
			hosts: [hostOf()],
		});
		expect(dry.code).toBe(0);
		expect(json(dry)).toMatchObject({
			wouldPrune: [{ id: oldest, bytes: expect.any(Number) }],
		});
		expect((await retentionRows(w)).sort()).toEqual(
			[kept, oldest, newer, fresh].sort(),
		);
		const applied = await w.call([...args, "--yes"], { hosts: [hostOf()] });
		expect(applied).toMatchObject({ code: 0, out: oldest });
		expect((await retentionRows(w)).sort()).toEqual(
			[kept, newer, fresh].sort(),
		);
		const document = await w.call(
			["prune", "--max-count", "2", "--yes", "--json"],
			{ hosts: [hostOf()] },
		);
		expect(json(document)).toMatchObject({ pruned: [newer], unmet: [] });
	});

	test("an age rule keeps a recent tour and a base with a surviving encore", async () => {
		const w = await world();
		const olderOnTour = idOf(await retentionPerform(w, "--tour", "recent"));
		const base = idOf(await retentionPerform(w));
		const encored = await w.call(
			["encore", base, "Improve it", "--name", "y"],
			{ hosts: [hostOf()] },
		);
		expect(encored.code).toBe(0);
		const encore = idOf(encored);
		const offTour = idOf(await retentionPerform(w));
		ageForRetention(
			w,
			[olderOnTour, 10],
			[base, 10],
			[encore, 2],
			[offTour, 10],
		);
		const started = Promise.withResolvers<void>();
		const finish = Promise.withResolvers<typeof FIRST>();
		const host = fakeHost({
			steps: {
				first: () => {
					started.resolve();
					return finish.promise;
				},
				"echo/echo": [ECHO],
			},
		});
		const running = w.call(["perform", ...GREET, "--tour", "recent"], {
			hosts: [host],
		});
		await Promise.race([started.promise, running]);
		const applied = await w
			.call(["prune", "--max-age", "5d", "--yes"], { hosts: [hostOf()] })
			.finally(() => finish.resolve(FIRST));
		const latestOnTour = await running;
		expect(applied.code).toBe(0);
		expect(latestOnTour.code).toBe(0);
		expect((await retentionRows(w)).sort()).toEqual(
			[olderOnTour, idOf(latestOnTour), base, encore].sort(),
		);
	});

	test("a rule ages a base with its encore and deletes the encore first", async () => {
		const w = await world();
		const base = idOf(await retentionPerform(w));
		const solo = idOf(await retentionPerform(w));
		const encored = await w.call(
			["encore", base, "Improve it", "--name", "y"],
			{ hosts: [hostOf()] },
		);
		expect(encored.code).toBe(0);
		const encore = idOf(encored);
		ageForRetention(w, [base, 10], [solo, 7], [encore, 5]);
		const count = await w.call(["prune", "--max-count", "2", "--yes"], {
			hosts: [hostOf()],
		});
		expect(count.code).toBe(0);
		expect((await retentionRows(w)).sort()).toEqual([base, encore].sort());
		let encoreGone: boolean | undefined;
		const host = hostOf(ECHO, {
			release: async (id: string) => {
				if (id === base)
					encoreGone = !(await retentionRows(w)).includes(encore);
			},
		});
		const age = await w.call(["prune", "--max-age", "2d", "--yes"], {
			hosts: [host],
		});
		expect(age.code).toBe(0);
		expect(encoreGone).toBe(true);
		expect(await retentionRows(w)).toEqual([]);
	});

	test("a base that its encore kept new goes in the same prune as that encore", async () => {
		const w = await world();
		const base = idOf(await retentionPerform(w));
		const encore = await encoreOf(w, base);
		const other = idOf(await retentionPerform(w));
		ageForRetention(w, [base, 100], [encore, 50], [other, 2]);
		const args = ["prune", "--max-age", "90d", "--max-count", "2"];
		const dry = await w.call([...args, "-n", "--json"]);
		expect(json(dry).wouldPrune).toMatchObject([{ id: encore }, { id: base }]);
		const pruned = await w.call([...args, "--yes"], { hosts: [hostOf()] });
		expect(pruned.code).toBe(0);
		expect(pruned.err).not.toContain("--max-age");
		expect(await retentionRows(w)).toEqual([other]);
	});

	test("a size rule measures old concerts with no recorded size", async () => {
		const w = await world();
		const oldest = idOf(await retentionPerform(w));
		const newer = idOf(await retentionPerform(w));
		ageForRetention(w, [oldest, 10], [newer, 5]);
		unmeasured(w, oldest, newer);
		expect((await w.call(["keep", newer])).code).toBe(0);
		const host = hostOf(ECHO, { usage: () => 768 });
		const result = await w.call(["prune", "--max-size", "1KiB", "--yes"], {
			hosts: [host],
		});
		expect(result.code).toBe(0);
		expect(await retentionRows(w)).toEqual([newer]);
	});

	test("an impossible count limit warns and keeps even eligible concerts", async () => {
		const w = await world();
		const fresh = idOf(await retentionPerform(w));
		const marked = idOf(await retentionPerform(w));
		const eligible = idOf(await retentionPerform(w));
		ageForRetention(w, [marked, 10], [eligible, 5]);
		expect((await w.call(["keep", marked])).code).toBe(0);
		const result = await w.call(["prune", "--max-count", "1", "--yes"], {
			hosts: [hostOf()],
		});
		expect(result.code).toBe(1);
		expect(result.err.trim()).not.toBe("");
		expect((await retentionRows(w)).sort()).toEqual(
			[fresh, marked, eligible].sort(),
		);
	});

	test("a rule continues past an unreleasable concert and honors a mark made during deletion", async () => {
		const w = await world();
		const oldest = idOf(await retentionPerform(w));
		const marked = idOf(await retentionPerform(w));
		const next = idOf(await retentionPerform(w));
		ageForRetention(w, [oldest, 10], [marked, 7], [next, 5]);
		let markCode: number | undefined;
		const host = hostOf(ECHO, {
			release: async (id: string) => {
				if (id !== oldest) return;
				markCode = (await w.call(["keep", marked])).code;
				throw new Error("release unavailable");
			},
		});
		const result = await w.call(["prune", "--max-age", "2d", "--yes"], {
			hosts: [host],
		});
		expect(markCode).toBe(0);
		expect(result.err.trim()).not.toBe("");
		expect((await retentionRows(w)).sort()).toEqual([oldest, marked].sort());
	});

	test("a rule stops when a concurrent manual prune removes its next choice", async () => {
		const w = await world();
		const first = idOf(await retentionPerform(w));
		const next = idOf(await retentionPerform(w));
		const last = idOf(await retentionPerform(w));
		ageForRetention(w, [first, 10], [next, 7], [last, 5]);
		let competingCode: number | undefined;
		const host = hostOf(ECHO, {
			release: async (id: string) => {
				if (id !== first) return;
				competingCode = (
					await w.call(["prune", next, "--yes"], { hosts: [hostOf()] })
				).code;
			},
		});
		const limits = ["--max-age", "2d", "--max-count", "1"];
		const stopped = await w.call(["prune", ...limits, "--json"], {
			hosts: [host],
			confirm: async () => "yes",
		});
		expect(competingCode).toBe(0);
		expect(stopped.code).toBe(1);
		expect(json(stopped).unmet).toEqual(["maxAge"]);
		expect(stopped.err).not.toContain("--max-age");
		expect(await retentionRows(w)).toEqual([last]);
	});

	test("a rule that cannot delete one choice still stops at the next one that another prune removed", async () => {
		const w = await world();
		const stuck = idOf(await retentionPerform(w));
		const next = idOf(await retentionPerform(w));
		const last = idOf(await retentionPerform(w));
		ageForRetention(w, [stuck, 10], [next, 7], [last, 5]);
		const host = hostOf(ECHO, {
			release: async (id: string) => {
				if (id !== stuck) return;
				await w.call(["prune", next, "--yes"], { hosts: [hostOf()] });
				throw new Error("release unavailable");
			},
		});
		await w.call(["prune", "--max-age", "2d", "--yes"], { hosts: [host] });
		expect((await retentionRows(w)).sort()).toEqual([stuck, last].sort());
	});

	test("a concert that another prune deletes during the rule counts toward no limit", async () => {
		type During = "measuring" | "release" | "mark" | "failure";
		const leftAfter = async (during: During, ...limit: string[]) => {
			const w = await world();
			const first = idOf(await retentionPerform(w));
			const second = idOf(await retentionPerform(w));
			const third = idOf(await retentionPerform(w));
			const pruned = idOf(await retentionPerform(w));
			const all = [first, second, third, pruned];
			ageForRetention(w, [first, 10], [second, 7], [third, 5], [pruned, 3]);
			sizeForRetention(
				w,
				...all.map((id): [string, number] => [id, 1_048_576]),
			);
			if (during === "measuring") unmeasured(w, first);
			const meanwhile = async () => {
				await w.call(["prune", pruned, "--yes"], { hosts: [hostOf()] });
				if (during === "mark") await w.call(["keep", second]);
				if (during === "failure") throw new Error("release unavailable");
			};
			const host = hostOf(ECHO, {
				usage: async () => {
					await meanwhile();
					return 1_048_576;
				},
				release: (id: string) => (id === first ? meanwhile() : undefined),
			});
			await w.call(["prune", ...limit, "--yes"], { hosts: [host] });
			const rows = await retentionRows(w);
			return all.map((id) => rows.includes(id));
		};
		const firstGone = [false, true, true, false];
		const noneGone = [true, true, true, false];
		expect(await leftAfter("release", "--max-count", "2")).toEqual(firstGone);
		expect(await leftAfter("mark", "--max-count", "2")).toEqual(firstGone);
		expect(await leftAfter("failure", "--max-count", "3")).toEqual(noneGone);
		expect(await leftAfter("measuring", "--max-size", "3500KiB")).toEqual(
			noneGone,
		);
	});

	test("retention confirmation does not authorize an unshown replacement", async () => {
		const w = await world();
		const oldest = idOf(await retentionPerform(w));
		const next = idOf(await retentionPerform(w));
		const fresh = idOf(await retentionPerform(w));
		ageForRetention(w, [oldest, 10], [next, 5]);
		let confirmed = false;
		const result = await w.call(["prune", "--max-count", "2"], {
			hosts: [hostOf()],
			confirm: async () => {
				expect((await w.call(["keep", oldest])).code).toBe(0);
				confirmed = true;
				return "yes";
			},
		});
		expect(confirmed).toBe(true);
		expect(result.code).toBe(1);
		expect(result.err).toContain("--max-count");
		expect((await retentionRows(w)).sort()).toEqual(
			[oldest, next, fresh].sort(),
		);
	});

	test("a concert that is chosen only once an unshown one goes stays with it", async () => {
		const w = await world();
		const base = idOf(await retentionPerform(w));
		const encore = await encoreOf(w, base);
		const touring = idOf(await retentionPerform(w, "--tour", "t"));
		const recent = idOf(await retentionPerform(w));
		ageForRetention(w, [base, 110], [encore, 50], [touring, 100], [recent, 2]);
		const limits = ["--max-age", "90d", "--max-count", "3"];
		const result = await w.call(["prune", ...limits, "--json"], {
			hosts: [hostOf()],
			confirm: async () =>
				(await w.call(["tour", "set", "t", encore])).code === 0 ? "yes" : "no",
		});
		expect(result.code).toBe(1);
		expect(json(result)).toMatchObject({ pruned: [], unmet: ["maxCount"] });
		expect((await retentionRows(w)).sort()).toEqual(
			[base, encore, touring, recent].sort(),
		);
	});

	test("no concert goes in place of a shown base that an unshown encore keeps", async () => {
		const w = await world();
		const oldest = idOf(await retentionPerform(w));
		const base = idOf(await retentionPerform(w));
		const older = idOf(await retentionPerform(w));
		const newer = idOf(await retentionPerform(w));
		const last = idOf(await retentionPerform(w));
		ageForRetention(
			w,
			[oldest, 30],
			[base, 20],
			[older, 8],
			[newer, 7],
			[last, 5],
		);
		let encore = "";
		const result = await w.call(["prune", "--max-count", "2"], {
			hosts: [hostOf()],
			confirm: async () => {
				encore = await encoreOf(w, base);
				ageForRetention(w, [encore, 9]);
				await w.call(["prune", last, "--yes"], { hosts: [hostOf()] });
				return "yes";
			},
		});
		expect(result.code).toBe(1);
		expect((await retentionRows(w)).sort()).toEqual(
			[base, encore, older, newer].sort(),
		);
	});

	test("a shown concert still goes when an encore that was not shown is next in line", async () => {
		const w = await world();
		const base = idOf(await retentionPerform(w));
		const encore = await encoreOf(w, base);
		const shown = idOf(await retentionPerform(w));
		const recent = idOf(await retentionPerform(w));
		ageForRetention(w, [base, 100], [encore, 50], [shown, 60], [recent, 2]);
		let settled = "";
		const limits = ["--max-age", "90d", "--max-count", "3"];
		await w.call(["prune", ...limits], {
			hosts: [hostOf()],
			confirm: async () => {
				settled = idOf(await retentionPerform(w));
				return "yes";
			},
		});
		expect((await retentionRows(w)).sort()).toEqual(
			[base, encore, recent, settled].sort(),
		);
	});

	test("a concert that another prune makes old enough during the rule goes too", async () => {
		const w = await world();
		const first = idOf(await retentionPerform(w));
		const base = idOf(await retentionPerform(w));
		const encore = await encoreOf(w, base);
		ageForRetention(w, [first, 120], [base, 110], [encore, 50]);
		await w.call(["keep", encore]);
		const host = hostOf(ECHO, {
			release: async (id: string) => {
				if (id === first)
					await w.call(["prune", encore, "--yes"], { hosts: [hostOf()] });
			},
		});
		const args = ["prune", "--max-age", "90d", "--yes", "--json"];
		const result = await w.call(args, { hosts: [host] });
		expect(result.code).toBe(0);
		expect(json(result)).toMatchObject({ pruned: [first, base], unmet: [] });
	});

	test("a limit that a concert held by another prune exceeds is unmet", async () => {
		const w = await world();
		const oldest = idOf(await retentionPerform(w));
		const next = idOf(await retentionPerform(w));
		const last = idOf(await retentionPerform(w));
		ageForRetention(w, [oldest, 10], [next, 7], [last, 5]);
		let ruled: Awaited<ReturnType<typeof w.call>> | undefined;
		const holding = hostOf(ECHO, {
			dropWork: async () => {
				ruled = await w.call(["prune", "--max-count", "2", "--yes", "--json"], {
					hosts: [hostOf()],
				});
			},
		});
		await w.call(["prune", "--work", oldest, "--yes"], { hosts: [holding] });
		expect(ruled?.code).toBe(1);
		expect(ruled && json(ruled)).toMatchObject({
			pruned: [],
			unmet: ["maxCount"],
		});
	});

	test("a size limit is uncertain when a chosen concert that was not measured stays", async () => {
		const w = await world();
		const oldest = idOf(await retentionPerform(w));
		const unknown = idOf(await retentionPerform(w));
		await retentionPerform(w);
		ageForRetention(w, [oldest, 10], [unknown, 7]);
		unmeasured(w, unknown);
		const limits = ["--max-size", "1GiB", "--max-count", "2"];
		const result = await w.call(["prune", ...limits, "--json"], {
			hosts: [
				hostOf(ECHO, {
					usage: () => Promise.reject(new Error("usage unavailable")),
				}),
			],
			confirm: async () =>
				(await w.call(["keep", oldest])).code === 0 ? "yes" : "no",
		});
		const { pruned, unmet } = json(result);
		expect(pruned).toEqual([]);
		expect(unmet.sort()).toEqual(["maxCount", "maxSize"]);
		expect(result.err).toContain("--max-size");
	});

	test("a wrapped warning keeps the color of the concert's short id", async () => {
		const w = await world();
		const stuck = idOf(await retentionPerform(w));
		const fresh = idOf(await retentionPerform(w));
		ageForRetention(w, [stuck, 9]);
		const args = ["prune", "--max-count", "1", "--yes", "--color"];
		const result = await w.call(args, {
			hosts: [
				hostOf(ECHO, { release: () => Promise.reject(new Error("busy")) }),
			],
			stderrTerminal: () => ({ columns: 24, rows: 24 }),
		});
		expect(result.err).toContain(shortIds([stuck, fresh]).label(stuck, true));
	});

	const reportFile = (w: Awaited<ReturnType<typeof world>>) =>
		join(w.env.XDG_DATA_HOME, "maestro/retention-report.txt");
	const reportOf = (w: Awaited<ReturnType<typeof world>>) =>
		Bun.file(reportFile(w)).text();

	test("a settle names what its rule deleted and freed, and keeps only the last report in a file", async () => {
		const w = await world();
		const first = idOf(await retentionPerform(w));
		const second = idOf(await retentionPerform(w));
		const last = idOf(await retentionPerform(w));
		ageForRetention(w, [first, 9], [second, 8]);
		sizeForRetention(w, [first, 1024], [second, 2048]);
		await Bun.write(userRuleFile(w), "retention:\n  maxAge: 5d\n");
		const settled = await retentionPerform(w, "--json");
		for (const text of [settled.err, await reportOf(w)]) {
			expect(text).toContain(first);
			expect(text).toContain(second);
		}
		await Bun.write(userRuleFile(w), "retention:\n  maxCount: 1\n");
		expect((await retentionPerform(w)).code).toBe(0);
		const report = await reportOf(w);
		expect(report).toContain("maxCount");
		expect(report).not.toContain(first);
		expect(await retentionRows(w)).toContain(last);
		await Bun.write(userRuleFile(w), "retention:\n  maxCount: 9\n");
		await retentionPerform(w);
		expect(await reportOf(w)).toBe(report);
	});

	test("while another process applies a rule, a settle leaves it be and a prune by limits exits 1", async () => {
		const w = await world();
		const old = idOf(await retentionPerform(w));
		ageForRetention(w, [old, 9]);
		await Bun.write(userRuleFile(w), "retention:\n  maxAge: 5d\n");
		const free = takeLock(join(w.env.XDG_DATA_HOME, "maestro/retention.lock"));
		const settled = await retentionPerform(w);
		expect(settled.code).toBe(0);
		expect(await Bun.file(reportFile(w)).exists()).toBe(false);
		const refused = await w.call(["prune", "--max-age", "5d", "--yes"]);
		expect(refused.code).toBe(1);
		expect(await retentionRows(w)).toContain(old);
		free?.();
		await retentionPerform(w);
		expect(await retentionRows(w)).not.toContain(old);
	});

	test("a signal that stops the concert skips the rule, and one during the rule ends it after the current concert", async () => {
		const w = await world();
		const first = idOf(await retentionPerform(w));
		const second = idOf(await retentionPerform(w));
		ageForRetention(w, [first, 9], [second, 8]);
		await Bun.write(userRuleFile(w), "retention:\n  maxAge: 5d\n");
		const stopping = fakeHost({
			steps: {
				first: () => {
					process.emit("SIGTERM");
					return FIRST;
				},
				"echo/echo": [ECHO],
			},
		});
		const stopped = await w.call(["perform", ...GREET], { hosts: [stopping] });
		expect(stopped.code).toBe(143);
		expect(await retentionRows(w)).toContain(first);

		let stoppedAtSweep: boolean | undefined;
		const host = hostOf(ECHO, {
			release: async () => {
				process.emit("SIGINT");
			},
			sweep: (_store: string, _recorded: unknown, signal?: AbortSignal) => {
				stoppedAtSweep = signal?.aborted;
				return [];
			},
		});
		const settled = await w.call(["perform", ...GREET], { hosts: [host] });
		expect(settled.code).toBe(0);
		expect(await retentionRows(w)).not.toContain(first);
		expect(settled.err).not.toContain("maxAge");
		expect(await retentionRows(w)).toContain(second);
		expect(stoppedAtSweep).toBe(true);
	});

	test("a host's sweep runs once after a prune that deleted concerts, and its failure only warns", async () => {
		const w = await world();
		const ids = [
			idOf(await retentionPerform(w)),
			idOf(await retentionPerform(w)),
		];
		const failure = "the store is unreadable";
		const pruneWith = (release: () => Promise<void>) =>
			w.call(["prune", "--all", "--yes"], {
				hosts: [
					hostOf(ECHO, {
						release,
						sweep: () => {
							throw new Error(failure);
						},
					}),
				],
			});
		const none = await pruneWith(() => Promise.reject(new Error("busy")));
		expect(none.code).toBe(1);
		expect(none.err).not.toContain(failure);
		const all = await pruneWith(async () => {});
		expect(all.code).toBe(0);
		expect(all.out.trim().split("\n").sort()).toEqual(ids.sort());
		expect(all.err.split(failure)).toHaveLength(2);
	});

	test("limits hold together, and one that cannot be met stops no other", async () => {
		const w = await world();
		const marked = idOf(await retentionPerform(w));
		const oldest = idOf(await retentionPerform(w));
		const middle = idOf(await retentionPerform(w, "--tour", "t"));
		const newest = idOf(await retentionPerform(w, "--tour", "t"));
		ageForRetention(w, [marked, 9], [oldest, 8], [middle, 7], [newest, 6]);
		sizeForRetention(
			w,
			[marked, 2048],
			[oldest, 1024],
			[middle, 1024],
			[newest, 1024],
		);
		expect((await w.call(["keep", marked])).code).toBe(0);
		const chosen = async (...limits: string[]) => {
			const dry = await w.call(["prune", ...limits, "--dry-run", "--json"]);
			const { wouldPrune, unmet } = json(dry);
			const ids = wouldPrune.map(({ id }: { id: string }) => id);
			return { code: dry.code, ids, unmet };
		};
		expect(await chosen("--max-size", "4KiB", "--max-count", "2")).toEqual({
			code: 0,
			ids: [oldest, middle],
			unmet: [],
		});
		expect(await chosen("--max-size", "3KiB", "--max-count", "3")).toEqual({
			code: 0,
			ids: [oldest, middle],
			unmet: [],
		});
		// The newest is on the tour of the middle one, which is itself past the age.
		expect(await chosen("--max-age", "7d", "--max-count", "4")).toEqual({
			code: 0,
			ids: [oldest],
			unmet: [],
		});
		expect(await chosen("--max-size", "1KiB", "--max-count", "3")).toEqual({
			code: 1,
			ids: [oldest],
			unmet: ["maxSize"],
		});
	});

	test("a concert that cannot be deleted makes way for the next oldest and exits 1", async () => {
		const w = await world();
		const oldest = idOf(await retentionPerform(w));
		const base = idOf(await retentionPerform(w));
		const stuck = await encoreOf(w, base);
		const next = idOf(await retentionPerform(w));
		const fresh = idOf(await retentionPerform(w));
		ageForRetention(w, [oldest, 11], [base, 10], [stuck, 9], [next, 8]);
		const host = hostOf(ECHO, {
			release: async (id: string) => {
				if (id === stuck) throw new Error("busy");
			},
		});
		const limits = ["--max-age", "90d", "--max-count", "3"];
		const args = ["prune", ...limits, "--yes", "--json"];
		const pruned = await w.call(args, { hosts: [host] });
		expect(pruned.code).toBe(1);
		expect(json(pruned).unmet).toEqual([]);
		expect(pruned.err).toContain(stuck);
		expect(pruned.err).not.toContain("--max-count");
		expect((await retentionRows(w)).sort()).toEqual(
			[base, stuck, fresh].sort(),
		);
	});

	test("a failed deletion records its new size and stops a size rule that can no longer be met", async () => {
		const w = await world();
		const stuck = idOf(await retentionPerform(w));
		const next = idOf(await retentionPerform(w));
		ageForRetention(w, [stuck, 10], [next, 5]);
		sizeForRetention(w, [stuck, 2048], [next, 2048]);
		const host = hostOf(ECHO, {
			usage: () => 3072,
			release: async (id: string) => {
				if (id === stuck) throw new Error("release unavailable");
			},
		});
		const result = await w.call(
			["prune", "--max-size", "2KiB", "--yes", "--json"],
			{
				hosts: [host],
			},
		);
		expect((await retentionRows(w)).sort()).toEqual([stuck, next].sort());
		const rows: { id: string; diskUse?: number }[] = json(
			await w.call(["ls", "--json"]),
		);
		expect(
			rows.find(({ id }) => id === stuck)?.diskUse ?? 0,
		).toBeGreaterThanOrEqual(3072);
		expect(result.code).toBe(1);
		expect(result.err).toContain(stuck);
		expect(result.err).toContain("release unavailable");
	});

	test("an age rule keeps a concert whose tour became newer after the choice", async () => {
		const w = await world();
		const first = idOf(await retentionPerform(w));
		const touring = idOf(await retentionPerform(w, "--tour", "renewed"));
		const moved = idOf(await retentionPerform(w));
		const last = idOf(await retentionPerform(w));
		ageForRetention(w, [first, 10], [touring, 8], [moved, 7], [last, 6]);
		let newest = "";
		const host = hostOf(ECHO, {
			release: async (id: string) => {
				if (id !== first) return;
				newest = idOf(await retentionPerform(w, "--tour", "renewed"));
				await w.call(["tour", "set", "renewed", moved]);
			},
		});
		await w.call(["prune", "--max-age", "5d", "--yes"], { hosts: [host] });
		expect((await retentionRows(w)).sort()).toEqual(
			[touring, moved, newest].sort(),
		);
	});

	test("an age rule keeps a tour on which a settled concert runs again after the choice", async () => {
		const w = await world();
		const first = idOf(await retentionPerform(w));
		const touring = idOf(await retentionPerform(w, "--tour", "renewed"));
		const resumed = idOf(await retentionPerform(w, "--tour", "renewed"));
		ageForRetention(w, [first, 10], [touring, 8], [resumed, 7]);
		using db = new Database(join(w.env.XDG_DATA_HOME, "maestro/record.db"));
		const host = hostOf(ECHO, {
			release: () =>
				void db.run(
					"UPDATE concerts SET status = 'running', settled_at = NULL, pid = ? WHERE id = ?",
					[process.pid, resumed],
				),
		});
		await w.call(["prune", "--max-age", "5d", "--yes"], { hosts: [host] });
		expect((await retentionRows(w)).sort()).toEqual([touring, resumed].sort());
	});

	test("a failed deletion that leaves no known size stops a size rule alone", async () => {
		const w = await world();
		const stuck = idOf(await retentionPerform(w));
		const next = idOf(await retentionPerform(w));
		const fresh = idOf(await retentionPerform(w));
		ageForRetention(w, [stuck, 10], [next, 5]);
		sizeForRetention(w, [stuck, 1024], [next, 1024], [fresh, 1024]);
		const host = hostOf(ECHO, {
			usage: () => Promise.reject(new Error("usage unavailable")),
			release: async (id: string) => {
				if (id === stuck) throw new Error("release unavailable");
			},
		});
		const prune = async (...limits: string[]) =>
			w.call(["prune", ...limits, "--yes", "--json"], { hosts: [host] });
		const bySize = await prune("--max-size", "2KiB");
		expect(json(bySize)).toMatchObject({ pruned: [], unmet: ["maxSize"] });
		expect(bySize.err).toContain("usage unavailable");
		sizeForRetention(w, [stuck, 1024]);
		const byBoth = await prune("--max-size", "2KiB", "--max-count", "2");
		expect(json(byBoth)).toMatchObject({ pruned: [next], unmet: ["maxSize"] });
		expect(byBoth.err.split(next)).toHaveLength(2);
	});

	test("a count rule still takes a concert whose tour became newer, after the older ones", async () => {
		const w = await world();
		const first = idOf(await retentionPerform(w));
		const touring = idOf(await retentionPerform(w, "--tour", "renewed"));
		const last = idOf(await retentionPerform(w));
		ageForRetention(w, [first, 10], [touring, 8], [last, 6]);
		const host = hostOf(ECHO, {
			release: async (id: string) => {
				if (id === first) await retentionPerform(w, "--tour", "renewed");
			},
		});
		const args = ["prune", "--max-count", "1", "--yes", "--json"];
		const result = await w.call(args, { hosts: [host] });
		expect(json(result)).toMatchObject({
			pruned: [first, last, touring],
			unmet: [],
		});
	});

	test("a rule stops when another prune removes a choice as the tour of the next one becomes newer", async () => {
		const w = await world();
		const touring = idOf(await retentionPerform(w, "--tour", "renewed"));
		const pruned = idOf(await retentionPerform(w));
		const last = idOf(await retentionPerform(w));
		ageForRetention(w, [touring, 10], [pruned, 8], [last, 6]);
		unmeasured(w, touring);
		const host = hostOf(ECHO, {
			usage: async () => {
				await retentionPerform(w, "--tour", "renewed");
				await w.call(["prune", pruned, "--yes"], { hosts: [hostOf()] });
				return 1;
			},
		});
		const args = ["prune", "--max-age", "5d", "--yes", "--json"];
		const result = await w.call(args, { hosts: [host] });
		expect(json(result)).toMatchObject({ pruned: [] });
		expect(await retentionRows(w)).toContain(last);
	});

	test("a rule stops when another prune removes a choice while the rule measures a renewed tour", async () => {
		const w = await world();
		const first = idOf(await retentionPerform(w));
		const touring = idOf(await retentionPerform(w, "--tour", "renewed"));
		const pruned = idOf(await retentionPerform(w));
		const last = idOf(await retentionPerform(w));
		ageForRetention(w, [first, 10], [touring, 9], [pruned, 8], [last, 6]);
		const host = hostOf(ECHO, {
			release: async () => {
				const renewed = await retentionPerform(w, "--tour", "renewed");
				unmeasured(w, idOf(renewed));
			},
			usage: async () => {
				await w.call(["prune", pruned, "--yes"], { hosts: [hostOf()] });
				return 1;
			},
		});
		const limits = ["--max-age", "5d", "--max-size", "1GiB"];
		const result = await w.call(["prune", ...limits, "--yes", "--json"], {
			hosts: [host],
		});
		expect(result.code).toBe(1);
		expect(json(result).pruned).toEqual([first]);
		expect(result.err).toContain(pruned);
		expect(await retentionRows(w)).toContain(last);
	});

	test("a concert that failed to delete is not tried again once a tour becomes newer", async () => {
		const w = await world();
		const stuck = idOf(await retentionPerform(w));
		const touring = idOf(await retentionPerform(w, "--tour", "renewed"));
		ageForRetention(w, [stuck, 10], [touring, 8]);
		const host = hostOf(ECHO, {
			release: async () => {
				await retentionPerform(w, "--tour", "renewed");
				throw new Error("release unavailable");
			},
		});
		const args = ["prune", "--max-age", "5d", "--yes", "--json"];
		const result = await w.call(args, { hosts: [host] });
		expect(json(result).failures).toMatchObject([{ id: stuck }]);
	});

	test("an age limit that a failed and an unshown concert both hold up is unmet once", async () => {
		const w = await world();
		const stuck = idOf(await retentionPerform(w));
		const unshown = idOf(await retentionPerform(w));
		ageForRetention(w, [stuck, 10], [unshown, 8]);
		await w.call(["keep", unshown]);
		const result = await w.call(["prune", "--max-age", "5d", "--json"], {
			hosts: [
				hostOf(ECHO, { release: () => Promise.reject(new Error("busy")) }),
			],
			confirm: async () =>
				(await w.call(["keep", "--clear", unshown])).code === 0 ? "yes" : "no",
		});
		expect(json(result)).toMatchObject({
			failures: [{ id: stuck }],
			unmet: ["maxAge"],
		});
	});

	test("an age rule still deletes an eligible concert with damaged stored values", async () => {
		const w = await world();
		const old = idOf(await retentionPerform(w));
		const recent = idOf(await retentionPerform(w));
		ageForRetention(w, [old, 10], [recent, 1]);
		using db = new Database(join(w.env.XDG_DATA_HOME, "maestro/record.db"));
		db.run(
			"UPDATE concerts SET params = '{', config = '{', presets = '{', limits = '{', notes = '{' WHERE id = ?",
			[old],
		);

		const result = await w.call(
			["prune", "--max-age", "5d", "--yes", "--json"],
			{ hosts: [hostOf()] },
		);
		expect(result.code).toBe(0);
		expect(await retentionRows(w)).toEqual([recent]);
	});

	test("an unreadable graph keeps its concert and warns without stopping the age rule", async () => {
		const w = await world();
		const unreadable = idOf(await retentionPerform(w));
		const eligible = idOf(await retentionPerform(w));
		ageForRetention(w, [unreadable, 10], [eligible, 8]);
		using db = new Database(join(w.env.XDG_DATA_HOME, "maestro/record.db"));
		db.run("UPDATE concerts SET ir_zstd = x'00' WHERE id = ?", [unreadable]);
		const result = await w.call(
			["prune", "--max-age", "5d", "--yes", "--json"],
			{
				hosts: [hostOf()],
			},
		);
		expect(result.err).toContain(unreadable);
		expect(json(result).pruned).toEqual([eligible]);
		const kept = await w.call(["prune", unreadable, "--dry-run", "--json"], {
			hosts: [hostOf()],
		});
		expect(json(kept)).toMatchObject({ wouldPrune: [{ id: unreadable }] });
	});

	test("one concert with an unreadable graph leaves the listings whole, and only its own commands fail", async () => {
		const w = await world();
		const lost = await holding(w, ["--tour", "epic"]);
		process.emit("SIGTERM");
		await lost.performing;
		const healthy = idOf(
			await w.call(["perform", ...GREET], { hosts: [hostOf()] }),
		);
		using db = new Database(join(w.env.XDG_DATA_HOME, "maestro/record.db"));
		// A concert whose process died has no stored note counts, so a listing counts them from the graph.
		db.run("UPDATE concerts SET ir_zstd = x'00', notes = NULL WHERE id = ?", [
			lost.id,
		]);
		const hosts = [hostOf()];
		const reporting = {
			...hostOf(),
			text: { report: () => ({}), reportFields: { sightings: "Seen" } },
		};
		const listings = [
			["ls"],
			["ls", "--all"],
			["ls", "--json"],
			["ls", "--report", "sightings"],
			["approval"],
			["approval", "--json"],
			["tour"],
		];
		const drawn = await Promise.all(
			listings.map(async (args) => {
				const shown = await w.call(args, { hosts: [reporting] });
				const warned = shown.err.split(`maestro prune ${lost.id}`).length - 1;
				return [args.join(" "), shown.code, warned];
			}),
		);
		expect(drawn).toEqual(
			listings.map((args) => {
				const silent = args.includes("--json");
				return [args.join(" "), 0, silent ? 0 : 1];
			}),
		);
		const rows = json(await w.call(["ls", "--json"], { hosts }));
		expect(rows).toMatchObject([
			{ id: healthy, status: "ok" },
			{ id: lost.id, held: null, notes: {} },
		]);
		expect(json(await w.call(["approval", "--json"], { hosts }))).toEqual([]);
		const refusals = [
			["ls", lost.id],
			["approval", lost.id, "ok"],
		];
		const refused = await Promise.all(
			refusals.map(async (args) => {
				const { code, err } = await w.call(args, { hosts });
				const named = err.includes(`maestro prune ${lost.id}`);
				return [code, named, err.includes("bug in maestro")];
			}),
		);
		expect(refused).toEqual(refusals.map(() => [1, true, false]));
		expect((await w.call(["prune", lost.id, "--yes"], { hosts })).code).toBe(0);
	});

	test("a chain of encores is as new as its last, and stays whole while that one must", async () => {
		const w = await world();
		const base = idOf(await retentionPerform(w));
		const middle = await encoreOf(w, base);
		const last = await encoreOf(w, middle);
		ageForRetention(w, [base, 9], [middle, 8], [last, 2]);
		const dry = async (...limit: string[]) =>
			json(await w.call(["prune", ...limit, "--dry-run", "--json"]));
		expect(await dry("--max-age", "5d")).toMatchObject({ wouldPrune: [] });
		expect((await w.call(["keep", last])).code).toBe(0);
		expect(await dry("--max-count", "2")).toMatchObject({
			wouldPrune: [],
			unmet: ["maxCount"],
		});
	});

	test("a signal while a rule measures ends it before the next concert, and the size it found is kept", async () => {
		const w = await world();
		const ids = [await retentionPerform(w), await retentionPerform(w)].map(
			idOf,
		);
		ageForRetention(w, ...ids.map((id): [string, number] => [id, 9]));
		unmeasured(w, ...ids);
		const host = hostOf(ECHO, {
			usage: () => {
				process.emit("SIGINT");
				return 768;
			},
		});
		const args = ["prune", "--max-size", "1KiB", "--yes", "--json"];
		const stopped = await w.call(args, { hosts: [host] });
		expect(stopped.code).toBe(130);
		expect(json(stopped).unmet).toEqual(["maxSize"]);
		const rows: { id: string; diskUse?: number }[] = json(
			await w.call(["ls", "--json"]),
		);
		expect(rows.map(({ id }) => id).sort()).toEqual(ids.sort());
		expect(rows.filter(({ diskUse }) => diskUse)).toHaveLength(1);

		const [older = "", newer = ""] = ids;
		sizeForRetention(w, [older, 768]);
		unmeasured(w, newer);
		const roomy = ["prune", "--max-size", "4KiB", "--yes", "--json"];
		const known = await w.call(roomy, { hosts: [host] });
		expect(known.code).toBe(130);
		expect(json(known).unmet).toEqual([]);
	});

	test("a concert that stays and cannot be measured is named, and leaves a size limit unmet", async () => {
		const w = await world();
		const known = idOf(await retentionPerform(w));
		const unknown = idOf(await retentionPerform(w));
		ageForRetention(w, [known, 10], [unknown, 5]);
		sizeForRetention(w, [known, 2048]);
		unmeasured(w, unknown);
		const host = hostOf(ECHO, {
			usage: () => Promise.reject(new Error("usage unavailable")),
		});
		const prune = (...otherLimits: string[]) =>
			w.call(
				["prune", "--max-size", "1KiB", ...otherLimits, "--yes", "--json"],
				{ hosts: [host] },
			);
		await w.call(["keep", unknown]);
		const marked = await prune();
		expect(marked.code).toBe(1);
		expect(marked.err).toContain(unknown);
		expect(marked.err).toContain("usage unavailable");
		expect(json(marked).unmet).toEqual(["maxSize"]);
		expect((await retentionRows(w)).sort()).toEqual([known, unknown].sort());
		await w.call(["keep", "--clear", unknown]);
		expect((await prune()).code).toBe(1);
		expect((await retentionRows(w)).sort()).toEqual([known, unknown].sort());
		expect((await prune("--max-age", "7d")).code).toBe(1);
		expect(await retentionRows(w)).toEqual([unknown]);
		const fresh = idOf(await retentionPerform(w));
		sizeForRetention(w, [fresh, 512]);
		const gone = await prune("--max-count", "1");
		expect(gone.code).toBe(0);
		expect(json(gone).unmet).toEqual([]);
		expect(await retentionRows(w)).toEqual([fresh]);
	});

	test("a size limit that an unshown and an unmeasured concert both hold up is unmet once", async () => {
		const w = await world();
		const oldest = idOf(await retentionPerform(w));
		const next = idOf(await retentionPerform(w));
		const unknown = idOf(await retentionPerform(w));
		ageForRetention(w, [oldest, 10], [next, 7], [unknown, 5]);
		sizeForRetention(w, [oldest, 1024], [next, 1024]);
		unmeasured(w, unknown);
		const result = await w.call(["prune", "--max-size", "1KiB", "--json"], {
			hosts: [
				hostOf(ECHO, {
					usage: () => Promise.reject(new Error("usage unavailable")),
				}),
			],
			confirm: async () => {
				await w.call(["keep", oldest]);
				return "yes";
			},
		});
		expect(json(result)).toMatchObject({ pruned: [], unmet: ["maxSize"] });
		expect(result.err.match(/--max-size/g)).toHaveLength(1);
	});

	test("a running encore keeps its base whole and counts toward no limit", async () => {
		const w = await world();
		const base = idOf(await retentionPerform(w));
		const encore = await encoreOf(w, base);
		const other = idOf(await retentionPerform(w));
		ageForRetention(w, [base, 10], [other, 9]);
		using db = new Database(join(w.env.XDG_DATA_HOME, "maestro/record.db"));
		db.run(
			"UPDATE concerts SET status = 'running', settled_at = NULL, pid = ? WHERE id = ?",
			[process.pid, encore],
		);
		const dry = async (count: string) =>
			json(await w.call(["prune", "--max-count", count, "-n", "--json"]));
		expect(await dry("2")).toMatchObject({ wouldPrune: [], unmet: [] });
		expect(await dry("1")).toMatchObject({
			wouldPrune: [{ id: other }],
			unmet: [],
		});
	});

	test("a rule that fails midway or turns bad warns, and fails a prune but not a settle", async () => {
		const w = await world();
		const old = idOf(await retentionPerform(w));
		ageForRetention(w, [old, 9]);
		const performing = (rule: string) =>
			fakeHost({
				steps: {
					first: () => {
						writeFileSync(userRuleFile(w), rule);
						return FIRST;
					},
					"echo/echo": [ECHO],
				},
			});
		await mkdir(reportFile(w));
		await Bun.write(userRuleFile(w), "");
		const bad = await w.call(["perform", ...GREET], {
			hosts: [performing("retention:\n  maxAge: soon\n")],
		});
		expect(bad.code).toBe(0);
		expect(bad.err).toContain("config.yaml:2");

		using db = new Database(join(w.env.XDG_DATA_HOME, "maestro/record.db"));
		unmeasured(w, old);
		const breaking = hostOf(ECHO, {
			usage: () => {
				db.run("ALTER TABLE concerts RENAME TO gone");
				return 1;
			},
		});
		const failed = await w.call(["prune", "--max-size", "1GiB", "--yes"], {
			hosts: [breaking],
		});
		expect(failed.code).toBe(1);
	});

	test("prune by limits shows the concerts before it asks, and deletes none on a no", async () => {
		const w = await world();
		const old = idOf(await retentionPerform(w));
		ageForRetention(w, [old, 9]);
		const err: string[] = [];
		let shown = false;
		const declined = await w.call(["prune", "--max-age", "5d"], {
			stderr: (line: string) => void err.push(line),
			confirm: async () => {
				shown = err.join("\n").includes(old);
				return "no";
			},
		});
		expect(shown).toBe(true);
		expect(declined.code).toBe(0);
		expect(await retentionRows(w)).toEqual([old]);
		expect((await w.call(["prune", "--max-age", "90d"])).code).toBe(0);
	});

	test("a rule that sets no limit or an unknown one is refused with its key", async () => {
		const w = await world();
		for (const [rule, named] of [
			["{}", "retention"],
			["{ maxAge: 9d, maxDays: 9 }", "retention.maxDays"],
			['{ maxCount: "2" }', "retention.maxCount"],
		] as const) {
			await Bun.write(userRuleFile(w), `retention: ${rule}\n`);
			const refused = await retentionPerform(w);
			expect(refused.code, rule).not.toBe(0);
			expect(refused.err).toContain(named);
		}
	});

	test("a concert whose snapshot sets params of a pack named retention is neither resumed nor encored", async () => {
		const w = await world();
		const flaky = { hosts: [hostOf({ outcome: "failed", reason: "flaky" })] };
		const id = idOf(await w.call(["perform", ...GREET], flaky));
		const path = join(w.env.XDG_DATA_HOME, "maestro/record.db");
		using db = new Database(path);
		const recorded = () => {
			const record = openRecord(path);
			try {
				return record.find(id);
			} finally {
				record.close();
			}
		};
		const layer = (text: string) =>
			JSON.stringify({
				layers: [{ text, from: { layer: "user", file: "/u/config.yaml" } }],
			});
		const [{ composition, ir_zstd }] = db
			.query<{ composition: string; ir_zstd: Uint8Array }, []>(
				"SELECT composition, ir_zstd FROM concerts",
			)
			.all() as [{ composition: string; ir_zstd: Uint8Array }];
		const params = `packs: [${w.pack}]\nretention:\n  ${composition}:\n    name: x\n`;
		const refuses = async (...args: string[]) => {
			const before = recorded();
			const refused = await w.call(args, { hosts: [hostOf()] });
			expect(refused.code).toBe(1);
			expect(refused.err).toContain(id);
			expect(recorded()).toEqual(before);
		};
		db.run("UPDATE concerts SET pack = 'retention', snapshot = ?", [
			layer(params),
		]);
		await refuses("resume", id);
		await refuses("encore", id, "Improve it");

		const ir = JSON.parse(Bun.zstdDecompressSync(ir_zstd).toString());
		// An older IR names no pack in its scopes.
		for (const pack of ["retention", undefined]) {
			const scopes = ir.scopes.map((s: object) => ({ ...s, pack }));
			db.run("UPDATE concerts SET pack = 'demo', ir_zstd = ?, snapshot = ?", [
				Bun.zstdCompressSync(JSON.stringify({ ...ir, scopes })),
				layer(
					`packs: [${w.pack}]\nretention:\n  ${ir.scopes[0].composition}: { name: x }\n`,
				),
			]);
			await refuses("resume", id);
		}
		const resumes = async (concert: string) =>
			expect(
				(await w.call(["resume", concert], { hosts: [hostOf()] })).code,
			).toBe(0);
		db.run("UPDATE concerts SET snapshot = ?", [
			layer(`packs: [${w.pack}]\nretention:\n  maxCount: 2\n`),
		]);
		await resumes(id);

		const other = idOf(await w.call(["perform", ...GREET], flaky));
		db.run("UPDATE concerts SET snapshot = ? WHERE id = ?", [
			layer(params),
			other,
		]);
		await resumes(other);
	});

	test("a concert of a bare file named retention resumes with the params its snapshot sets", async () => {
		const w = await world();
		const file = join(w.cwd, "retention.ts");
		await Bun.write(file, ONE_COMPOSITION);
		const performed = await w.call(["perform", file], {
			hosts: [
				fakeHost({ steps: { write: [{ outcome: "failed", reason: "no" }] } }),
			],
		});
		using db = new Database(join(w.env.XDG_DATA_HOME, "maestro/record.db"));
		const text = "retention:\n  solo:\n    name: x\n";
		db.run("UPDATE concerts SET snapshot = ?", [
			JSON.stringify({
				layers: [{ text, from: { layer: "user", file: "/u/config.yaml" } }],
			}),
		]);
		const resumed = await w.call(["resume", idOf(performed)], {
			hosts: [fakeHost({ steps: { write: [{ outcome: "ok", outputs: {} }] } })],
		});
		expect(resumed.code).toBe(0);
	});
});

describe("prune", () => {
	test("keep refuses to mark a concert during its prune, marking no other, and clears a mark", async () => {
		const w = await world();
		const perform = async () =>
			idOf(await w.call(["perform", ...GREET], { hosts: [hostOf()] }));
		const other = await perform();
		const id = await perform();
		let refusal: { code: number; err: string } | undefined;
		let cleared: number | undefined;
		const host = hostOf(ECHO, {
			release: async () => {
				refusal = await w.call(["keep", other, id]);
				cleared = (await w.call(["keep", "--clear", id])).code;
				throw new Error("release unavailable");
			},
		});
		await w.call(["prune", id, "--yes"], { hosts: [host] });
		expect([refusal?.code, cleared]).toEqual([1, 0]);
		expect(refusal?.err).not.toContain("bug in maestro");
		expect(json(await w.call(["ls", "--json"]))).toMatchObject([
			{ id, keep: false },
			{ id: other, keep: false },
		]);
	});

	test("a concert marked while prune asks is kept", async () => {
		const w = await world();
		const id = idOf(await w.call(["perform", ...GREET], { hosts: [hostOf()] }));
		const pruned = await w.call(["prune", "--all", "--json"], {
			hosts: [hostOf()],
			confirm: async () =>
				(await w.call(["keep", id])).code === 0 ? "yes" : "no",
		});
		expect(pruned.code).toBe(1);
		expect(json(pruned)).toMatchObject({ pruned: [], failures: [{ id }] });
		expect(json(await w.call(["ls", "--json"]))).toMatchObject([
			{ id, keep: true },
		]);
	});

	test.each(["--all", "--status=ok"])(
		"prune %s spares a marked concert but pruning it by id deletes it",
		async (selection) => {
			const w = await world();
			const deps = { hosts: [hostOf()] };
			const perform = async () =>
				idOf(await w.call(["perform", ...GREET], deps));
			const kept = await perform();
			const ordinary = await perform();
			expect((await w.call(["keep", kept])).code).toBe(0);
			const declined = await w.call(["prune", selection, "--json"], {
				...deps,
				confirm: async () => "no",
			});
			expect(json(declined)).toMatchObject({ pruned: [], marked: 1 });
			const broad = await w.call(["prune", selection, "--yes", "--json"], deps);
			expect(broad.code).toBe(0);
			expect(json(broad).marked).toBe(1);
			expect(broad.err).toBe("");
			expect(json(broad).pruned).toEqual([ordinary]);
			expect(json(await w.call(["ls", "--json"]))).toMatchObject([
				{ id: kept, keep: true },
			]);
			const named = await w.call(["prune", kept, "--yes", "--json"], deps);
			expect(named.code).toBe(0);
			expect(json(named).pruned).toEqual([kept]);
			expect(json(await w.call(["ls", "--json"]))).toEqual([]);
		},
	);

	test.each(["--all", "--status=ok"])(
		"prune --work %s includes a marked concert without deleting its record",
		async (selection) => {
			const w = await world();
			const deps = { hosts: [hostOf()] };
			const id = idOf(await w.call(["perform", ...GREET], deps));
			expect((await w.call(["keep", id])).code).toBe(0);
			const work = await w.call(
				["prune", "--work", selection, "--yes", "--json"],
				deps,
			);
			expect(work.code).toBe(0);
			expect(json(work).pruned).toEqual([id]);
			expect(json(await w.call(["ls", "--json"]))).toMatchObject([
				{ id, keep: true },
			]);
		},
	);
	test("prune --all deletes every settled concert and skips running concerts", async () => {
		const w = await world();
		const settled: string[] = [];
		for (const echo of [
			ECHO,
			{ outcome: "failed", reason: "flaky" },
			{ outcome: "rejected", reason: "no" },
		]) {
			const performed = await w.call(["perform", ...GREET], {
				hosts: [hostOf(echo)],
			});
			settled.push(idOf(performed));
		}
		const started = Promise.withResolvers<void>();
		const finish = Promise.withResolvers<typeof ECHO>();
		const performing = w.call(["perform", ...GREET], {
			hosts: [
				hostOf(ECHO, {
					steps: {
						first: () => {
							started.resolve();
							return finish.promise;
						},
					},
				}),
			],
		});
		try {
			await started.promise;
			const before: { id: string; status: string }[] = json(
				await w.call(["ls", "--json"]),
			);
			const running = before.filter((row) => row.status === "running");
			expect(running).toHaveLength(1);
			const pruned = await w.call(["prune", "--all", "--yes", "--json"]);
			expect(pruned.code).toBe(0);
			expect(json(pruned)).toMatchObject({
				pruned: expect.arrayContaining(settled),
				failures: [],
			});
			expect(json(pruned).pruned).toHaveLength(3);
			const after: { id: string; status: string }[] = json(
				await w.call(["ls", "--json"]),
			);
			expect(after.map((row) => ({ id: row.id, status: row.status }))).toEqual(
				running.map((row) => ({ id: row.id, status: "running" })),
			);
		} finally {
			finish.resolve(ECHO);
			await performing;
		}
	});

	test("prune --all asks before deleting and a declined confirmation keeps every concert", async () => {
		const w = await world();
		const id = idOf(await w.call(["perform", ...GREET], { hosts: [hostOf()] }));
		const asked: string[] = [];
		const declined = await w.call(["prune", "--all"], {
			confirm: async (question) => {
				asked.push(question);
				return "no";
			},
		});
		expect(declined.code).toBe(0);
		expect(asked).toHaveLength(1);
		expect(asked[0]).not.toBe("");
		expect(json(await w.call(["ls", "--json"]))).toMatchObject([{ id }]);
		const accepted = await w.call(["prune", "--all"], {
			confirm: async () => "yes",
		});
		expect(accepted.code).toBe(0);
		expect(accepted.out).toBe(id);
		expect(json(await w.call(["ls", "--json"]))).toEqual([]);
		expect(await w.call(["prune", "--all"])).toMatchObject({ code: 0 });
	});

	test("prune --all --yes reports an unreleasable concert as kept and deletes the others", async () => {
		const w = await world();
		const gone = idOf(
			await w.call(["perform", ...GREET], { hosts: [hostOf()] }),
		);
		const kept = idOf(
			await w.call(["perform", ...GREET], { hosts: [hostOf()] }),
		);
		const host = hostOf(ECHO, {
			release: (id: string) => {
				if (id === kept) throw new Error("release unavailable");
			},
		});
		const pruned = await w.call(["prune", "--all", "--yes", "--json"], {
			hosts: [host],
		});
		expect(pruned.code).toBe(1);
		const doc = json(pruned);
		expect(doc.pruned).toEqual([gone]);
		expect(doc.failures).toEqual([{ id: kept, reason: expect.any(String) }]);
		expect(doc.failures[0].reason).not.toBe("");
		expect(json(await w.call(["ls", "--json"]))).toMatchObject([{ id: kept }]);
	});

	const ids = async (w: Awaited<ReturnType<typeof world>>) =>
		json(await w.call(["ls", "--json"])).map((r: { id: string }) => r.id);

	test("deletes the record, the directory and what the hosts hold, after a yes", async () => {
		const w = await world();
		const released: string[] = [];
		const host = hostOf(ECHO, {
			release: (id: string) => void released.push(id),
		});
		const perform = async () =>
			idOf(await w.call(["perform", ...GREET], { hosts: [host] }));
		const [a, b] = [await perform(), await perform()];
		const dir = join(w.env.XDG_DATA_HOME, "maestro/concerts", a);
		await Bun.write(join(dir, "artifacts/a.txt"), "x".repeat(10));
		unmeasured(w, a);
		const asked: string[] = [];
		const answer = (given: Answer) => ({
			hosts: [host],
			confirm: async (question: string) => {
				asked.push(question);
				return given;
			},
		});

		expect(await w.call(["prune", a], { hosts: [host] })).toMatchObject({
			code: 2,
			err: expect.stringMatching(/no terminal to ask on\n {2}Pass --yes/),
		});
		expect(await w.call(["prune", a], answer("no"))).toMatchObject({
			code: 0,
			err: "nothing pruned",
		});
		expect(await ids(w)).toEqual([b, a]);
		expect(json(await w.call(["prune", a, "--json"], answer("no")))).toEqual({
			pruned: [],
			freed: 0,
			failures: [],
		});

		const pruned = await w.call(["prune", a], answer("yes"));
		expect(asked).toEqual(Array(3).fill("Prune 1 concert, freeing 10 B?"));
		expect(pruned).toMatchObject({
			code: 0,
			out: a,
			err: "pruned 1, freed 10 B",
		});
		expect(await ids(w)).toEqual([b]);
		expect(released).toEqual([a]);
		expect(await Bun.file(join(dir, "artifacts/a.txt")).exists()).toBe(false);
		expect(json(await w.call(["prune", b, "--yes", "--json"]))).toEqual({
			pruned: [b],
			freed: 0,
			failures: [],
		});
	});

	test("prune by id deletes a settled concert with damaged stored values", async () => {
		const w = await world();
		const deps = { hosts: [hostOf()] };
		const id = idOf(await w.call(["perform", ...GREET], deps));
		using db = new Database(join(w.env.XDG_DATA_HOME, "maestro/record.db"));
		db.run(
			"UPDATE concerts SET params = '{', config = '{', presets = '{', limits = '{', notes = '{' WHERE id = ?",
			[id],
		);

		expect((await w.call(["prune", id, "--yes"], deps)).code).toBe(0);
		const listed = await w.call(["ls", "--json"], deps);
		expect(listed.code).toBe(0);
		expect(json(listed)).toEqual([]);
	});

	test("prune deletes a settled concert when the installed packs folder cannot be listed", async () => {
		const w = await world();
		const deps = { hosts: [hostOf()] };
		const performed = await w.call(["perform", ...GREET], deps);
		expect(performed.code).toBe(0);
		const id = idOf(performed);
		const packs = join(w.env.XDG_DATA_HOME, "maestro/packs");
		await rm(packs, { force: true, recursive: true });
		await Bun.write(packs, "not a directory");
		const result = await w.call(["prune", id, "--yes"], deps);
		await rm(packs);
		expect(result).toMatchObject({ code: 0 });
		expect(await ids(w)).toEqual([]);
	});

	test("--before takes the settled concerts older than it, narrowed by --tour", async () => {
		const w = await world();
		const perform = async (tour: string) =>
			idOf(
				await w.call(["perform", ...GREET, "--tour", tour], {
					hosts: [hostOf()],
				}),
			);
		const [x, y] = [await perform("t1"), await perform("t2")];
		expect(
			json(await w.call(["prune", "--before", "1d", "--yes", "--json"])),
		).toMatchObject({ pruned: [] });
		await Bun.sleep(1100);
		expect(
			json(
				await w.call([
					"prune",
					"--before",
					"1s",
					"--tour",
					"t1",
					"--yes",
					"--json",
				]),
			),
		).toMatchObject({
			pruned: [x],
		});
		expect(await ids(w)).toEqual([y]);
	});

	test("--tour alone takes that tour's settled concerts, after a yes", async () => {
		const w = await world();
		const perform = async (tour: string) =>
			idOf(
				await w.call(["perform", ...GREET, "--tour", tour], {
					hosts: [hostOf()],
				}),
			);
		const [x, y] = [await perform("t1"), await perform("t2")];
		expect(await w.call(["prune", "--tour", "t1"])).toMatchObject({
			code: 2,
			err: expect.stringMatching(/no terminal to ask on\n {2}Pass --yes/),
		});
		expect(
			json(await w.call(["prune", "--tour", "t1", "--yes", "--json"])),
		).toMatchObject({ pruned: [x] });
		expect(await ids(w)).toEqual([y]);
	});

	test("--status and --composition take the settled concerts that match, with the other filters", async () => {
		const w = await world();
		const perform = async (host: Host) =>
			idOf(await w.call(["perform", ...GREET], { hosts: [host] }));
		const failed = await perform(hostOf({ outcome: "failed", reason: "x" }));
		const ok = await perform(hostOf());
		const prune = async (...flags: string[]) =>
			json(await w.call(["prune", ...flags, "--yes", "--json"])).pruned;
		expect(await prune("--composition", "other.greet")).toEqual([]);
		expect(await prune("--status", "failed", "--workspace", "none")).toEqual(
			[],
		);
		expect(await prune("--status", "failed")).toEqual([failed]);
		expect(await ids(w)).toEqual([ok]);
		expect(await prune("--composition", "demo.greet")).toEqual([ok]);
	});

	test("a concert that starts running while it is measured stays untouched, and the rest are pruned", async () => {
		const w = await world();
		const db = join(w.env.XDG_DATA_HOME, "maestro/record.db");
		let flipped: string | undefined;
		const freed = new Set<string>();
		const host = hostOf(ECHO, {
			usage: (id: string) => {
				if (id !== flipped) return 0;
				const database = new Database(db);
				database.exec("UPDATE concerts SET status = 'running' WHERE id = ?", [
					id,
				]);
				database.close();
				return 0;
			},
			release: (id: string) => void freed.add(id),
		});
		const perform = async () =>
			idOf(await w.call(["perform", ...GREET], { hosts: [host] }));
		const [a, b] = [await perform(), await perform()];
		unmeasured(w, a, b);
		const file = join(
			w.env.XDG_DATA_HOME,
			"maestro/concerts",
			a,
			"artifacts/a.txt",
		);
		await Bun.write(file, "x");
		flipped = a;
		const pruned = await w.call(["prune", a, b, "--yes", "--json"], {
			hosts: [host],
		});
		expect(pruned.code).toBe(1);
		expect(json(pruned)).toEqual({
			pruned: [b],
			freed: 0,
			failures: [{ id: a, reason: `it is running in process ${process.pid}` }],
		});
		expect([...freed]).toEqual([b]);
		expect(await Bun.file(file).exists()).toBe(true);
	});

	test.each([
		["release", [], [], 2],
		["dropWork", ["--work"], ["failed"], 0],
	])(
		"during a prune's %s its concert keeps its status and takes no resume and no other prune, which prunes the rest",
		async (phase, flags: string[], left: string[], resumed: number) => {
			const w = await world();
			const hosts = [hostOf()];
			const statuses = async () =>
				json(await w.call(["ls", "--json"])).map(
					({ status }: { status: string }) => status,
				);
			const during: unknown[] = [];
			const perform = async () =>
				idOf(
					await w.call(["perform", ...GREET], {
						hosts: [hostOf({ outcome: "failed", reason: "x" })],
					}),
				);
			const [id, rest] = [await perform(), await perform()];
			const pruning = hostOf(ECHO, {
				[phase]: async () => {
					const resume = await w.call(["resume", id], { hosts });
					const other = await w.call(["prune", id, rest, "--yes", "--json"], {
						hosts,
					});
					during.push(resume.code, other.code, json(other), await statuses());
				},
			});
			expect(
				await w.call(["prune", ...flags, id, "--yes"], { hosts: [pruning] }),
			).toMatchObject({ code: 0, out: id });
			const kept = { id, reason: expect.stringContaining(`${process.pid}`) };
			expect(during).toEqual([
				1,
				1,
				expect.objectContaining({ pruned: [rest], failures: [kept] }),
				["failed"],
			]);
			expect(await statuses()).toEqual(left);
			expect((await w.call(["resume", id], { hosts })).code).toBe(resumed);
		},
	);

	test.skipIf(process.getuid?.() === 0)(
		"a concert whose directory cannot be deleted stays in ls and exits 1, and the rest are pruned",
		async () => {
			const w = await world();
			const deps = { hosts: [hostOf()] };
			const perform = async () =>
				idOf(await w.call(["perform", ...GREET], deps));
			const [kept, gone] = [await perform(), await perform()];
			const dir = join(w.env.XDG_DATA_HOME, "maestro/concerts", kept);
			const blocked = join(dir, "artifacts/sub");
			await Bun.write(join(blocked, "a.txt"), "x");
			await chmod(blocked, 0o555);
			try {
				const pruned = await w.call(
					["prune", kept, gone, "--yes", "--json"],
					deps,
				);
				expect(pruned.code).toBe(1);
				expect(json(pruned)).toMatchObject({
					pruned: [gone],
					failures: [{ id: kept, reason: expect.stringContaining(dir) }],
				});
				expect(await ids(w)).toEqual([kept]);
			} finally {
				await chmod(blocked, 0o755);
			}
			expect((await w.call(["prune", kept, "--yes"], deps)).code).toBe(0);
			expect(await ids(w)).toEqual([]);
		},
	);

	test.each(["resume", "prune"])(
		"a %s by an older maestro during a prune's release leaves the rest to be pruned",
		async (by) => {
			const w = await world();
			const db = join(w.env.XDG_DATA_HOME, "maestro/record.db");
			const perform = async () =>
				idOf(await w.call(["perform", ...GREET], { hosts: [hostOf()] }));
			const [a, b] = [await perform(), await perform()];
			const host = hostOf(ECHO, {
				release: (id: string) => {
					if (id !== a) return;
					if (by === "prune") {
						const record = openRecord(db);
						record.remove(id);
						record.close();
						return;
					}
					const older = new Database(db);
					older.run(
						"UPDATE concerts SET status = 'running', pid = ? WHERE id = ?",
						[process.pid, id],
					);
					older.close();
				},
			});
			const pruned = await w.call(["prune", a, b, "--yes", "--json"], {
				hosts: [host],
			});
			const kept = {
				id: a,
				reason: `it is running in process ${process.pid}`,
			};
			expect(json(pruned)).toMatchObject(
				by === "prune"
					? { pruned: [a, b], failures: [] }
					: { pruned: [b], failures: [kept] },
			);
		},
	);

	test("a concert another prune removes while it is measured counts as pruned, and the rest are pruned", async () => {
		const w = await world();
		let raced: string | undefined;
		const host = hostOf(ECHO, {
			usage: async (id: string) => {
				if (id !== raced) return 0;
				raced = undefined;
				await w.call(["prune", id, "--yes"], { hosts: [hostOf()] });
				return 0;
			},
		});
		const perform = async () =>
			idOf(await w.call(["perform", ...GREET], { hosts: [host] }));
		const [a, b] = [await perform(), await perform()];
		unmeasured(w, a, b);
		raced = a;
		const pruned = await w.call(["prune", a, b, "--yes", "--json"], {
			hosts: [host],
		});
		expect(pruned.code).toBe(0);
		expect(json(pruned)).toMatchObject({ pruned: [a, b], failures: [] });
		expect(await ids(w)).toEqual([]);
	});

	test("a host that cannot release a concert keeps it, names the host and exits 1", async () => {
		const w = await world();
		const host = hostOf(ECHO, {
			release: () => Promise.reject(new Error("boom")),
		});
		const id = idOf(await w.call(["perform", ...GREET], { hosts: [host] }));
		const pruned = await w.call(["prune", id, "--yes"], { hosts: [host] });
		expect(pruned).toMatchObject({ code: 1, out: "" });
		expect(pruned.err).toContain(
			`concert ${id} kept: host 'fake' could not release it: boom`,
		);
		expect(pruned.err).toMatch(/\n.*Fix that/);
		expect(await ids(w)).toEqual([id]);
	});

	test.each(["before", "after"])(
		"prune --work reports both concerts pruned without a freed total when a host cannot measure %s the drop",
		async (phase) => {
			const w = await world();
			const perform = async () =>
				idOf(await w.call(["perform", ...GREET], { hosts: [hostOf()] }));
			const whole = await perform();
			const incomplete = await perform();
			const bytes = new Map([
				[whole, 2048],
				[incomplete, 4096],
			]);
			const host = hostOf(ECHO, {
				usage: (id: string) => {
					const held = bytes.get(id) ?? 0;
					if (id === incomplete && held === (phase === "before" ? 4096 : 0))
						throw new Error("usage unavailable");
					return held;
				},
				dropWork: (id: string) => {
					bytes.delete(id);
				},
			});
			const result = await w.call(
				["prune", "--work", whole, incomplete, "--yes", "--json"],
				{ hosts: [host] },
			);
			expect(result).toMatchObject({ code: 0, err: "" });
			const report = json(result);
			expect([...report.pruned].sort()).toEqual([whole, incomplete].sort());
			expect(report.failures).toEqual([]);
			expect(report).not.toHaveProperty("freed");
			const rows = json(await w.call(["ls", "--json"]));
			const row = rows.find((r: { id: string }) => r.id === incomplete);
			expect(typeof row.diskUse).toBe(
				phase === "before" ? "number" : "undefined",
			);
		},
	);

	test.skipIf(process.getuid?.() === 0).each([
		["concert directory", "", 0o000],
		["directory inside a concert's directory", "artifacts/sub", 0o000],
		["file inside a concert's directory", "artifacts", 0o400],
	])(
		"an unreadable %s hides the freed total and prune warns with the concert and error",
		async (_what, blocked, mode) => {
			const w = await world();
			const host = hostOf();
			const deps = { hosts: [host] };
			const id = idOf(await w.call(["perform", ...GREET], deps));
			const dir = join(w.env.XDG_DATA_HOME, "maestro/concerts", id, blocked);
			await Bun.write(join(dir, "a.txt"), "1234567");
			const args = ["prune", "--work", id, "--yes"];
			await chmod(dir, mode);
			try {
				const text = await w.call(args, deps);
				const result = await w.call([...args, "--json"], deps);
				expect(result).toMatchObject({ code: 0, err: "" });
				const report = json(result);
				expect(report.pruned).toEqual([id]);
				expect(
					text.err.toLowerCase().includes(id) || text.err.includes(shortOf(id)),
				).toBe(true);
				expect(text.err).toMatch(/\b(?:EACCES|permission denied)\b/i);
				expect(report).not.toHaveProperty("freed");
			} finally {
				await chmod(dir, 0o700);
			}
		},
	);

	test("a whole prune gives the least size of a concert it cannot measure in text, and no size under --json", async () => {
		const w = await world();
		const concerts = join(w.env.XDG_DATA_HOME, "maestro/concerts");
		const perform = async () => {
			const id = idOf(
				await w.call(["perform", ...GREET], { hosts: [hostOf()] }),
			);
			await Bun.write(join(concerts, id, "artifacts/a.txt"), "x".repeat(10));
			return id;
		};
		const [whole, partial, other] = [
			await perform(),
			await perform(),
			await perform(),
		];
		unmeasured(w, whole, partial, other);
		const asked: string[] = [];
		const deps = {
			hosts: [
				hostOf(ECHO, {
					usage: (id: string) => {
						if (id !== whole) throw new Error("usage unavailable");
						return 100;
					},
				}),
			],
			confirm: async (question: string) => {
				asked.push(question);
				return "yes" as const;
			},
		};

		const dry = await w.call(["prune", whole, partial, "-n"], deps);
		expect(dry.out.split("\n")).toEqual([
			expect.stringMatching(new RegExp(`^${whole} .*s +110 B$`)),
			expect.stringMatching(new RegExp(`^${partial} .*s +at least 10 B$`)),
		]);
		expect(dry.err).toContain("at least 120 B");
		expect(
			json(await w.call(["prune", whole, partial, "-n", "--json"], deps)),
		).toEqual({
			pruned: [],
			wouldPrune: [{ id: whole, bytes: 110 }, { id: partial }],
			freed: 0,
			failures: [],
		});

		const pruned = await w.call(["prune", whole, partial], deps);
		expect(asked).toEqual([expect.stringContaining("at least 120 B")]);
		expect(pruned.err).toContain("at least 120 B");
		expect(
			json(await w.call(["prune", other, "--yes", "--json"], deps)),
		).toEqual({ pruned: [other], failures: [] });
	});

	test("prune --work reports every concert when another prune removes one after selection", async () => {
		const w = await world();
		const bytes = new Map<string, number>();
		const host = hostOf(ECHO, {
			usage: (id: string) => bytes.get(id) ?? 0,
			dropWork: (id: string) => void bytes.delete(id),
			release: (id: string) => void bytes.delete(id),
		});
		const hosts = [host];
		const perform = async () =>
			idOf(await w.call(["perform", ...GREET], { hosts }));
		const [first, removed, last] = [
			await perform(),
			await perform(),
			await perform(),
		];
		for (const id of [first, removed, last]) bytes.set(id, 1024);
		const result = await w.call(
			["prune", "--work", first, removed, last, "--json"],
			{
				hosts,
				confirm: async () => {
					const other = await w.call(["prune", removed, "--yes"], { hosts });
					expect(other.code).toBe(0);
					return "yes" as const;
				},
			},
		);
		expect(result.code).toBe(0);
		expect(json(result)).toEqual({
			pruned: [first, removed, last],
			freed: 3072,
			failures: [],
		});
		expect(await ids(w)).toEqual([last, first]);
	});

	test("prune --work keeps work for a concert that resumes after selection and reports only what the others freed", async () => {
		const w = await world();
		const perform = async () =>
			idOf(await w.call(["perform", ...GREET], { hosts: [hostOf()] }));
		const kept = await perform();
		const whole = await perform();
		const missing = await perform();
		await rm(join(w.env.XDG_DATA_HOME, "maestro/concerts", missing), {
			recursive: true,
		});
		const bytes = new Map([
			[kept, 4096],
			[whole, 2048],
			[missing, 1024],
		]);
		const host = hostOf(ECHO, {
			usage: (id: string) => {
				if (id === kept) throw new Error("usage unavailable");
				return bytes.get(id) ?? 0;
			},
			dropWork: (id: string) => {
				bytes.set(id, 512);
			},
		});
		const result = await w.call(
			["prune", "--work", kept, whole, missing, "--json"],
			{
				hosts: [host],
				confirm: async () => {
					const db = new Database(
						join(w.env.XDG_DATA_HOME, "maestro/record.db"),
					);
					db.run("UPDATE concerts SET status = 'running' WHERE id = ?", [kept]);
					db.close();
					return "yes" as const;
				},
			},
		);
		expect(result.code).toBe(1);
		const report = json(result);
		expect(report.freed).toBe(2048);
		expect(report.failures).toHaveLength(1);
		const [failure] = report.failures;
		expect(failure.id).toBe(kept);
		expect(failure.reason).toEqual(expect.any(String));
		expect(failure.reason.trim()).not.toBe("");
		expect([...report.pruned].sort()).toEqual([whole, missing].sort());
		expect(bytes.get(kept)).toBe(4096);
	});

	test("prune --work keeps a concert a host cannot drop and exits 1", async () => {
		const w = await world();
		const host = hostOf(ECHO, {
			dropWork: () => Promise.reject(new Error("boom")),
		});
		const id = idOf(await w.call(["perform", ...GREET], { hosts: [host] }));
		const dropped = await w.call(["prune", "--work", id, "--yes", "--json"], {
			hosts: [host],
		});
		expect(dropped.code).toBe(1);
		expect(json(dropped)).toEqual({
			pruned: [],
			freed: 0,
			failures: [{ id, reason: "host 'fake' could not drop it: boom" }],
		});

		expect(await ids(w)).toEqual([id]);
	});

	test("tells the user to fix a host's release or drop failure", async () => {
		await fixed(async () => {
			const w = await world();
			const host = hostOf(ECHO, {
				release: () =>
					Promise.reject(new Error("cannot prune\nCheck x, then retry")),
			});
			const id = idOf(await w.call(["perform", ...GREET], { hosts: [host] }));
			const released = await w.call(["prune", id, "--yes"], { hosts: [host] });
			const dropper = hostOf(ECHO, {
				dropWork: () =>
					Promise.reject(new Error("cannot drop\nCheck x, then retry")),
			});
			const kept = await w.call(["perform", ...GREET], { hosts: [dropper] });
			const keptId = idOf(kept);
			const rehearsed = await w.call(["prune", "--work", keptId, "-n"], {
				hosts: [dropper],
			});
			const asked: string[] = [];
			const dropped = await w.call(["prune", "--work", keptId], {
				hosts: [dropper],
				confirm: async (question) => {
					asked.push(question);
					return "yes" as const;
				},
			});
			expect(dropped.code).toBe(1);
			const unmeasurable = hostOf(ECHO, {
				usage: () => Promise.reject(new Error("usage unavailable")),
			});
			const unknown = await w.call(["prune", "--work", keptId, "--yes"], {
				hosts: [unmeasurable],
			});
			await transcript(
				new URL("./transcripts/prune-kept.txt", import.meta.url),
				[
					{
						name: "maestro prune, a host cannot release the concert",
						columns: 80,
						shown: released.err,
					},
					{
						name: "maestro prune --work -n, on stderr",
						columns: 80,
						shown: rehearsed.err,
					},
					{
						name: "maestro prune --work, its question and a host that cannot drop the concert",
						columns: 80,
						shown: [...asked, dropped.err].join("\n"),
					},
					{
						name: "maestro prune --work, a host cannot measure the concert before or after the drop",
						columns: 80,
						shown: unknown.err,
					},
				],
			);
		});
	});
});

describe("prune --dry-run", () => {
	test("prune -n colors statuses on a terminal while keeping its scripted layout", async () => {
		const w = await world();
		const done = idOf(
			await w.call(["perform", ...GREET], { hosts: [hostOf()] }),
		);
		const broke = idOf(
			await w.call(["perform", ...GREET], {
				hosts: [hostOf({ outcome: "failed", reason: "flaky" })],
			}),
		);
		const terminal = () => ({ columns: 120, rows: 24 });
		const args = ["prune", done, broke, "-n"];
		const piped = await w.call(args);
		const shown = await w.call(args, { terminal });
		expect(piped.code).toBe(0);
		expect(shown.code).toBe(0);
		const lines = shown.out.split("\n");
		expect(lines).toHaveLength(2);
		expect(lines.find((line) => line.startsWith(done))).toContain(
			`${ESC}[32mok${ESC}[39m`,
		);
		expect(lines.find((line) => line.startsWith(broke))).toContain(
			`${ESC}[31mfailed${ESC}[39m`,
		);
		expect(stripVTControlCharacters(shown.out)).toBe(piped.out);
		expect(piped.out).not.toContain(ESC);
	});

	test("prune --all --dry-run lists every selected concert and deletes none", async () => {
		const w = await world();
		const a = idOf(await w.call(["perform", ...GREET], { hosts: [hostOf()] }));
		const b = idOf(await w.call(["perform", ...GREET], { hosts: [hostOf()] }));
		const dry = await w.call(["prune", "--all", "--dry-run"]);
		expect(dry.code).toBe(0);
		expect(
			dry.out
				.split("\n")
				.map((line) => line.split(/\s+/)[0])
				.sort(),
		).toEqual([a, b].sort());
		const after: { id: string }[] = json(await w.call(["ls", "--json"]));
		expect(after.map((row) => row.id)).toEqual([b, a]);
	});

	test("prune measures and frees a concert outside the recorded workspace when its snapshot is unreadable", async () => {
		const w = await world();
		const host = hostOf(ECHO, { usage: () => 10000 });
		const performed = await w.call(["perform", ...GREET], { hosts: [host] });
		expect(performed.code).toBe(0);
		const id = idOf(performed);
		await Bun.write(
			join(w.env.XDG_DATA_HOME, "maestro/concerts", id, "artifacts/a.txt"),
			"1234567",
		);
		const cwd = await scratch();
		const outside = { cwd, hosts: [host] };
		const db = new Database(join(w.env.XDG_DATA_HOME, "maestro/record.db"));
		db.run("UPDATE concerts SET snapshot = ? WHERE id = ?", ["[", id]);
		db.close();
		unmeasured(w, id);
		const dry = await w.call(["prune", id, "--dry-run", "--json"], outside);
		expect(dry.code).toBe(0);
		expect(json(dry)).toMatchObject({
			pruned: [],
			freed: 0,
			failures: [],
			wouldPrune: [{ id, bytes: 10007 }],
			wouldFree: 10007,
		});
		unmeasured(w, id);
		const pruned = await w.call(["prune", id, "--yes", "--json"], outside);
		expect(pruned.code).toBe(0);
		expect(json(pruned)).toEqual({
			pruned: [id],
			freed: 10007,
			failures: [],
		});
		expect(json(await w.call(["ls", "--json"]))).toEqual([]);
	});

	test("lists each concert it would prune with its status, time and size, then the total, and prunes nothing", async () => {
		const w = await world();
		const done = idOf(
			await w.call(["perform", ...GREET], { hosts: [hostOf()] }),
		);
		const broke = idOf(
			await w.call(["perform", ...GREET], {
				hosts: [hostOf({ outcome: "failed", reason: "flaky" })],
			}),
		);
		await Bun.write(
			join(w.env.XDG_DATA_HOME, "maestro/concerts", done, "artifacts/a.txt"),
			"x".repeat(100),
		);
		unmeasured(w, done);
		const dry = await w.call(["prune", "--status", "ok", "-n"]);
		expect(dry.code).toBe(0);
		expect(dry.out).toMatch(new RegExp(`^${done} +ok +\\S+ +100 B$`));
		expect(dry.err).toBe("would prune 1 concert, freeing 100 B");
		const both = await w.call(["prune", done, broke, "--dry-run"]);
		expect(both.out.split("\n")).toHaveLength(2);
		expect(both.out).toMatch(new RegExp(`^${broke}|\\n${broke} +failed `));
		expect(both.err).toStartWith("would prune 2 concerts, freeing ");
		expect(
			json(await w.call(["ls", "--json"])).map((r: { id: string }) => r.id),
		).toHaveLength(2);
		expect(
			existsSync(join(w.env.XDG_DATA_HOME, "maestro/concerts", done)),
		).toBe(true);
	});
});

test("tour set usage points to help without repeating its usage lines", async () => {
	const w = await world();
	const stderrTerminal = () => ({ columns: 120, rows: 24 });
	const shown = await w.call(["tour", "set", "slug"], { stderrTerminal });
	const piped = await w.call(["tour", "set", "slug"]);
	expect(shown.code).toBe(2);
	expect(piped.code).toBe(2);
	const lines = shown.err.split("\n");
	const hint = lines.at(-1) ?? "";
	expect(hint.startsWith(`  ${ESC}[2m`)).toBe(true);
	expect(hint.endsWith(`${ESC}[22m`)).toBe(true);
	expect(stripVTControlCharacters(hint)).toContain("maestro tour --help");
	expect(stripVTControlCharacters(hint)).not.toContain(
		"maestro tour set <slug> <concert>",
	);
	expect(stripVTControlCharacters(hint)).not.toContain(
		"maestro tour clear <concert>",
	);
	expect(piped.err).not.toContain(ESC);
});

describe("prune --dry-run edges", () => {
	test("--json gives wouldPrune and wouldFree with pruned empty, and prunes nothing", async () => {
		const w = await world();
		const id = idOf(await w.call(["perform", ...GREET]));
		const doc = json(await w.call(["prune", id, "-n", "--json"]));
		expect(doc).toMatchObject({
			pruned: [],
			wouldPrune: [{ id, bytes: expect.any(Number) }],
			freed: 0,
			wouldFree: expect.any(Number),
			failures: [],
		});
		expect(json(await w.call(["ls", "--json"]))).toHaveLength(1);
	});

	test("selecting nothing prints nothing on stdout and would prune 0 concerts", async () => {
		const w = await world();
		await w.call(["perform", ...GREET]);
		expect(await w.call(["prune", "--status", "rejected", "-n"])).toEqual({
			code: 0,
			out: "",
			err: "would prune 0 concerts, freeing 0 B",
		});
	});
});

describe("diagnostics by who set the value", () => {
	test.each([
		{ source: "a config file", file: "config.yaml", flags: [], code: 1 },
		{
			source: "a preset",
			file: "presets/ask.yaml",
			flags: ["--preset", "ask"],
			code: 1,
		},
		{
			source: "-c",
			file: undefined,
			flags: ["-c", "encore={guidance: [Shorter]}"],
			code: 2,
		},
	])(
		"refuses encore as an unclaimed key from $source",
		async ({ file, flags, code }) => {
			const w = await world();
			if (file !== undefined) {
				await Bun.write(
					join(w.cwd, ".maestro", file),
					`packs: [${w.pack}]\nencore: {guidance: [Shorter]}\n`,
				);
			}
			const refused = await w.call(["compose", ...GREET, "--json", ...flags], {
				hosts: [hostOf(), repoHost({ harnesses: [] })],
			});
			expect(refused.code).toBe(code);
			expect(json(refused)).toMatchObject({
				ok: false,
				diagnostics: expect.arrayContaining([
					expect.objectContaining({
						code: "CFG.unclaimed",
						message: expect.stringMatching(/\bencore\b/),
					}),
				]),
			});
		},
	);

	test.each([
		{
			flags: ["-c", "dataRoot=x"],
			file: ".maestro/config.yaml",
			yaml: "",
			code: 2,
		},
		{
			flags: [],
			file: ".maestro/config.yaml",
			yaml: "dataRoot: x\n",
			code: 1,
		},
		{
			flags: ["--preset", "moved"],
			file: ".maestro/presets/moved.yaml",
			yaml: "dataRoot: x\n",
			code: 1,
		},
	])(
		"dataRoot is an unknown key in $file with flags $flags, with XDG_DATA_HOME as the fix",
		async (scenario) => {
			const w = await world();
			await Bun.write(
				join(w.cwd, scenario.file),
				`packs: [${w.pack}]\n${scenario.yaml}`,
			);
			const refused = await w.call([
				"compose",
				...GREET,
				"--json",
				...scenario.flags,
			]);
			expect(refused.code).toBe(scenario.code);
			const document = json(refused);
			expect(document.ok).toBe(false);
			const diagnostics: {
				code: string;
				severity: string;
				message: string;
				hint?: string;
			}[] = document.diagnostics;
			expect(
				diagnostics.map((d) => ({
					code: d.code,
					severity: d.severity,
					words: d.message.match(/[A-Za-z_$][A-Za-z_0-9$]*/g),
					variables: d.hint?.match(/\$[A-Z_]+/g),
				})),
			).toContainEqual({
				code: "CFG.unclaimed",
				severity: "error",
				words: expect.arrayContaining(["dataRoot"]),
				variables: expect.arrayContaining(["$XDG_DATA_HOME"]),
			});
		},
	);

	test("a param a config file or a deleted core key leaves bad exits 1, and the same fault on the command line exits 2", async () => {
		const w = await world();
		const config = join(w.cwd, ".maestro/config.yaml");
		const base = await Bun.file(config).text();
		const missing = await w.call(["perform", "demo.ticket"]);
		expect(missing.code).toBe(2);
		await Bun.write(config, `${base}workspace: !delete\n`);
		const deleted = await w.call(["perform", ...GREET]);
		expect(deleted.code).toBe(1);
		await Bun.write(config, `${base}demo:\n  ticket:\n    handle: nonsense\n`);
		const set = await w.call(["perform", "demo.ticket"]);
		expect(set.code).toBe(1);
		expect(set.err).toContain("config.yaml");
		await Bun.write(config, base);
		expect(
			(await w.call(["perform", "demo.ticket", "--handle", "nonsense"])).code,
		).toBe(2);
	});
});

describe("exit codes and error states", () => {
	test("an error that is neither a CliError nor a diagnostic is reported as a bug and exits 1, with its stack under --debug", async () => {
		const w = await world();
		await w.call(["perform", ...GREET]);
		const boom = {
			stdout: () => {
				throw new Error("boom\nsecond line");
			},
		};
		const outcome = await w.call(["ls"], boom);
		expect(outcome.code).toBe(1);
		expect(outcome.err).toStartWith("error: ");
		expect(outcome.err).toContain("boom second line");
		expect(outcome.err).toContain("bug in maestro");
		expect(outcome.err).toContain("--debug");
		expect((await w.call(["ls", "--debug"], boom)).err).toContain(
			"Error: boom",
		);
	});

	const throwing = (fields: { code: string; path?: string }) => ({
		stdout: () => {
			throw Object.assign(new Error("the system's message"), fields);
		},
	});

	test.each(["EACCES", "EPERM", "ENOTDIR", "EISDIR", "EEXIST", "EROFS"])(
		"a path the system refuses with %s is named as the user's to fix, exiting 1",
		async (code) => {
			const w = await world();
			await w.call(["perform", ...GREET]);
			const shown = await w.call(["ls"], throwing({ code, path: "/x/y" }));
			expect(shown.code).toBe(1);
			expect(shown.err).toStartWith("error: cannot use /x/y: ");
			expect(shown.err).not.toContain("bug in maestro");
		},
	);

	test.each([
		["another code", { code: "ENOENT", path: "/x/y" }],
		["no path", { code: "EISDIR", path: undefined }],
	])("a system error with %s is reported as unexpected", async (_, fields) => {
		const w = await world();
		await w.call(["perform", ...GREET]);
		const shown = await w.call(["ls"], throwing(fields));
		expect(shown.err).toContain("bug in maestro");
	});

	test("a refused path keeps its stack under --debug and the system's message under --json", async () => {
		const w = await world();
		const data = join(w.root, "refused");
		await Bun.write(join(data, "maestro"), "");
		const env = { XDG_DATA_HOME: data };
		const debugged = await w.call(["repertoire", "--debug"], { env });
		expect(debugged.err).toMatch(/ENOTDIR.*\n\s+at /);
		const document = await w.call(["repertoire", "--json"], { env });
		expect(json(document).error).toStartWith("ENOTDIR: not a directory");
	});

	test("a file in place of the data root is refused as transcripts/path-refused.txt shows", async () => {
		const w = await world();
		// The output names the path, so the directory is fixed.
		const data = "/tmp/maestro-refused";
		await Bun.write(join(data, "maestro"), "");
		const refused = (command: string) =>
			w.section(
				`maestro ${command} with a file as the data root`,
				100,
				[command],
				{ env: { XDG_DATA_HOME: data } },
			);
		await transcript(
			new URL("./transcripts/path-refused.txt", import.meta.url),
			[await refused("repertoire"), await refused("ls")],
		);
	});

	test("a perform cancelled by Ctrl-C exits 130 and hints maestro resume, and SIGTERM exits 143", async () => {
		const w = await world();
		const stopped = (signal: "SIGINT" | "SIGTERM") =>
			w.call(["perform", ...GREET], {
				hosts: [
					hostOf(ECHO, {
						steps: {
							first: () => {
								setTimeout(() => process.emit(signal), 20);
								return new Promise<never>(() => {});
							},
						},
					}),
				],
			});
		const interrupted = await stopped("SIGINT");
		expect(interrupted.code).toBe(130);
		expect(interrupted.err).toEndWith(
			`\nResume it: maestro resume ${shortOf(idOf(interrupted))}`,
		);
		const terminated = await stopped("SIGTERM");
		expect(terminated.code).toBe(143);
		expect(terminated.err).not.toContain("Resume it");
		const quiet = await w.call(["perform", ...GREET, "--json"], {
			hosts: [
				hostOf(ECHO, {
					steps: {
						first: () => {
							setTimeout(() => process.emit("SIGINT"), 20);
							return new Promise<never>(() => {});
						},
					},
				}),
			],
		});
		expect(quiet.code).toBe(130);
		expect(quiet.err).toBe(`concert ${json(quiet).id}`);
	});

	test("ls with no concerts says so on stderr with what to do, and under --json prints [] and nothing on stderr", async () => {
		const w = await world();
		expect(await w.call(["ls"])).toEqual({
			code: 0,
			out: "",
			err: "no concerts\nPerform one with 'maestro perform <pack>.<composition>'",
		});
		expect(await w.call(["ls", "--status", "failed"])).toEqual({
			code: 0,
			out: "",
			err: "no concerts match\nDrop a filter, or run 'maestro ls --all' for all",
		});
		expect(await w.call(["ls", "--json"])).toEqual({
			code: 0,
			out: "[]",
			err: "",
		});
	});

	test("artifact ls with no artifacts says so on stderr with what to do, and under --json prints [] and nothing on stderr", async () => {
		const w = await world();
		const id = idOf(await w.call(["perform", ...GREET]));
		expect(await w.call(["artifact", "ls", id])).toEqual({
			code: 0,
			out: "",
			err: `no artifacts in concert ${shortOf(id)}\nIts instances wrote no files; 'maestro ls ${shortOf(id)}' shows what ran`,
		});
		expect(await w.call(["artifact", "ls", id, "--json"])).toEqual({
			code: 0,
			out: "[]",
			err: "",
		});
	});

	test("artifact ls prints the artifacts directory once, then each path relative to it, as ~ on a terminal and whole when piped, and --json keeps absolute paths", async () => {
		const w = await world();
		await Bun.write(join(w.root, "write.ts"), WRITE);
		const file = join(w.root, "write.json");
		await Bun.write(file, JSON.stringify(writeIr(codeHashOf(WRITE))));
		const id = idOf(await w.call(["perform", file]));
		await w.call(["wait", id]);
		const area = join(w.root, "data/maestro/concerts", id, "artifacts");
		const absolute = json(await w.call(["artifact", "ls", id, "--json"]));
		const relative = absolute.map((a: { path: string }) =>
			a.path.slice(area.length + 1),
		);
		expect(relative).toEqual([
			expect.stringMatching(/^[^/]+\/a\.txt$/),
			expect.stringMatching(/^[^/]+\/b\.txt$/),
		]);
		expect(absolute.map((a: { path: string }) => a.path)).toEqual(
			relative.map((r: string) => join(area, r)),
		);

		const piped = await w.call(["artifact", "ls", id]);
		const [head, columns, ...rows] = piped.out.split("\n");
		expect(head).toBe(`artifacts  ${area}`);
		expect(columns).toBe("instance  port    stale  path");
		expect(rows.map((r) => r.split(/\s+/).at(-1))).toEqual(relative);

		const env = { HOME: w.root };
		const wide = await w.call(["artifact", "ls", id], {
			terminal: () => ({ columns: 120, rows: 24 }),
			env,
		});
		expect(wide.out).toContain(`${ESC}[2martifacts${ESC}[22m  `);
		const wideLines = stripVTControlCharacters(wide.out).split("\n");
		expect(wideLines[0]).toBe(
			`artifacts  ~/data/maestro/concerts/${id}/artifacts`,
		);
		expect(wideLines.some((l) => l.startsWith("Full paths"))).toBe(false);
	});

	test("artifact ls on a terminal cuts a long path alone, keeping the header whole, and adds the full-paths hint", async () => {
		const w = await world();
		const long = WRITE.replaceAll("a.txt", `${"a".repeat(60)}.txt`).replaceAll(
			"b.txt",
			`${"b".repeat(60)}.txt`,
		);
		await Bun.write(join(w.root, "write.ts"), long);
		const file = join(w.root, "write.json");
		await Bun.write(file, JSON.stringify(writeIr(codeHashOf(long))));
		const id = idOf(await w.call(["perform", file]));
		await w.call(["wait", id]);
		const shown = await w.call(["artifact", "ls", id], {
			terminal: () => ({ columns: 81, rows: 24 }),
			env: { HOME: w.root },
		});
		const lines = stripVTControlCharacters(shown.out).split("\n");
		expect(lines[0]).toBe(`artifacts  ~/data/maestro/concerts/${id}/artifacts`);
		expect(lines[1]).toMatch(/^instance +port +stale +path$/);
		const cut = lines.slice(2, 4);
		expect(cut.length).toBeGreaterThan(0);
		expect(cut.map((l) => [l.endsWith("…"), Bun.stringWidth(l)])).toEqual(
			cut.map(() => [true, 81]),
		);
		expect(lines.at(-1)).toBe(
			`Full paths: maestro artifact ls ${shortOf(id)} --json`,
		);
	});

	test("perform leaves the follow hint out when stderr is piped and under --json", async () => {
		const w = await world();
		const stderrTerminal = () => ({ columns: 80 });
		expect((await w.call(["perform", ...GREET])).err).not.toContain(
			"Follow it",
		);
		expect(
			(await w.call(["perform", ...GREET, "--json"], { stderrTerminal })).err,
		).not.toContain("Follow it");
	});

	describe("paging", () => {
		const terminal = () => ({ columns: 1000, rows: 24 });
		const env = { TERM: "xterm" };
		const fakePager = (code = 0) => {
			const seen = {
				started: [] as string[],
				less: [] as string[],
				text: "",
				closed: 0,
			};
			const startPager = (
				command: string,
				pagerEnv: Readonly<Record<string, string>>,
			) => {
				seen.started.push(command);
				seen.less.push(pagerEnv.LESS ?? "");
				return {
					write: (bytes: Uint8Array) => {
						seen.text += new TextDecoder().decode(bytes);
					},
					close: async () => {
						seen.closed++;
						return code;
					},
				};
			};
			return { seen, startPager };
		};

		test("a finished document goes whole to the pager, `less -FRX` by default and `PAGER` as a shell command, with LESS set only when unset", async () => {
			const w = await world();
			const piped = await w.call(["repertoire"]);
			const a = fakePager();
			const out = await w.call(["repertoire", "--no-color"], {
				terminal,
				env,
				...a,
			});
			expect(out).toEqual({ code: 0, out: "", err: "" });
			expect(a.seen.text.trimEnd()).toBe(piped.out);
			expect(a.seen).toMatchObject({
				started: ["less -FRX"],
				less: ["FRX"],
				closed: 1,
			});
			const b = fakePager();
			await w.call(["repertoire", "--no-color"], {
				terminal,
				...b,
				env: { ...env, PAGER: "cat | bat -p", LESS: "-i" },
			});
			expect(b.seen).toMatchObject({ started: ["cat | bat -p"], less: ["-i"] });
			const help = fakePager();
			await w.call(["--help"], { terminal, env, ...help });
			expect(help.seen.text).toContain("Commands:");
		});

		test("tour sends its terminal table to the pager", async () => {
			const w = await world();
			const performed = await w.call(["perform", ...GREET, "--tour", "epic"], {
				hosts: [hostOf()],
			});
			expect(performed.code).toBe(0);
			const pager = fakePager();
			const shown = await w.call(["tour", "--no-color"], {
				terminal,
				env,
				...pager,
			});
			expect(shown.code).toBe(0);
			const header = ["tour", "concerts", "newest", "time", "tokens", "disk"];
			expect(pager.seen.text.split("\n").map(tourCells)).toContainEqual(header);
			expect(
				pager.seen.text.split("\n").map((line) => tourCells(line)[0]),
			).toContain("epic");
			expect(shown.out.split("\n").map(tourCells)).not.toContainEqual(header);
		});

		test("nothing pages off a terminal, under --json, for a streaming command, for PAGER empty or cat, for TERM unset or dumb, or for a command that prints nothing", async () => {
			const w = await world();
			const a = fakePager();
			await w.call(["repertoire"], { env, ...a });
			await w.call(["repertoire", "--json"], { terminal, env, ...a });
			await w.call(["perform", ...GREET], { terminal, env, ...a });
			const offs: Record<string, string>[] = [
				{ PAGER: "" },
				{ PAGER: "cat" },
				{ TERM: "dumb" },
				{ TERM: "" },
			];
			for (const over of offs)
				await w.call(["repertoire"], {
					terminal,
					...a,
					env: { ...env, ...over },
				});
			await w.call(["artifact", "ls", "0"], { terminal, env, ...a });
			expect(a.seen.started).toEqual([]);
		});

		test("only the commands that print a finished document and nothing after it page", async () => {
			const w = await world();
			const a = fakePager();
			const call = (args: string[]) => w.call(args, { terminal, env, ...a });
			await call(["compose", "demo.greet", "--out", join(w.root, "out.json")]);
			await call(["changeset", "apply", "0"]);
			await call(["agent", "ls"]);
			expect(a.seen.started).toEqual([]);
			await call(["compose", "demo.greet"]);
			await call(["agent", "show", "nothing"]);
			expect(a.seen.started.length).toBeGreaterThan(0);
		});

		test("output goes straight through when the pager cannot start", async () => {
			const w = await world();
			const piped = await w.call(["repertoire"]);
			const startPager = () => {
				throw new Error("ENOENT");
			};
			expect(
				await w.call(["repertoire", "--no-color"], {
					terminal,
					env,
					startPager,
				}),
			).toEqual(piped);
		});

		test("a pager the shell cannot find is named on stderr and the output is printed as it is", async () => {
			const w = await world();
			const piped = await w.call(["repertoire"]);
			const missing = fakePager(127);
			const out = await w.call(["repertoire", "--no-color"], {
				terminal,
				...missing,
				env: { ...env, PAGER: "nonexistent" },
			});
			expect(out.out).toBe(piped.out);
			expect(out.code).toBe(0);
			expect(out.err).toContain("PAGER=nonexistent: command not found");
			expect(out.err.trimEnd().split("\n").at(-1)).toContain("Set PAGER");
		});

		test("the real pager gets the output on its stdin and is waited for", async () => {
			const w = await world();
			const sink = join(w.root, "paged.txt");
			const piped = await w.call(["repertoire"]);
			const out = await w.call(["repertoire", "--no-color"], {
				terminal,
				startPager,
				env: { ...env, PAGER: `cat | dd status=none of=${sink}` },
			});
			expect(out.out).toBe("");
			expect(await Bun.file(sink).text()).toBe(`${piped.out}\n`);
		});
	});

	test("diffColored colors a patch's headers, hunk lines and hunks, and leaves its mail header and context", () => {
		const patch =
			"Subject: x\n---\n+not a hunk line\ndiff --git a/f b/f\n--- a/f\n+++ b/f\n@@ -1,2 +1,2 @@\n ctx\n--- gone\n-old\n+new\n\\ No newline\n";
		const lines = diffColored(patch).split("\n");
		expect(lines.map((l) => stripVTControlCharacters(l)).join("\n")).toBe(
			patch,
		);
		expect(lines.map((l) => l.startsWith(ESC))).toEqual([
			false,
			false,
			false,
			true,
			true,
			true,
			true,
			false,
			true,
			true,
			true,
			false,
			false,
		]);
		expect(lines[4]).toBe(`${ESC}[1m--- a/f${ESC}[22m`);
		expect(lines[6]).toBe(`${ESC}[36m@@ -1,2 +1,2 @@${ESC}[39m`);
		expect(lines[8]).toBe(`${ESC}[31m--- gone${ESC}[39m`);
		expect(lines[10]).toBe(`${ESC}[32m+new${ESC}[39m`);
	});

	test("diffColored colors a plain diff -u, and a mail start in a series ends the hunks before it", () => {
		const plain = diffColored("--- a.txt\n+++ b.txt\n@@ -1 +1 @@\n-x\n+y\n");
		expect(plain.split("\n").map((l) => l.startsWith(ESC))).toEqual([
			true,
			true,
			true,
			true,
			true,
			false,
		]);
		const from = `From ${"a".repeat(40)} Mon Sep 17 00:00:00 2001`;
		const series = `${from}\nSubject: one\n---\ndiff --git a/f b/f\n--- a/f\n+++ b/f\n@@ -1 +1 @@\n-x\n+y\n-- \n2.0\n\n${from}\nSubject: two\n\n- not removed\n+ not added\n---\n`;
		const second = diffColored(series).split("\n").slice(12);
		expect(second.some((l) => l.startsWith(ESC))).toBe(false);
	});
});

describe("approval", () => {
	const OPTIONS = [
		"-wide",
		"-deliberately-long-option-for-an-operator-who-needs-the-full-option",
	] as const;

	async function choosing() {
		const w = await world();
		const file = join(w.cwd, "choose.ts");
		await Bun.write(
			file,
			`import { approval, code, composition, iter, Text } from "@maestro/sdk";
			export const show = ({ design }) => ({ design });
			export const choose = composition("choose", { examples: [{}] }, () => iter.parMap(["eu"], () => {
				const pick = approval("{count} designs. Note: {note}. Set {3}.", {
					label: "pick", in: { count: 2, note: "{count}" },
					answer: ${JSON.stringify(OPTIONS)},
				});
				return code(show, { in: { design: pick.out.answer },
					when: pick.ok, out: { design: Text() } });
			}, { label: "fan", onError: "stop" }));`,
		);
		const performing = w.call(["perform", file], { hosts: [] });
		const first = async () => json(await w.call(["approval", "--json"]))[0];
		await until(async () => Boolean(await first()), 5000);
		const { concert } = await first();
		const issue = (...args: string[]) => w.call(["approval", concert, ...args]);
		const wait = (...args: string[]) => w.call(["wait", concert, ...args]);
		const close = async () => {
			if (await first()) await issue("reject", "test finished");
			await performing;
		};
		return { w, concert, issue, wait, first, close };
	}

	test("a typed approval passes an operator's answer downstream and reports the ruling", async () => {
		const { issue, wait, close } = await choosing();
		try {
			const ruling = await issue("ok", "--json", "--", OPTIONS[1]);
			expect(ruling.code).toBe(0);
			expect(json(ruling)).toMatchObject({ outcome: "ok", answer: OPTIONS[1] });
			expect(json(await wait("--json"))).toMatchObject({
				status: "ok",
				outputs: { results: [{ value: { design: OPTIONS[1] } }] },
			});
		} finally {
			await close();
		}
	});

	test("ls --trace shows the operator's answer before the group that used it", async () => {
		const { w, concert, issue, close } = await choosing();
		try {
			expect((await issue("ok", "--", OPTIONS[0])).code).toBe(0);
			await close();
			const traced = await w.call(["ls", concert, "--trace", "--json"]);
			expect(traced.code).toBe(0);
			expect(json(traced)).toMatchObject({
				id: concert,
				status: "ok",
				steps: [
					{
						name: "fan[eu]/pick",
						status: "ok",
						basis: "ruled",
						answer: OPTIONS[0],
					},
					{ name: "fan", status: "ok", basis: "claimed" },
				],
			});
		} finally {
			await close();
		}
	});

	test("ls --trace names the rejected approval in its item with the operator's reason", async () => {
		const { w, concert, issue, close } = await choosing();
		try {
			expect((await issue("reject", "not ready")).code).toBe(0);
			await close();
			const traced = await w.call(["ls", concert, "--trace", "--json"]);
			expect(traced.code).toBe(0);
			expect(json(traced)).toMatchObject({
				id: concert,
				status: "rejected",
				steps: [
					{
						name: "fan[eu]/pick",
						status: "rejected",
						basis: "ruled",
						reason: "not ready",
					},
				],
			});
		} finally {
			await close();
		}
	});

	test("approval --json, wait --json and ls --json give the open typed approval with its prompt filled in", async () => {
		const { w, wait, first, close } = await choosing();
		try {
			const request = {
				instance: "fan[eu]/pick",
				prompt: "2 designs. Note: {count}. Set {3}.",
				answerType: { kind: "option", options: OPTIONS },
			};
			expect(await first()).toMatchObject(request);
			expect(json(await wait("--json"))).toMatchObject({
				approvals: [request],
			});
			const [{ held }] = json(await w.call(["ls", "--json"]));
			expect(held).toMatchObject({
				instance: request.instance,
				prompt: request.prompt,
			});
		} finally {
			await close();
		}
	});

	test("approval omits only inputs shown by the author's prompt and keeps them in JSON", async () => {
		for (const [irVersion, prompt] of [
			["1.6", "Does this work? {brief}"],
			["1.7", "Does this work? Keep {details} ready"],
		] as const) {
			const w = await world();
			const file = join(w.cwd, "review.json");
			const brief = "Keep {details} ready";
			const details = "An operator must sign off";
			const text = { type: "string" };
			await Bun.write(
				file,
				JSON.stringify({
					irVersion,
					composition: { id: "review", version: "0.1.0", pack: "fixtures" },
					emitter: { name: "hand", version: "1" },
					scopes: [],
					nodes: [
						{
							id: "review",
							kind: "approval",
							prompt: "Does this work? {brief}",
							in: { brief: text, details: text },
							literals: { brief, details },
						},
					],
					edges: [],
					result: { node: "review" },
				}),
			);
			const performing = w.call(["perform", file], { hosts: [] });
			const listed = async () => json(await w.call(["approval", "--json"]));
			await until(async () => (await listed()).length === 1, 5000);
			const [request] = await listed();
			try {
				const shown = await w.call(["approval"]);
				expect(shown.code).toBe(0);
				expect(request.inputs).toEqual({ brief, details });
				expect(shown.out).toContain(prompt);
				expect(shown.out).toContain(details);
				expect(shown.out.split(brief)).toHaveLength(2);
			} finally {
				await w.call(["approval", request.concert, "ok"]);
				await performing;
			}
		}
	});

	test("approval shows a call at every limit, but for its context, on the first 80x24 screen", async () => {
		const words = `${"w".repeat(17)} `.repeat(5) + "w".repeat(10);
		const label = (at: string) => at.repeat(20);
		const call = {
			ask: words,
			options: ["a", "b", "c", "d"].map((at) => ({
				label: label(at),
				text: words,
				effect: words,
				reversible: false,
			})),
			recommend: { label: label("e"), why: `${words.slice(0, -4)} end` },
			context: [{ topic: "Rests", text: "on this" }],
		};
		const w = await world();
		const file = join(w.cwd, "ask.ts");
		const classics = join(
			import.meta.dir,
			"../../../packs/classics/src/index.ts",
		);
		await Bun.write(
			file,
			`import { approval, code, composition, List, Text } from "@maestro/sdk";
			import { callText } from ${JSON.stringify(classics)};
			export { callText };
			export const ask = composition("ask", { examples: [{}] }, () => {
				const { text, labels } = code(callText, {
					in: { call: ${JSON.stringify(call)} },
					out: { text: Text(), labels: List(Text()) },
				}).out;
				return approval("{call}", { in: { call: text }, answer: labels });
			});`,
		);
		const performing = w.call(["perform", file], { hosts: [] });
		const listed = async () => json(await w.call(["approval", "--json"]));
		await until(async () => (await listed()).length === 1, 5000);
		const [{ concert }] = await listed();
		try {
			const env = { PAGER: "", NO_COLOR: "1" };
			const { out } = await w.call(["approval"], { env, ...terminals(80) });
			// A pager keeps the last of the 24 rows for itself.
			const screen = out.split("\n").slice(0, 23);
			expect(screen.at(-1)).toEndWith(" end");
			expect(out).toContain("Rests: on this");
		} finally {
			await w.call(["approval", concert, "ok", label("a")]);
			await performing;
		}
	});

	test("a typed approval refuses a missing, blank or unknown answer and stays open for rejection", async () => {
		const { w, concert, issue, wait, first, close } = await choosing();
		try {
			for (const answer of [[], [" "], ["not a design"]]) {
				const refused = await issue("ok", ...answer);
				expect(refused.code).toBe(2);
				expect(await first()).toMatchObject({ instance: "fan[eu]/pick" });
			}
			const rejected = await issue("reject", "not ready", "--json");
			expect(rejected.code).toBe(0);
			const ruling = json(rejected);
			expect(ruling).toMatchObject({
				outcome: "rejected",
				reason: "not ready",
			});
			expect(ruling).not.toHaveProperty("answer");
			await wait("--json");
			const settled = json(
				await w.call(["ls", concert, "fan[eu]/pick", "--json"]),
			);
			expect(settled).toMatchObject({
				status: "rejected",
				reason: "not ready",
			});
			expect(settled).not.toHaveProperty("outputs.answer");
		} finally {
			await close();
		}
	});

	test("approval --json lists each open request, oldest first, and [] with none open", async () => {
		const w = await world();
		expect(await w.call(["approval", "--json"])).toEqual({
			code: 0,
			out: "[]",
			err: "",
		});
		await fixed(async () => {
			const { id, performing } = await holding(w);
			// The two are asked at the same fixed time, so they list by node id.
			const [publish, go] = json(await w.call(["approval", "--json"]));
			expect([go, publish]).toEqual([
				{
					concert: id,
					node: "go",
					expansion: "",
					instance: "go",
					key: expect.any(String),
					prompt: GO,
					inputs: {},
					askedAt: START,
					live: true,
				},
				{
					concert: id,
					node: "fan/publish",
					expansion: "[eu]",
					instance: "fan[eu]/publish",
					key: expect.any(String),
					prompt: "Publish v9.9.9 to the forge?",
					inputs: {
						summary: "no finding blocks\nthe release",
						version: "9.9.9",
						region: "eu",
					},
					askedAt: START,
					live: true,
				},
			]);
			await release(w, id);
			expect((await performing).code).toBe(0);
		});
	});

	test("an approval's wait counts as held in both ls JSON forms, up to the settlement alone", async () => {
		const w = await world();
		await fixed(async (run) => {
			const { id, performing } = await holding(w);
			run.at(1000);
			const go = ["approval", id, "ok", "--instance", "go"];
			expect((await w.call(go)).code).toBe(0);
			run.at(30_000);
			await release(w, id);
			expect((await performing).code).toBe(0);
			run.at(90_000);
			expect((await w.call(["wait", id])).code).toBe(0);
			const times = {
				startedAt: START,
				settledAt: START + 30_000,
				elapsedMs: 30_000,
				heldMs: 30_000,
				stoppedMs: 0,
			};
			expect(json(await w.call(["ls", "--json"]))[0]).toMatchObject(times);
			expect(json(await w.call(["ls", id, "--json"]))).toMatchObject(times);
		});
	});

	test("a concert's waits show beside its time as transcripts/held-time.txt shows", async () => {
		const sections: Section[] = [];
		const show = (
			name: string,
			columns: number,
			{ out, err }: { out: string; err: string },
		) => {
			const shown = [err, out].filter(Boolean).join("\n");
			sections.push({ name, columns, shown });
		};
		const on = (w: Awaited<ReturnType<typeof world>>, columns: number) => ({
			env: { HOME: w.root, PAGER: "" },
			hosts: [],
			...terminals(columns),
		});
		await fixed(async (run) => {
			const w = await world();
			const worked = await held(w, ["perform", ...GREET], { block: false });
			run.at(42_000);
			worked.finish();
			await worked.running;
			show(
				"maestro ls, 72 columns, a concert that never waited",
				72,
				await w.call(["ls"], on(w, 72)),
			);
		});
		await fixed(async (run) => {
			const w = await world();
			const title = "A deliberately long title";
			const flags = ["--title", title, "--tour", "over-night"];
			const writes: string[] = [];
			const { id, performing } = await holding(w, flags, {
				...on(w, 100),
				env: { HOME: w.root, TERM: "xterm" },
				stderr: (text) => writes.push(text),
			});
			const terminal = () => ({ columns: 100, rows: 14 });
			for (const seconds of [1, 30]) {
				run.at(seconds * 1000);
				show(
					`maestro watch <concert>, held for ${seconds} s`,
					100,
					await w.call(["watch", id, "--frames", ""], {
						...on(w, 100),
						terminal,
					}),
				);
			}
			process.emit("SIGTERM");
			const { out } = await performing;
			show("maestro perform, ended while held", 100, {
				out,
				err: screenOf(writes).trimEnd(),
			});
			run.at(9 * 3_600_000);
			await release(w, id);
			run.at(11 * 3_600_000 + 20 * 60_000);
			const resumed = await w.call(["resume", id], on(w, 100));
			expect(resumed.code).toBe(0);
			run.at(12 * 3_600_000);
			const long =
				"by hand: build the release that one held concert must not hide from the listing";
			const worked = await held(w, ["perform", ...GREET, "--title", long], {
				block: false,
			});
			run.at(12 * 3_600_000 + 355_000);
			worked.finish();
			await worked.running;
			for (const columns of [150, 118, 80, 60])
				show(
					`maestro ls, ${columns} columns, one concert held and stopped, one that never waited`,
					columns,
					await w.call(["ls"], on(w, columns)),
				);
			show(
				"maestro wait <concert>",
				100,
				await w.call(["wait", id], on(w, 100)),
			);
			show(
				"maestro ls, piped",
				150,
				await w.call(["ls"], { env: { HOME: w.root }, hosts: [] }),
			);
			expect(json(await w.call(["ls", "--json"]))[1]).toMatchObject({
				elapsedMs: 40_800_000,
				heldMs: 32_400_000,
				stoppedMs: 8_400_000,
			});
		});
		// 60 columns is narrower than the floors, and piped lines are whole.
		const overrun = sections.filter(
			({ name, columns, shown }) =>
				columns > 60 &&
				name !== "maestro ls, piped" &&
				shown.split("\n").some((line) => Bun.stringWidth(line) > columns),
		);
		expect(overrun).toEqual([]);
		await transcript(
			new URL("./transcripts/held-time.txt", import.meta.url),
			sections,
		);
	});

	test("ls identifies the oldest open approval and clears it after the rulings", async () => {
		const w = await world();
		await fixed(async () => {
			const { id, performing } = await holding(w);
			const askedAt = START - 8000;
			const db = new Database(join(w.env.XDG_DATA_HOME, "maestro/record.db"));
			try {
				db.run(
					"UPDATE approvals SET asked_at = ? WHERE concert = ? AND node = ?",
					[askedAt, id, "go"],
				);
				const listed = async () => {
					const result = await w.call(["ls", "--json"]);
					expect(result.code).toBe(0);
					return json(result).find((row: { id: string }) => row.id === id);
				};
				expect(await listed()).toHaveProperty("held", {
					instance: "go",
					prompt: GO,
					askedAt,
					live: true,
				});
				const single = await w.call(["ls", id, "--json"]);
				expect(single.code).toBe(0);
				expect(json(single)).toHaveProperty("held", {
					instance: "go",
					prompt: GO,
					askedAt,
					live: true,
				});
			} finally {
				db.close();
				await release(w, id);
				await performing;
			}
			expect((await performing).code).toBe(0);
			const settled = await w.call(["ls", "--json"]);
			expect(settled.code).toBe(0);
			const row = json(settled).find((row: { id: string }) => row.id === id);
			expect(row).toHaveProperty("held", null);
		});
	});

	test("approval prints a file input as its path in the artifact area, under ~ in a terminal", async () => {
		const w = await world();
		const { id, performing } = await holding(w, ["--notes"]);
		const [publish] = json(await w.call(["approval", "--json"])).filter(
			(request: { node: string }) => request.node === "fan/publish",
		);
		const path = join(
			w.root,
			"data/maestro/concerts",
			id,
			"artifacts",
			publish.inputs.notes,
		);
		const env = { HOME: w.root, PAGER: "", NO_COLOR: "1" };
		const terminal = () => ({ columns: 200, rows: 40 });
		const notesLine = (out: string) =>
			out.split("\n").find((line) => line.trimStart().startsWith("notes"));
		expect(notesLine((await w.call(["approval"], { env })).out)).toBe(
			`    notes    ${path}`,
		);
		expect(notesLine((await w.call(["approval"], { env, terminal })).out)).toBe(
			`    notes    ~${path.slice(w.root.length)}`,
		);
		await release(w, id);
		expect((await performing).code).toBe(0);
	});

	test("approval shows each file param as an openable path and gives a relative path in JSON", async () => {
		const w = await world();
		const { request, performing } = await holdingWithFileParams(w);
		try {
			const artifacts = join(
				w.env.XDG_DATA_HOME,
				"maestro/concerts",
				request.concert,
				"artifacts",
			);
			const shown = await w.call(["approval"]);
			expect(shown.code).toBe(0);
			const paths = new Set(
				shown.out
					.split(/[\s"',[\]{}]+/u)
					.filter((word) => word.startsWith(`${artifacts}/`)),
			);
			const opened = await Promise.all(
				[...paths].map(async (path) => {
					const file = Bun.file(path);
					expect(await file.exists()).toBe(true);
					return { path, text: await file.text() };
				}),
			);
			expect(opened.map(({ text }) => text).sort()).toEqual(REVIEWED);
			const draft = opened.find(({ text }) => text === "draft.md")?.path ?? "";
			expect(request.inputs.draft).toBe(relative(artifacts, draft));
		} finally {
			await w.call(["approval", request.concert, "ok"]);
			await performing;
		}
	});

	test("wait exits 4 at a hold, naming each open approval and how to rule, with --json listing them as approval --json does", async () => {
		const w = await world();
		const { id, performing } = await holding(w);
		const short = shortOf(id);
		const named = await w.call(["wait", id]);
		expect(named.code).toBe(4);
		expect(named.out).toBe("");
		expect(named.err).toContain("fan[eu]/publish");
		expect(named.err).toMatch(/\bgo\b/);
		expect(named.err).toContain(`maestro approval ${short} ok`);
		expect(named.err).toContain("--instance");
		const listed = json(await w.call(["approval", "--json"]));
		const limited = await w.call(["wait", id, "--timeout", "1h", "--json"]);
		expect(limited.code).toBe(4);
		expect(json(limited)).toMatchObject({ id, status: "running" });
		expect(json(limited).approvals).toEqual(
			listed.map(({ live: _live, ...request }: { live: boolean }) => request),
		);
		await release(w, id);
		expect((await performing).code).toBe(0);
		const settled = await w.call(["wait", id, "--json"]);
		expect(settled.code).toBe(0);
		expect(json(settled).approvals).toEqual([]);
	});

	test("a wait started before its concert holds returns 4 once it does", async () => {
		const w = await world();
		const performing = w.call(["perform", APPROVE], { hosts: [] });
		let id = "";
		await until(async () => {
			id = json(await w.call(["ls", "--status", "running", "--json"]))[0]?.id;
			return Boolean(id);
		}, 5000);
		const waited = await w.call(["wait", id, "--json"]);
		expect(waited.code).toBe(4);
		expect(
			json(waited).approvals.map((r: { instance: string }) => r.instance),
		).toContain("go");
		await release(w, id);
		expect((await performing).code).toBe(0);
	});

	test("approval lists and rules as transcripts/approval.txt shows, exiting 0, 2 on a bad selector and 1 on a refusal", async () => {
		const w = await world();
		const env = { HOME: w.root, PAGER: "" };
		const sections: Section[] = [];
		const shown = async (
			name: string,
			args: string[],
			code: number,
			columns = 80,
		) => {
			const drawn = await w.section(name, columns, args, { env });
			expect(drawn.code).toBe(code);
			sections.push(drawn);
		};
		await fixed(async (run) => {
			await shown("maestro approval, none open", ["approval"], 0);
			const { id, performing } = await holding(w);
			const short = shortOf(id);
			run.at(3_800);
			await shown("maestro approval, two open for 3s", ["approval"], 0);
			run.at(12 * 60_000 + 3_800);
			await shown("maestro ap at 24 columns, 12 minutes on", ["ap"], 0, 24);
			await shown(
				"maestro approval <id> ok, two open",
				["approval", short, "ok"],
				2,
			);
			await shown(
				"maestro approval <id> ok --instance nope",
				["approval", short, "ok", "--instance", "nope"],
				2,
			);
			await shown(
				"maestro approval <id> ok --instance go",
				["approval", short, "ok", "--instance", "go"],
				0,
			);
			await shown(
				"maestro approval <id> ok --instance go, ruled already",
				["approval", short, "ok", "--instance", "go"],
				1,
			);
			const rejected = await w.call([
				"approval",
				id,
				"reject",
				"notes miss #812\nand\t\u001b[31m\u007f\u009b\u2028\u2029",
				"--instance",
				"publish",
				"--json",
			]);
			expect(rejected.code).toBe(0);
			expect(json(rejected)).toEqual({
				concert: id,
				node: "fan/publish",
				expansion: "[eu]",
				instance: "fan[eu]/publish",
				key: expect.any(String),
				outcome: "rejected",
				reason: "notes miss #812\nand\t\u001b[31m\u007f\u009b\u2028\u2029",
				live: true,
			});
			expect(await performing).toMatchObject({ code: 3 });
			await shown(
				"maestro approval <id> ok --instance publish, ruled rejected and settled",
				["approval", short, "ok", "--instance", "fan[eu]/publish"],
				1,
			);
			await shown(
				"maestro approval <id> ok, the concert settled rejected",
				["approval", id, "ok"],
				1,
			);
			expect(
				json(await w.call(["approval", short, "reject", "late", "--json"])),
			).toEqual({
				ok: false,
				error: expect.any(String),
				exit: 1,
			});
			const broke = idOf(
				await w.call(["perform", ...GREET], {
					hosts: [hostOf({ outcome: "failed", reason: "flaky" })],
				}),
			);
			await shown(
				"maestro approval <id> ok, the concert failed",
				["approval", shortOf(broke), "ok"],
				1,
			);
			const live = await held(w, ["perform", ...GREET]);
			const { id: running } = json(
				await w.call(["ls", "--status", "running", "--json"]),
			)[0];
			await shown(
				"maestro approval <id> ok, running at no approval",
				["approval", running, "ok"],
				1,
			);
			live.finish();
			await live.running;
			await shown(
				"maestro approval <id> ok, the concert settled ok",
				["approval", running, "ok"],
				1,
			);
			const lost = await holding(w);
			process.emit("SIGTERM");
			await lost.performing;
			await shown("maestro approval, two with no process", ["approval"], 0);
			await shown(
				"maestro kill <id>, two open with no process",
				["kill", shortOf(lost.id)],
				0,
			);
			const record = openRecord(join(w.root, "data/maestro/record.db"));
			await record.pruning(lost.id, () =>
				shown(
					"maestro approval <id> ok --instance go, a prune has the concert",
					["approval", shortOf(lost.id), "ok", "--instance", "go"],
					1,
				),
			);
			record.close();
			await shown(
				"maestro approval <id> ok --instance go, no process",
				["approval", shortOf(lost.id), "ok", "--instance", "go"],
				0,
			);
			await shown(
				"maestro approval <id> ok --instance go, ruled already with no process",
				["approval", shortOf(lost.id), "ok", "--instance", "go"],
				1,
			);
			const file = join(w.cwd, "many.ts");
			await Bun.write(
				file,
				`import { approval, composition, iter } from "@maestro/sdk";
				export const many = composition("many", { examples: [{}] }, () => iter.parMap(
					["eu", "us", "ap", "sa", "af", "me"],
					() => approval("Publish?", { label: "publish" }),
					{ label: "fan", onError: "continue" }));`,
			);
			const wide = w.call(["perform", file], { hosts: [] });
			let six: { concert: string }[] = [];
			await until(async () => {
				six = json(await w.call(["approval", "--json"])).filter(
					(r: { concert: string }) => r.concert !== lost.id,
				);
				return six.length === 6;
			}, 5000);
			await shown(
				"maestro wait <id>, six open",
				["wait", shortOf(six[0]?.concert ?? "")],
				4,
			);
			process.emit("SIGTERM");
			await wide;
			await shown(
				"maestro kill <id>, six open with no process",
				["kill", shortOf(six[0]?.concert ?? "")],
				0,
			);
			await shown(
				"maestro kill <id>, one ruled and one open",
				["kill", shortOf(lost.id)],
				0,
			);
			const other = await world();
			const asking = join(other.cwd, "ask.ts");
			await Bun.write(
				asking,
				`import { approval, composition } from "@maestro/sdk";
				export const ask = composition("ask", { examples: [{}] }, () =>
					approval("{question}", { label: "ask", in: {
						question: "Drop the old flag?\\n\\n- keep: Both flags work\\n- drop: Old scripts fail",
						region: "eu",
					} }));`,
			);
			const answered = other.call(["perform", asking], { hosts: [] });
			let asked: { concert: string }[] = [];
			await until(async () => {
				asked = json(await other.call(["approval", "--json"]));
				return asked.length === 1;
			}, 5000);
			sections.push(
				await other.section(
					"maestro approval, one input shown by the prompt and one not",
					80,
					["approval"],
					{ env },
				),
			);
			await other.call(["approval", asked[0]?.concert ?? "", "ok"]);
			expect((await answered).code).toBe(0);
			const filed = await world();
			const review = await holdingWithFileParams(filed);
			sections.push(
				await filed.section(
					"maestro approval, a file param fed directly, in a list and in an object",
					80,
					["approval"],
					{ env: { HOME: filed.root, PAGER: "" } },
				),
			);
			await filed.call(["approval", review.request.concert, "ok"]);
			expect((await review.performing).code).toBe(0);
			const damaged = await world();
			const unread = await holding(damaged);
			process.emit("SIGTERM");
			await unread.performing;
			using db = new Database(
				join(damaged.env.XDG_DATA_HOME, "maestro/record.db"),
			);
			db.run("UPDATE concerts SET ir_zstd = x'00'");
			const graphless = async (name: string, args: string[], code: number) => {
				const drawn = await damaged.section(name, 80, args, {
					env: { HOME: damaged.root, PAGER: "" },
				});
				expect(drawn.code).toBe(code);
				sections.push(drawn);
			};
			await graphless(
				"maestro approval, the graph of a concert cannot be read",
				["approval"],
				0,
			);
			await graphless(
				"maestro approval <id> ok, its graph cannot be read",
				["approval", unread.id, "ok"],
				1,
			);
		});
		await transcript(
			new URL("./transcripts/approval.txt", import.meta.url),
			sections,
		);
	});

	test("typed approvals list, hold and refuse as transcripts/typed-approval.txt shows beside a plain one, and take each printed command as pasted", async () => {
		const w = await world();
		const env = { HOME: w.root, PAGER: "" };
		const sections: Section[] = [];
		const shown = async (
			name: string,
			args: string[],
			code: number,
			columns = 80,
		) => {
			const drawn = await w.section(name, columns, args, { env });
			expect(drawn.code).toBe(code);
			sections.push(drawn);
			return stripVTControlCharacters(drawn.err);
		};
		await fixed(async (run) => {
			const performing = w.call(
				["perform", join(FIXTURES, "answer.ts"), "--json"],
				{ hosts: [] },
			);
			let open: { concert: string }[] = [];
			await until(async () => {
				open = json(await w.call(["approval", "--json"]));
				return open.length === 3;
			}, 5000);
			const short = shortOf(open[0]?.concert ?? "");
			run.at(3_800);
			await shown(
				"maestro approval, two typed and one plain open",
				["approval"],
				0,
			);
			await shown("maestro approval, at 45 columns", ["approval"], 0, 45);
			const hold = await shown("maestro wait <id>", ["wait", short], 4);
			const ok = ["approval", short, "ok"];
			await shown(
				"maestro approval <id> ok --instance 'fan[eu]/pick'",
				[...ok, "--instance", "fan[eu]/pick"],
				2,
			);
			await shown(
				"maestro approval <id> ok round --instance 'fan[eu]/pick'",
				[...ok, "round", "--instance", "fan[eu]/pick"],
				2,
			);
			await shown(
				"maestro approval <id> ok ' ' --instance=-title",
				[...ok, " ", "--instance=-title"],
				2,
			);
			await shown(
				"maestro approval <id> ok bold --instance go",
				[...ok, "bold", "--instance", "go"],
				2,
			);
			expect((await w.call([...ok, "--instance", "go"])).code).toBe(0);
			const pasted = hold
				.split("\n")
				.filter((l) => /^ {2}maestro .* ok .*(plain|<answer>)/.test(l));
			const codes: number[] = [];
			for (const command of pasted) {
				const { words } = shellWords(command);
				codes.push((await w.call(words.slice(1))).code);
			}
			expect(codes).toEqual([0, 0]);
			expect(json(await performing)).toMatchObject({
				status: "ok",
				outputs: {
					results: [{ value: { design: "it's plain", title: "<answer>" } }],
				},
			});
			const lost = w.call(["perform", join(FIXTURES, "answer.ts")], {
				hosts: [],
			});
			await until(async () => {
				open = json(await w.call(["approval", "--json"]));
				return open.length === 3;
			}, 5000);
			process.emit("SIGTERM");
			await lost;
			const gone = shortOf(open[0]?.concert ?? "");
			const title = [
				...["approval", gone, "ok", "Notes\non two lines"],
				"--instance=-title",
			];
			expect((await w.call(title)).code).toBe(0);
			await shown(
				"maestro approval <id> ok <answer> --instance=-title, ruled already",
				title,
				1,
			);
			await shown(
				"maestro kill <id>, typed approvals left open",
				["kill", gone],
				0,
			);
			for (const ruling of [
				["reject", "too bold", "--instance", "fan[eu]/pick"],
				["ok", "--instance", "go"],
			])
				expect((await w.call(["approval", gone, ...ruling])).code).toBe(0);
			const watched = ["watch", gone, "--events"];
			await shown(
				"maestro watch <id> --events, three rulings with no process",
				watched,
				1,
			);
			await shown(
				"maestro watch <id> --instance=-title, ruled with no process",
				["watch", gone, "--instance=-title"],
				1,
			);
			const { out } = await w.call([...watched, "--json"]);
			const rulings = out
				.trim()
				.split("\n")
				.map((text) => JSON.parse(text))
				.filter(({ type }) => type === "ruled");
			sections.push({
				name: "the shape of the ruled events of maestro watch <id> --events --json",
				columns: 80,
				shown: shapeOf(rulings).join("\n"),
			});
			moveToOtherPidNamespace(w, 4242);
			await shown(
				"maestro kill <id>, its process in another pid namespace",
				["kill", gone],
				0,
			);
		});
		await transcript(
			new URL("./transcripts/typed-approval.txt", import.meta.url),
			sections,
		);
	});
});
