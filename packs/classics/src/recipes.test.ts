import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import type { Settled } from "@maestro/sdk";
import { transcript, until } from "@maestro/transcript";
import {
	compositionFile,
	F1,
	F2,
	field,
	maestro,
	ok,
	pipedSection,
	root,
	type rulings,
	stagedOutputs,
	useWorkspace,
} from "../acceptance/cli";
import { majority } from "./recipes";

useWorkspace();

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
				{
					...vote({ holds: true, why: "cut off" }),
					outcome: "failed",
					reason: "boom",
				},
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
			"cheap/tiered_review/tally",
		],
		[
			"the cheap fix clears the findings, the strong seat never runs",
			raised("cheap/tiered_review/lens/lens"),
			"skipped",
			"cheap/fixes[0]/tiered_review/tally",
		],
		["upheld, the strong seat fixes", stillUpheld, "ok", "again/tally"],
	])(
		"fix_ladder: %s, and the strong seat's review with it",
		async (_, scripted, strong, finalTally) => {
			const ran = await performed("fix_ladder", "fixLadder", scripted);
			expect(ran.code).toBe(0);
			for (const node of ["strong", "strong_gate/check", "again/tally"])
				expect(await recipeStep(ran.id, node)).toMatchObject({
					status: strong,
				});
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
			status === "failed" ? "strong" : "again/tally",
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
			"cheap/fixes[0]/tiered_review/tally",
		);
		expect(cheap).toMatchObject({
			status: "rejected",
			outputs: { excused: [excused] },
		});
		const strong = await recipeStep(ran.id, "again/tally");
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
		for (const node of ["strong", "strong_gate/check", "again/tally"]) {
			expect(await recipeStep(ran.id, node)).toMatchObject({
				status: "skipped",
			});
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
		const tally = await maestro(["ls", ran.id, "again/tally", "--json"]);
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
		const tally = await recipeStep(ran.id, "again/tally");
		const reason = field(tally, "reason");
		expect(reason).toContain("correctness/R3-F1");
		expect(field(tally, "status")).toBe("rejected");
		const result = await maestro(["wait", ran.id, "--json"]);
		expect(result.code).toBe(3);
		expect(field(JSON.parse(result.out), "reason")).toBe(reason);
		await transcript(
			new URL("./transcripts/fix-ladder-reasons.txt", import.meta.url),
			[
				pipedSection(
					"piped maestro ls of a fix_ladder concert, the rows of each round's tally",
					ran.ls,
					/\/tally /,
				),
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

	test("lens_fusion: the tally counts what the lens seats that did not fail delivered", async () => {
		const failing = async (seats: string[]) => {
			const ran = await performed(
				"lens_fusion",
				"lensFusion",
				Object.fromEntries(
					seats.map((s) => [`${s}_lenses/lens/verdict`, "garbage"]),
				),
			);
			const section = pipedSection(
				`piped maestro ls of a lens_fusion concert, lens seat ${seats.join(" and ")} failing, the rows of its lenses and tally`,
				ran.ls,
				/^(?:[ab]_lenses\[[ab]\]\/lens|tally) /,
			);
			return { code: ran.code, section };
		};
		const both = await failing(["a", "b"]);
		const a = await failing(["a"]);
		const b = await failing(["b"]);
		expect([both.code, a.code, b.code]).toEqual([3, 0, 0]);
		await transcript(
			new URL("./transcripts/lens-fusion-failing.txt", import.meta.url),
			[both.section, a.section, b.section],
		);
	});

	test("lens_fusion: the one tally upholds the findings of whichever families raised them", async () => {
		const raising = async (families: string[]) => {
			const ran = await performed(
				"lens_fusion",
				"lensFusion",
				Object.fromEntries(
					families.flatMap((f) => [
						...Object.entries(raised(`${f}_lenses/lens`)),
						[
							`${f}_lenses/skeptic/rulings.json`,
							[{ id: `${f}/F1`, holds: true, why: "holds" }],
						],
					]),
				),
			);
			const section = pipedSection(
				`piped maestro ls of a lens_fusion concert, lens seat ${families.join(" and ")} raising a finding, the row of its tally`,
				ran.ls,
				/^tally /,
			);
			return { code: ran.code, section };
		};
		const both = await raising(["a", "b"]);
		const a = await raising(["a"]);
		const b = await raising(["b"]);
		expect([both.code, a.code, b.code]).toEqual([3, 3, 3]);
		await transcript(
			new URL("./transcripts/lens-fusion-raising.txt", import.meta.url),
			[both.section, a.section, b.section],
		);
	});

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
		await transcript(
			new URL("./transcripts/ruling-vote-undelivered.txt", import.meta.url),
			[
				pipedSection(
					"piped maestro ls of a ruling_vote concert whose lens failed, the row of its tally",
					ran.ls,
					/^tally /,
				),
			],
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

	test("ask_owner: the approval takes the labels of the seat's call, and the same call gives the Markdown", async () => {
		const option = { text: "Ship it", effect: "Users get it" };
		const performing = performed("ask_owner", "askOwner", {
			"decide/call.json": {
				ask: "Ship today?",
				options: [
					{ ...option, label: "ship", reversible: false },
					{ ...option, label: "wait", reversible: true },
				],
				context: [],
			},
		});
		const open = async () =>
			JSON.parse((await maestro(["approval", "--json"])).out)[0];
		await until(async () => Boolean(await open()), 30_000);
		const request = await open();
		expect(request.prompt).toStartWith("Ship today?\n");
		expect(request.answerType).toEqual({
			kind: "option",
			options: ["ship", "wait"],
		});
		await maestro(["approval", request.concert, "ok", "wait"]);
		const ran = await performing;
		expect(ran.code).toBe(0);
		expect(await recipeStep(ran.id, "comment")).toMatchObject({
			outputs: { markdown: expect.stringContaining("**Ship today?**") },
		});
	}, 60_000);
});
