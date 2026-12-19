import { afterAll, describe, expect, test } from "bun:test";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { valuesLayer } from "@maestro/core/config";
import type { Roots } from "@maestro/core/host";
import type { CodeEntry } from "@maestro/core/node";
import {
	concertDirs,
	openRecord,
	perform,
	stagedRef,
} from "@maestro/core/perform";
import { repoHost } from "@maestro/host-repo";
import {
	type HarnessRequest,
	SESSION_DIR,
	type StubStep,
	stubHarness,
} from "@maestro/host-repo/harness";
import { parseIr, TS_RUNTIME } from "@maestro/ir";
import { type CodeContext, composition, use } from "@maestro/sdk";
import { buildNamed, describe as describeEntries } from "@maestro/sdk/loader";
import * as stdlib from "@maestro/sdk/stdlib";
import { buildIr, stubConcert } from "@maestro/testkit";
import { until } from "@maestro/transcript";
import * as classicsCode from "../src/code";
import { fixUntilClean } from "../src/fix-until-clean";
import * as classics from "../src/index";
import type { Promotion } from "../src/masterclass";
import { requestOf } from "../src/moves";
import CHECKLIST from "../src/prompts/checklist.md" with { type: "text" };
import { buildThenRepair } from "../src/repair";
import { CHECKLISTS, panelReview } from "../src/review";
import { buildChange } from "../src/test-first";
import { reviewChange } from "../src/tiered-review";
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

// Masterclass seams: the planner's mounted inputs and lane, and the performed entry's outcome, files and value.
const NOTES =
	"## c-old · greeter · read\n\n- An earlier lesson\n\n## c-new · greeter\n\n- Keep usage examples in sync\n";
const REPORTS =
	"## c-report · greeter\n\n- The example omits the fallback name\n";
const BACKLOG = "# Open issues\n\n- #27 Add another language\n";
const PROPOSAL = {
	title: "Show the default greeting",
	kind: "enhancement",
	target: "docs/adr/",
	body: "Document the fallback name in the usage example.",
	lessons: ["Keep usage examples in sync"],
	reports: [],
	concerts: ["c-new"],
	after: [7391],
} satisfies Promotion;

async function performMasterclass(
	proposals: Promotion[],
	inputs: Record<string, string> = { lessons: NOTES },
) {
	expect(describeEntries(classics).map((entry) => entry.name)).toContain(
		"masterclass",
	);
	const dir = tmp();
	const { target } = await setup("t1", dir, RUNTIME);
	const stage = await Promise.all(
		Object.entries(inputs).map(async ([name, text]) => {
			const file = `${name}.md`;
			const source = join(dir, file);
			await Bun.write(source, text);
			return {
				name,
				source,
				ref: stagedRef(file, Buffer.from(text)),
				from: `--${name}`,
			};
		}),
	);
	const params = Object.fromEntries(stage.map(({ name, ref }) => [name, ref]));
	const exports = Object.entries(CODE);
	const parsed = parseIr(
		JSON.parse(
			buildNamed(classics, "masterclass", params, {
				pack: { id: "classics", version: "0.1.0" },
				resolveCode: (fn) => {
					const entry = exports.find(([, candidate]) => candidate === fn);
					return (
						entry && {
							runtime: TS_RUNTIME,
							module: "test.ts",
							export: entry[0],
							codeHash: `sha256:${"0".repeat(64)}`,
						}
					);
				},
			}),
		),
	);
	expect(parsed.ok).toBe(true);
	if (!parsed.ok) throw new Error(JSON.stringify(parsed.diagnostics));

	const base = git(target, "rev-parse", BASE).trim();
	git(target, "checkout", "-qb", "feature");
	git(target, "commit", "--allow-empty", "-qm", "not the configured base");
	const mounted: string[] = [];
	let plannerBase: string | undefined;
	const harness = stubHarness((req) => {
		plannerBase = git(req.lane, "rev-parse", "HEAD").trim();
		for (const bind of req.readOnly ?? [])
			if (bind.dst?.startsWith("/in/"))
				mounted.push(readFileSync(bind.src, "utf8"));
		return [
			// The planner seat's standing output, which the masterclass does not read.
			{ write: "/out/plan.md", content: "# Plan\n" },
			replying({
				report: { summary: "Proposed improvements" },
				masterclass: { proposals },
			}),
		];
	});
	const values = {
		target: { repo: target, base: BASE },
		profiles: profilesOn(RUNTIME),
		dataRoot: dir,
	};
	const concert = await perform({
		ir: parsed.ir,
		config: {
			values,
			sources: [],
			layers: [valuesLayer(values, { layer: "workspace" })],
		},
		roots: ROOTS,
		hosts: [repoHost({ harnesses: [harness] })],
		loadCode: async (ref) => CODE[ref.export] as CodeEntry,
		recordPath: join(dir, "record.db"),
		dir,
		concurrency: 1,
		stage,
	});
	return {
		result: await concert.done,
		artifacts: concertDirs(dir, concert.id).artifacts,
		mounted,
		plannerBase,
		base,
	};
}

function proposalPaths(files: unknown) {
	expect(Array.isArray(files)).toBe(true);
	if (!Array.isArray(files)) throw new Error("no proposal file list");
	return files.map((file: unknown) => {
		if (
			!file ||
			typeof file !== "object" ||
			!("path" in file) ||
			typeof file.path !== "string"
		)
			throw new Error("expected a proposal file reference");
		return file.path;
	});
}

test("publishes the kept proposals in planner order as Markdown files and a Masterclass value", async () => {
	const withReport = {
		...PROPOSAL,
		reports: ["The example omits the fallback name"],
		concerts: ["c-new", "c-report"],
	};
	const proposals = [
		withReport,
		{ ...PROPOSAL, title: "Record a second decision" },
		{ ...PROPOSAL, target: "docs/a\u0000b\u0000c.md" },
		{ ...PROPOSAL, target: `${"a".repeat(248)}é-tail` },
		{ ...PROPOSAL, target: "b".repeat(260) },
	];
	const { result, artifacts, mounted, plannerBase, base } =
		await performMasterclass(proposals, {
			lessons: NOTES,
			reports: REPORTS,
			backlog: BACKLOG,
		});
	expect(result.outcome).toBe("ok");
	expect(mounted.sort()).toEqual([BACKLOG, NOTES, REPORTS].sort());
	expect(plannerBase).toBe(base);
	expect(result.outputs?.masterclass).toEqual({
		proposals: [
			{ ...withReport, after: [] },
			{ ...PROPOSAL, title: "Record a second decision", after: [] },
			{ ...PROPOSAL, target: "docs/a\u0000b\u0000c.md", after: [] },
			{ ...PROPOSAL, target: `${"a".repeat(248)}é-tail`, after: [] },
			{ ...PROPOSAL, target: "b".repeat(260), after: [] },
		],
	});
	const paths = proposalPaths(result.outputs?.files);
	expect(paths.map((path) => basename(path))).toEqual([
		"01-docs-adr.md",
		"02-docs-adr.md",
		"03-docs-a-b-c.md.md",
		`04-${"a".repeat(248)}.md`,
		`05-${"b".repeat(249)}.md`,
	]);
	const markdown = paths.map((path) =>
		readFileSync(join(artifacts, path), "utf8"),
	);
	const [first, second] = markdown;
	expect(markdown.filter((file) => file.includes("7391"))).toEqual([]);
	for (const value of [
		withReport.title,
		withReport.target,
		withReport.body,
		...withReport.lessons,
		...withReport.reports,
		...withReport.concerts,
	])
		expect(first).toContain(value);
	expect(first?.toLowerCase().match(/\b[a-z]+\b/g)).toContain("enhancement");
	expect(second).toContain("Record a second decision");
});

test("publishes a proposal without a reports or backlog attachment or any after links", async () => {
	const { result, artifacts, mounted } = await performMasterclass([PROPOSAL]);
	expect(result.outcome).toBe("ok");
	expect(mounted).toEqual([NOTES]);
	expect(result.outputs?.masterclass).toEqual({
		proposals: [{ ...PROPOSAL, after: [] }],
	});
	const markdown = proposalPaths(result.outputs?.files).map((path) =>
		readFileSync(join(artifacts, path), "utf8"),
	);
	expect(markdown).toHaveLength(1);
	expect(markdown[0]).not.toContain("7391");
});

test("settles ok with no files when no proposal cites a fresh concert", async () => {
	const { result } = await performMasterclass([
		{ ...PROPOSAL, concerts: [] },
		{ ...PROPOSAL, concerts: ["c-old"] },
	]);
	expect(result).toMatchObject({
		outcome: "ok",
		outputs: { files: [], masterclass: { proposals: [] } },
	});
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
