import {
	afterAll,
	afterEach,
	beforeAll,
	describe,
	expect,
	test,
} from "bun:test";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { changeset, fresh } from "@maestro/host-repo-sdk";
import {
	type CodeContext,
	code,
	composition,
	List,
	literal,
	Markdown,
	type Ref,
	reject,
	type Settled,
	Text,
	use,
} from "@maestro/sdk";
import { buildIr } from "@maestro/testkit";
import { transcript } from "@maestro/transcript";
import { pack } from "../../../scripts/pack";
import { BASE, git, PROFILES, profilesOn, setup } from "../acceptance/setup";
import {
	briefOf,
	concertOf,
	copyMarkdown,
	gateOf,
	heldOf,
	type Member,
	passedOf,
	resultOf,
	ruledOf,
	settle,
	specOf,
	tallyOf,
	tieredOf,
	toMarkdown,
} from "./code";
import type { Masterclass } from "./masterclass";
import { challenge, fix, reviewReads, tally } from "./moves";
import { task } from "./prompt";
import AGAIN from "./prompts/again.md" with { type: "text" };
import CHECKLIST from "./prompts/checklist.md" with { type: "text" };
import CONSOLIDATOR_AGAIN from "./prompts/consolidator-again.md" with {
	type: "text",
};
import GATED from "./prompts/gated.md" with { type: "text" };
import LENS_SINCE from "./prompts/lens-since.md" with { type: "text" };
import TIERED_STANDARDS from "./prompts/tiered-standards.md" with {
	type: "text",
};
import { majority } from "./recipes";
import { EXAMPLE_REQUEST } from "./repair";
import { panel } from "./review";
import { builder, lens } from "./seats";
import { buildChange } from "./test-first";
import { SECTIONS, tieredReview } from "./tiered-review";
import {
	SEATS as ALL_SEATS,
	Brief,
	Excused,
	FixAnswers,
	Owed,
	SEAT_TIERS,
	Upheld,
	Verdict,
} from "./types";

const MAESTRO = join(import.meta.dir, "../../../packages/cli/src/maestro.ts");
const RUNTIME = { harness: "pi", model: "none" };
const REVIEW = [
	"classics.panel_review",
	"--request",
	EXAMPLE_REQUEST,
	"--change",
	"c.x",
];
const BUILD = ["classics.build_then_repair", "--request", EXAMPLE_REQUEST];
let root: string;
let target: string;
let config: Record<string, unknown>;

const configure = (over: Record<string, unknown> = {}) =>
	Bun.write(
		join(root, ".maestro/config.yaml"),
		JSON.stringify({ ...config, ...over }),
	);

function stagedOutputs(scripted: Record<string, unknown>) {
	const outputs = mkdtempSync(join(root, "outputs-"));
	for (const [path, value] of Object.entries(scripted)) {
		mkdirSync(join(outputs, path, ".."), { recursive: true });
		writeFileSync(
			join(outputs, path),
			typeof value === "string" ? value : JSON.stringify(value),
		);
	}
	return outputs;
}

const stubPreset = () =>
	Bun.write(
		join(root, ".maestro/presets/stub.yaml"),
		`profiles:\n${PROFILES.map((p) => `  ${p}: { runtime: !replace { harness: stub, model: none } }\n`).join("")}`,
	);

async function maestro(args: string[], env: Record<string, string> = {}) {
	const run = Bun.spawn([process.execPath, MAESTRO, ...args], {
		cwd: root,
		env: {
			PATH: process.env.PATH,
			XDG_DATA_HOME: join(root, "data"),
			XDG_CONFIG_HOME: join(root, "config"),
			...env,
		},
		stdout: "pipe",
		stderr: "pipe",
	});
	const [out, err, code] = await Promise.all([
		new Response(run.stdout).text(),
		new Response(run.stderr).text(),
		run.exited,
	]);
	return { out, err, code };
}

beforeAll(async () => {
	root = mkdtempSync(join(tmpdir(), "classics-cli-"));
	({ target } = await setup("t1", root, RUNTIME));
	config = {
		packs: [await pack(join(import.meta.dir, ".."), join(root, "pack"))],
		target: {
			repo: target,
			base: BASE,
			checks: { test: { run: "sh test.sh", hint: "the tests" } },
		},
		profiles: profilesOn(RUNTIME),
	};
	await configure();
});
afterEach(() => configure());
afterAll(() => rmSync(root, { recursive: true, force: true }));

const TASK_ENTRY = ["classics.task", "--prompt", "Say hello"];
const CHECK_ENTRY = "classics.check";

function field(value: unknown, key: string): unknown {
	if (typeof value !== "object" || value === null) return undefined;
	return Object.getOwnPropertyDescriptor(value, key)?.value;
}

function array(value: unknown): unknown[] {
	return Array.isArray(value) ? value : [];
}

function textField(value: unknown, key: string) {
	const result = field(value, key);
	if (typeof result !== "string")
		throw new Error(`expected string field ${key}`);
	return result;
}

async function composeEntry(args: string[]) {
	const { code, out } = await maestro(["compose", ...args, "--json"]);
	expect(code).toBe(0);
	const doc: unknown = JSON.parse(out);
	const ir = field(field(doc, "plan"), "ir");
	return {
		agents: array(field(doc, "agents")),
		nodes: array(field(ir, "nodes")),
		edges: array(field(ir, "edges")),
	};
}

const ofKind = (nodes: unknown[], kind: string) =>
	nodes.filter((node) => field(node, "kind") === kind);

function checkOverrides(checks: Record<string, string>) {
	const named = Object.fromEntries(
		Object.entries(checks).map(([name, run]) => [name, { run, hint: name }]),
	);
	return ["-c", `target.checks=!replace ${JSON.stringify(named)}`];
}

test("classics.masterclass plans its read-only planner with Markdown inputs", async () => {
	await stubPreset();
	const notes = join(root, "course-notes.md");
	await Bun.write(notes, "# Lessons\n");
	const { agents, nodes } = await composeEntry([
		"classics.masterclass",
		"--preset",
		"stub",
		"--lessons",
		notes,
	]);
	expect(agents).toContainEqual(
		expect.objectContaining({ node: "planner", profile: "classics/planner" }),
	);
	expect(ofKind(nodes, "repo.agent")).toContainEqual(
		expect.objectContaining({
			id: "planner",
			config: expect.objectContaining({ lane: { mode: "read" } }),
		}),
	);
	expect(ofKind(nodes, "repo.changeset")).toEqual([]);
	const planner = nodes.find((node) => field(node, "id") === "planner");
	expect(field(planner, "out")).toHaveProperty("masterclass");
	expect(field(planner, "out")).not.toHaveProperty("plan");
});

describe("classics.task", () => {
	beforeAll(stubPreset);
	const stub = ["--preset", "stub"];

	test("runs one agent on the prompt in a read lane and returns its Markdown reply without a changeset", async () => {
		const { nodes, agents } = await composeEntry([...TASK_ENTRY, ...stub]);
		expect(agents).toEqual([
			expect.objectContaining({ profile: "classics/agent" }),
		]);
		expect(ofKind(nodes, "repo.agent")).toEqual([
			expect.objectContaining({
				config: expect.objectContaining({ lane: { mode: "read" } }),
			}),
		]);
		expect(ofKind(nodes, "repo.changeset")).toEqual([]);

		const ran = await maestro([
			"perform",
			...TASK_ENTRY,
			...stub,
			...checkOverrides({ must_not_gate: "false" }),
			"--json",
		]);
		expect(ran.code).toBe(0);
		const result: unknown = JSON.parse(ran.out);
		const id = textField(result, "id");
		const listing = await maestro(["ls", id, "--json"]);
		expect(listing.code).toBe(0);
		const listed: unknown = JSON.parse(listing.out);
		expect(listed).not.toHaveProperty("changeset");
		const [agent] = ofKind(array(field(listed, "instances")), "repo.agent");
		const prompt = await maestro([
			"artifact",
			"show",
			id,
			textField(agent, "name"),
			"staged/prompt.md",
		]);
		expect(prompt.code).toBe(0);
		expect(prompt.out).toContain("Say hello");

		const area = textField(result, "artifacts");
		const outputs = field(result, "outputs");
		const [planned] = ofKind(nodes, "repo.agent");
		const declared = field(field(planned, "config"), "out");
		const markdown = Object.entries(declared ?? {}).filter(
			([, value]) => field(value, "format") === "markdown",
		);
		const replies = markdown.map(([port]) =>
			field(field(outputs, port), "path"),
		);
		expect(replies).toContainEqual(expect.any(String));
		const reply = replies.find((path) => typeof path === "string");
		if (reply === undefined) throw new Error("no Markdown reply artifact");
		expect(await Bun.file(join(area, reply)).text()).not.toBe("");
	});

	test("plans a fresh write lane at the requested base with a changeset and the rebound agent", async () => {
		const base = git(target, "rev-parse", BASE).trim();
		const { agents, nodes } = await composeEntry([
			...TASK_ENTRY,
			...stub,
			"--write",
			"--base",
			base,
			"-c",
			"seats.classics/task/agent=classics/scout",
		]);
		expect(agents).toEqual([
			expect.objectContaining({ profile: "classics/scout" }),
		]);
		expect(ofKind(nodes, "repo.agent")).toEqual([
			expect.objectContaining({
				config: expect.objectContaining({ lane: { mode: "fresh", base } }),
			}),
		]);
		expect(ofKind(nodes, "repo.changeset")).toHaveLength(1);
	});

	test("plans a read lane at the requested base", async () => {
		const base = git(target, "rev-parse", BASE).trim();
		const { nodes, edges } = await composeEntry([
			...TASK_ENTRY,
			...stub,
			"--base",
			base,
		]);
		const [sealed] = ofKind(nodes, "repo.check");
		const [agent] = ofKind(nodes, "repo.agent");
		expect(sealed).toMatchObject({
			config: { lane: { mode: "fresh", base } },
		});
		expect(agent).toMatchObject({ config: { lane: { mode: "read" } } });
		expect(edges).toContainEqual(
			expect.objectContaining({
				from: { node: textField(sealed, "id"), port: "lane" },
				to: { node: textField(agent, "id"), port: "lane" },
			}),
		);
	});

	test("mounts each --attach file for its agent by position, in the order given", async () => {
		const notes = join(root, "notes.md");
		const data = join(root, "data.tar.gz");
		await Bun.write(notes, "# Notes\n");
		await Bun.write(data, "not really gzip\n");
		const ran = await maestro([
			"perform",
			...TASK_ENTRY,
			...stub,
			"--attach",
			notes,
			"--attach",
			data,
			"--json",
		]);
		expect(ran.code).toBe(0);
		const id = textField(JSON.parse(ran.out), "id");
		const prompt = await maestro([
			"artifact",
			"show",
			id,
			"agent",
			"staged/prompt.md",
		]);
		expect(prompt.code).toBe(0);
		// Each mount keeps its file's last extension, which tells the two files apart.
		expect(prompt.out).toContain("attached_1.md");
		expect(prompt.out).toContain("attached_2.gz");
	});

	test("plans a read lane on the requested commits and offers the named checks to its agent", async () => {
		const revs = "main..feature";
		const { nodes, edges } = await composeEntry([
			...TASK_ENTRY,
			...stub,
			"--revs",
			revs,
			...checkOverrides({ tests: "true", lint: "true", unused: "false" }),
			"--checks",
			"tests",
			"--checks",
			"lint",
		]);
		const [commits] = ofKind(nodes, "repo.commits");
		const [agent] = ofKind(nodes, "repo.agent");
		expect(commits).toMatchObject({ config: { revs } });
		// Bun's toMatchObject rewrites a property it matches asymmetrically, so the count is read first.
		expect(array(field(field(agent, "config"), "checks"))).toHaveLength(2);
		expect(agent).toMatchObject({
			config: {
				lane: { mode: "read" },
				checks: expect.arrayContaining(["tests", "lint"]),
			},
		});
		expect(edges).toContainEqual(
			expect.objectContaining({
				from: { node: textField(commits, "id"), port: "lane" },
				to: { node: textField(agent, "id"), port: "lane" },
			}),
		);
	});
});

test.each([
	[
		"task with --base and --revs",
		[...TASK_ENTRY, "--base", BASE, "--revs", "HEAD^!"],
		["--base", "--revs"],
	],
	[
		"task with --write and --revs",
		[...TASK_ENTRY, "--write", "--revs", "HEAD^!"],
		["--base"],
	],
	[
		"check with --change and --revs",
		[CHECK_ENTRY, "--change", "c.x", "--revs", "HEAD^!"],
		["--change", "--revs"],
	],
])("refuses %s with the relevant flags", async (_, args, flags) => {
	const { code, err } = await maestro(["perform", ...args]);
	expect(code).not.toBe(0);
	const named = err.match(/--[a-z][a-z-]*/g) ?? [];
	expect(named).toEqual(expect.arrayContaining(flags));
});

describe("classics.check", () => {
	let repo: string;
	beforeAll(async () => {
		({ target: repo } = await setup(
			"t1",
			mkdtempSync(join(root, "check-")),
			RUNTIME,
		));
		git(repo, "checkout", "-q", "-b", "feature");
		await Bun.write(join(repo, "subject.txt"), "from feature\n");
		git(repo, "add", "subject.txt");
		git(repo, "commit", "-q", "-m", "feature subject");
	});
	const atTarget = () => ["-c", `target.repo=${repo}`];

	test.each([
		["ok", "true"],
		["rejected", "exit 1"],
		["failed", "missing-classics-check-command"],
	])(
		"on the target base runs every check without an agent and keeps both artifacts when %s",
		async (status, run) => {
			const ran = await maestro([
				"perform",
				CHECK_ENTRY,
				...atTarget(),
				"--json",
				...checkOverrides({
					first: `printf '%s\\n' first-seen; ${run}`,
					base: 'test ! -e subject.txt && printf "%s\\n" base-seen > "$MAESTRO_CHECK_OUTPUT/base.txt" && printf "%s\\n" base-seen',
				}),
			]);
			expect(ran.code === 0).toBe(status === "ok");
			const result: unknown = JSON.parse(ran.out || "null");
			expect(result).toMatchObject({ status });
			const id = textField(result, "id");
			const listed = await maestro(["ls", id, "--json"]);
			expect(listed.code).toBe(0);
			expect(
				ofKind(array(field(JSON.parse(listed.out), "instances")), "repo.agent"),
			).toEqual([]);

			const artifacts = await maestro(["artifact", "ls", id, "--json"]);
			expect(artifacts.code).toBe(0);
			const paths = array(JSON.parse(artifacts.out)).map((item) =>
				textField(item, "path"),
			);
			const dirs = paths.filter((path) => statSync(path).isDirectory());
			const files = paths.filter((path) => statSync(path).isFile());
			expect(
				dirs.flatMap((path) => {
					const file = join(path, "base.txt");
					return existsSync(file) ? [readFileSync(file, "utf8")] : [];
				}),
			).toContain("base-seen\n");
			const logs = files.map((path) => readFileSync(path, "utf8").split("\n"));
			expect(logs).toContainEqual(
				expect.arrayContaining(["first-seen", "base-seen"]),
			);
		},
	);

	test("checks the commits or lane version selected by the subject flags", async () => {
		const file = compositionFile(
			"check_subject",
			`import { check, fresh } from "@maestro/host-repo-sdk";
import { composition } from "@maestro/sdk";
export const subject = composition("subject", { examples: [{}] }, () =>
	check(fresh(), { run: "echo from lane > subject.txt" }, { label: "subject" }),
);
`,
		);
		const seeded = await maestro(["perform", file, ...atTarget(), "--json"]);
		expect(seeded.code).toBe(0);
		const id = textField(JSON.parse(seeded.out), "id");
		const { nodes } = await composeEntry([
			CHECK_ENTRY,
			...atTarget(),
			"--revs",
			"main..feature",
		]);
		expect(ofKind(nodes, "repo.check")).toHaveLength(1);
		expect(ofKind(nodes, "repo.agent")).toEqual([]);
		for (const [flag, value, expected] of [
			["--revs", "main..feature", "from feature"],
			["--change", `${id}.subject`, "from lane"],
		] as const) {
			const ran = await maestro([
				"perform",
				CHECK_ENTRY,
				...atTarget(),
				flag,
				value,
				...checkOverrides({
					selected: `test "$(head -n 1 subject.txt)" = '${expected}'`,
				}),
			]);
			expect(ran.code).toBe(0);
		}
	});
});

describe("panel_review", () => {
	test("composes to an exact count for three lenses", async () => {
		const { out, code } = await maestro(["compose", ...REVIEW, "--json"]);
		expect(code).toBe(0);
		const { plan } = JSON.parse(out);
		expect(plan.bounds).toMatchObject({
			instances: { exact: 34 },
			counts: { "repo.agent": { exact: 7 } },
		});
		const profileOf = (id: string) =>
			plan.ir.nodes.find((n: { id: string }) => n.id === id)?.config.profile;
		expect(profileOf("panel/lenses/lens")).toBe("classics/lens");
		expect(profileOf("panel/lenses/skeptic")).toBe("classics/skeptic");
	});

	test("tests false seats no tests lens, even where lenses names it", async () => {
		const items = async () => {
			const { out, code } = await maestro(["compose", ...REVIEW, "--json"]);
			expect(code).toBe(0);
			return JSON.parse(out).plan.ir.nodes.find(
				(n: { id: string }) => n.id === "panel/lenses",
			).items;
		};
		expect(await items()).toEqual(["correctness", "spec", "tests"]);
		await configure({ classics: { panel_review: { tests: false } } });
		expect(await items()).toEqual(["correctness", "spec"]);
	});

	test("--revs reviews target commits through one commits node; both or neither of --change and --revs is refused", async () => {
		const revs = ["--revs", "main..feature"];
		const { out, code } = await maestro([
			"compose",
			...REVIEW.slice(0, 3),
			...revs,
			"--json",
		]);
		expect(code).toBe(0);
		const { plan } = JSON.parse(out);
		expect(plan.bounds).toMatchObject({ instances: { exact: 35 } });
		expect(
			plan.ir.nodes.filter((n: { kind: string }) => n.kind === "repo.commits"),
		).toEqual([
			expect.objectContaining({
				id: "commits",
				config: { revs: "main..feature" },
			}),
		]);
		expect(await maestro(["compose", ...REVIEW, ...revs])).toMatchObject({
			code: 2,
			err: "error: classics.panel_review takes --change or --revs, not both\n  Drop one of --change and --revs\n",
		});
		// perform takes no example set, so it alone can give neither.
		expect(await maestro(["perform", ...REVIEW.slice(0, 3)])).toMatchObject({
			code: 2,
			err: "error: classics.panel_review needs --change or --revs\n  Pass --revs main..feature, or --change <concert id>.<node instance id>\n",
		});
	});

	test("names a misspelt config key and the param it meant", async () => {
		await configure({ classics: { panel_review: { lense: ["spec"] } } });
		const { err, code } = await maestro(["compose", ...REVIEW]);
		expect(code).toBe(1);
		expect(err).toContain("error: config key 'classics.panel_review.lense'");
		expect(err).toContain("Did you mean 'classics.panel_review.lenses'?");
	});

	test("the panel holds findings without waiting directly on lens inputs", async () => {
		const { edges } = await composeEntry(REVIEW);
		const intoHeld = edges.filter(
			(edge) => field(field(edge, "to"), "node") === "panel/heldOf",
		);
		const lensSources = intoHeld
			.filter((edge) =>
				["lensesResults", "lensesNames", "lensesKnown"].some(
					(port) => port === field(field(edge, "to"), "port"),
				),
			)
			.map((edge) => field(field(edge, "from"), "node"));
		expect(lensSources).not.toHaveLength(0);
		expect(
			intoHeld.filter(
				(edge) => !lensSources.includes(field(field(edge, "from"), "node")),
			),
		).toEqual([]);
	});

	test("graphs the lens fan-out, the skeptic's guard and the collect into heldOf", async () => {
		const { out } = await maestro(["compose", ...REVIEW, "--graph"]);
		for (const line of [
			'subgraph gn2["lenses"]',
			'n2[["parMap<br/>correctness, spec, tests"]]',
			'n12["heldOf<br/>code"]',
			'n2 ==>|"collect"| n12',
			'n7["concert<br/>code concertOf"]',
			'f4 -->|"findings"| j7',
			"j7 --> n7",
			'n8(["skeptic<br/>repo.agent"])',
			'f6 -.->|"when value, else skip"| j8',
			'f7 -->|"findings"| j8',
			"j8 --> n8",
		])
			expect(out).toContain(`  ${line}\n`);
	});
});

type Ir = ReturnType<typeof buildIr>;

describe("panel", () => {
	const LENSES = { a: "task a", b: "task b" };
	const pick = () => ({ names: ["a"] });

	function panelIr(
		params: Partial<Parameters<typeof panel.build>[0]> = {},
		ports: (session: Ref<string>) => object = () => ({}),
	): Ir {
		const root = composition("probe", { examples: [{}] }, () => {
			const b = builder({ label: "b", task: "t", lane: fresh() });
			const spec = code(toMarkdown, {
				in: { text: "x" },
				out: { file: Markdown() },
			});
			return use(
				panel,
				{ change: b.out.lane, spec: spec.out.file, ...ports(b.out.session) },
				{ params: { lenses: LENSES, ...params } },
			);
		});
		return buildIr(
			root,
			{},
			{ concertOf, heldOf, passedOf, pick, ruledOf, tallyOf, toMarkdown },
		);
	}
	const ids = (ir: Ir) => ir.nodes.map((n) => n.id);
	const agents = (ir: Ir, tail: string) =>
		ir.nodes.filter((n) => n.id.endsWith(`/${tail}`));
	const relays = (ir: Ir, id: string) =>
		(
			ir.nodes.find((n) => n.id === id) as
				| { config: { relay?: { name: string }[] } }
				| undefined
		)?.config.relay?.map((r) => r.name) ?? [];
	const sessionInto = (ir: Ir, node: string) =>
		ir.edges.find(
			(e) => e.to.node === node && "port" in e.to && e.to.port === "session",
		)?.from;

	test("names narrows the lenses to those it lists", () => {
		const ir = panelIr({}, () => ({ names: ["b"] }));
		expect(ir.nodes.find((n) => n.id === "panel/lenses")).toMatchObject({
			items: ["b"],
		});
	});

	test("names fed from a node's output bound the fan-out by the lenses it can name", () => {
		const ir = panelIr({}, () => ({
			names: code(pick, { in: {}, out: { names: List(Text()) } }).out.names,
		}));
		expect(ir.nodes.find((n) => n.id === "panel/lenses")).toMatchObject({
			cardinality: { upTo: 2 },
		});
	});

	test("earlier relays upheld to every lens and opens its task with again.md, and brief relays builder to every review seat", () => {
		const bare = panelIr();
		const table = (ir: Ir) =>
			JSON.stringify(
				ir.nodes.find((n) => n.id === "panel/lenses/lenses_lookup"),
			);
		const prompt = JSON.stringify(AGAIN).slice(1, -1);
		expect(relays(bare, "panel/lenses/lens")).toEqual([]);
		expect(table(bare)).not.toContain(prompt);
		const ir = panelIr({}, () => ({
			earlier: literal([], List(Upheld)),
			earlierRound: 1,
			brief: literal({ summary: "s", gaps: [] }, Brief),
		}));
		expect(relays(ir, "panel/lenses/lens")).toEqual(["upheld", "builder"]);
		expect(table(ir)).toContain(prompt);
		const rules = (i: Ir) =>
			(
				i.nodes.find((n) => n.id === "panel/consolidator") as unknown as {
					literals: { prompt: string };
				}
			).literals.prompt;
		expect(rules(bare)).not.toContain(CONSOLIDATOR_AGAIN);
		expect(rules(ir).startsWith(CONSOLIDATOR_AGAIN)).toBe(true);
		expect(relays(ir, "panel/lenses/skeptic")).toEqual(["findings", "builder"]);
		expect(relays(ir, "panel/consolidator")).toEqual([
			"findings",
			"sightings",
			"unreviewed",
			"upheld",
			"builder",
		]);
	});

	test("a lens with a checklist is told it by role, and its skeptic and the consolidator read it, a lens without one reads that it has none", () => {
		const tasks = (ir: Ir) =>
			JSON.stringify(
				ir.nodes.find((n) => n.id === "panel/lenses/lenses_lookup"),
			);
		const ir = panelIr({ checklists: { a: "### s\n\nitem", z: "unused" } });
		expect(tasks(ir)).toContain(
			JSON.stringify(task("task a", "### s\n\nitem", CHECKLIST)).slice(1, -1),
		);
		expect(tasks(ir)).toContain('"task b"');
		expect(relays(ir, "panel/lenses/skeptic")).toEqual([
			"findings",
			"checklist",
		]);
		expect(
			JSON.stringify(ir.nodes.find((n) => n.id === "panel/lenses/checklists")),
		).toContain("This lens rules on no checklist.");
		expect(relays(ir, "panel/consolidator")).toEqual([
			"findings",
			"sightings",
			"unreviewed",
			"checklist",
		]);
		expect(JSON.stringify(ir)).not.toContain("unused");
		const none = panelIr({ checklists: { z: "unused" } });
		expect(relays(none, "panel/lenses/skeptic")).toEqual(["findings"]);
		expect(relays(none, "panel/consolidator")).toEqual([
			"findings",
			"sightings",
			"unreviewed",
		]);
	});

	test("gated runs the lenses under no checks and closes their task with gated.md", () => {
		const checksOf = (ir: Ir) =>
			(
				ir.nodes.find((n) => n.id === "panel/lenses/lens") as unknown as {
					config: { checks?: string[] };
				}
			).config.checks ?? [];
		const table = (ir: Ir) =>
			JSON.stringify(
				ir.nodes.find((n) => n.id === "panel/lenses/lenses_lookup"),
			);
		const prompt = JSON.stringify(GATED).slice(1, -1);
		const open = panelIr({ checks: ["test"] });
		expect(checksOf(open)).toEqual(["test"]);
		expect(table(open)).not.toContain(prompt);
		const gated = panelIr({ checks: ["test"], gated: true });
		expect(checksOf(gated)).toEqual([]);
		expect(table(gated)).toContain(prompt);
	});

	test("skeptics: false seats no skeptic, and consolidate: false no consolidator", () => {
		expect(agents(panelIr(), "skeptic")).toHaveLength(1);
		expect(agents(panelIr({ skeptics: false }), "skeptic")).toEqual([]);
		const bare = panelIr({ consolidate: false }, (session) => ({ session }));
		expect(ids(bare)).not.toContain("panel/consolidator");
		expect(ids(bare).at(-1)).toBe("panel/upheld");
	});

	test("the consolidator is no verdict seat and writes no file: the tally renders the review", () => {
		const ir = panelIr();
		const node = ir.nodes.find((n) => n.id === "panel/consolidator");
		const lensed = ir.nodes.find((n) => n.id === "panel/lenses/lens");
		expect(lensed).toMatchObject({ config: { verdict: true } });
		expect(node).not.toMatchObject({ config: { verdict: true } });
		expect(Object.keys((node as { out: object }).out)).not.toContain("review");
		const outputs = ir.nodes.find((n) => n.id === "panel/upheld")?.out;
		expect(outputs).toHaveProperty("review");
		expect(outputs).toHaveProperty("verdict", Verdict.schema);
		const bare = panelIr({ consolidate: false }, (session) => ({ session }));
		expect(
			bare.nodes.find((n) => n.id === "panel/upheld")?.out,
		).not.toHaveProperty("verdict");
	});

	test("the tally carries the session given, else the consolidator's", () => {
		expect(
			sessionInto(
				panelIr({}, (session) => ({ session })),
				"panel/upheld",
			),
		).toEqual({ node: "b", port: "session" });
		expect(sessionInto(panelIr(), "panel/upheld")).toEqual({
			node: "panel/consolidator",
			port: "session",
		});
	});

	test("neither a session nor a consolidator is refused", () => {
		expect(() => panelIr({ consolidate: false })).toThrow(
			"classics.panel needs a session or consolidate",
		);
	});

	test("earlier fed without earlierRound, earlierRound without earlier, or owed without both, is refused", () => {
		for (const fed of [
			() => ({ earlier: literal([], List(Upheld)) }),
			() => ({ earlierRound: 1 }),
		])
			expect(() => panelIr({}, fed)).toThrow(
				expect.objectContaining({
					diagnostic: expect.objectContaining({ code: "TYPE.ports" }),
				}),
			);
		expect(() =>
			panelIr({}, () => ({ owed: literal([], List(Owed)) })),
		).toThrow(
			expect.objectContaining({
				diagnostic: expect.objectContaining({
					code: "TYPE.ports",
					message: expect.stringMatching(/\bowed\b/u),
				}),
			}),
		);
	});

	test("panel refuses excused without an earlier round and names the port", () => {
		expect(
			() => void panelIr({}, () => ({ excused: literal([], List(Excused)) })),
		).toThrow(
			expect.objectContaining({
				diagnostic: expect.objectContaining({
					code: "TYPE.ports",
					message: expect.stringMatching(/\bexcused\b/u),
				}),
			}),
		);
	});
});

describe("build_then_repair", () => {
	test("plans its repairs as a loop of 0 to maxRepairs steps, each agent on the bundle's builder profile", async () => {
		const { out } = await maestro(["compose", ...BUILD, "--plan"]);
		expect(out).toContain("repair_until_green/loop expands to 0 to 2");
		expect(out).toContain(
			"build_then_repair: up to 19 node instances, up to 3 repo.agent",
		);
		expect(out).toMatch(
			/\nagents:\n {2}node +seat +profile +harness +model +thinking\n {2}build\/build +classics\/build\/builder +classics\/builder +pi +none +-\n/,
		);
		expect(out).toMatch(
			/ {2}repair_until_green\/loop\/repair +classics\/repair_until_green\/builder +classics\/builder +pi +none +-\n/,
		);
	});

	test("performs on the stub harness under a --preset that sets the runtime of each seated profile by name", async () => {
		await stubPreset();
		const green = ["-c", 'target.checks=!replace {test: "true"}'];
		const { err, code } = await maestro([
			"perform",
			...BUILD,
			...green,
			"--preset",
			"stub",
		]);
		expect(code).toBe(0);
		expect(err).toMatch(/^concert +\S+ +ok( |$)/m);
	});

	test("gives the repair agent the checks configured for repair_until_green", async () => {
		await configure({
			classics: { repair_until_green: { checks: ["test"] } },
		});
		const { out, code } = await maestro(["compose", ...BUILD, "--json"]);
		expect(code).toBe(0);
		const { plan } = JSON.parse(out);
		const repair = plan.ir.nodes.find((n: { id: string }) =>
			n.id.endsWith("/loop/repair"),
		);
		expect(repair.config.checks).toEqual(["test"]);
	});

	describe("the fix param", () => {
		async function ran(checks: Record<string, string>, fix: string) {
			await configure({
				classics: { repair_until_green: { fix } },
				target: {
					...(config.target as object),
					checks: Object.fromEntries(
						Object.entries(checks).map(([k, run]) => [k, { run, hint: k }]),
					),
				},
			});
			const { err } = await maestro(["perform", ...BUILD, "--preset", "stub"]);
			const id = /^concert +(\S+)/m.exec(err)?.[1] ?? "";
			const { out } = await maestro(["ls", id]);
			return out
				.split("\n")
				.map((l) => l.split(/ +/))
				.filter(([name]) => /(fix|check)$/.test(name ?? ""))
				.map(([name, status]) => `${name?.split("/").pop()} ${status}`);
		}

		beforeAll(stubPreset);

		test.each([
			[
				"runs before the check and before each recheck",
				"fmt",
				[
					"fix ok",
					"check rejected",
					"refix ok",
					"recheck rejected",
					"refix ok",
					"recheck rejected",
				],
			],
			[
				"empty runs no fix",
				"",
				["check rejected", "recheck rejected", "recheck rejected"],
			],
		])("%s", async (_, fix, rows) => {
			expect(await ran({ test: "false", fmt: "true" }, fix)).toEqual(rows);
		});

		test("a failed fix is red and the check still runs", async () => {
			expect(await ran({ test: "true", fmt: "false" }, "fmt")).toEqual([
				"fix rejected",
				"check rejected",
				"refix rejected",
				"recheck rejected",
				"refix rejected",
				"recheck rejected",
			]);
		});
	});

	test("graphs the loop's bound and its next edge", async () => {
		const { out } = await maestro(["compose", ...BUILD, "--graph"]);
		for (const line of ['n7[["loop<br/>0 to 2"]]', 'n12 -.->|"next"| n7'])
			expect(out).toContain(`${line}\n`);
	});
});

const PROFILE_NAMES = readdirSync(join(import.meta.dir, "../profiles"), {
	withFileTypes: true,
})
	.filter((entry) => entry.isDirectory())
	.map((entry) => entry.name);

test.each(PROFILE_NAMES)(
	"the classics/%s profile shows with every instruction file found",
	async (name) => {
		const { err, code } = await maestro([
			"agent",
			"show",
			`classics/${name}`,
			"--json",
		]);
		expect(err).toBe("");
		expect(code).toBe(0);
	},
);

// Written beside the `node_modules` its imports resolve through.
function compositionFile(name: string, source: string) {
	const modules = join(root, "node_modules");
	if (!existsSync(modules))
		symlinkSync(join(import.meta.dir, "../../../node_modules"), modules);
	const file = join(root, `${name}.ts`);
	writeFileSync(file, source);
	return file;
}

test("the scout seat carries the answers reply field and no outbox file", async () => {
	const file = compositionFile(
		"scouted",
		`import { scout } from "@maestro/classics";
import { fresh } from "@maestro/host-repo-sdk";
import { composition } from "@maestro/sdk";

export const scouted = composition("scouted", { examples: [{}] }, () =>
	scout({ task: "answer", lane: fresh() }),
);
`,
	);
	const { out, code } = await maestro(["compose", file, "--json"]);
	expect(code).toBe(0);
	const agent = JSON.parse(out).plan.ir.nodes.find(
		(n: { config?: { seat?: string } }) => n.config?.seat === "scout",
	);
	expect(Object.keys(agent.config.reply)).toEqual(["answers"]);
	expect(agent.config.out).toBeUndefined();
});

test("test_first pins the spec in a fresh tester lane, then builds in a lane extending it with the map relayed, both under the given checks", async () => {
	const file = compositionFile(
		"tested",
		`import { testFirst } from "@maestro/classics";
import { composition, Markdown, code, use } from "@maestro/sdk";
import { toMarkdown } from "@maestro/classics/code";

export * from "@maestro/classics/code";
export const tested = composition("tested", { examples: [{}] }, () => {
	const spec = code(toMarkdown, { in: { text: "spec" }, out: { file: Markdown() } }).out.file;
	return use(testFirst, { spec }, { params: { request: "build", checks: ["test"] } }).built;
});
`,
	);
	const { out, code } = await maestro(["compose", file, "--json"]);
	expect(code).toBe(0);
	const { edges, nodes } = JSON.parse(out).plan.ir;
	const node = (id: string) => nodes.find((n: { id: string }) => n.id === id);
	const into = (to: string, port: string) =>
		edges
			.filter(
				(e: { to: { node: string; port: string } }) =>
					e.to.node === to && e.to.port === port,
			)
			.map((e: { from: unknown }) => e.from);
	expect(node("test_first/tester").config.lane.mode).toBe("fresh");
	expect(node("test_first/tester").config.checks).toEqual(["test"]);
	expect(node("test_first/build").config.checks).toEqual(["test"]);
	expect(Object.keys(node("test_first/build").config.reply)).toEqual([
		"overrules",
	]);
	expect(into("test_first/tester", "spec")).toHaveLength(1);
	expect(into("test_first/build", "lane")).toEqual([
		{ node: "test_first/tester", port: "lane" },
	]);
	expect(into("test_first/build", "map")).toEqual([
		{ node: "test_first/tester", port: "map" },
	]);
});

type Fed = {
	change?: string;
	spec?: string;
	earlier?: string;
	names?: string;
	owed?: string;
};

async function panelPerformed(
	name: string,
	fed: Fed = {},
	scripted: Record<string, unknown> = {},
	consolidate = false,
) {
	await stubPreset();
	const outputs = stagedOutputs(scripted);
	const file = compositionFile(
		name,
		`import { builder, Owed, panel, Upheld } from "@maestro/classics";
import { check, extend, fresh } from "@maestro/host-repo-sdk";
import { composition, List, literal, Markdown, Text, code, use } from "@maestro/sdk";
import { toMarkdown } from "@maestro/classics/code";

export * from "@maestro/classics/code";
export const named = () => ({ names: [${fed.names ?? ""}] });
export const broken = () => {
	throw new Error("broken");
};
export const performed = composition("${name}", { examples: [{}] }, () => {
	const b = builder({ label: "b", task: "t", lane: fresh() });
	const change = ${fed.change ?? "b.out.lane"};
	const spec = ${fed.spec ?? SPEC};
	const earlier = ${fed.earlier ?? "undefined"};
	const names = ${fed.names ? "code(named, { in: {}, out: { names: List(Text()) } }).out.names" : "undefined"};
	return use(panel, { change, spec, session: b.out.session, ...(earlier && { earlier, earlierRound: 1 }), ...(names && { names }), ${fed.owed ? `owed: ${fed.owed}` : ""} }, { params: { consolidate: ${consolidate} } });
});
`,
	);
	const ran = await maestro(["perform", file, "--preset", "stub"], {
		MAESTRO_STUB_OUTPUTS: outputs,
	});
	const id = /^concert +(\S+)/m.exec(ran.err)?.[1] ?? "";
	return { id, code: ran.code, ls: (await maestro(["ls", id])).out };
}

const SPEC = `code(toMarkdown, { in: { text: "x" }, out: { file: Markdown() } }).out.file`;

test("a panel relays owed findings and rejects with them in its tally and review", async () => {
	const ran = await panelPerformed(
		"owed_panel",
		{
			earlier: `literal([], List(Upheld))`,
			owed: `literal([{ finding: "correctness/F9", needs: "a ruling on compatibility" }], List(Owed))`,
		},
		{},
		true,
	);
	expect(ran.code).toBe(3);
	const result = await maestro(["wait", ran.id, "--json"]);
	expect(JSON.parse(result.out)).toMatchObject({
		reason: expect.stringMatching(/\bcorrectness\/F9\b/),
		outputs: {
			owner: [
				{ finding: "correctness/F9", needs: "a ruling on compatibility" },
			],
		},
	});
	for (const seat of [
		"panel/lenses[correctness]/lens",
		"panel/lenses[spec]/lens",
		"panel/lenses[tests]/lens",
		"panel/consolidator",
	]) {
		const prompt = await maestro([
			"art",
			"show",
			ran.id,
			seat,
			"staged/prompt.md",
		]);
		expect(prompt.code).toBe(0);
		const owed = prompt.out.split(/^## /m).find((s) => s.startsWith("owed\n"));
		expect(owed).toMatch(/\bcorrectness\/F9\b/);
		expect(owed).toContain("a ruling on compatibility");
	}
	const review = await maestro([
		"art",
		"show",
		ran.id,
		"panel/upheld",
		"review.md",
	]);
	expect(review.code).toBe(0);
	const owner = review.out
		.split(/^## /m)
		.find((s) => s.startsWith("Needs the owner\n"));
	expect(owner).toMatch(/\bcorrectness\/F9\b/);
});

test("a panel fed a lens name it has no task for fails, naming it and the lenses it has", async () => {
	const ran = await panelPerformed("bogus_panel", { names: `"spec", "bogus"` });
	expect(ran.code).toBe(1);
	expect(ran.ls).toMatch(/^panel\/heldOf +failed/m);
	expect(ran.ls).toContain("no lens named 'bogus'");
	expect(ran.ls).toContain("correctness, spec, tests");
});

test("a panel fed earlier findings is round 2, and its skeptic's prompt names the findings R2-F1", async () => {
	const ran = await panelPerformed(
		"round_two_panel",
		{
			earlier: `literal([{ id: "correctness/F1", lens: "correctness", where: "greet.sh:2", issue: "upheld issue", cites: "Reuse" }], List(Upheld))`,
		},
		{
			"panel/lenses[correctness]/lens/findings.json": [F1],
			"panel/lenses[correctness]/lens/verdict": "rejected F1",
			"panel/lenses[correctness]/skeptic/rulings.json": [
				{ id: "correctness/R2-F1", holds: true, why: "holds" },
			],
		},
	);
	const prompt = await maestro([
		"art",
		"show",
		ran.id,
		"panel/lenses[correctness]/skeptic",
		"staged/prompt.md",
	]);
	expect(prompt.code).toBe(0);
	expect(prompt.out).toMatch(/^(?:- | {2})id: correctness\/R2-F1$/m);
	const tally = await maestro(["ls", ran.id, "panel/upheld", "--json"]);
	expect(tally.code).toBe(0);
	const instance: unknown = JSON.parse(tally.out);
	expect(field(instance, "status")).toBe("rejected");
	expect(array(field(field(instance, "outputs"), "upheld"))).toMatchObject([
		{ id: "correctness/R2-F1" },
	]);
});

test.each<[string, Fed]>([
	[
		"spec",
		{ spec: `code(broken, { in: {}, out: { file: Markdown() } }).out.file` },
	],
	[
		"patches",
		{ change: `check(extend(b.out.lane), { run: "false" }).out.lane` },
	],
	[
		"earlier",
		{
			earlier: `code(broken, { in: {}, out: { list: List(Upheld) } }).out.list`,
		},
	],
])(
	"a panel whose %s is unavailable does not settle ok, though every lens was skipped",
	async (port, fed) => {
		const ran = await panelPerformed(`no_${port}_panel`, fed);
		expect(ran.code).not.toBe(0);
		const held = await maestro(["ls", ran.id, "panel/heldOf", "--json"]);
		expect(held.code).toBe(0);
		const instance: unknown = JSON.parse(held.out);
		expect(field(instance, "status")).toBe("ok");
		const outputs = field(instance, "outputs");
		expect(field(outputs, "delivered")).toBe(0);
		expect(field(outputs, "held")).toEqual([]);
		const unreviewed = array(field(outputs, "unreviewed"));
		expect(unreviewed.map((entry) => textField(entry, "lens")).sort()).toEqual([
			"correctness",
			"spec",
			"tests",
		]);
	},
);

describe("fix_until_clean", () => {
	const green = ["-c", 'target.checks=!replace {test: "true"}'];
	function cleanedFile(
		name: string,
		{
			declarations = "",
			cleaner = "fixUntilClean",
		}: { declarations?: string; cleaner?: string } = {},
	) {
		return compositionFile(
			name,
			`import { fixUntilClean } from "@maestro/classics";
import { briefOf, toMarkdown } from "@maestro/classics/code";
import { builder } from "@maestro/classics";
import { fresh } from "@maestro/host-repo-sdk";
import { code, composition, Markdown, use } from "@maestro/sdk";
import { Brief } from "@maestro/classics";

export * from "@maestro/classics/code";
${declarations}
export const cleaned = composition("${name}", { examples: [{}] }, () => {
	const spec = code(toMarkdown, { in: { text: "spec" }, out: { file: Markdown() } }).out.file;
	const built = builder({ label: "build", task: "build", lane: fresh() });
	const { brief } = code(briefOf, { in: { report: built.out.report }, out: { brief: Brief } }).out;
	return use(
		${cleaner},
		{ lane: built.out.lane, session: built.out.session, spec, brief },
		{ params: { maxFixes: 3 } },
	);
});
`,
		);
	}

	let file: string;
	beforeAll(() => {
		file = cleanedFile("cleaned");
	});

	function withBoardGate(
		name: string,
		{
			lanePort = "Lane",
			outputs = "{ lane: Lane, sightings: Sightings }",
			red = false,
			doc,
			returns = true,
		}: {
			lanePort?: string;
			outputs?: string;
			red?: boolean;
			doc?: string;
			returns?: boolean;
		} = {},
	) {
		return cleanedFile(name, {
			cleaner: "fixUntilCleanWith(board)",
			declarations: `
import { fixUntilCleanWith, Sightings } from "@maestro/classics";
import { Lane, Session } from "@maestro/host-repo-sdk";
import { Optional, reject } from "@maestro/sdk";

export const verifyBoard = ({ lane, sightings = [] }) => {
	const result = { lane, sightings };
	return ${red ? 'reject("Board test failed", result)' : "result"};
};
const board = composition("board", {
	doc: ${JSON.stringify(doc)},
	ports: { lane: ${lanePort}, session: Session, spec: Markdown(), sightings: Optional(Sightings) },
}, (params, ports) => ${returns ? "" : "void "}code(verifyBoard, {
	in: ports, out: ${outputs}, label: "verify-board",
}));`,
		});
	}

	test("refuses a second gate with an incompatible lane port or a missing output", async () => {
		await composeEntry([withBoardGate("board_valid")]);
		const wrongLane = withBoardGate("board_wrong_lane", {
			lanePort: "Session",
		});
		expect((await maestro(["compose", wrongLane, "--json"])).code).not.toBe(0);
		for (const file of [
			withBoardGate("board_no_lane", { outputs: "{ sightings: Sightings }" }),
			withBoardGate("board_no_sightings", { outputs: "{ lane: Lane }" }),
			withBoardGate("board_no_return", { returns: false }),
		]) {
			const refused = await maestro(["compose", file, "--json"]);
			expect(refused.code, file).not.toBe(0);
			expect(JSON.parse(refused.out), file).toMatchObject({
				diagnostics: [{ code: "TYPE.ports" }],
			});
		}
	});

	test("each round's lenses are told the second gate's doc, or its name when it has none", async () => {
		const told = async (entry: string, text: string) => {
			const { nodes } = await composeEntry([entry]);
			return ["", "fixes/"].flatMap((round) => {
				const selector = nodes.find(
					(n) =>
						field(n, "id") === `fix_until_clean/${round}tiered_review/tieredOf`,
				);
				const lead = field(field(selector, "literals"), "leads");
				return ["behaviour", "standards"].map((half) =>
					textField(lead, half).includes(text),
				);
			});
		};
		const doc = "Flashes the rig and runs its suite.";
		const all = [true, true, true, true];
		expect(await told(file, "board")).toEqual(all.map(() => false));
		expect(await told(withBoardGate("told_doc", { doc }), doc)).toEqual(all);
		expect(await told(withBoardGate("told_name"), "board")).toEqual(all);
	});

	test("loops while the tally is fixable, up to maxFixes, each round gating then reviewing", async () => {
		const { out, code } = await maestro(["compose", file, "--json"]);
		expect(code).toBe(0);
		const { plan } = JSON.parse(out);
		const node = (id: string) =>
			plan.ir.nodes.find((n: { id: string }) => n.id === id);
		expect(node("fix_until_clean/fixes")).toMatchObject({
			kind: "loop",
			cardinality: { upTo: 3 },
			tolerate: "rejected",
			test: { port: { node: "fix_until_clean/fixes", port: "fixable" } },
		});
		expect(Object.keys(node("fix_until_clean/fixes").out)).toContain("tier");
	});

	test("the step's lenses relay the state's upheld, and the init's relay none of it", async () => {
		const { out } = await maestro(["compose", file, "--json"]);
		const { nodes, edges } = JSON.parse(out).plan.ir;
		const lens = (round: string) =>
			nodes
				.find(
					(n: { id: string }) =>
						n.id === `fix_until_clean/${round}tiered_review/lens/lens`,
				)
				?.config.relay?.map((r: { name: string }) => r.name);
		expect(lens("")).toEqual(["builder"]);
		expect(lens("fixes/")).toEqual([
			"upheld",
			"answers",
			"owed",
			"excused",
			"builder",
		]);
		const consolidator = (round: string) =>
			nodes
				.find(
					(n: { id: string }) =>
						n.id ===
						`fix_until_clean/${round}tiered_review/consolidate/consolidator`,
				)
				?.config.relay?.map((r: { name: string }) => r.name);
		expect(consolidator("")).not.toContain("upheld");
		expect(consolidator("fixes/")).toEqual(
			expect.arrayContaining(["upheld", "answers", "owed", "excused"]),
		);
		const feeding = (to: string, port: string) =>
			edges
				.filter(
					(e: { to: { node: string; port?: string } }) =>
						e.to.node === `fix_until_clean/fixes/tiered_review/${to}` &&
						e.to.port === port,
				)
				.map((e: { from: { node: string; port: string } }) => e.from);
		for (const seat of ["lens/lens", "consolidate/consolidator"])
			for (const [port, from] of [
				["upheld", "upheld"],
				["owed", "owner"],
				["excused", "excused"],
			] as const)
				expect(feeding(seat, port)).toMatchObject([
					{ node: "fix_until_clean/fixes", port: from },
				]);
		expect(feeding("consolidate/consolidator", "answers")).toHaveLength(1);
		// The seats read the fix alone from the second round, while the selector counts the whole change.
		for (const seat of ["lens/lens", "consolidate/consolidator"])
			expect(feeding(seat, "patches")).toMatchObject([
				{ node: "fix_until_clean/fixes/tiered_review/fix-patches" },
			]);
		expect(feeding("tieredOf", "changeset")).toMatchObject([
			{ node: "fix_until_clean/fixes/tiered_review/patches" },
		]);
		expect(feeding("heldOf", "earlierRound")).toMatchObject([
			{ node: "fix_until_clean/fixes", port: "round" },
		]);
	});

	async function fixes(scripted: Record<string, unknown>) {
		await stubPreset();
		const outputs = stagedOutputs(scripted);
		const { err, code } = await maestro(
			["perform", file, ...green, "--preset", "stub"],
			{ MAESTRO_STUB_OUTPUTS: outputs },
		);
		const id = /^concert +(\S+)/m.exec(err)?.[1] ?? "";
		const { out } = await maestro(["ls", id]);
		return {
			code,
			id,
			fixes: out.split("\n").filter((l) => /fixes\[\d+\]\/fix /.test(l)),
		};
	}

	test("performs one round when no finding is upheld", async () => {
		const ran = await fixes({});
		expect(ran.code).toBe(0);
		expect(ran.fixes).toEqual([]);
	});

	test("each round's lenses and consolidator are attached its gate's check output only while tiered_review.evidence names a check", async () => {
		const attached = async (...flags: string[]) => {
			const { edges } = await composeEntry([file, ...flags]);
			return ["", "fixes/"].flatMap((round) =>
				["lens/lens", "consolidate/consolidator"].map((seat) =>
					edges
						.filter(
							(e) =>
								field(field(e, "to"), "node") ===
									`fix_until_clean/${round}tiered_review/${seat}` &&
								field(field(e, "to"), "port") === "evidence",
						)
						.map((e) => field(e, "from")),
				),
			);
		};
		expect(await attached()).toEqual([[], [], [], []]);
		const first = { node: "fix_until_clean/gate/loop", port: "output" };
		const fixed = { node: "fix_until_clean/fixes/gate/loop", port: "output" };
		expect(
			await attached("-c", "classics.tiered_review.evidence=[test]"),
		).toMatchObject([[first], [first], [fixed], [fixed]]);
	});

	test("in each round the second gate reads what the target checks passed, and the review its lane and sightings", async () => {
		const { edges } = await composeEntry([withBoardGate("board_ports")]);
		for (const round of ["", "fixes/"]) {
			const at = `fix_until_clean/${round}`;
			const board = `${at}second_gate/verify-board`;
			const feeds = (from: string, to: string) =>
				new Set(
					edges
						.filter(
							(e) =>
								textField(field(e, "from"), "node") === from &&
								textField(field(e, "to"), "node").startsWith(to),
						)
						.map(
							(e) =>
								`${field(field(e, "from"), "port")} > ${field(field(e, "to"), "port")}`,
						),
				);
			expect([...feeds(`${at}gate/loop`, board)].sort()).toEqual([
				"lane > lane",
				"sightings > sightings",
			]);
			expect([...feeds(`${at}gate/loop`, `${at}tiered_review/`)]).toEqual([]);
			const reviewed = [...feeds(board, `${at}tiered_review/`)].join();
			expect(reviewed).toContain("lane > ");
			expect(reviewed).toContain("sightings > ");
			const fed = (port: string) =>
				edges
					.filter(
						(e) =>
							field(field(e, "to"), "node") === board &&
							field(field(e, "to"), "port") === port,
					)
					.map((e) => textField(field(e, "from"), "node"));
			expect(fed("session")).toEqual([
				round ? "fix_until_clean/fixes/fix" : "build",
			]);
			expect(fed("spec")).toEqual(["toMarkdown"]);
		}
	});

	test("a review after the second gate has no check output even with evidence configured", async () => {
		const { edges } = await composeEntry([
			withBoardGate("board_evidence"),
			"-c",
			"classics.tiered_review.evidence=[test]",
		]);
		expect(
			edges.filter((edge) => {
				const to = field(edge, "to");
				return (
					textField(to, "node").includes("/tiered_review/") &&
					field(to, "port") === "evidence"
				);
			}),
		).toEqual([]);
	});

	async function performedRounds(entry: string, flags: string[]) {
		await stubPreset();
		const { err, code } = await maestro([
			"perform",
			entry,
			...flags,
			"--preset",
			"stub",
		]);
		const id = /^concert +(\S+)/m.exec(err)?.[1];
		expect(id, err).toBeDefined();
		const listed = await maestro(["ls", id ?? "", "--json"]);
		expect(listed.code, listed.err).toBe(0);
		const doc: unknown = JSON.parse(listed.out);
		return { code, instances: array(field(doc, "instances")) };
	}

	const boardSteps = (instances: unknown[]) =>
		instances.filter((step) =>
			textField(step, "node").endsWith("/verify-board"),
		);
	const reviewSteps = (instances: unknown[]) =>
		instances.filter((step) =>
			textField(step, "node").endsWith("/tiered_review/lens/lens"),
		);

	test("handles a second gate rejection like a target-check gate rejection", async () => {
		const targetRed = await performedRounds(
			file,
			checkOverrides({ test: "false" }),
		);
		const boardRed = await performedRounds(
			withBoardGate("board_red", { red: true }),
			green,
		);
		expect(boardSteps(boardRed.instances)).toMatchObject([
			{ status: "rejected" },
		]);
		expect(boardRed.code).toBe(targetRed.code);
		const started = (instances: unknown[]) =>
			reviewSteps(instances).filter(
				(step) => field(step, "startedAt") !== undefined,
			);
		expect(started(boardRed.instances)).toHaveLength(
			started(targetRed.instances).length,
		);
	});

	test("evidence changes nothing in a review with no gate", async () => {
		const review = [
			"classics.review_change",
			"--request",
			EXAMPLE_REQUEST,
			"--revs",
			"HEAD^!",
		];
		const set = ["-c", "classics.tiered_review.evidence=[test]"];
		expect((await composeEntry([...review, ...set])).nodes).toEqual(
			(await composeEntry(review)).nodes,
		);
	});

	test("performs maxFixes fix rounds when every round upholds a finding", async () => {
		const lens = {
			"lens/lens/findings.json": [{ ...F1 }],
			"lens/lens/verdict": "rejected F1",
		};
		const rounds = ["", "fixes/"].flatMap((p) =>
			Object.entries(lens).map(([f, v]) => [
				`fix_until_clean/${p}tiered_review/${f}`,
				v,
			]),
		);
		const ran = await fixes(Object.fromEntries(rounds));
		expect(ran.code).toBe(3);
		expect(ran.fixes).toHaveLength(3);
	});

	test.each([
		["out-of-reach", "needs a ruling"],
		["declined", "not a bug"],
	])(
		"stops after the round whose fix answers %s to the only finding upheld",
		async (answer, why) => {
			const ran = await fixes({
				"fix_until_clean/tiered_review/lens/lens/findings.json": [{ ...F1 }],
				"fix_until_clean/tiered_review/lens/lens/verdict": "rejected F1",
				"fix_until_clean/fixes/fix/answers.json": [
					{ finding: "lens/F1", answer, why },
				],
			});
			expect(ran.code).toBe(3);
			expect(ran.fixes).toHaveLength(1);
		},
	);
});

describe("build_then_review", () => {
	const green = ["-c", 'target.checks=!replace {test: "true"}'];

	test.each([
		["untested", []],
		["tested", ["-c", "classics.build.testFirst=true"]],
	])(
		"performs %s on the stub harness, settles ok and leaves a changeset",
		async (_, flags) => {
			await stubPreset();
			const { err, code } = await maestro([
				"perform",
				"classics.build_then_review",
				"--request",
				EXAMPLE_REQUEST,
				...flags,
				...green,
				"--preset",
				"stub",
			]);
			expect(code).toBe(0);
			expect(err).toMatch(/^concert +\S+ +ok( |$)/m);
			const id = /^concert +(\S+)/m.exec(err)?.[1] ?? "";
			const { out } = await maestro(["ls", id]);
			for (const row of ["build/spec", "result", "outcome"])
				expect(out).toMatch(new RegExp(`^${row} +ok`, "m"));
		},
	);

	test("rejects at the fix cap, still leaving the changeset", async () => {
		await stubPreset();
		const outputs = mkdtempSync(join(root, "outputs-"));
		const script = (path: string, value: unknown) => {
			const file = join(outputs, path);
			mkdirSync(join(file, ".."), { recursive: true });
			writeFileSync(
				file,
				typeof value === "string" ? value : JSON.stringify(value),
			);
		};
		for (const round of ["", "fixes/"]) {
			const review = `fix_until_clean/${round}tiered_review`;
			script(`${review}/lens/lens/findings.json`, [F1]);
			script(`${review}/lens/lens/verdict`, "rejected F1");
		}
		const { err, code } = await maestro(
			[
				"perform",
				"classics.build_then_review",
				"--request",
				EXAMPLE_REQUEST,
				...green,
				"--preset",
				"stub",
			],
			{ MAESTRO_STUB_OUTPUTS: outputs },
		);
		expect(code).toBe(3);
		const id = /^concert +(\S+)/m.exec(err)?.[1] ?? "";
		const { out } = await maestro(["ls", id]);
		expect(out).toMatch(/^result +ok/m);
		expect(out).toMatch(/^outcome +rejected/m);
	});
});

describe("build_then_review when no lens delivers", () => {
	test("rejects at the fix cap with the reason, though nothing is upheld", async () => {
		await stubPreset();
		const outputs = mkdtempSync(join(root, "outputs-"));
		for (const round of ["", "fixes/"]) {
			const verdict = join(
				outputs,
				`fix_until_clean/${round}tiered_review/lens/lens/verdict`,
			);
			mkdirSync(join(verdict, ".."), { recursive: true });
			writeFileSync(verdict, "garbage");
		}
		const { err, code } = await maestro(
			[
				"perform",
				"classics.build_then_review",
				"--request",
				EXAMPLE_REQUEST,
				"-c",
				'target.checks=!replace {test: "true"}',
				"--preset",
				"stub",
			],
			{ MAESTRO_STUB_OUTPUTS: outputs },
		);
		expect(code).toBe(3);
		const id = /^concert +(\S+)/m.exec(err)?.[1] ?? "";
		const { out } = await maestro(["ls", id]);
		expect(out).toMatch(/^outcome +rejected/m);
		expect(out).toContain("no lens that counts delivered a review");
	});
});

describe("build_then_review's build and review config", () => {
	const REVIEWED = [
		"classics.build_then_review",
		"--request",
		EXAMPLE_REQUEST,
		"--json",
	];
	const composed = async (...args: string[]) => {
		const { out, code } = await maestro(["compose", ...REVIEWED, ...args]);
		expect(code).toBe(0);
		const { plan, agents } = JSON.parse(out);
		return {
			ir: plan.ir,
			profiles: new Set<string>(
				agents.map((a: { profile: string }) => a.profile),
			),
		};
	};

	test("seats the builder, the four lenses and the consolidator, and a tester under classics.build.testFirst, whose spec the lenses read", async () => {
		const lenses = new Set([
			"classics/lens",
			"classics/deep-lens",
			"classics/top-lens",
			"classics/cross-lens",
		]);
		const plain = await composed();
		expect(plain.profiles).toEqual(
			new Set(["classics/builder", "classics/consolidator", ...lenses]),
		);
		const tested = await composed("-c", "classics.build.testFirst=true");
		expect(tested.profiles).toEqual(
			new Set([...plain.profiles, "classics/tester"]),
		);
		const specs = tested.ir.edges.filter(
			(e: { to: { node: string; port?: string } }) =>
				/tiered_review\/[^/]+\/lens$/.test(e.to.node) && e.to.port === "spec",
		);
		expect(specs.length).toBeGreaterThan(0);
		expect(specs.map((e: { from: unknown }) => e.from)).toEqual(
			specs.map(() => ({ node: "build/spec", port: "file" })),
		);
	});

	test.each([
		["classics.fix_until_clean.lenses=[a]", "lenses", true],
		["classics.build.testFirst=maybe", "testFirst", false],
	])("refuses -c %s", async (flag, mention, unclaimed) => {
		const { out, code } = await maestro(["compose", ...REVIEWED, "-c", flag]);
		expect(code).toBe(2);
		expect(out).toContain(mention);
		expect(out.includes("CFG.unclaimed")).toBe(unclaimed);
	});

	test.each(["--tested", "--max-repairs"])(
		"refuses %s as unknown",
		async (flag) => {
			const { out, code } = await maestro(["compose", ...REVIEWED, flag, "1"]);
			expect(code).toBe(2);
			expect(out).toContain(`unknown flag ${flag}`);
		},
	);
});

describe("build_then_repair's build", () => {
	test("under classics.build.testFirst, a tester whose lane the builder extends, and a repair that reads build's spec", async () => {
		const { out, code } = await maestro([
			"compose",
			...BUILD,
			"-c",
			"classics.build.testFirst=true",
			"--json",
		]);
		expect(code).toBe(0);
		const { edges } = JSON.parse(out).plan.ir;
		const into = (node: string, port: string) =>
			edges
				.filter(
					(e: { to: { node: string; port?: string } }) =>
						e.to.node === node && e.to.port === port,
				)
				.map((e: { from: unknown }) => e.from);
		expect(into("build/build", "lane")).toEqual([
			{ node: "build/tester", port: "lane" },
		]);
		expect(into("repair_until_green/loop/repair", "spec")).toEqual([
			{ node: "build/spec", port: "file" },
		]);
	});
});

test("a -c key under a composition the root does not use is refused", async () => {
	const { err, code } = await maestro([
		"compose",
		...BUILD,
		"-c",
		"classics.panel.skeptics=false",
	]);
	expect(code).toBe(2);
	expect(err).toContain(
		"config key 'classics.panel' reaches no composition of this concert (from -c classics.panel.skeptics)",
	);
});

test.each([
	["maxRepairs", [...BUILD, "--max-repairs", "0"]],
	["lenses", [...REVIEW, "--lenses", "spec", "--lenses", "spec"]],
])("an out-of-range %s is refused by its name", async (param, args) => {
	const { err, code } = await maestro(["compose", ...args]);
	expect(code).toBe(2);
	expect(err).toContain(`error: param '${param}'`);
});

const finding = (id: string) => ({
	id,
	where: "a.ts:1",
	issue: "breaks Reuse",
	cites: "Reuse",
});
const [F1, F2, F3] = [finding("F1"), finding("F2"), finding("F3")];
const found = [F1, F2, F3];
const rulings = (...holds: string[]) =>
	found.map(({ id }) => ({
		id: `correctness/${id}`,
		holds: holds.includes(id),
		why: `why ${id}`,
	}));
const ok = <T>(value: T): Settled<T> => ({ outcome: "ok", value });
const idsOf = (held: { id: string }[]) => held.map((f) => f.id);

test("briefOf gives the report's summary and gaps, no gaps when it left them out", () => {
	expect(
		briefOf({ report: { summary: "done", gaps: ["no test"] } }).brief,
	).toEqual({ summary: "done", gaps: ["no test"] });
	expect(briefOf({ report: { summary: "done" } }).brief).toEqual({
		summary: "done",
		gaps: [],
	});
});

describe("specOf", () => {
	const ctx = () => ({ scratch: mkdtempSync(join(root, "spec-")) }) as never;
	const specText = (inputs: Parameters<typeof specOf>[0]) =>
		readFileSync(specOf(inputs, ctx()).file, "utf8");

	test("writes the request, then the map and overrules as YAML only when given", () => {
		expect(specText({ request: "build it" })).toBe("build it\n");
		const text = specText({
			request: "build it",
			map: { pinned: [], deferred: [], untestable: [] },
			overrules: [{ test: "a.test.ts: t", why: "contradicts the spec" }],
		});
		expect(text).toBe(
			'build it\n\n## map\n\n```yaml\npinned: []\ndeferred: []\nuntestable: []\n```\n\n## overrules\n\n```yaml\n- test: "a.test.ts: t"\n  why: contradicts the spec\n```\n',
		);
	});

	test("renders a value as a relay does, a multi-line string as a block scalar", () => {
		expect(
			specText({
				request: "r",
				map: {
					pinned: [{ requirement: "r", file: "f", test: "1", misses: "a\nb" }],
					deferred: [],
					untestable: [],
				},
			}),
		).toBe(
			'r\n\n## map\n\n```yaml\npinned:\n  - requirement: r\n    file: f\n    test: "1"\n    misses: |-\n      a\n      b\ndeferred: []\nuntestable: []\n```\n',
		);
	});
});

test("resultOf rejects with the changeset and the upheld findings while any is upheld or no lens delivered", () => {
	const changeset = { path: "out", hash: "h" } as never;
	const upheld = [{ ...F1, id: "correctness/F1", lens: "correctness" }];
	const owner = [{ finding: "spec/F2", needs: "the owner's ruling" }];
	expect<unknown>(
		resultOf({ changeset, upheld: [], owner: [], delivered: 1 }),
	).toEqual({ changeset, upheld: [] });
	expect<unknown>(
		resultOf({ changeset, upheld, owner: [], delivered: 1 }),
	).toEqual(reject("1 upheld: correctness/F1", { changeset, upheld }));
	expect<unknown>(
		resultOf({ changeset, upheld: [], owner, delivered: 1 }),
	).toEqual(
		reject("0 upheld; 1 need the owner: spec/F2", { changeset, upheld: [] }),
	);
	expect<unknown>(
		resultOf({ changeset, upheld, owner: [], delivered: 0 }),
	).toEqual(
		reject("1 upheld: correctness/F1; no lens that counts delivered a review", {
			changeset,
			upheld,
		}),
	);
	expect<unknown>(
		resultOf({ changeset, upheld: [], owner: [], delivered: 0 }),
	).toEqual(
		reject("no lens that counts delivered a review", { changeset, upheld: [] }),
	);
});

describe("heldOf", () => {
	const rejected = <V>(value: V) => ({
		outcome: "rejected" as const,
		reason: "F1 blocks",
		value,
	});
	const failed = { outcome: "failed" as const, reason: "boom" };
	type Group = {
		results: Settled<Member>[];
		names: string[];
		known?: string[];
	};
	const held = (
		groups: Record<string, Group>,
		uncounted?: string[],
		earlierRound?: number,
	) =>
		heldOf({
			earlierRound,
			groups: Object.keys(groups),
			...(uncounted && { uncounted }),
			...Object.fromEntries(
				Object.entries(groups).flatMap(([g, { results, names, known }]) => [
					[`${g}Results`, results],
					[`${g}Names`, names],
					...(known ? [[`${g}Known`, known]] : []),
				]),
			),
		});
	const one = (results: Settled<Member>[]) =>
		held({ lenses: { results, names: ["correctness", "spec"] } });

	test("holds every finding of a member without a skeptic, with no why", () => {
		const { held: kept } = one([rejected({ findings: found })]);
		expect(idsOf(kept)).toEqual([
			"correctness/F1",
			"correctness/F2",
			"correctness/F3",
		]);
		expect(kept.every((f) => f.why === undefined)).toBe(true);
	});

	test("holds each finding under its concert id, behind the round's prefix from the round after round 1", () => {
		const lenses = (earlierRound?: number, ruled = "correctness/F2") =>
			idsOf(
				held(
					{
						lenses: {
							results: [
								ok({
									lens: { findings: found },
									skeptic: { rulings: [{ id: ruled, holds: true, why: "w" }] },
								}),
								rejected({ findings: [F1] }),
							],
							names: ["correctness", "spec"],
						},
					},
					undefined,
					earlierRound,
				).held,
			);
		expect(lenses()).toEqual(["correctness/F2", "spec/F1"]);
		expect(lenses(2, "correctness/R3-F2")).toEqual([
			"correctness/R3-F2",
			"spec/R3-F1",
		]);
	});

	test("refuses a skeptic's ruling on an id none of its lens's findings has, naming the id and the lens", () => {
		const ruled = (id: string, holds: boolean) => () =>
			held(
				{
					lenses: {
						results: [
							ok({
								lens: { findings: [F1] },
								skeptic: { rulings: [{ id, holds, why: "w" }] },
							}),
						],
						names: ["correctness"],
					},
				},
				undefined,
				1,
			);
		expect(ruled("correctness/R2-F1", true)).not.toThrow();
		for (const id of ["correctness/F1", "other/R2-F1"])
			for (const holds of [true, false])
				for (const part of [id, "correctness", "lens or earlierRound"])
					expect(ruled(id, holds)).toThrow(part);
	});

	test("holds the findings its skeptic's rulings hold, each with that why", () => {
		const { held: kept } = one([
			ok({
				lens: { findings: found },
				skeptic: { rulings: rulings("F2", "F3") },
			}),
		]);
		expect(kept).toEqual([
			{ ...F2, id: "correctness/F2", lens: "correctness", why: "why F2" },
			{ ...F3, id: "correctness/F3", lens: "correctness", why: "why F3" },
		]);
	});

	test("holds nothing of a member whose lens settled ok, takes a rejected member's value, delivers a skipped one with none held and lists one that delivered nothing as unreviewed", () => {
		const out = one([
			{ outcome: "rejected", reason: "F1 blocks", value: { findings: found } },
			{ outcome: "skipped" },
		]);
		expect(idsOf(out.held)).toHaveLength(3);
		expect(out.unreviewed).toEqual([]);
		expect(out.delivered).toBe(2);
		expect(one([ok({ findings: found })])).toMatchObject({
			held: [],
			delivered: 1,
		});
		expect(one([failed, { outcome: "skipped" }])).toMatchObject({
			unreviewed: [{ lens: "correctness", reason: "boom" }],
			delivered: 1,
		});
	});

	test("delivers a stood-down skip and lists every other named skip as unreviewed with its reason", () => {
		const results = [
			{ outcome: "skipped", cause: "guard", reason: "stood down" },
			{ outcome: "skipped", cause: "upstream", reason: "spec unavailable" },
			{ outcome: "skipped", cause: "cancelled", reason: "group halted" },
			{ outcome: "skipped", cause: "no-items", reason: "no work" },
		] as const;
		const out = held({
			lenses: {
				results: [...results],
				names: ["correctness", "spec", "tests", "design"],
			},
		});
		expect(out).toEqual({
			held: [],
			sightings: [],
			delivered: 1,
			unreviewed: [
				{ lens: "spec", reason: "spec unavailable" },
				{ lens: "tests", reason: "group halted" },
				{ lens: "design", reason: "no work" },
			],
		});
	});

	test("joins the groups in the order named and sums the members that delivered, none when every member failed", () => {
		const groups = (order: string[]) =>
			held(
				Object.fromEntries(
					order.map((g) => [
						g,
						{
							lens: {
								results: [rejected({ findings: [F1] })],
								names: ["lens"],
							},
							top: { results: [rejected({ findings: [F2] })], names: ["top"] },
							cross: { results: [failed], names: ["cross"] },
							deep: {
								results: [{ outcome: "skipped" as const }],
								names: ["deep"],
							},
						}[g] as Group,
					]),
				),
			);
		const out = groups(["lens", "deep", "top", "cross"]);
		expect(idsOf(out.held)).toEqual(["lens/F1", "top/F1"]);
		expect(out.unreviewed).toEqual([{ lens: "cross", reason: "boom" }]);
		expect(out.delivered).toBe(3);
		expect(idsOf(groups(["top", "lens"]).held)).toEqual(["top/F1", "lens/F1"]);
		expect(
			held({
				a: { results: [failed], names: ["a"] },
				b: { results: [failed], names: ["b"] },
			}).delivered,
		).toBe(0);
		const twin = held(
			{
				lens: { results: [failed], names: ["lens"] },
				twin: { results: [rejected({ findings: [F1] })], names: ["twin"] },
			},
			["twin"],
		);
		expect(idsOf(twin.held)).toEqual(["twin/F1"]);
		expect(twin.delivered).toBe(0);
	});
});

test("a gate over a red check rejects with the check's reason, carrying its sightings", () => {
	const sighting = { path: "greet.sh", text: "stray space", cites: "Reuse" };
	const gate = {
		lane: "c.recheck",
		logs: { path: "logs", hash: "h" } as never,
		output: { path: "output", hash: "h" } as never,
	};
	expect(
		gateOf({
			...gate,
			status: [{ outcome: "rejected", reason: "test: exit 1" }],
			before: [sighting],
			report: { summary: "done", sightings: [sighting] },
		}),
	).toEqual({
		outcome: "rejected",
		reason: "test: exit 1",
		outputs: { ...gate, sightings: [sighting, sighting] },
	});
});

describe("concertOf", () => {
	test("numbers each finding of a reply by position, whatever id the lens gave", () => {
		const reply = [F1, { ...F2, id: "F1" }, { ...F3, id: "R2-F1" }];
		expect(
			concertOf({ findings: reply, lens: "lens" }).findings.map((f) => f.id),
		).toEqual(["lens/F1", "lens/F2", "lens/F3"]);
		expect(
			concertOf({
				findings: reply,
				lens: "lens",
				earlierRound: 1,
			}).findings.map((f) => f.id),
		).toEqual(["lens/R2-F1", "lens/R2-F2", "lens/R2-F3"]);
	});
});

describe("tallyOf", () => {
	const carried = { lane: "c.gate", session: "c.build", delivered: 1 };
	const heldAll = found.map((f) => ({
		...f,
		id: `correctness/${f.id}`,
		lens: "correctness",
	}));
	const verdict = (...upholds: string[]) => ({
		criteria: [],
		upholds: upholds.map((id) => ({ id, class: "new on fix" as const })),
		duplicates: [],
		declines: [],
	});
	const ctx = () => ({ scratch: mkdtempSync(join(root, "tally-")) }) as never;

	test("fails on a concert id two findings share, or a criterion id with a round prefix", () => {
		const criterion = (id: string) => ({
			id,
			state: "met" as const,
			evidence: "e",
			shownBy: [],
		});
		const run = (args: object) =>
			tallyOf({ ...carried, held: [], ...args } as never, ctx());
		const earlier = earlierOf("F1");
		expect(() =>
			run({ earlier, earlierRound: 1, held: earlierOf("F1") }),
		).toThrow("correctness/F1");
		expect(() =>
			run({
				earlier,
				earlierRound: 1,
				excused: [{ finding: "correctness/F1", why: "w" }],
			}),
		).toThrow("correctness/F1");
		expect(() =>
			run({
				earlier,
				earlierRound: 2,
				owed: [{ finding: "consolidator/R3-C1", needs: "n" }],
				verdict: { ...verdict(), criteria: [criterion("C1")] },
			}),
		).toThrow("consolidator/R3-C1");
		expect(() =>
			run({ verdict: { ...verdict(), criteria: [criterion("R3-C1")] } }),
		).toThrow("R3-C1");
	});

	test("fails on a verdict that gives two criteria one id, whatever their states", () => {
		const criterion = (state: "met" | "not met") => ({
			id: "C1",
			state,
			evidence: "e",
			shownBy: [],
		});
		expect(() =>
			tallyOf(
				{
					...carried,
					held: [],
					verdict: {
						...verdict(),
						criteria: [criterion("met"), criterion("not met")],
					},
				},
				ctx(),
			),
		).toThrow("C1");
	});

	test("keeps a held finding the verdict names a duplicate of an id no finding holds", () => {
		const held = [{ ...F1, id: "lens/F1", lens: "lens" }];
		const out = tallyOf(
			{
				...carried,
				held,
				verdict: {
					...verdict("typo/F1"),
					duplicates: [{ finding: "lens/F1", of: "typo/F1" }],
				},
			},
			ctx(),
		) as { outputs: { upheld: { id: string; class: string }[] } };
		expect(out.outputs.upheld.map((f) => [f.id, f.class])).toEqual([
			["lens/F1", "new on original"],
		]);
	});

	test("drops an unupheld finding named a duplicate of an upheld finding that stands in its own right", () => {
		const held = [
			{ ...F1, id: "lens/F1", lens: "lens" },
			{ ...F2, id: "lens/F2", lens: "lens" },
		];
		const out = tallyOf(
			{
				...carried,
				held,
				verdict: {
					...verdict("lens/F1"),
					duplicates: [
						{ finding: "lens/F1", of: "typo/F1" },
						{ finding: "lens/F2", of: "lens/F1" },
					],
				},
			},
			ctx(),
		) as { outputs: { upheld: { id: string }[] } };
		expect(out.outputs.upheld.map((f) => f.id)).toEqual(["lens/F1"]);
	});

	test("keeps two upheld findings that name each other a duplicate", () => {
		const held = [
			{ ...F1, id: "lens/F1", lens: "lens" },
			{ ...F2, id: "lens/F2", lens: "lens" },
		];
		const out = tallyOf(
			{
				...carried,
				held,
				verdict: {
					...verdict("lens/F1", "lens/F2"),
					duplicates: [
						{ finding: "lens/F1", of: "lens/F2" },
						{ finding: "lens/F2", of: "lens/F1" },
					],
				},
			},
			ctx(),
		) as { outputs: { upheld: { id: string }[]; review: string } };
		expect(out.outputs.upheld.map((f) => f.id)).toEqual(["lens/F1", "lens/F2"]);
		const review = readFileSync(out.outputs.review, "utf8");
		expect(review).toContain("## Upheld");
		expect(review).not.toContain("## Duplicates");
	});

	test("upholds every held finding when there is no verdict, and rejects naming them", () => {
		const held = [
			{ ...F1, id: "correctness/F1", lens: "correctness" },
			{ ...F2, id: "correctness/F2", lens: "correctness" },
			{ ...F3, id: "correctness/F3", lens: "correctness" },
		];
		expect<unknown>(tallyOf({ ...carried, held }, ctx())).toEqual(
			reject("3 upheld: correctness/F1, correctness/F2, correctness/F3", {
				...carried,
				upheld: held,
				round: 1,
				owner: [],
				excused: [],
				fixable: true,
			}),
		);
		expect(tallyOf({ ...carried, held: [] }, ctx())).toEqual({
			...carried,
			upheld: [],
			round: 1,
			owner: [],
			excused: [],
			fixable: false,
		});
	});

	test("upholds the held findings a verdict names by lens and id", () => {
		const out = tallyOf(
			{
				...carried,
				held: heldAll,
				verdict: verdict("correctness/F2", "spec/F1"),
			},
			ctx(),
		);
		expect(out).toMatchObject({
			outcome: "rejected",
			outputs: {
				upheld: [{ ...F2, id: "correctness/F2", lens: "correctness" }],
			},
		});
	});

	test.each([
		["a finding that was held but not upheld", ["F1"], [], ["F1"]],
		["a made-up finding named in both lists", ["F9"], ["F9"], []],
	])(
		"does not hide a criterion shown only by %s",
		(_, shownBy, upholds, held) => {
			const out = tallyOf(
				{
					...carried,
					held: held.map((id) => ({
						...F1,
						id: `correctness/${id}`,
						lens: "correctness",
					})),
					verdict: {
						criteria: [
							{
								id: "C1",
								state: "not met" as const,
								evidence: "unmet",
								shownBy: shownBy.map((id) => `correctness/${id}`),
							},
						],
						upholds: upholds.map((id) => ({
							id: `correctness/${id}`,
							class: "new on fix" as const,
						})),
						duplicates: [],
						declines: [],
					},
				},
				ctx(),
			);
			expect(out).toMatchObject({
				outcome: "rejected",
				outputs: { upheld: [{ lens: "consolidator", id: "consolidator/C1" }] },
			});
		},
	);

	test("tallies a consolidator clean when it upholds nothing and rules no criterion unmet", () => {
		expect(
			tallyOf({ ...carried, held: heldAll, verdict: verdict() }, ctx()),
		).toMatchObject({ ...carried, upheld: [] });
		const ruling = {
			criteria: [
				{
					id: "C1",
					state: "met" as const,
					evidence: "tests pass",
					shownBy: [],
				},
			],
			upholds: [],
			duplicates: [],
			declines: [],
		};
		expect(
			tallyOf({ ...carried, held: heldAll, verdict: ruling }, ctx()),
		).toMatchObject({ ...carried, upheld: [], verdict: ruling });
	});

	test("a tally settled over the consolidator's results: its ruling when it ruled, else every held finding with no criteria; the session carried, else the consolidator's, else a lens's; the tier rides", () => {
		const { session: _, ...lane } = carried;
		const ruled = [
			{
				outcome: "ok" as const,
				value: { verdict: verdict("correctness/F1"), session: "c.rule" },
			},
		];
		const lensed = [{ outcome: "ok" as const, value: { session: "c.lens" } }];
		const ruling = tallyOf(
			{ ...lane, held: heldAll, ruled, lensed, tier: "large" },
			ctx(),
		);
		expect(ruling).toMatchObject({
			outputs: {
				session: "c.rule",
				upheld: [heldAll[0]],
				tier: "large",
				verdict: verdict("correctness/F1"),
			},
		});
		expect(
			tallyOf(
				{ ...lane, session: "c.fed", held: heldAll, ruled, lensed },
				ctx(),
			),
		).toMatchObject({ outputs: { session: "c.fed" } });
		const none = tallyOf(
			{ ...lane, held: heldAll, ruled: [], lensed, tier: "tiny" },
			ctx(),
		);
		expect(none).toMatchObject({
			outputs: {
				session: "c.lens",
				upheld: heldAll,
				tier: "tiny",
				verdict: verdict(),
			},
		});
		expect(
			tallyOf({ ...carried, held: [], ruled: [], lensed, tier: "tiny" }, ctx()),
		).toMatchObject({ session: "c.build", upheld: [], verdict: verdict() });
	});

	test("upholds each criterion a consolidator rules not met, and renders the review from the verdict", () => {
		const criteria = [
			{
				id: "C1",
				state: "not met" as const,
				evidence: "--json prints nothing",
				shownBy: [],
			},
			{
				id: "C2",
				state: "met" as const,
				evidence: "a.test.ts passes",
				shownBy: [],
			},
			{
				id: "C3",
				state: "not met" as const,
				evidence: "F2 breaks it",
				shownBy: ["correctness/F2"],
			},
			{
				id: "C4",
				state: "not met" as const,
				evidence: "exit code wrong",
				shownBy: ["correctness/F1"],
			},
		];
		const held = [
			{ ...F2, id: "correctness/F2", lens: "correctness", why: "reproduced" },
			{ ...F2, id: "standards/F7", lens: "standards" },
		];
		const ruling = {
			criteria,
			upholds: [
				{
					id: "correctness/F2",
					class: "persists" as const,
					raises: "correctness/F1",
				},
				{ id: "standards/F7", class: "new on fix" as const },
			],
			duplicates: [
				{ finding: "standards/F7", of: "correctness/F2" },
				{ finding: "spec/F9", of: "correctness/F2" },
			],
			declines: [],
		};
		const out = tallyOf(
			{
				...carried,
				held,
				verdict: ruling,
			},
			ctx(),
		) as { outcome: string; outputs: { review: string } };
		expect(out.outcome).toBe("rejected");
		expect(out.outputs).toMatchObject({
			verdict: ruling,
			unchecked: [],
			upheld: [
				{ ...held[0], class: "new on original" },
				{
					lens: "consolidator",
					id: "consolidator/C1",
					where: "spec C1",
					issue: "--json prints nothing",
					cites: "spec C1",
				},
				{
					lens: "consolidator",
					id: "consolidator/C4",
					where: "spec C4",
					issue: "exit code wrong",
					cites: "spec C4",
				},
			],
		});
		expect(readFileSync(out.outputs.review, "utf8")).toBe(
			[
				"## Upheld",
				"",
				`- **correctness/F2** at \`${F2.where}\`: ${F2.issue}`,
				"  - Class: new on original",
				`  - Cites: ${F2.cites}`,
				"  - Why: reproduced",
				"- **consolidator/C1** at `spec C1`: --json prints nothing",
				"  - Cites: spec C1",
				"- **consolidator/C4** at `spec C4`: exit code wrong",
				"  - Cites: spec C4",
				"",
				"## Duplicates",
				"",
				`- **standards/F7** at \`${F2.where}\`: ${F2.issue}`,
				"  - Duplicate of: correctness/F2",
				"",
				"## Not met",
				"",
				"- **C3**: F2 breaks it (shown by correctness/F2)",
				"",
				"## Met",
				"",
				"- **C2**: a.test.ts passes",
				"",
			].join("\n"),
		);
	});

	test("renders no review without a verdict, and leaves an empty section out", () => {
		const bare = tallyOf({ ...carried, held: [] }, ctx());
		expect(bare).not.toHaveProperty("review");
		expect((bare as { verdict?: unknown }).verdict).toBeUndefined();
		const out = tallyOf(
			{
				...carried,
				held: [],
				verdict: {
					criteria: [
						{ id: "C1", state: "met" as const, evidence: "ok", shownBy: [] },
					],
					upholds: [],
					duplicates: [],
					declines: [],
				},
			},
			ctx(),
		) as { review: string };
		expect(readFileSync(out.review, "utf8")).toBe("## Met\n\n- **C1**: ok\n");
	});

	test("rejects when no lens delivered, whatever the verdict, and not when one did", () => {
		const clean = { ...carried, held: [], verdict: verdict() };
		expect<unknown>(tallyOf({ ...clean, delivered: 0 }, ctx())).toEqual(
			reject("no lens that counts delivered a review", {
				...carried,
				upheld: [],
				review: expect.any(String),
				verdict: verdict(),
				unchecked: [],
				delivered: 0,
				round: 1,
				owner: [],
				excused: [],
				fixable: true,
			}),
		);
		expect(tallyOf({ ...clean, delivered: 1 }, ctx())).toMatchObject({
			upheld: [],
			delivered: 1,
		});
	});

	test("carries the brief given beside the tally, a rejection's included", () => {
		const brief = { summary: "built", gaps: ["g"] };
		expect<unknown>(tallyOf({ ...carried, held: [], brief }, ctx())).toEqual({
			...carried,
			upheld: [],
			brief,
			round: 1,
			owner: [],
			excused: [],
			fixable: false,
		});
		expect(tallyOf({ ...carried, held: heldAll, brief }, ctx())).toMatchObject({
			outcome: "rejected",
			outputs: { brief },
		});
	});

	const earlierOf = (...ids: string[]) =>
		ids.map((id) => ({ ...F1, id: `correctness/${id}`, lens: "correctness" }));
	const answer = (finding: string, kind: string, why: string) => ({
		finding,
		answer: kind as "fixed",
		why,
	});
	const decline = (finding: string, accepted: boolean, why: string) => ({
		finding,
		accepted,
		why,
	});
	type Settled = {
		outcome: string;
		reason: string;
		outputs: {
			review: string;
			upheld: { id: string; lens: string }[];
			owner: { finding: string; needs: string }[];
			excused: { finding: string; why: string }[];
			fixable: boolean;
		};
	};
	const itemOf = (key: string, why?: string, cls = "declined") => [
		`- **${key}** at \`${F1.where}\`: ${F1.issue}`,
		`  - Class: ${cls}`,
		`  - Cites: ${F1.cites}`,
		...(why ? [`  - Why: ${why}`] : []),
	];

	test("rules on declines of earlier findings: an accepted one drops no new finding, a rejected one upholds the earlier finding once, with or without a re-raise, and an answer to no earlier finding is ignored", () => {
		const out = tallyOf(
			{
				...carried,
				earlier: earlierOf("F1", "F2", "F3", "F5", "F6", "F7", "F8"),
				earlierRound: 1,
				// Round 2: F2's and F1's re-raises number from F1 again.
				held: earlierOf("R2-F1", "R2-F2", "R2-F3"),
				excused: [
					{ finding: "correctness/F0", why: "an earlier round" },
					{ finding: "correctness/F9", why: "an earlier round" },
				],
				answers: [
					answer("correctness/F1", "declined", "the spec says so"),
					answer("correctness/F2", "declined", "weak"),
					answer("correctness/F3", "out-of-reach", "the owner's ruling"),
					answer("correctness/F5", "fixed", "renamed"),
					answer("correctness/F6", "declined", "no such line"),
					answer("correctness/F8", "declined", "the code shows it"),
					answer("correctness/F7", "out-of-reach", "a tool the run lacks"),
					answer("correctness/F3", "out-of-reach", "asked twice"),
					answer("correctness/F2", "out-of-reach", "declined first"),
					answer("F1", "out-of-reach", "names no lens"),
					answer("spec/F9", "declined", "the spec forbids it"),
				],
				verdict: {
					criteria: [],
					upholds: [
						{ id: "correctness/R2-F1", class: "new on fix" },
						{ id: "correctness/R2-F2", class: "new on fix" },
					],
					duplicates: [{ finding: "correctness/R2-F2", of: "correctness/F2" }],
					declines: [
						decline("correctness/F1", true, "the spec line holds"),
						decline("correctness/F2", false, "the line does not cover it"),
						decline("correctness/F5", true, "never declined"),
						decline("correctness/F1", false, "ruled twice"),
						decline("correctness/F6", false, "cites nothing"),
						decline("correctness/F8", true, "the code checks out"),
						decline("spec/F9", true, "the spec forbids it"),
					],
				},
			},
			ctx(),
		) as Settled;
		expect(out.reason).toBe(
			"3 upheld (2 declined, 1 new on fix): correctness/F2, correctness/F6, correctness/R2-F1; 2 need the owner: correctness/F3, correctness/F7",
		);
		expect(out.outputs.upheld.map((f) => f.id)).toEqual([
			"correctness/F2",
			"correctness/F6",
			"correctness/R2-F1",
		]);
		expect(out.outputs.fixable).toBe(true);
		expect(out.outputs.owner.map((o) => o.finding)).toEqual([
			"correctness/F3",
			"correctness/F7",
		]);
		expect(out.outputs.excused).toEqual([
			{ finding: "correctness/F0", why: "an earlier round" },
			{ finding: "correctness/F9", why: "an earlier round" },
			{ finding: "correctness/F1", why: "the spec line holds" },
			{ finding: "correctness/F8", why: "the code checks out" },
		]);
		expect(readFileSync(out.outputs.review, "utf8")).toBe(
			[
				"## Upheld",
				"",
				...itemOf(
					"correctness/F2",
					"Decline rejected: the line does not cover it",
				),
				...itemOf("correctness/F6", "Decline rejected: cites nothing"),
				...itemOf("correctness/R2-F1", undefined, "new on fix"),
				"",
				"## Declined",
				"",
				"- **correctness/F1**: the spec says so",
				"  - Accepted: the spec line holds",
				"- **correctness/F2**: weak",
				"  - Rejected: the line does not cover it",
				"- **correctness/F6**: no such line",
				"  - Rejected: cites nothing",
				"- **correctness/F8**: the code shows it",
				"  - Accepted: the code checks out",
				"",
				"## Duplicates",
				"",
				`- **correctness/R2-F2** at \`${F1.where}\`: ${F1.issue}`,
				"  - Duplicate of: correctness/F2",
				"",
				"## Needs the owner",
				"",
				"- **correctness/F3**: the owner's ruling",
				"- **correctness/F7**: a tool the run lacks",
				"",
			].join("\n"),
		);
	});

	test("a decline the verdict omits upholds the earlier finding again", () => {
		const out = tallyOf(
			{
				...carried,
				earlier: earlierOf("F1"),
				held: [],
				answers: [answer("correctness/F1", "declined", "the spec says so")],
				verdict: verdict(),
			},
			ctx(),
		) as Settled;
		expect(out).toMatchObject({
			outcome: "rejected",
			reason: "1 upheld (1 declined): correctness/F1",
			outputs: { fixable: true, owner: [] },
		});
		expect(readFileSync(out.outputs.review, "utf8")).toContain(
			"  - Rejected: the consolidator ruled nothing on it",
		);
	});

	test.each([
		["breaks Reuse", "breaks Reuse. The fix"],
		["breaks Reuse.", "breaks Reuse. The fix"],
		["breaks Reuse? ", "breaks Reuse? The fix"],
	])(
		"a decline with no consolidator goes to the owner with its location, issue %j and reason, not upheld",
		(issue, said) => {
			const out = tallyOf(
				{
					...carried,
					earlier: earlierOf("F1").map((f) => ({ ...f, issue })),
					held: [],
					ruled: [],
					answers: [answer("correctness/F1", "declined", "the spec says so")],
				},
				ctx(),
			) as Settled;
			const review = readFileSync(out.outputs.review, "utf8");
			expect(review).toContain("## Needs the owner");
			expect(review).not.toContain("## Declined");
			expect(out.outputs.upheld).toEqual([]);
			expect(out.outputs.fixable).toBe(false);
			const [owed] = out.outputs.owner;
			expect(out.outputs.owner).toHaveLength(1);
			expect(owed?.finding).toBe("correctness/F1");
			for (const part of ["a.ts:1", said, "the spec says so"])
				expect(owed?.needs).toContain(part);
		},
	);

	test("a first-round verdict's classes all become new on original, and a revived persisting finding keeps no raises", () => {
		const [f1] = earlierOf("F1") as [ReturnType<typeof earlierOf>[number]];
		const first = tallyOf(
			{
				...carried,
				held: [f1],
				verdict: {
					...verdict(),
					upholds: [
						{
							id: "correctness/F1",
							class: "persists" as const,
							raises: "correctness/F0",
						},
					],
				},
			},
			ctx(),
		) as Settled;
		expect(first.outputs.upheld).toMatchObject([
			{ id: "correctness/F1", class: "new on original" },
		]);
		expect(first.outputs.upheld[0]).not.toHaveProperty("raises");
		const again = tallyOf(
			{
				...carried,
				earlier: [f1],
				earlierRound: 1,
				held: earlierOf("R2-F1"),
				verdict: {
					...verdict(),
					upholds: [
						{
							id: "correctness/R2-F1",
							class: "persists" as const,
							raises: "correctness/F1",
						},
					],
				},
			},
			ctx(),
		) as Settled;
		expect(again.outputs.upheld).toMatchObject([
			{ class: "persists", raises: "correctness/F1" },
		]);
		expect(readFileSync(again.outputs.review, "utf8")).toContain(
			"  - Class: persists, raises correctness/F1",
		);
		const revived = tallyOf(
			{
				...carried,
				earlier: [
					{
						...f1,
						class: "persists" as const,
						raises: "correctness/F0",
					},
				],
				earlierRound: 1,
				held: [],
				answers: [answer("correctness/F1", "declined", "no")],
				verdict: verdict(),
			},
			ctx(),
		) as Settled;
		expect(revived.outputs.upheld).toEqual([
			expect.objectContaining({ id: "correctness/F1", class: "declined" }),
		]);
		expect(revived.outputs.upheld[0]).not.toHaveProperty("raises");
	});

	test("a new bug numbered as an out-of-reach finding stays upheld and the round fixable; with none new, the loop stops", () => {
		const base = {
			...carried,
			earlier: earlierOf("F1"),
			earlierRound: 1,
			answers: [answer("correctness/F1", "out-of-reach", "a ruling")],
		};
		const unmet = {
			id: "C1",
			state: "not met" as const,
			evidence: "no",
			shownBy: [],
		};
		const bug = tallyOf(
			{
				...base,
				held: earlierOf("R2-F1"),
				verdict: { ...verdict("correctness/R2-F1"), criteria: [unmet] },
			},
			ctx(),
		) as Settled;
		expect(bug.outputs).toMatchObject({
			upheld: [
				{ lens: "correctness", id: "correctness/R2-F1" },
				{ lens: "consolidator", id: "consolidator/R2-C1" },
			],
			owner: [{ finding: "correctness/F1" }],
			fixable: true,
		});
		const stuck = tallyOf({ ...base, held: [], verdict: verdict() }, ctx());
		expect(stuck).toMatchObject({
			outcome: "rejected",
			reason: "0 upheld; 1 need the owner: correctness/F1",
			outputs: { upheld: [], fixable: false },
		});
		const shown = tallyOf(
			{
				...base,
				held: [],
				verdict: {
					...verdict(),
					criteria: [{ ...unmet, shownBy: ["correctness/F1"] }],
				},
			},
			ctx(),
		);
		expect(shown).toMatchObject({
			outcome: "rejected",
			outputs: { upheld: [], fixable: false },
		});
	});
});

describe("moves", () => {
	const moved = composition("moved", { examples: [{}] }, () => {
		const found = lens({ label: "lens", task: "look", lane: fresh() });
		const changes = changeset(found.out.lane, { label: "changes" }).out
			.changeset;
		const attached = {
			patches: { artifact: changes, hint: "patches" },
			spec: { artifact: changes, hint: "spec" },
		};
		challenge(found, { lens: "lens", change: found.out.lane, attached });
		// A retired key that is undefined reads as absent.
		const upheld = tally(
			reviewReads({ change: found.out.lane, spec: changes, owed: undefined }),
			{},
			{ session: found.out.session },
		);
		return fix(upheld.out, changes).out.lane;
	});
	let ir: ReturnType<typeof buildIr>;
	beforeAll(() => {
		ir = buildIr(moved, {}, { concertOf, heldOf, passedOf, tallyOf });
	});
	test("reviewReads refuses the keys it takes only inside earlier, naming each", () => {
		const outdated = composition("outdated", { examples: [{}] }, () => {
			const b = builder({ label: "b", task: "t", lane: fresh() });
			const old = {
				answers: literal([], FixAnswers),
				owed: literal([], List(Owed)),
				excused: literal([], List(Excused)),
			};
			// @ts-expect-error a spread carries the retired keys
			reviewReads({ change: b.out.lane, spec: literal("x", Text()), ...old });
			return b.out.lane;
		});
		expect(() => buildIr(outdated, {})).toThrow(
			expect.objectContaining({
				diagnostic: expect.objectContaining({
					code: "TYPE.ports",
					message: expect.stringMatching(/answers.*owed.*excused.*earlier/u),
				}),
			}),
		);
	});
	const wired = (from: string, port: string, to: string, into = port) =>
		ir.edges.some(
			(e) =>
				e.kind === "data" &&
				e.from.node === from &&
				e.from.port === port &&
				e.to.node === to &&
				e.to.port === into,
		);

	test("challenge guards the skeptic on its lens's ok and relays the lens's findings under their concert ids", () => {
		expect(wired("lens", "ok", "lens_not", "value")).toBe(true);
		expect(wired("lens", "findings", "concert")).toBe(true);
		expect(wired("concert", "findings", "skeptic")).toBe(true);
	});

	test("fix extends the tally's lane in its session and relays what it upheld", () => {
		const node = ir.nodes.find((n) => n.id === "fix");
		expect(node).toMatchObject({ config: { lane: { mode: "extend" } } });
		for (const port of ["lane", "session", "upheld"])
			expect(wired("upheld", port, "fix")).toBe(true);
	});
});

describe("tieredOf", () => {
	const SIZES = { tiny: 20, small: 200, medium: 800, large: 2000 };
	const IGNORE = ["**/*.lock"];
	const ctx = () =>
		({
			path: (ref: string) => ref,
			scratch: mkdtempSync(join(root, "tiered-")),
			log: () => {},
		}) as never;

	// `[0, 0]` is a pure rename.
	const mail = (files: Record<string, [number, number]>) =>
		`From ${"a".repeat(40)} Mon Sep 17 00:00:00 2001\nSubject: [PATCH] x\n\n---\n${Object.entries(
			files,
		)
			.map(([path, [added, removed]]) =>
				added + removed === 0
					? `diff --git a/old/${path} b/${path}\nsimilarity index 100%\nrename from old/${path}\nrename to ${path}\n`
					: `diff --git a/${path} b/${path}\nindex 1..2 100644\n--- a/${path}\n+++ b/${path}\n@@ -1,${removed} +1,${added} @@\n${"-x\n".repeat(removed)}${"+y\n".repeat(added)}`,
			)
			.join("")}-- \n2.43.0\n\n`;

	function tiered(
		files: Record<string, [number, number]> | string,
		over: Partial<Parameters<typeof tieredOf>[0]> = {},
		extra: Record<string, string> = {},
	) {
		const dir = mkdtempSync(join(root, "changeset-"));
		writeFileSync(
			join(dir, "0001.patch"),
			typeof files === "string" ? files : mail(files),
		);
		for (const [name, text] of Object.entries(extra))
			writeFileSync(join(dir, name), text);
		return tieredOf(
			{
				changeset: dir as never,
				ignore: IGNORE,
				...SIZES,
				sections: SECTIONS,
				leads: { behaviour: "LEAD", standards: "STANDARDS" },
				close: "CLOSE",
				floor: "small",
				...over,
			},
			ctx(),
		);
	}
	const seatsOf = (out: ReturnType<typeof tiered>) =>
		Object.fromEntries(ALL_SEATS.map((seat) => [seat, out[seat]])) as Record<
			string,
			string[]
		>;
	const NONE = Object.fromEntries(ALL_SEATS.map((seat) => [seat, []]));

	const headings = (text: string) =>
		[...text.matchAll(/^### (.+)$/gm)].map((m) => m[1]);

	const SMALL = { lensStandards: ["lens-standards"] };
	const MEDIUM = { deepLensStandards: ["deep-lens-standards"] };
	const LARGE = { topLensStandards: ["top-lens-standards"] };
	test.each([
		[200, "small", { lens: ["lens"] }, SMALL],
		[201, "medium", { deepLens: ["deep-lens"] }, MEDIUM],
		[800, "medium", { deepLens: ["deep-lens"] }, MEDIUM],
		[801, "large", { topLens: ["top-lens"] }, LARGE],
		[2000, "large", { topLens: ["top-lens"] }, LARGE],
		[
			2001,
			"xlarge",
			{ topLens: ["top-lens"], crossLens: ["cross-lens"] },
			LARGE,
		],
	])(
		"%i changed lines are %s and seat its behaviour lenses, and its standards lens only when a standards section is picked",
		(n, tier, behaviour, standards) => {
			const prose = tiered({ "a.txt": [n - 5, 5] });
			expect(prose).toMatchObject({ lines: n, tier, standards: "" });
			expect(seatsOf(prose)).toEqual({ ...NONE, ...behaviour });
			expect(seatsOf(tiered({ "a.ts": [n - 5, 5] }))).toEqual({
				...NONE,
				...behaviour,
				...standards,
			});
		},
	);

	test("a change of at most tiny lines seats the lens alone, on one checklist of both halves under the standards lead", () => {
		const over = tiered(
			{ "a.ts": [10, 10], "b.txt": [1, 0] },
			{ floor: undefined },
		);
		expect(over).toMatchObject({
			lines: 21,
			tier: "small",
			consolidators: ["consolidator"],
		});
		const tiny = tiered({ "a.ts": [10, 10] }, { floor: undefined });
		expect(tiny).toMatchObject({
			lines: 20,
			tier: "tiny",
			consolidators: [],
		});
		expect(seatsOf(tiny)).toEqual({ ...NONE, lens: ["lens"] });
		expect(headings(tiny.behaviour)).toEqual([
			"correctness",
			"spec",
			"design",
			"smells",
		]);
		expect(tiny.behaviour.startsWith("STANDARDS\n\n### correctness\n")).toBe(
			true,
		);
		expect(tiny.behaviour.endsWith("\n\nCLOSE")).toBe(true);
		expect(headings(tiny.checklist)).toEqual(headings(tiny.behaviour));
		const bare = tiered(
			{ "a.ts": [10, 10] },
			{ floor: undefined, sections: { behaviour: {}, standards: {} } },
		);
		expect(bare).toMatchObject({ tier: "tiny", behaviour: "", checklist: "" });
		expect(seatsOf(bare)).toEqual(NONE);
	});

	test("each half's checklist holds its picked sections under its lead and the close", () => {
		const out = tiered({ "CLAUDE.md": [3, 0], "a.test.ts": [3, 0] });
		expect(headings(out.behaviour)).toEqual(["correctness", "spec", "tests"]);
		expect(headings(out.standards)).toEqual([
			"design",
			"smells",
			"docs",
			"agent-doc",
		]);
		expect(out.behaviour.startsWith("LEAD\n\n### correctness\n")).toBe(true);
		expect(out.standards.startsWith("STANDARDS\n\n### design\n")).toBe(true);
		for (const text of [out.behaviour, out.standards])
			expect(text.endsWith("\n\nCLOSE")).toBe(true);
		expect(headings(out.checklist)).toEqual([
			...headings(out.behaviour),
			...headings(out.standards),
		]);
		expect(out.checklist).not.toMatch(/LEAD|STANDARDS|CLOSE/);
	});

	test("counts no line of an ignored path", () => {
		const out = tiered({ "bun.lock": [1500, 0], "a.txt": [30, 0] });
		expect(out).toMatchObject({ lines: 30, tier: "small" });
	});

	test("a floor lifts the tier and never lowers it", () => {
		expect(tiered({ "a.txt": [30, 0] }, { floor: "large" }).tier).toBe("large");
		expect(tiered({ "a.txt": [3000, 0] }, { floor: "small" }).tier).toBe(
			"xlarge",
		);
	});

	test.each([
		["docs/x.md", ["correctness", "spec", "docs"]],
		["CLAUDE.md", ["correctness", "spec", "docs", "agent-doc"]],
		["a.test.ts", ["correctness", "spec", "tests", "design", "smells"]],
		["a.ts", ["correctness", "spec", "design", "smells"]],
		["bun.lock", ["correctness", "spec"]],
	])("the path %s picks the sections %j", (path, names) => {
		const out = tiered({ [path]: [3, 0] });
		expect(out.sections).toEqual(names);
		expect([...headings(out.behaviour), ...headings(out.standards)]).toEqual(
			names,
		);
	});

	const mailOf = (diffs: string, message = "x") =>
		`From ${"a".repeat(40)} Mon Sep 17 00:00:00 2001\nSubject: [PATCH] x\n\n${message}\n---\n${diffs}`;
	const diffOf = (head: string, body: string) =>
		`diff --git ${head}\nindex 1..2 100644\n${body}`;
	const QUOTED = diffOf(
		'"a/docs/\\303\\274ber.ts" "b/docs/\\303\\274ber.ts"',
		'--- "a/docs/\\303\\274ber.ts"\n+++ "b/docs/\\303\\274ber.ts"\n@@ -1,2 +1,3 @@\n-x\n+y\n+z\n w\n',
	);

	test("a file whose name git quotes counts its lines under the unquoted path and picks its sections", () => {
		const out = tiered(mailOf(QUOTED));
		expect(out).toMatchObject({
			lines: 3,
			sections: ["correctness", "spec", "design", "smells"],
		});
	});

	test("an ASCII file then a quoted one are each credited their own lines", () => {
		const ascii = diffOf(
			"a/a.md b/a.md",
			"--- a/a.md\n+++ b/a.md\n@@ -1 +1,2 @@\n-x\n+y\n+z\n",
		);
		const out = tiered(mailOf(ascii + QUOTED), { ignore: ["**/*.md"] });
		expect(out.lines).toBe(3);
		expect(out.sections).toEqual(["correctness", "spec", "design", "smells"]);
	});

	test("a deleted file counts under its old path, and a removed line starting with dashes counts", () => {
		const gone = diffOf(
			"a/gone.ts b/gone.ts",
			"deleted file mode 100644\n--- a/gone.ts\n+++ /dev/null\n@@ -1,2 +0,0 @@\n-x\n--- y\n",
		);
		const out = tiered(mailOf(gone));
		expect(out).toMatchObject({ lines: 2 });
		expect(out.sections).toContain("design");
	});

	test("counts only patch files, and no diff inside a commit message", () => {
		const diff =
			"diff --git a/m.ts b/m.ts\n--- a/m.ts\n+++ b/m.ts\n@@ -1 +1 @@\n-x\n+y\n";
		const out = tiered(mailOf("", diff), {}, { message: diff, base: diff });
		expect(out).toMatchObject({ lines: 0, sections: ["correctness", "spec"] });
	});

	test("a pure rename counts no line and its new path still picks the sections", () => {
		expect(tiered({ "SKILL.md": [0, 0] })).toMatchObject({
			lines: 0,
			sections: ["correctness", "spec", "docs", "agent-doc"],
		});
	});

	test("a path with spaces, which git follows with a tab, is read without it", () => {
		const spaced = diffOf(
			"a/my dir/a b.md b/my dir/a b.md",
			"--- a/my dir/a b.md\t\n+++ b/my dir/a b.md\t\n@@ -1 +1,2 @@\n-x\n+y\n+z\n",
		);
		expect(tiered(mailOf(spaced))).toMatchObject({
			lines: 3,
			sections: ["correctness", "spec", "docs"],
		});
		expect(tiered(mailOf(spaced), { ignore: ["**/*.md"] }).lines).toBe(0);
		const quoted = diffOf(
			'"a/my dir/\\303\\251 b.md" "b/my dir/\\303\\251 b.md"',
			'--- "a/my dir/\\303\\251 b.md"\t\n+++ "b/my dir/\\303\\251 b.md"\t\n@@ -1 +1,2 @@\n-x\n+y\n+z\n',
		);
		expect(tiered(mailOf(quoted))).toMatchObject({
			lines: 3,
			sections: ["correctness", "spec", "docs"],
		});
	});

	test("a change of ignored paths alone counts no line", () => {
		expect(tiered({ "bun.lock": [9, 9] })).toMatchObject({
			lines: 0,
			sections: ["correctness", "spec"],
		});
	});
});

describe("tiered_review", () => {
	function tieredIr(
		params: Partial<Parameters<typeof tieredReview.build>[0]> = {},
		ports: () => object = () => ({}),
	): Ir {
		const root = composition("probe", { examples: [{}] }, () => {
			const b = builder({ label: "b", task: "t", lane: fresh() });
			const spec = code(toMarkdown, {
				in: { text: "x" },
				out: { file: Markdown() },
			});
			return use(
				tieredReview,
				{ change: b.out.lane, spec: spec.out.file, ...ports() },
				{ params },
			);
		});
		return buildIr(
			root,
			{},
			{ concertOf, heldOf, passedOf, tallyOf, tieredOf, toMarkdown },
		);
	}
	test("owed fed without earlier and earlierRound is refused", () => {
		expect(() =>
			tieredIr({}, () => ({ owed: literal([], List(Owed)) })),
		).toThrow(
			expect.objectContaining({
				diagnostic: expect.objectContaining({
					code: "TYPE.ports",
					message: expect.stringMatching(/\bowed\b/u),
				}),
			}),
		);
	});
	test("answers without an earlier round is refused by name", () => {
		expect(
			() => void tieredIr({}, () => ({ answers: literal([], FixAnswers) })),
		).toThrow(
			expect.objectContaining({
				diagnostic: expect.objectContaining({
					code: "TYPE.ports",
					message: expect.stringMatching(/\banswers\b/u),
				}),
			}),
		);
	});

	test("tiered_review refuses excused without an earlier round and names the port", () => {
		expect(
			() => void tieredIr({}, () => ({ excused: literal([], List(Excused)) })),
		).toThrow(
			expect.objectContaining({
				diagnostic: expect.objectContaining({
					code: "TYPE.ports",
					message: expect.stringMatching(/\bexcused\b/u),
				}),
			}),
		);
	});

	const node = (ir: Ir, id: string) => ir.nodes.find((n) => n.id === id);
	const profileOf = (ir: Ir, id: string) =>
		(node(ir, id) as unknown as { config: { profile: string } }).config.profile;
	const SEATS = Object.values(SEAT_TIERS).map(({ name }) => name);
	const STANDARDS_SEATS = SEATS.filter((name) => name.endsWith("-standards"));
	const leads = (ir: Ir) =>
		(
			node(ir, "tiered_review/tieredOf") as unknown as {
				literals: { leads: { behaviour: string; standards: string } };
			}
		).literals.leads;

	test("grounds close the checklist every lens is given, and an empty one leaves it as it was", () => {
		const close = (ir: Ir) =>
			(
				node(ir, "tiered_review/tieredOf") as unknown as {
					literals: { close: string };
				}
			).literals.close;
		expect(close(tieredIr({ grounds: "THE GROUNDS" }))).toMatch(/THE GROUNDS$/);
		expect(close(tieredIr({ grounds: "" }))).not.toContain("THE GROUNDS");
		expect(close(tieredIr({ grounds: "" }))).toBe(close(tieredIr()));
	});

	test("tests false leaves the tests section out of the selector's sections, and true keeps it", () => {
		const sectionsOf = (ir: Ir) =>
			(
				node(ir, "tiered_review/tieredOf") as unknown as {
					literals: { sections: { behaviour: object } };
				}
			).literals.sections.behaviour;
		expect(Object.keys(sectionsOf(tieredIr()))).toContain("tests");
		expect(Object.keys(sectionsOf(tieredIr({ tests: false })))).toEqual([
			"correctness",
			"spec",
		]);
	});

	test("each standards lens rules on the standards checklist, whose lead adds the standards prompt, and is left out of the delivered count", () => {
		const ir = tieredIr();
		const taskPort = (name: string) =>
			ir.edges
				.filter(
					(e) =>
						e.to.node === `tiered_review/${name}/lens` &&
						"port" in e.to &&
						e.to.port === "prompt",
				)
				.map((e) => ("port" in e.from ? e.from.port : undefined));
		expect(SEATS.map(taskPort)).toEqual(
			SEATS.map((name) => [
				STANDARDS_SEATS.includes(name) ? "standards" : "behaviour",
			]),
		);
		const { behaviour, standards } = leads(ir);
		expect(standards).toContain(TIERED_STANDARDS.trim());
		expect(behaviour).not.toContain(TIERED_STANDARDS.trim());
		expect(
			(
				node(ir, "tiered_review/heldOf") as unknown as {
					literals: { uncounted: string[] };
				}
			).literals.uncounted,
		).toEqual(["lensStandards", "deepLensStandards", "topLensStandards"]);
	});

	test("one changeset feeds the selector and every lens's patches; each seat is a parMap of at most one on its tier's profile, and no skeptic runs", () => {
		const ir = tieredIr({ grounds: "THE GROUNDS" });
		expect(ir.nodes.filter((n) => n.kind === "repo.changeset")).toHaveLength(1);
		const from = (to: string, port: string) =>
			ir.edges
				.filter((e) => e.to.node === to && "port" in e.to && e.to.port === port)
				.map((e) => e.from.node);
		expect(from("tiered_review/tieredOf", "changeset")).toEqual([
			"tiered_review/patches",
		]);
		const seats = SEATS.map((name) => {
			const member = `tiered_review/${name}/lens`;
			return {
				seat: node(ir, `tiered_review/${name}`),
				patches: from(member, "patches"),
				prompt: from(member, "prompt"),
				profile: profileOf(ir, member),
			};
		});
		expect(seats).toMatchObject(
			SEATS.map((name) => ({
				seat: {
					kind: "parMap",
					cardinality: { upTo: 1 },
					onError: "continue",
				},
				patches: ["tiered_review/patches"],
				prompt: ["tiered_review/tieredOf"],
				profile: `classics/${name.replace(/-standards$/, "")}`,
			})),
		);
		expect(
			ir.nodes.map((n) => n.id).filter((id) => /skeptic/.test(id)),
		).toEqual([]);
		expect(
			(
				node(ir, "tiered_review/consolidate/consolidator") as unknown as {
					literals: { prompt: string };
				}
			).literals.prompt,
		).toContain("THE GROUNDS");
		// The consolidator sits through a parMap of at most one, over the selector's list that is empty in tier tiny.
		expect(node(ir, "tiered_review/consolidate")).toMatchObject({
			kind: "parMap",
			cardinality: { upTo: 1 },
			onError: "stop",
		});
	});

	test("a later review receives the earlier upheld findings, and fix-only instructions when a fix range is given", () => {
		const relays = (ir: Ir) =>
			SEATS.map((name) =>
				(
					node(ir, `tiered_review/${name}/lens`) as unknown as {
						config: { relay?: { name: string }[] };
					}
				).config.relay?.map((r) => r.name),
			);
		const bare = tieredIr();
		expect(leads(bare).behaviour).not.toContain(AGAIN.slice(0, 40));
		expect(relays(bare)).toEqual(SEATS.map(() => undefined));
		const again = tieredIr({}, () => ({
			earlier: literal([], List(Upheld)),
			earlierRound: 1,
		}));
		const { behaviour, standards } = leads(again);
		expect(
			[behaviour, standards].filter((lead) => !lead?.startsWith(AGAIN)),
		).toEqual([]);
		expect(relays(again)).toEqual(SEATS.map(() => ["upheld"]));
		const prompt = (ir: Ir) =>
			(
				node(ir, "tiered_review/consolidate/consolidator") as unknown as {
					literals: { prompt: string };
				}
			).literals.prompt;
		expect(prompt(bare)).not.toContain(CONSOLIDATOR_AGAIN);
		expect(prompt(again).startsWith(CONSOLIDATOR_AGAIN)).toBe(true);
		const sinced = tieredIr({}, () => ({
			earlier: literal([], List(Upheld)),
			earlierRound: 1,
			since: builder({ label: "s", task: "t", lane: fresh() }).out.lane,
		}));
		const afterAgain = `${AGAIN.trimEnd()}\n\n${LENS_SINCE.trimEnd()}`;
		const sincedLeads = leads(sinced);
		expect(
			[sincedLeads.behaviour, sincedLeads.standards].filter(
				(lead) => !lead?.startsWith(afterAgain),
			),
		).toEqual([]);
		expect(leads(again).behaviour).not.toContain(LENS_SINCE.slice(0, 40));
	});

	test("gated runs every lens under no checks and ends the selector's behaviour lead with gated.md", () => {
		const lensChecks = (ir: Ir) =>
			SEATS.map(
				(name) =>
					(
						node(ir, `tiered_review/${name}/lens`) as unknown as {
							config: { checks?: string[] };
						}
					).config.checks ?? [],
			);
		const open = tieredIr({ checks: ["test"] });
		expect(lensChecks(open)).toEqual(SEATS.map(() => ["test"]));
		expect(leads(open).behaviour).not.toContain(GATED);
		const gated = tieredIr({ checks: ["test"], gated: true });
		expect(lensChecks(gated)).toEqual(SEATS.map(() => []));
		expect(leads(gated).behaviour.endsWith(GATED)).toBe(true);
	});
});

describe("review_change", () => {
	const REVIEW_CHANGE = [
		"classics.review_change",
		"--request",
		EXAMPLE_REQUEST,
		"--revs",
		"main..feature",
	];
	beforeAll(() => {
		git(target, "checkout", "-q", "-b", "feature");
		writeFileSync(join(target, "feature.txt"), "line\n".repeat(10));
		git(target, "add", ".");
		git(target, "commit", "-q", "-m", "feature");
		git(target, "checkout", "-q", BASE);
	});
	const XLARGE = [
		"-c",
		"classics.tiered_review.tiny=1",
		"-c",
		"classics.tiered_review.small=2",
		"-c",
		"classics.tiered_review.medium=3",
		"-c",
		"classics.tiered_review.large=4",
	];

	function consolidatorVerdict(criteria: readonly unknown[]) {
		const outputs = mkdtempSync(join(root, "outputs-"));
		const seat = join(outputs, "tiered_review/consolidate/consolidator");
		mkdirSync(seat, { recursive: true });
		writeFileSync(
			join(seat, "verdict.json"),
			JSON.stringify({ criteria, upholds: [], duplicates: [], declines: [] }),
		);
		return outputs;
	}

	async function performed(flags: string[], outputs?: string) {
		await stubPreset();
		const { err, code } = await maestro(
			["perform", ...REVIEW_CHANGE, ...flags, "--preset", "stub"],
			outputs ? { MAESTRO_STUB_OUTPUTS: outputs } : {},
		);
		const id = /^concert +(\S+)/m.exec(err)?.[1] ?? "";
		return { code, id, ls: (await maestro(["ls", id])).out };
	}

	test("--revs builds one commits node feeding the selector; both or neither of --change and --revs is refused by name", async () => {
		const { out, code } = await maestro([
			"compose",
			...REVIEW_CHANGE,
			"--json",
		]);
		expect(code).toBe(0);
		const { ir } = JSON.parse(out).plan;
		expect(
			ir.nodes.filter((n: { kind: string }) => n.kind === "repo.commits"),
		).toHaveLength(1);
		expect(
			ir.edges.filter(
				(e: { from: { node: string }; to: { node: string } }) =>
					e.from.node === "commits" && e.to.node === "tiered_review/patches",
			),
		).toHaveLength(1);
		expect(
			await maestro(["compose", ...REVIEW_CHANGE, "--change", "c.x"]),
		).toMatchObject({
			code: 2,
			err: "error: classics.review_change takes --change or --revs, not both\n  Drop one of --change and --revs\n",
		});
		expect(
			await maestro(["perform", ...REVIEW_CHANGE.slice(0, 3)]),
		).toMatchObject({
			code: 2,
			err: "error: classics.review_change needs --change or --revs\n  Pass --revs main..feature, or --change <concert id>.<node instance id>\n",
		});
	});

	test.each(["medium=100", "tiny=200"])(
		"thresholds that do not rise are refused: %s",
		async (flag) => {
			const { code } = await maestro([
				"compose",
				...REVIEW_CHANGE,
				"-c",
				`classics.tiered_review.${flag}`,
			]);
			expect(code).toBe(2);
		},
	);

	test("a tiny commit runs the lens alone and no consolidator, and the lens's findings stand as held", async () => {
		const ran = await performed([]);
		expect(ran.code).toBe(0);
		expect(ran.ls).toMatch(/^tiered_review\/lens\[lens\]\/lens +ok/m);
		expect(ran.ls).not.toMatch(/\[(deep|top|cross)-lens\]|consolidator/);
		const outputs = mkdtempSync(join(root, "outputs-"));
		mkdirSync(join(outputs, "tiered_review/lens/lens"), { recursive: true });
		writeFileSync(
			join(outputs, "tiered_review/lens/lens/findings.json"),
			JSON.stringify([F1]),
		);
		writeFileSync(
			join(outputs, "tiered_review/lens/lens/verdict"),
			"rejected F1",
		);
		const held = await performed([], outputs);
		expect(held.code).toBe(3);
		expect(held.ls).toMatch(
			/^tiered_review\/upheld +rejected .*1 upheld: lens\/F1/m,
		);
		expect(held.ls).not.toContain("consolidator");
		const tally = JSON.parse(
			(await maestro(["ls", held.id, "tiered_review/upheld", "--json"])).out,
		);
		expect(tally.outputs.session).toMatch(/tiered_review\/lens\[lens\]\/lens$/);
		expect(tally.outputs).toMatchObject({
			verdict: { criteria: [] },
			unchecked: [],
			upheld: [{ id: "lens/F1" }],
		});
	});

	test("an xlarge commit runs top-lens and cross-lens on the same task", async () => {
		const ran = await performed(XLARGE);
		expect(ran.code).toBe(0);
		expect(ran.ls).toMatch(/^tiered_review\/top-lens\[top-lens\]\/lens +ok/m);
		expect(ran.ls).toMatch(
			/^tiered_review\/cross-lens\[cross-lens\]\/lens +ok/m,
		);
		expect(ran.ls).not.toMatch(/^tiered_review\/lens\[lens\]/m);
		expect(ran.ls).toMatch(
			/^tiered_review\/consolidate\[consolidator\]\/consolidator +ok/m,
		);
		const prompt = async (name: string) =>
			(
				await maestro([
					"art",
					"show",
					ran.id,
					`tiered_review/${name}[${name}]/lens`,
					"staged/prompt.md",
				])
			).out;
		const top = await prompt("top-lens");
		expect(top).toContain("### correctness");
		expect(await prompt("cross-lens")).toBe(top);
	});

	test("a review carries unchecked criteria without rejecting or listing them as met", async () => {
		const criteria = [
			{ id: "C1", state: "met", evidence: "tests pass", shownBy: [] },
			{
				id: "C2",
				state: "not checked",
				evidence: "The deployment log was unavailable",
				shownBy: [],
			},
		];
		const clean = await performed(XLARGE, consolidatorVerdict(criteria));
		expect(clean.code).toBe(0);
		const instance = "tiered_review/upheld";
		const tally = await maestro(["ls", clean.id, instance, "--json"]);
		expect(tally.code).toBe(0);
		expect(JSON.parse(tally.out).outputs).toMatchObject({
			upheld: [],
			verdict: { criteria },
			unchecked: [{ id: "C2", evidence: "The deployment log was unavailable" }],
		});
		const review = await maestro([
			"art",
			"show",
			clean.id,
			instance,
			"review.md",
		]);
		expect(review.code).toBe(0);
		const sections = review.out.split(/^#{1,6} +(.+)$/m);
		const unchecked = sections.indexOf("Not checked");
		const met = sections.indexOf("Met");
		expect(unchecked).toBeGreaterThan(0);
		expect(met).toBeGreaterThan(unchecked);
		expect(sections[unchecked + 1]).toMatch(/\bC2\b/);
		expect(sections[met + 1]).toMatch(/\bC1\b/);
		expect(sections[met + 1]).not.toMatch(/\bC2\b/);
	});

	test("a review refuses boolean met and unknown criterion states", async () => {
		const criterion = { id: "C1", evidence: "ok", shownBy: [] };
		const invalid = [
			{ met: true },
			{ state: "unknown" },
			{ state: "met", met: true },
		];
		const refused = [];
		for (const fields of invalid) {
			const ran = await performed(
				XLARGE,
				consolidatorVerdict([{ ...criterion, ...fields }]),
			);
			refused.push({
				fields,
				code: ran.code,
				failed:
					/^tiered_review\/consolidate\[consolidator\]\/consolidator +failed/m.test(
						ran.ls,
					),
			});
		}
		expect(refused).toEqual([
			{ fields: { met: true }, code: 1, failed: true },
			{ fields: { state: "unknown" }, code: 1, failed: true },
			{ fields: { state: "met", met: true }, code: 1, failed: true },
		]);
	});

	test("a consolidator verdict whose criterion lacks shownBy is refused at the boundary", async () => {
		const ran = await performed(
			XLARGE,
			consolidatorVerdict([{ id: "C1", met: true, evidence: "ok" }]),
		);
		expect(ran.code).toBe(1);
		expect(ran.ls).toMatch(
			/^tiered_review\/consolidate\[consolidator\]\/consolidator +failed/m,
		);
		expect(ran.ls).toContain("shownBy");
	});

	test("a review no lens delivered settles rejected", async () => {
		const outputs = mkdtempSync(join(root, "outputs-"));
		mkdirSync(join(outputs, "tiered_review/lens/lens"), { recursive: true });
		writeFileSync(join(outputs, "tiered_review/lens/lens/verdict"), "garbage");
		const ran = await performed([], outputs);
		expect(ran.code).toBe(3);
		expect(ran.ls).toMatch(/^tiered_review\/lens\[lens\]\/lens +failed/m);
		expect(ran.ls).toMatch(/^tiered_review\/upheld +rejected/m);
		expect(ran.ls).toContain("no lens that counts delivered a review");
	});
});

describe("build", () => {
	function buildIrOf(params: {
		testFirst?: boolean;
		tests?: boolean;
		checks?: string[];
	}) {
		const root = composition("probe", { examples: [{}] }, () => {
			const spec = code(toMarkdown, {
				in: { text: "x" },
				out: { file: Markdown() },
			});
			return use(
				buildChange,
				{ spec: spec.out.file },
				{ params: { request: "make it", ...params } },
			).brief;
		});
		return buildIr(root, {}, { briefOf, specOf, toMarkdown });
	}
	const node = (ir: Ir, id: string) =>
		ir.nodes.find((n) => n.id === id) as
			| { config: Record<string, unknown>; in?: object }
			| undefined;
	const into = (ir: Ir, to: string) =>
		ir.edges
			.filter((e) => e.to.node === to && "port" in e.to)
			.map((e) => `${e.from.node}.${"port" in e.from ? e.from.port : ""}`);

	test("untested, one builder in a fresh lane under the checks, no tester, a spec of the request alone", () => {
		const ir = buildIrOf({ checks: ["test"] });
		expect(node(ir, "build/build")?.config).toMatchObject({
			lane: { mode: "fresh" },
			checks: ["test"],
		});
		expect(ir.nodes.map((n) => n.id).filter((id) => /tester/.test(id))).toEqual(
			[],
		);
		expect(into(ir, "build/spec")).toEqual([]);
		expect(into(ir, "build/brief")).toEqual(["build/build.report"]);
	});

	test("under tests false, no tester sits even under testFirst, and the builder seats classics/builder-untested", () => {
		const ir = buildIrOf({ testFirst: true, tests: false });
		expect(node(ir, "build/tester")).toBeUndefined();
		expect(node(ir, "build/build")?.config).toMatchObject({
			profile: "classics/builder-untested",
		});
	});

	test("tested, a tester beside the builder, which keeps its id, both under the checks, a spec of the request, the map and the overrules", () => {
		const ir = buildIrOf({ testFirst: true, checks: ["test"] });
		expect(node(ir, "build/tester")?.config.checks).toEqual(["test"]);
		expect(node(ir, "build/build")?.config.checks).toEqual(["test"]);
		expect(into(ir, "build/spec").sort()).toEqual([
			"build/build.overrules",
			"build/tester.map",
		]);
		expect(into(ir, "build/brief").sort()).toEqual([
			"build/build.report",
			"build/tester.report",
		]);
	});

	test("is no entry: it takes the spec as a port, so compose refuses it", async () => {
		const { err, code } = await maestro([
			"compose",
			"classics.build",
			"--request",
			"x",
		]);
		expect(code).toBe(1);
		expect(err).toContain("composition 'build' has ports");
	});
});

describe("recipes", () => {
	const RECIPES = join(import.meta.dir, "recipes");

	test("majority counts voters, not rulings, and a failed vote holds nothing", () => {
		const vote = (...rs: { holds: boolean; why: string }[]) =>
			ok({ rulings: rs.map((r) => ({ id: "F1", ...r })) });
		const no = vote({ holds: false, why: "n" });
		const rule = (votes: Settled<{ rulings: ReturnType<typeof rulings> }>[]) =>
			majority({ findings: [F1], votes }).rulings;
		expect(
			rule([
				vote({ holds: true, why: "p" }, { holds: true, why: "q" }),
				no,
				no,
			]),
		).toEqual([{ id: "F1", holds: false, why: "p" }]);
		expect(
			rule([
				vote({ holds: true, why: "x" }),
				vote({ holds: true, why: "y" }),
				no,
			]),
		).toEqual([{ id: "F1", holds: true, why: "x; y" }]);
		expect(
			rule([
				vote({ holds: true, why: "x" }),
				{ outcome: "failed", reason: "boom" },
				no,
			]),
		).toEqual([{ id: "F1", holds: false, why: "x" }]);
	});

	async function performed(
		name: string,
		exported: string,
		scripted: Record<string, unknown> = {},
		configFlags: string[] = [],
	) {
		await Bun.write(
			join(root, ".maestro/presets/recipes.yaml"),
			"profiles:\n  '*': { runtime: !replace { harness: stub } }\n",
		);
		const outputs = stagedOutputs(scripted);
		const file = compositionFile(
			name,
			`export { ${exported}, carried, lastRan, majority } from "${RECIPES}";\nexport * from "@maestro/classics/code";\n`,
		);
		const ran = await maestro(
			[
				"perform",
				file,
				"-c",
				'target.checks=!replace {test: "true"}',
				"--preset",
				"recipes",
				...configFlags,
			],
			{ MAESTRO_STUB_OUTPUTS: outputs },
		);
		const id = /^concert +(\S+)/m.exec(ran.err)?.[1] ?? "";
		const { out } = await maestro(["ls", id]);
		return { ...ran, id, ls: out };
	}

	const raised = (node: string) => ({
		[`${node}/findings.json`]: [F1],
		[`${node}/verdict`]: "rejected F1",
	});
	const rows = (ls: string, name: string) =>
		ls.split("\n").filter((l) => l.startsWith(`${name} `));

	async function recipeStep(id: string, instance: string): Promise<unknown> {
		const step = await maestro(["ls", id, instance, "--json"]);
		expect(step.code).toBe(0);
		return JSON.parse(step.out);
	}

	const stillUpheld = {
		...raised("cheap/tiered_review/lens/lens"),
		...raised("cheap/fixes/tiered_review/lens/lens"),
	};

	test.each([
		[
			"clean, the strong seat never runs",
			{},
			"skipped",
			"cheap/tiered_review/upheld",
		],
		[
			"the cheap fix clears the findings, the strong seat never runs",
			raised("cheap/tiered_review/lens/lens"),
			"skipped",
			"cheap/fixes[0]/tiered_review/upheld",
		],
		["upheld, the strong seat fixes", stillUpheld, "ok", "again/upheld"],
	])(
		"fix_ladder: %s, and the strong seat's review with it",
		async (_, scripted, strong, finalTally) => {
			const ran = await performed("fix_ladder", "fixLadder", scripted);
			expect(ran.code).toBe(0);
			for (const node of ["strong", "strong_gate/check", "again/upheld"])
				expect(rows(ran.ls, node)[0]).toMatch(
					new RegExp(`^${node} +${strong}`),
				);
			const tally = await recipeStep(ran.id, finalTally);
			const lane = field(field(tally, "outputs"), "lane");
			expect(lane).toEqual(expect.any(String));
			const result = await maestro(["wait", ran.id, "--json"]);
			expect(result.code).toBe(0);
			expect(JSON.parse(result.out)).toMatchObject({ outputs: { lane } });
		},
	);

	test.each([
		["fails with the strong builder's reason", "strong", "failed"],
		[
			"fails with the strong tally's skip reason",
			"again/consolidator",
			"skipped",
		],
	])("fix_ladder: %s", async (_, malformed, status) => {
		const ran = await performed("fix_ladder", "fixLadder", {
			...stillUpheld,
			[`${malformed}/events.jsonl`]: "[1]\n",
		});
		const source = await recipeStep(
			ran.id,
			status === "failed" ? "strong" : "again/upheld",
		);
		// Read the reason before any asymmetric matcher, which bun writes back into the object it matches.
		const reason = field(source, "reason");
		expect(typeof reason).toBe("string");
		expect(field(source, "status")).toBe(status);
		expect(ran.code).toBe(1);
		const result = await maestro(["wait", ran.id, "--json"]);
		expect(result.code).toBe(1);
		expect(field(JSON.parse(result.out), "reason")).toBe(reason);
	});

	test("fix_ladder: the strong panel reads and carries a decline accepted in a cheap round", async () => {
		const excused = {
			finding: "lens/F1",
			why: "The spec requires that behavior",
		};
		const ran = await performed(
			"fix_ladder",
			"fixLadder",
			{
				"cheap/tiered_review/lens/lens/findings.json": [F1, F2],
				"cheap/tiered_review/lens/lens/verdict": "rejected F1, F2",
				"cheap/tiered_review/consolidate/consolidator/verdict.json": {
					criteria: [],
					upholds: [
						{ id: "lens/F1", class: "new on original" },
						{ id: "lens/F2", class: "new on original" },
					],
					duplicates: [],
					declines: [],
				},
				"cheap/fixes/fix/answers.json": [
					{ finding: "lens/F1", answer: "declined", why: "See the spec" },
				],
				...raised("cheap/fixes/tiered_review/lens/lens"),
				"cheap/fixes/tiered_review/consolidate/consolidator/verdict.json": {
					criteria: [],
					upholds: [{ id: "lens/R2-F1", class: "new on fix" }],
					duplicates: [],
					declines: [{ ...excused, accepted: true }],
				},
			},
			["-c", "classics.tiered_review.floor=small"],
		);
		const cheap = await recipeStep(
			ran.id,
			"cheap/fixes[0]/tiered_review/upheld",
		);
		expect(cheap).toMatchObject({
			status: "rejected",
			outputs: { excused: [excused] },
		});
		const strong = await recipeStep(ran.id, "again/upheld");
		expect(strong).toMatchObject({ outputs: { excused: [excused] } });
		for (const seat of [
			"again/lenses[correctness]/lens",
			"again/lenses[spec]/lens",
			"again/lenses[tests]/lens",
			"again/consolidator",
		]) {
			const prompt = await maestro([
				"art",
				"show",
				ran.id,
				seat,
				"staged/prompt.md",
			]);
			expect(prompt.code).toBe(0);
			const relay = prompt.out
				.split(/^## /m)
				.find((s) => s.startsWith("excused\n"));
			expect(relay).toContain(excused.finding);
			expect(relay).toContain(excused.why);
		}
	});

	const ownerFindings = {
		"cheap/tiered_review/lens/lens/findings.json": [F1, F2],
		"cheap/tiered_review/lens/lens/verdict": "rejected F1, F2",
		"cheap/fixes/fix/answers.json": [
			{ finding: "lens/F1", answer: "out-of-reach", why: "needs a ruling" },
			{ finding: "lens/F2", answer: "out-of-reach", why: "needs approval" },
		],
	};

	test("fix_ladder: owner-only findings stop the ladder and are named in its rejection", async () => {
		const ran = await performed("fix_ladder", "fixLadder", ownerFindings);
		for (const node of ["strong", "strong_gate/check", "again/upheld"]) {
			expect(rows(ran.ls, node)[0]).toMatch(new RegExp(`^${node} +skipped\\b`));
		}
		expect(ran.code).toBe(3);
		const result = await maestro(["wait", ran.id, "--json"]);
		const { reason } = JSON.parse(result.out);
		expect(reason).toMatch(/\blens\/F1\b/);
		expect(reason).toMatch(/\blens\/F2\b/);
	});

	test("fix_ladder: a missing cheap review climbs and the strong review keeps the owner's finding", async () => {
		const ran = await performed("fix_ladder", "fixLadder", {
			...ownerFindings,
			"cheap/fixes/tiered_review/lens/lens/verdict": "garbage",
		});
		for (const node of [
			"strong",
			"strong_gate/check",
			"again/lenses[correctness]/lens",
		]) {
			expect(rows(ran.ls, node)[0]?.slice(node.length).trimStart()).toMatch(
				/^ok\b/,
			);
		}
		expect(ran.code).toBe(3);
		const tally = await maestro(["ls", ran.id, "again/upheld", "--json"]);
		expect(tally.code).toBe(0);
		expect(JSON.parse(tally.out).outputs).toMatchObject({
			owner: expect.arrayContaining([
				{ finding: "lens/F1", needs: "needs a ruling" },
				{ finding: "lens/F2", needs: "needs approval" },
			]),
		});
		const result = await maestro(["wait", ran.id, "--json"]);
		const { reason } = JSON.parse(result.out);
		expect(reason).toMatch(/\blens\/F1\b/);
		expect(reason).toMatch(/\blens\/F2\b/);
	});

	test("fix_ladder: the strong seat's panel is round 3, and its skeptic rules on that round's concert ids", async () => {
		const ran = await performed("fix_ladder", "fixLadder", {
			...raised("cheap/tiered_review/lens/lens"),
			...raised("cheap/fixes/tiered_review/lens/lens"),
			...raised("again/lenses[correctness]/lens"),
			"again/lenses[correctness]/skeptic/rulings.json": [
				{ id: "correctness/R3-F1", holds: true, why: "holds" },
			],
			"again/consolidator/verdict.json": {
				criteria: [],
				upholds: [{ id: "correctness/R3-F1", class: "new on fix" }],
				duplicates: [],
				declines: [],
			},
		});
		const tally = await recipeStep(ran.id, "again/upheld");
		const reason = field(tally, "reason");
		expect(reason).toContain("correctness/R3-F1");
		expect(field(tally, "status")).toBe("rejected");
		const result = await maestro(["wait", ran.id, "--json"]);
		expect(result.code).toBe(3);
		expect(field(JSON.parse(result.out), "reason")).toBe(reason);
		const shownRows = ran.ls
			.split("\n")
			.filter((l, i) => i === 0 || /\/upheld /.test(l));
		await transcript(
			new URL("./transcripts/fix-ladder-reasons.txt", import.meta.url),
			[
				{
					name: "piped maestro ls of a fix_ladder concert, the rows of each round's upheld node",
					columns: Math.max(...shownRows.map((l) => l.length)) + 1,
					shown: shownRows.join("\n"),
				},
			],
		);
		const prompt = await maestro([
			"art",
			"show",
			ran.id,
			"again/lenses[correctness]/skeptic",
			"staged/prompt.md",
		]);
		expect(prompt.code).toBe(0);
		expect(prompt.out).toMatch(/^(?:- | {2})id: correctness\/R3-F1$/m);
	});

	test.each([
		[
			"both lens seats",
			["a", "b"],
			3,
			/^upheld +rejected .*no lens that counts delivered a review/m,
		],
		["lens seat a", ["a"], 0, /^upheld +ok/m],
		["lens seat b", ["b"], 0, /^upheld +ok/m],
	])(
		"lens_fusion: %s failing, the tally counts what the other delivered",
		async (_, failing, code, upheld) => {
			const ran = await performed(
				"lens_fusion",
				"lensFusion",
				Object.fromEntries(
					failing.map((f) => [`${f}_lenses/lens/verdict`, "garbage"]),
				),
			);
			expect(ran.ls).toMatch(
				new RegExp(
					`^${failing[0]}_lenses\\[${failing[0]}\\]/lens +failed`,
					"m",
				),
			);
			expect(ran.code).toBe(code);
			expect(ran.ls).toMatch(upheld);
		},
	);

	test.each([
		["both families", ["a", "b"], "2 upheld: a/F1, b/F1"],
		["family a alone", ["a"], "1 upheld: a/F1"],
		["family b alone", ["b"], "1 upheld: b/F1"],
	])(
		"lens_fusion: %s raising a finding, the one tally upholds it",
		async (_, raising, reason) => {
			const ran = await performed(
				"lens_fusion",
				"lensFusion",
				Object.fromEntries(
					raising.flatMap((f) => [
						...Object.entries(raised(`${f}_lenses/lens`)),
						[
							`${f}_lenses/skeptic/rulings.json`,
							[{ id: `${f}/F1`, holds: true, why: "holds" }],
						],
					]),
				),
			);
			expect(ran.code).toBe(3);
			expect(ran.ls).toContain(reason);
		},
	);

	test.each([
		["two of three hold it, it stands", ["a", "b"], 3],
		["one of three holds it, it falls", ["a"], 0],
	])("ruling_vote: %s", async (_, holders, exit) => {
		const ran = await performed("ruling_vote", "rulingVote", {
			...raised("lenses[correctness]/lens"),
			...Object.fromEntries(
				["a", "b", "c"].map((v) => [
					`lenses[correctness]/voters[${v}]/skeptic/rulings.json`,
					[
						{
							id: "correctness/F1",
							holds: holders.includes(v),
							why: "vote",
						},
					],
				]),
			),
		});
		expect(ran.code).toBe(exit);
	});

	test("ruling_vote: a lens that delivers nothing rejects the run", async () => {
		const ran = await performed("ruling_vote", "rulingVote", {
			"lenses[correctness]/lens/verdict": "garbage",
		});
		expect(ran.code).toBe(3);
		expect(ran.ls).toMatch(
			/^upheld +rejected .*no lens that counts delivered a review/m,
		);
	});

	test("audit_sweep: a lens per area rules on the sealed base", async () => {
		const ran = await performed("audit_sweep", "auditSweep");
		expect(ran.code).toBe(0);
		expect(ran.ls).toMatch(/^base +ok/m);
		for (const area of ["src", "docs"])
			expect(ran.ls).toMatch(
				new RegExp(`^panel/lenses\\[${area}\\]/lens +ok`, "m"),
			);
	});

	test("plan_review: the panel rules on the planner's plan over the sealed base", async () => {
		const ran = await performed("plan_review", "planReview");
		expect(ran.code).toBe(0);
		expect(ran.ls).toMatch(/^plan +ok/m);
		expect(ran.ls).toMatch(/^panel\/lenses\[plan\]\/lens +ok/m);
	});
});

test("copyMarkdown copies a Markdown file unchanged into scratch under its base name", () => {
	const dir = mkdtempSync(join(root, "copy-"));
	const source = join(dir, "backlog.md");
	writeFileSync(source, "# Backlog\n\n- #1 one\n");
	const scratch = mkdtempSync(join(root, "scratch-"));
	const { file } = copyMarkdown({ file: source as never }, {
		scratch,
		path: (ref: unknown) => ref as string,
	} as never);
	expect(file).toBe(join(scratch, "backlog.md"));
	expect(readFileSync(file, "utf8")).toBe("# Backlog\n\n- #1 one\n");
});

function settled(text: string, ...proposals: object[]) {
	const file = join(mkdtempSync(join(root, "settle-")), "lessons.md");
	writeFileSync(file, text);
	return settle(
		{
			masterclass: { proposals: proposals as Masterclass["proposals"] },
			lessons: { path: file, contentHash: "sha256:0" },
		},
		{ path: (ref) => ref.path } as CodeContext,
	).masterclass.proposals;
}
const one = {
	target: "CODING_STANDARDS.md",
	title: "t",
	body: "b",
	lessons: ["l"],
	concerts: ["c1"],
	after: [],
};
const marked =
	"## c1 · t · read\n\n- a\n\n## c2 · t · read\n\n- b\n\n## c3 · t\n\n- c\n";

test("settle drops an unnamed id and a repeat, keeps the order, drops a proposal left with none", () => {
	const out = settled(
		"# Lessons\n\n## c2 · t\n\n- a\n- z1 · t\n\n## c1 · t\n\n- b\n\n### z2 · t\n  ## z3 · t\n",
		{ ...one, concerts: ["c2", "zz", "z1", "z2", "z3", "c1", "c2"] },
		{ ...one, concerts: ["zz"] },
	);
	expect(out.map((p) => p.concerts)).toEqual([["c2", "c1"]]);
});

test("settle drops a proposal that cites only read concerts or none", () => {
	const out = settled(
		marked,
		{ ...one, title: "old", concerts: ["c1", "c2"] },
		{ ...one, title: "none", concerts: [] },
		{ ...one, title: "new", concerts: ["c3"] },
	);
	expect(out.map((p) => p.title)).toEqual(["new"]);
});

test("settle counts the read concerts of a proposal that cites a new one", () => {
	const out = settled(marked, { ...one, concerts: ["c1", "c2", "c3"] });
	expect(out.map((p) => p.concerts)).toEqual([["c1", "c2", "c3"]]);
});

test("settle counts a concert the reports name and the lessons do not, and keeps a cluster mixing read and fresh", () => {
	const dir = mkdtempSync(join(root, "settle-reports-"));
	const lessonsFile = join(dir, "lessons.md");
	const reportsFile = join(dir, "reports.md");
	writeFileSync(lessonsFile, "## c1 · t · read\n\n- a\n");
	writeFileSync(reportsFile, "## c1 · t · read\n\n- x\n\n## c2 · t\n\n- y\n");
	const bug = { ...one, kind: "bug", lessons: [], reports: ["y"] };
	const out = settle(
		{
			masterclass: {
				proposals: [
					{ ...bug, title: "fresh", concerts: ["c2"] },
					{ ...bug, title: "mixed", concerts: ["c1", "c2"] },
					{ ...bug, title: "read", concerts: ["c1"] },
				] as Masterclass["proposals"],
			},
			lessons: { path: lessonsFile, contentHash: "sha256:0" },
			reports: { path: reportsFile, contentHash: "sha256:0" },
		},
		{ path: (ref) => ref.path } as CodeContext,
	).masterclass.proposals;
	expect(out.map((p) => [p.title, p.concerts])).toEqual([
		["fresh", ["c2"]],
		["mixed", ["c1", "c2"]],
	]);
});
