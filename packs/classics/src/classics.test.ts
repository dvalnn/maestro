import { beforeAll, describe, expect, test } from "bun:test";
import {
	existsSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import * as classics from "@maestro/classics";
import { changeset, fresh } from "@maestro/host-repo-sdk";
import {
	type CodeContext,
	code,
	composition,
	List,
	literal,
	Markdown,
	reject,
	type Settled,
	use,
} from "@maestro/sdk";
import { buildIr } from "@maestro/testkit";
import {
	array,
	BUILD,
	checkOverrides,
	composeEntry,
	compositionFile,
	config,
	configure,
	F1,
	F2,
	F3,
	field,
	found,
	type Ir,
	maestro,
	ok,
	REVIEW,
	RUNTIME,
	root,
	rulings,
	stagedOutputs,
	stubPreset,
	target,
	textField,
	useWorkspace,
} from "../acceptance/cli";
import { BASE, git, setup } from "../acceptance/setup";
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
import { builder, lens } from "./seats";
import { buildChange } from "./test-first";
import { SECTIONS } from "./tiered-review";
import { SEATS as ALL_SEATS, Excused, FixAnswers, Owed } from "./types";

useWorkspace();

const TASK_ENTRY = ["classics.task", "--prompt", "Say hello"];
const CHECK_ENTRY = "classics.check";

const ofKind = (nodes: unknown[], kind: string) =>
	nodes.filter((node) => field(node, "kind") === kind);

test("the main export holds none of the functions that only the pack's own steps run", () => {
	const inner = [
		"answerOf",
		"checkDay",
		"concertOf",
		"copyMarkdown",
		"digestOf",
		"gateOf",
		"heldOf",
		"passedOf",
		"proposalsOf",
		"resultOf",
		"ruledOf",
		"specOf",
		"tallyOf",
		"tieredOf",
	];
	expect(inner.filter((name) => name in classics)).toEqual([]);
});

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
	expect(nodes.map((node) => field(node, "id"))).toContain("kept");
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
		expect(plan.ir.nodes.map((n: { id: string }) => n.id)).toContain(
			"repair_until_green/loop/red",
		);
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

	const LOOP = "repair_until_green/loop";
	test.each([
		[
			"a failed repair goes on from it",
			{ [`${LOOP}[1]/repair/events.jsonl`]: "not JSON" },
			["recheck[1]", "repair[1]"],
		],
		[
			"red checks after the last repair runs the last checks",
			{},
			["recheck[1]"],
		],
	])(
		"a resume after %s, and runs nothing before it",
		async (_, scripted, expected) => {
			await stubPreset();
			const red = ["-c", 'target.checks=!replace {test: "false"}'];
			const { err } = await maestro(
				["perform", ...BUILD, ...red, "--preset", "stub"],
				{ MAESTRO_STUB_OUTPUTS: stagedOutputs(scripted) },
			);
			const id = /^concert +(\S+)/m.exec(err)?.[1] ?? "";
			const starts = async () => {
				const { out } = await maestro(["ls", id, "--json"]);
				return array(field(JSON.parse(out), "instances")).map((i) => ({
					id: `${field(i, "node")}${field(i, "expansion")}`,
					at: field(i, "startedAt"),
				}));
			};
			const before = new Map((await starts()).map((i) => [i.id, i.at]));
			await maestro(["resume", id]);
			const again = (await starts())
				.filter((i) => i.at !== before.get(i.id))
				.map((i) => i.id)
				.filter((i) => /\/(build|check|recheck|repair)(\[|$)/.test(i));
			expect(again.toSorted()).toEqual(expected.map((i) => `${LOOP}/${i}`));
		},
	);

	test("graphs the loop's bound and its next edge", async () => {
		const { out } = await maestro(["compose", ...BUILD, "--graph"]);
		for (const line of ['n7[["loop<br/>0 to 2"]]', 'n12 -.->|"next"| n7'])
			expect(out).toContain(`${line}\n`);
	});
});

describe("classics.fix_findings", () => {
	const stub = ["--preset", "stub"];
	const finding = { ...F1, where: "earlier.txt:1", issue: "Needs a greeting" };
	const findings =
		"# Upheld finding\n\nearlier.txt:1 needs a greeting.\n\nKeep the original text.\n";
	let change: string;
	let file: string;

	async function record(id: string, instance?: string): Promise<unknown> {
		const args = instance === undefined ? [id] : [id, instance];
		const read = await maestro(["ls", ...args, "--json"]);
		expect(read.code).toBe(0);
		return JSON.parse(read.out);
	}

	beforeAll(async () => {
		await stubPreset();
		const lens = "tiered_review/lens/lens";
		const outputs = stagedOutputs({
			[`fix_until_clean/${lens}/findings.json`]: [finding],
			[`fix_until_clean/${lens}/verdict`]: "rejected F1",
			[`fix_until_clean/fixes/${lens}/findings.json`]: [finding],
			[`fix_until_clean/fixes/${lens}/verdict`]: "rejected F1",
		});
		const seed = await maestro(
			[
				"perform",
				"classics.build_then_review",
				"--request",
				"Write earlier.txt",
				"--max-fixes",
				"1",
				...stub,
				"--json",
				...checkOverrides({ earlier: "printf '%s\\n' original > earlier.txt" }),
			],
			{ MAESTRO_STUB_OUTPUTS: outputs },
		);
		expect(seed.code).toBe(3);
		const id = textField(JSON.parse(seed.out), "id");
		expect(field(await record(id, "outcome"), "outputs")).toMatchObject({
			upheld: [
				expect.objectContaining({ where: finding.where, issue: finding.issue }),
			],
		});
		change = textField(field(await record(id, "result"), "inputs"), "lane");
		file = join(root, "findings.md");
		await Bun.write(file, findings);
	});

	async function perform(
		run: string,
		status: "ok" | "rejected",
		flags: string[] = [],
	) {
		const ran = await maestro([
			"perform",
			"classics.fix_findings",
			"--change",
			change,
			"--findings",
			file,
			...stub,
			...flags,
			...checkOverrides({ gate: run }),
			"--json",
		]);
		expect(ran.code).toBe(status === "ok" ? 0 : 3);
		const result: unknown = JSON.parse(ran.out);
		expect(result).toHaveProperty("status", status);
		const id = textField(result, "id");
		const listed = await record(id);
		const steps = array(field(listed, "instances"));
		return {
			id,
			listed,
			area: textField(result, "artifacts"),
			agents: ofKind(steps, "repo.agent"),
			checks: ofKind(steps, "repo.check").map((step) => field(step, "status")),
		};
	}

	async function expectFindings(detail: unknown, area: string) {
		const inputs = field(detail, "inputs");
		const paths = Object.values(
			typeof inputs === "object" && inputs !== null ? inputs : {},
		);
		const contents = paths
			.filter((path): path is string => typeof path === "string")
			.map((path) => resolve(area, path))
			.filter((path) => existsSync(path) && statSync(path).isFile())
			.map((path) => readFileSync(path, "utf8"));
		expect(contents).toContain(findings);
	}

	test("finishes an upheld finding on a fork with one builder and a green gate", async () => {
		const original = `test "$(head -n 1 earlier.txt)" = original && test ! -e fixed.txt`;
		const { id, listed, area, agents, checks } = await perform(
			`${original} && printf '%s\\n' greeting > fixed.txt`,
			"ok",
		);
		expect(agents).toEqual([
			expect.objectContaining({ profile: "classics/builder", status: "ok" }),
		]);
		expect(checks).toEqual(["ok"]);
		await expectFindings(await record(id, textField(agents[0], "name")), area);
		expect(listed).toHaveProperty("changeset");
		const prior = await maestro([
			"perform",
			"classics.check",
			"--change",
			change,
			...checkOverrides({ original }),
		]);
		expect(prior.code).toBe(0);
	});

	test("repairs a red gate in the fix session and delivers the accumulated change", async () => {
		// The stub agents make no edits, so the checks leave distinct patches on both passes.
		const gate = [
			"test -f earlier.txt || exit 1",
			"if test ! -f fixed.txt; then printf '%s\\n' greeting > fixed.txt; exit 1; fi",
			"printf '%s\\n' punctuation > repaired.txt",
		].join("; ");
		const { id, area, agents, checks } = await perform(gate, "ok", [
			"--max-repairs",
			"1",
			"-c",
			"classics.fix_findings.tests=false",
		]);
		expect(checks).toEqual(["rejected", "ok"]);
		expect(agents.map((agent) => field(agent, "profile"))).toEqual([
			"classics/builder-untested",
			"classics/builder-untested",
		]);
		const [fix, repair] = await Promise.all(
			agents.map((agent) => record(id, textField(agent, "name"))),
		);
		const session = textField(field(fix, "session"), "id");
		expect(field(repair, "session")).toHaveProperty("id", session);
		await expectFindings(repair, area);
		const shown = await maestro(["changeset", "show", id]);
		expect(shown.code).toBe(0);
		expect(shown.out.split("\n")).toEqual(
			expect.arrayContaining(["+original", "+greeting", "+punctuation"]),
		);
	});

	test("rejects without a changeset when the last repair leaves the gate red", async () => {
		const { listed, agents, checks } = await perform("false", "rejected", [
			"--max-repairs",
			"3",
		]);
		expect(checks).toEqual(["rejected", "rejected", "rejected", "rejected"]);
		expect(agents.map((agent) => field(agent, "profile"))).toEqual([
			"classics/builder",
			"classics/builder",
			"classics/builder",
			"classics/builder",
		]);
		expect(listed).not.toHaveProperty("changeset");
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
		uncounted: string[] = [],
		earlierRound?: number,
	) =>
		heldOf({
			earlierRound,
			groups: Object.entries(groups).map(([name, { known }]) => ({
				name,
				known,
				counts: !uncounted.includes(name),
			})),
			...Object.fromEntries(
				Object.entries(groups).flatMap(([g, { results, names }]) => [
					[`${g}Results`, results],
					[`${g}Names`, names],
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

	test("keeps a cut-off lens's findings without counting its review as delivered", () => {
		const out = one([{ ...failed, value: { findings: [F1] } }]);
		expect(out).toMatchObject({
			held: [{ ...F1, id: "correctness/F1", lens: "correctness" }],
			unreviewed: [{ lens: "correctness", reason: "boom" }],
			delivered: 0,
		});
	});

	test("drops the findings of a failed member under a skeptic, whose rulings may be cut off", () => {
		const out = one([
			{
				...failed,
				value: {
					lens: { findings: [F1] },
					skeptic: {
						rulings: [{ id: "correctness/F1", holds: true, why: "w" }],
					},
				},
			},
		]);
		expect(out).toMatchObject({
			held: [],
			unreviewed: [{ lens: "correctness", reason: "boom" }],
			delivered: 0,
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

test("a cut-off skeptic does not deliver a ruling", () => {
	expect(() =>
		ruledOf({
			rulings: [
				{
					outcome: "failed",
					reason: "timed out",
					value: [{ id: "correctness/F1", holds: false, why: "not a bug" }],
				},
			],
			report: [{ outcome: "failed", reason: "timed out" }],
		}),
	).toThrow();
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

const misplaced = () => ({
	answers: literal([], FixAnswers),
	owed: literal([], List(Owed)),
	excused: literal([], List(Excused)),
});

function built() {
	const b = builder({ label: "b", task: "t", lane: fresh() });
	const spec = changeset(b.out.lane, { label: "spec" }).out.changeset;
	return { change: b.out.lane, session: b.out.session, spec };
}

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

	test("tally refuses the keys it reads only from earlier, naming each", () => {
		const outdated = composition("outdated", { examples: [{}] }, () => {
			const { change, session, spec } = built();
			const reads = { ...reviewReads({ change, spec }), ...misplaced() };
			// @ts-expect-error a spread carries the retired keys
			tally(reads, {}, { session });
			return change;
		});
		expect(() => buildIr(outdated, {})).toThrow(
			expect.objectContaining({
				diagnostic: expect.objectContaining({
					code: "TYPE.ports",
					message: expect.stringMatching(
						/tally.*answers.*owed.*excused.*earlier/u,
					),
				}),
			}),
		);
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
		const tallied = tally(
			reviewReads({ change: found.out.lane, spec: changes, owed: undefined }),
			{},
			{ session: found.out.session },
		);
		return fix(tallied.out, changes).out.lane;
	});
	let ir: ReturnType<typeof buildIr>;
	beforeAll(() => {
		ir = buildIr(moved, {}, { concertOf, heldOf, passedOf, tallyOf });
	});
	test("reviewReads refuses the keys it takes only inside earlier, naming each", () => {
		const outdated = composition("outdated", { examples: [{}] }, () => {
			const { change, spec } = built();
			// @ts-expect-error a spread carries the retired keys
			reviewReads({ change, spec, ...misplaced() });
			return change;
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
		expect(wired("lens", "ok", "has_findings", "value")).toBe(true);
		expect(wired("lens", "findings", "numbered")).toBe(true);
		expect(wired("numbered", "findings", "skeptic")).toBe(true);
	});

	test("fix extends the tally's lane in its session and relays what it upheld", () => {
		const node = ir.nodes.find((n) => n.id === "fix");
		expect(node).toMatchObject({ config: { lane: { mode: "extend" } } });
		for (const port of ["lane", "session", "upheld"])
			expect(wired("tally", port, "fix")).toBe(true);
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
