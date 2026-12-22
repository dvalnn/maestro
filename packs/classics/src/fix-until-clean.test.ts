import { beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
	array,
	checkOverrides,
	composeEntry,
	compositionFile,
	F1,
	field,
	maestro,
	root,
	stagedOutputs,
	stubPreset,
	textField,
	useWorkspace,
} from "../acceptance/cli";
import { EXAMPLE_REQUEST } from "./repair";

useWorkspace();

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

	test("warns that it sets the lens checks a config key gives", async () => {
		const key = "classics.tiered_review.checks";
		const composed = ["compose", file, "--json", "-c", `${key}=[lint]`];
		const { out, code } = await maestro(composed);
		expect(code).toBe(0);
		const [warning] = JSON.parse(out).plan.diagnostics;
		expect(warning).toMatchObject({ code: "CFG.fixed", severity: "warning" });
		expect(warning.message).toContain(`'${key}'`);
		expect(warning.message).toContain("classics.fix_until_clean sets");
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
