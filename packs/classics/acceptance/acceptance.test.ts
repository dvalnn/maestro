import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { valuesLayer } from "@maestro/core/config";
import type { Roots } from "@maestro/core/host";
import type { CodeEntry } from "@maestro/core/node";
import { openRecord, perform } from "@maestro/core/perform";
import { repoHost } from "@maestro/host-repo";
import {
	type HarnessRequest,
	SESSION_DIR,
	type StubStep,
	stubHarness,
} from "@maestro/host-repo/harness";
import {
	type CodeContext,
	composition,
	Int,
	List,
	literal,
	Text,
	use,
} from "@maestro/sdk";
import * as stdlib from "@maestro/sdk/stdlib";
import { buildIr, stubConcert } from "@maestro/testkit";
import { until } from "@maestro/transcript";
import * as classicsCode from "../src/code";
import { fixUntilClean } from "../src/fix-until-clean";
import { requestOf } from "../src/moves";
import CHECKLIST from "../src/prompts/checklist.md" with { type: "text" };
import { buildThenRepair } from "../src/repair";
import { CHECKLISTS, panel, panelReview } from "../src/review";
import { buildChange } from "../src/test-first";
import { reviewChange } from "../src/tiered-review";
import { Upheld } from "../src/types";
import { diff, maestroTrace, sssfTrace } from "./compare";
import { BASE, git, profilesOn, setup } from "./setup";
import { TASKS, type TaskName } from "./tasks";

const dirs: string[] = [];
const tmp = () => {
	const dir = mkdtempSync(join(tmpdir(), "classics-"));
	dirs.push(dir);
	return dir;
};
afterAll(() => {
	for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

const WRONG = '#!/bin/sh\necho "Hello, $1!"\n';
const RIGHT =
	'#!/bin/sh\nname="$1"\n[ -n "$name" ] || name=world\necho "Hello, $name!"\n';
/** An agent's final reply, `envelope` as JSON. */
const replying = (envelope: object): StubStep => ({
	emit: { type: "text", text: JSON.stringify(envelope) },
});
const DONE = replying({ report: { summary: "done" } });
const APPROVED = replying({ outcome: "ok", report: { summary: "done" } });
/** The final reply that settles the agent of `req` ok, for its kind. */
const done = (req: HarnessRequest) => (req.verdict ? APPROVED : DONE);
const FIX: StubStep[] = [{ write: "greet.sh", content: RIGHT }, DONE];
const BLOCKED = replying({
	report: { summary: "tried" },
	blocked: "the checks ask for two greetings at once",
});
const RUNTIME = { harness: "stub", model: "none" };
/** The pack's source tree, laid out as its bundle is. */
const PACK = join(import.meta.dir, "..");
const ROOTS: Roots = { user: "/nonexistent", packs: { classics: PACK } };
const {
	matchesAny: _matchesAny,
	sectionOf: _sectionOf,
	...classicsWorkers
} = classicsCode;
const CODE: Readonly<
	Record<string, (inputs: never, context: CodeContext) => unknown>
> = {
	...stdlib,
	...classicsWorkers,
};

/** The greet.sh each task's build writes, so T1 goes red and T2 is `RIGHT` but still red. */
const BUILT: Record<TaskName, string> = { t1: WRONG, t2: RIGHT };

/** Each task's repair: T1's writes `RIGHT`, and T2's, seeing an unsatisfiable check, reports blocked. */
const REPAIRED: Record<TaskName, StubStep[]> = { t1: FIX, t2: [BLOCKED] };

/** A task's target and workspace, and a stub harness that builds `BUILT[name]` and repairs with `repair`. */
async function stubbed(
	name: TaskName,
	repair: (req: HarnessRequest) => StubStep[] = () => REPAIRED[name],
) {
	const task = TASKS[name];
	const dir = tmp();
	const { target } = await setup(name, dir, RUNTIME);
	const builds: HarnessRequest[] = [];
	const repairs: HarnessRequest[] = [];
	const hosts = [
		repoHost({
			harnesses: [
				stubHarness((req) => {
					if (!req.prompt.startsWith(task.request)) {
						repairs.push(req);
						return repair(req);
					}
					builds.push(req);
					return [{ write: "greet.sh", content: BUILT[name] }, DONE];
				}),
			],
		}),
	];
	const config = {
		target: { repo: target, base: BASE, checks: task.checks },
		profiles: profilesOn(RUNTIME),
	};
	const ir = buildIr(
		buildThenRepair,
		{ request: task.request, maxRepairs: task.maxRepairs },
		classicsWorkers,
	);
	return { dir, target, hosts, config, ir, builds, repairs };
}

/** Performs task `name` with stubbed agents, and its trace as `compare maestro` extracts it. */
async function performedTask(
	name: TaskName,
	repair?: (req: HarnessRequest) => StubStep[],
) {
	const stub = await stubbed(name, repair);
	const { dir, hosts, config, ir } = stub;
	const run = await stubConcert(ir, {
		hosts,
		config,
		code: CODE,
		dir,
		roots: ROOTS,
	});
	const lane = run.record
		.instances(run.id)
		.findLast((i) => typeof i.outputs?.lane === "string")?.outputs?.lane;
	await run.close();
	const extract = () => maestroTrace(join(dir, "record.db"), run.id, dir);
	return { ...stub, trace: await extract(), extract, lane: String(lane) };
}

describe("the stub runs match their expected traces", () => {
	for (const name of ["t1" as const, "t2" as const])
		test(name, async () => {
			const expected = await Bun.file(
				join(import.meta.dir, "expected", `${name}.json`),
			).json();
			const { trace, repairs } = await performedTask(name);
			expect(diff(trace, expected)).toEqual([]);
			for (const attachment of ["── logs", "── spec"])
				expect(repairs[0]?.prompt).toContain(attachment);
		});
});

test("a trace's files are its last check's, and its target is clean only as setup left it", async () => {
	const { trace, extract, target } = await performedTask("t1", () => [
		{ write: "greet.sh", content: RIGHT },
		{ write: "NOTES.md", content: "repaired\n" },
		DONE,
	]);
	expect(trace).toMatchObject({ files: ["NOTES.md", "greet.sh"], clean: true });
	writeFileSync(join(target, "stray"), "");
	expect((await extract()).clean).toBe(false);
	rmSync(join(target, "stray"));
	git(target, "branch", "stray");
	expect((await extract()).clean).toBe(false);
});

// Seams: the consolidator's staged relay, its typed verdict, and the review's settled tally.
const sighting = (text: string, path = "greet.sh") => ({
	path,
	text,
	cites: "Reuse",
});

const section = (prompt: string | undefined, title: string) =>
	prompt?.split(/^## /m).find((part) => part.startsWith(`${title}\n`)) ?? "";

const relayIds = (text: string) =>
	Array.from(text.matchAll(/^(?:- | +)id: (\S+)$/gm), ([, id]) => id);

test("a review relays the findings its skeptics upheld to its consolidator, and notes a lens that did not settle", async () => {
	const { dir, config, lane } = await performedTask("t1");
	const SKEPTIC = "lab-b/skeptic";
	const report = { summary: "done" };
	const finding = (id: string, issue: string) => ({
		id,
		where: "greet.sh:2",
		issue,
		cites: "Reuse",
	});
	const replies: [string, StubStep[]][] = [
		[
			"panel/lenses[correctness]/lens",
			[
				replying({
					outcome: "rejected",
					report: {
						summary: "F1 blocks",
						sightings: [sighting("Incorrect greeting for one name")],
					},
					findings: [
						finding("F1", "upheld issue"),
						finding("F2", "overturned issue"),
					],
				}),
			],
		],
		[
			"panel/lenses[spec]/lens",
			[
				replying({
					outcome: "ok",
					report: {
						...report,
						sightings: [
							sighting("Empty greeting for another name"),
							sighting("Fixture has stale data", "test.sh"),
						],
					},
					findings: [],
				}),
			],
		],
		["panel/lenses[tests]/lens", []],
		[
			"panel/consolidator",
			[
				replying({
					report,
					verdict: { criteria: [], upholds: [], duplicates: [], declines: [] },
				}),
			],
		],
	];
	const rulings = replying({
		outcome: "ok",
		report: {
			...report,
			sightings: [sighting("Greeting includes a stray space")],
		},
		rulings: [
			{ id: "correctness/F1", holds: true, why: "the code shows it" },
			{ id: "correctness/F2", holds: false, why: "the code refutes it" },
		],
	});
	const prompts: string[] = [];
	const lensTasks: string[] = [];
	const skepticTasks: string[] = [];
	const reviewer = stubHarness((req) => {
		if (req.runtime.model === SKEPTIC) skepticTasks.push(req.prompt);
		if (req.instance === "panel/consolidator") prompts.push(req.prompt);
		if (req.instance === "panel/lenses[correctness]/lens")
			lensTasks.push(req.prompt);
		return req.runtime.model === SKEPTIC
			? [rulings]
			: (replies.find(([instance]) => req.instance === instance)?.[1] ?? [
					done(req),
				]);
	});
	const ir = buildIr(
		panelReview,
		{ request: TASKS.t1.request, change: lane },
		classicsWorkers,
	);
	const run = await stubConcert(ir, {
		hosts: [repoHost({ harnesses: [reviewer] })],
		config: {
			...config,
			profiles: {
				...config.profiles,
				"classics/skeptic": { runtime: { ...RUNTIME, model: SKEPTIC } },
			},
		},
		roots: ROOTS,
		code: CODE,
		dir,
	});
	await run.close();
	expect(run.result).toMatchObject({ outcome: "ok", node: "panel/upheld" });
	expect(run.result).toMatchObject({ outputs: { upheld: [] } });
	const [lensTask] = lensTasks;
	for (const text of [CHECKLISTS.correctness, CHECKLIST])
		expect(lensTask).toContain(text.trim());
	const [skepticTask] = skepticTasks;
	expect(skepticTask).toMatch(/^(?:- | {2})id: correctness\/F1$/m);
	expect(skepticTask).toMatch(/^(?:- | {2})id: correctness\/F2$/m);
	const [task] = prompts;
	expect(task).toContain("## findings");
	expect(task).toMatch(/^(?:- | {2})id: correctness\/F1$/m);
	expect(task).toContain("lens: correctness");
	expect(task).toContain("why: the code shows it");
	expect(task).not.toContain("overturned issue");
	expect(task).toMatch(/## unreviewed\n[^#]*lens: tests/);
	const sightings = section(task, "sightings");
	for (const text of [
		"Incorrect greeting for one name",
		"Empty greeting for another name",
		"Greeting includes a stray space",
	])
		expect(sightings).toContain(text);
	expect(task).not.toContain("Fixture has stale data");
	expect(relayIds(sightings)).toHaveLength(3);
	const ids = [...relayIds(sightings), ...relayIds(section(task, "findings"))];
	expect(new Set(ids).size).toBe(ids.length);
});

const reviewedBuild = composition("reviewed_build", { examples: [{}] }, () => {
	const request = `${TASKS.t1.request} Document its usage in README.md.`;
	const built = use(
		buildChange,
		{ spec: requestOf(request) },
		{
			params: { request, testFirst: true },
		},
	);
	return use(fixUntilClean, built, { params: { maxFixes: 1 } });
});

const emptyVerdict = {
	criteria: [],
	upholds: [],
	duplicates: [],
	declines: [],
};
const reportsSighting = (text: string) => ({
	summary: "done",
	sightings: [sighting(text)],
});

const buildReplies: Record<string, StubStep[]> = {
	"build/tester": [
		replying({
			report: reportsSighting("Tester found a greeting problem"),
			map: { pinned: [], deferred: [], untestable: [] },
		}),
	],
	"build/build": [
		{ write: "greet.sh", content: WRONG },
		replying({
			report: reportsSighting("Builder found a greeting problem"),
			overrules: [],
		}),
	],
	repair: [
		{ write: "greet.sh", content: `${RIGHT}${"# greeting\n".repeat(25)}` },
		replying({ report: reportsSighting("Repair found a greeting problem") }),
	],
	fix: [
		{ write: "README.md", content: "Run the greeting from a shell.\n" },
		replying({
			report: reportsSighting("Fix found a greeting problem"),
			answers: [
				{
					finding: "consolidator/C1",
					answer: "fixed",
					why: "Added usage instructions",
				},
			],
		}),
	],
};

const firstRuling = replying({
	report: { summary: "done" },
	verdict: {
		...emptyVerdict,
		criteria: [
			{
				id: "C1",
				state: "not met",
				evidence: "No usage instructions",
				shownBy: [],
			},
		],
	},
});

test("a review lists a lens whose skeptic failed as unreviewed, with the skeptic's reason", async () => {
	const { dir, config, lane } = await performedTask("t1");
	const prompts: string[] = [];
	const reviewer = stubHarness((req) => {
		if (req.instance === "panel/consolidator") prompts.push(req.prompt);
		if (req.instance === "panel/lenses[correctness]/lens")
			return [
				replying({
					outcome: "rejected",
					report: { summary: "F1 blocks" },
					findings: [
						{ id: "F1", where: "greet.sh:2", issue: "wrong", cites: "Reuse" },
					],
				}),
			];
		if (req.instance === "panel/lenses[correctness]/skeptic")
			return [{ emit: { type: "fault", reason: "skeptic down" } }];
		return req.instance === "panel/consolidator"
			? [replying({ report: { summary: "done" }, verdict: emptyVerdict })]
			: [
					replying({
						outcome: "ok",
						report: { summary: "done" },
						findings: [],
					}),
				];
	});
	const ir = buildIr(
		panelReview,
		{ request: TASKS.t1.request, change: lane },
		classicsWorkers,
	);
	const run = await stubConcert(ir, {
		hosts: [repoHost({ harnesses: [reviewer] })],
		config,
		roots: ROOTS,
		code: CODE,
		dir,
	});
	await run.close();
	const unreviewed = section(prompts[0], "unreviewed");
	expect(unreviewed).toMatch(/lens: correctness\n\s+reason: "?skeptic down/);
});

const buildReply = (instance: string) =>
	buildReplies[instance] ?? buildReplies[instance.split("/").at(-1) ?? ""];

test("build, repair and fix sightings reach the next review, which can uphold a sighting with its class", async () => {
	const dir = tmp();
	const { target } = await setup("t1", dir, RUNTIME);
	const prompts: string[] = [];
	const reviewer = stubHarness((req) => {
		const instance = req.instance ?? "";
		const scripted = buildReply(instance);
		if (scripted) return scripted;
		if (!instance.endsWith("/consolidator"))
			return [
				replying({ outcome: "ok", report: { summary: "done" }, findings: [] }),
			];
		prompts.push(req.prompt);
		if (prompts.length === 1) return [firstRuling];
		// Use the offered id, not an assumed spelling for newly assigned ids.
		const [id] = relayIds(section(req.prompt, "sightings"));
		return [
			replying({
				report: { summary: "done" },
				verdict: {
					...emptyVerdict,
					upholds: id ? [{ id, class: "new on fix" }] : [],
				},
			}),
		];
	});
	const run = await stubConcert(buildIr(reviewedBuild, {}, classicsWorkers), {
		hosts: [repoHost({ harnesses: [reviewer] })],
		config: {
			target: { repo: target, base: BASE, checks: TASKS.t1.checks },
			profiles: profilesOn(RUNTIME),
		},
		roots: ROOTS,
		code: CODE,
		dir,
	});
	await run.close();

	const [initial, afterFix] = prompts;
	expect(prompts).toHaveLength(2);
	const initialSightings = section(initial, "sightings");
	for (const seat of ["Tester", "Builder", "Repair"])
		expect(initialSightings).toContain(`${seat} found a greeting problem`);
	const nextSightings = section(afterFix, "sightings");
	expect(nextSightings).toContain("Fix found a greeting problem");
	const ids = relayIds(nextSightings);
	expect(ids).toHaveLength(1);
	const [id] = ids;
	expect([
		...relayIds(initialSightings),
		...relayIds(section(afterFix, "upheld")),
	]).not.toContain(id);
	expect(run.result).toMatchObject({
		outcome: "rejected",
		outputs: { upheld: [{ id, class: "new on fix" }] },
	});
});

test("a tiny review leaves a lens's sightings out of the tally", async () => {
	const { dir, config, lane } = await performedTask("t1");
	const ir = buildIr(
		reviewChange,
		{ request: TASKS.t1.request, change: lane },
		classicsWorkers,
	);
	const reviewer = stubHarness(() => [
		replying({
			outcome: "ok",
			report: reportsSighting("Lens found a greeting problem"),
			findings: [],
		}),
	]);
	const run = await stubConcert(ir, {
		hosts: [repoHost({ harnesses: [reviewer] })],
		config,
		roots: ROOTS,
		code: CODE,
		dir,
	});
	await run.close();
	expect(run.result).toMatchObject({ outcome: "ok", outputs: { upheld: [] } });
});

/** A panel over the change as round 2, fed one finding the round before upheld. */
const panelRoundTwo = composition(
	"panel_round_two",
	{
		params: { request: Text(), change: Text() },
		examples: [{ request: "Say hello", change: "c" }],
	},
	({ request, change }) =>
		use(panel, {
			change,
			spec: requestOf(request),
			earlier: literal(
				[
					{
						id: "correctness/F1",
						lens: "correctness",
						where: "greet.sh:2",
						issue: "upheld issue",
						cites: "Reuse",
					},
				],
				List(Upheld),
			),
			earlierRound: literal(1, Int()),
		}),
);

test("a review fed the round before numbers its skeptic's findings R2-F1", async () => {
	const { dir, config, lane } = await performedTask("t1");
	const SKEPTIC = "lab-b/skeptic";
	const report = { summary: "done" };
	const skepticTasks: string[] = [];
	const rulings = replying({
		outcome: "ok",
		report,
		rulings: [
			{ id: "correctness/R2-F1", holds: true, why: "the code shows it" },
		],
	});
	const reviewer = stubHarness((req) => {
		if (req.runtime.model === SKEPTIC) {
			skepticTasks.push(req.prompt);
			return [rulings];
		}
		if (req.instance === "panel/lenses[correctness]/lens")
			return [
				replying({
					outcome: "rejected",
					report: { summary: "F1 blocks" },
					findings: [
						{
							id: "F1",
							where: "greet.sh:2",
							issue: "new issue",
							cites: "Reuse",
						},
					],
				}),
			];
		if (req.instance === "panel/consolidator")
			return [
				replying({
					report,
					verdict: { criteria: [], upholds: [], duplicates: [], declines: [] },
				}),
			];
		return [done(req)];
	});
	const ir = buildIr(
		panelRoundTwo,
		{ request: TASKS.t1.request, change: lane },
		classicsWorkers,
	);
	const run = await stubConcert(ir, {
		hosts: [repoHost({ harnesses: [reviewer] })],
		config: {
			...config,
			profiles: {
				...config.profiles,
				"classics/skeptic": { runtime: { ...RUNTIME, model: SKEPTIC } },
			},
		},
		roots: ROOTS,
		code: CODE,
		dir,
	});
	await run.close();
	const [skepticTask] = skepticTasks;
	expect(skepticTask).toContain("## findings");
	expect(skepticTask).toMatch(/^(?:- | {2})id: correctness\/R2-F1$/m);
});

test("a concert cancelled during its first repair resumes without rebuilding, and ends ok", async () => {
	let hung = false;
	const { dir, hosts, config, ir, builds } = await stubbed("t1", () => {
		if (hung) return FIX;
		hung = true;
		return [{ write: `${SESSION_DIR}/hanging`, content: "" }, { hang: true }];
	});
	const recordPath = join(dir, "record.db");
	const concert = await perform({
		ir,
		config: {
			values: { ...config, dataRoot: dir },
			sources: [],
			layers: [valuesLayer(config, { layer: "workspace" })],
		},
		roots: ROOTS,
		hosts,
		loadCode: async (ref) => CODE[ref.export] as CodeEntry,
		recordPath,
		dir,
		concurrency: 1,
	});
	const hanging = () =>
		builds[0] && Bun.file(join(builds[0].session.dir, "hanging")).exists();
	await until(async () => Boolean(await hanging()));
	await concert.cancel();
	expect((await concert.done).outcome).toBe("failed");

	const run = await stubConcert(concert.id, {
		hosts,
		config,
		code: CODE,
		dir,
		roots: ROOTS,
	});
	await run.close();
	expect(run.result).toMatchObject({ outcome: "ok", node: "result" });
	expect(builds).toHaveLength(1);
	const record = openRecord(recordPath);
	const reused = record
		.events(concert.id)
		.filter((e) => e.type === "reused")
		.map((e) => e.node);
	record.close();
	expect(reused).toContain("build/build");
});

describe("compare", () => {
	test("diff names each differing field, and nothing for equal traces", () => {
		const a = { runs: ["agent"], outcome: "accepted", files: [], clean: true };
		expect(diff(a, { ...a })).toEqual([]);
		expect(diff(a, { ...a, runs: ["agent", "check"], clean: false })).toEqual([
			'runs: ["agent"] != ["agent","check"]',
			"clean: true != false",
		]);
	});

	test("sssf: legs by stage, the last leg's outcome, the series' files", async () => {
		const dir = tmp();
		await setup("t1", dir, RUNTIME);
		const series = join(dir, "series");
		mkdirSync(series);
		const patch = (file: string) =>
			`From 0 Mon Sep 17 00:00:00 2001\n---\ndiff --git a/${file} b/${file}\n--- a/${file}\n+++ b/${file}\n`;
		writeFileSync(join(series, "0001.patch"), patch("greet.sh"));
		writeFileSync(
			join(series, "0002.patch"),
			patch("greet.sh") + patch("README"),
		);
		writeFileSync(join(series, "notes.txt"), patch("ignored"));
		const leg = (n: number, stage: string, state: string) => ({
			ref: `p1.${n}`,
			performance_id: "p1",
			n,
			stage,
			edge: n === 1 ? "open" : "join",
			state,
			models: [],
			produced: {},
		});
		const view = {
			run_id: "r1",
			status: "success",
			run_dir: dir,
			series_dir: series,
			legs: [
				leg(1, "build", "accepted"),
				leg(2, "quality", "rejected"),
				leg(3, "fix", "accepted"),
				leg(4, "quality", "accepted"),
			],
		};
		expect(sssfTrace(view, dir)).toEqual({
			runs: ["agent", "check", "agent", "check"],
			outcome: "accepted",
			files: ["README", "greet.sh"],
			clean: true,
		});
		expect(() =>
			sssfTrace({ ...view, legs: [leg(1, "build", "running")] }, dir),
		).toThrow("leg p1.1 is running\nCompare a run that has ended");
	});
});
