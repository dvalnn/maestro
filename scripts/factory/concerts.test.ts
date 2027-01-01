import { describe, expect, test } from "bun:test";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Issue } from "../../.maestro/forge";
import {
	bumpNotesTour,
	busySlots,
	concertsBetween,
	isMasterclass,
	isPublish,
	isSlice,
	isStackReview,
	isTriage,
	listConcerts,
	startDigest,
	startMasterclass,
	startPublish,
	startRange,
	startSlice,
	startTriage,
} from "./concerts";
import { keeper } from "./keep";
import { landing } from "./land";
import { type Concert, maestro } from "./maestro";
import {
	BOT,
	fakeBumps,
	fakeForge,
	fakeLanding,
	fakeMaestro,
	fakeTools,
	MILESTONE,
	MILESTONE_ID,
	TOOL_DIRS,
	TREE_COMMIT,
} from "./test-support";
import type { Tick } from "./tick";

const GUIDANCE = "Address the newest instructions in the task.";

const MAIN = "main-sha";
const TREES = "/cache/maestro-factory/trees";
const issue: Issue = {
	number: 7,
	url: "https://forge.example/issues/7",
	title: "Greet by name",
	body: "",
	labels: [],
};

function setup({
	files = [] as string[],
	treeFails = false,
	concerts = [] as Concert[],
} = {}) {
	const landing = fakeLanding(
		treeFails ? "tree" : undefined,
		"bun install exited 1",
	);
	const maestro = fakeMaestro(concerts, {}, {});
	const forge = fakeForge([]);
	const tools = fakeTools();
	const said: string[] = [];
	const tick: Tick = {
		forge: forge.forge,
		maestro: maestro.maestro,
		landing: landing.landing,
		tools: tools.tools,
		lock: () => true,
		say: (line) => said.push(line),
		now: () => 0,
		bumps: fakeBumps().bumps,
		warn: (line) => said.push(line),
		has: (path) => files.includes(path),
		milestone: MILESTONE,
		milestoneId: MILESTONE_ID,
		codeSlots: 1,
		presets: ["stub", "xscout"],
		snapshotDir: "/run",
		workspaceCache: "/cache/maestro-factory",
		digestDir: "/data/digests",
		concerts: [],
		login: BOT,
		main: MAIN,
		closed: async () => [],
		keeper: keeper({
			maestro: maestro.maestro,
			say: (line) => said.push(line),
			warn: (line) => said.push(line),
		}),
	};
	return { tick, said, ...landing, ...maestro, ...forge, ...tools };
}
type Setup = ReturnType<typeof setup>;

const treeAt = (commit: string, file: string) =>
	join(TREES, commit, "maestro-tm", ".maestro", file);
const presets = (...kinds: string[]) =>
	[...kinds, "stub", "xscout"].flatMap((p) => ["--preset", p]);
const onPath = (dirs: string[]) => [
	"-c",
	`sandbox.path=${JSON.stringify(dirs)}`,
];
const pinned = (cut: string) => [
	...onPath(TOOL_DIRS),
	"-c",
	`target.base=${cut}`,
];
const NAMED = ["--tour", "v0.1.0.i7", "--title", "factory: Greet by name"];
const TRIAGE_INPUT = {
	text: "#7",
	backlog: "/run/backlog.md",
	sightings: "/run/sightings-i7.md",
	respec: true,
};
const triageFlags = (respec: string) => [
	"--issue",
	"#7",
	"--backlog",
	"/run/backlog.md",
	respec,
];
const FILES = { lessons: "l.md", reports: "r.md", backlog: "b.md" };
const REVIEW_INPUT = {
	request: "review it",
	base: "base0",
	head: "sha7",
	cut: "base0",
};
const BUILD_INPUT = { request: "build it", risk: "low" } as const;
const LANDED = "d".repeat(40);
const PUBLISH_INPUT = {
	commit: LANDED,
	risk: "low",
	files: { spec: "s.md", upheld: "u.md" },
} as const;

type Start = (t: Setup) => Promise<string | Error | undefined>;
const kinds = {
	triage: (t) => startTriage(t.tick, issue, TRIAGE_INPUT),
	slice: (t) => startSlice(t.tick, issue, BUILD_INPUT),
	review: (t) => startRange(t.tick, issue, REVIEW_INPUT, "review"),
	masterclass: (t) => startMasterclass(t.tick, FILES),
} satisfies Record<string, Start>;
const WHAT = {
	triage: "triage of #7",
	slice: "build of #7",
	review: "stack review of #7",
	masterclass: "masterclass",
};

describe("starting a concert", () => {
	const cases: [string, Start, string, string[]][] = [
		[
			"a fresh triage on main, under its preset",
			kinds.triage,
			MAIN,
			[
				"perform",
				treeAt(MAIN, "triage.ts"),
				...triageFlags("--respec"),
				...presets("triage"),
				...NAMED,
				...pinned(MAIN),
			],
		],
		[
			"a digest on main, on its day's tour, with the tick's presets after its own",
			(t) => startDigest(t.tick, "2027-01-02", "/run/day.json"),
			MAIN,
			[
				"perform",
				treeAt(MAIN, "digest.ts"),
				"--day",
				"/run/day.json",
				...presets("digest"),
				"--tour",
				"digest.2027-01-02",
				"--title",
				"factory: digest of 2027-01-02",
				...pinned(MAIN),
			],
		],
		[
			"a triage with nothing to respec",
			(t) => startTriage(t.tick, issue, { ...TRIAGE_INPUT, respec: false }),
			MAIN,
			[
				"perform",
				treeAt(MAIN, "triage.ts"),
				...triageFlags("--no-respec"),
				...presets("triage"),
				...NAMED,
				...pinned(MAIN),
			],
		],
		[
			"a fresh slice on main, under its triaged risk",
			kinds.slice,
			MAIN,
			[
				"perform",
				treeAt(MAIN, "slice.ts"),
				"--request",
				"build it",
				"--revises",
				"",
				...presets("low"),
				...NAMED,
				...pinned(MAIN),
			],
		],
		[
			"a publish of a landed commit, in main's tree, cut at it, over the build's files, claims, runs and contract, under the triaged risk",
			(t) =>
				startPublish(t.tick, issue, {
					...PUBLISH_INPUT,
					files: { ...PUBLISH_INPUT.files, review: "v.md", brief: "{}" },
					claims: "P1 a",
					runs: "H1 b",
					contract: "the --json flag",
				}),
			MAIN,
			[
				"perform",
				treeAt(MAIN, "publish.ts"),
				"--revs",
				`${LANDED}^!`,
				"--spec",
				"s.md",
				"--upheld",
				"u.md",
				"--review",
				"v.md",
				"--brief",
				"{}",
				"--claims",
				"P1 a",
				"--runs",
				"H1 b",
				"--contract",
				"the --json flag",
				...presets("low"),
				...NAMED,
				...pinned(LANDED),
			],
		],
		[
			"a publish with no review, brief, claims, runs or contract, which it leaves out",
			(t) => startPublish(t.tick, issue, PUBLISH_INPUT),
			MAIN,
			[
				"perform",
				treeAt(MAIN, "publish.ts"),
				"--revs",
				`${LANDED}^!`,
				"--spec",
				"s.md",
				"--upheld",
				"u.md",
				...presets("low"),
				...NAMED,
				...pinned(LANDED),
			],
		],
		[
			"a slice whose risk label overrides the triaged risk",
			(t) =>
				startSlice(t.tick, { ...issue, labels: ["risk/high"] }, BUILD_INPUT),
			MAIN,
			[
				"perform",
				treeAt(MAIN, "slice.ts"),
				"--request",
				"build it",
				"--revises",
				"",
				...presets("high"),
				...NAMED,
				...pinned(MAIN),
			],
		],
		[
			"a slice revision, in main's tree, cut at and revising its base",
			(t) =>
				startSlice(t.tick, issue, { ...BUILD_INPUT, revisionBase: "rev1" }),
			MAIN,
			[
				"perform",
				treeAt(MAIN, "slice.ts"),
				"--request",
				"build it",
				"--revises",
				"rev1^!",
				...presets("low"),
				...NAMED,
				...pinned("rev1"),
			],
		],
		[
			"a stack review, in main's tree, its lane cut at the epic's base",
			kinds.review,
			MAIN,
			[
				"perform",
				treeAt(MAIN, "review.ts"),
				"--request",
				"review it",
				"--revs",
				"base0..sha7",
				...presets("high"),
				...NAMED,
				...pinned("base0"),
			],
		],
		[
			"a masterclass on main, under the triage preset",
			kinds.masterclass,
			MAIN,
			[
				"perform",
				treeAt(MAIN, "masterclass.ts"),
				"--lessons",
				"l.md",
				"--reports",
				"r.md",
				"--backlog",
				"b.md",
				...presets("triage"),
				"--tour",
				"v0.1.0.masterclass",
				"--title",
				"factory: masterclass",
				...pinned(MAIN),
			],
		],
	];
	test.each(cases)("performs %s", async (_, start, commit, argv) => {
		const t = setup();
		expect(await start(t)).toBe("started");
		expect(t.trees).toEqual([commit]);
		expect(t.cwds).toEqual([join(TREES, commit, "maestro-tm")]);
		const starts = t.starts.map((args) => {
			if (!argv[1]?.endsWith("triage.ts")) return args;
			const at = args.indexOf("--sightings");
			expect(at).toBeGreaterThanOrEqual(0);
			expect(args[at + 1]).toBe("/run/sightings-i7.md");
			return [...args.slice(0, at), ...args.slice(at + 2)];
		});
		expect(starts).toEqual([argv]);
	});

	test("adds the area preset between the risk's and the tick's, only when the repo has its file", async () => {
		const labelled = { ...issue, labels: ["area/cli"] };
		const t = setup({ files: [".maestro/presets/area-cli.yaml"] });
		await startSlice(t.tick, labelled, BUILD_INPUT);
		expect(t.starts[0]?.slice(6, 14)).toEqual(presets("low", "area-cli"));
		const bare = setup();
		await startSlice(bare.tick, labelled, BUILD_INPUT);
		expect(bare.starts[0]?.slice(6, 12)).toEqual(presets("low"));
	});

	test("a masterclass keeps what maestro printed in the tick's directory", async () => {
		const t = setup();
		await startMasterclass(t.tick, FILES);
		expect(t.logs).toEqual(["/run/masterclass.log"]);
	});

	test("an encore continues its concert in the tree of its commit, still pinning its cut", async () => {
		const t = setup();
		await startTriage(t.tick, issue, { ...TRIAGE_INPUT, encore: "c0" });
		await startSlice(t.tick, issue, {
			...BUILD_INPUT,
			encore: "c1",
			revisionBase: "rev1",
		});
		expect(t.trees).toEqual([TREE_COMMIT, TREE_COMMIT]);
		expect(t.cwds).toEqual([
			join(TREES, TREE_COMMIT, "maestro-tm"),
			join(TREES, TREE_COMMIT, "maestro-tm"),
		]);
		expect(t.starts.map((a) => a.slice(0, 3))).toEqual([
			["encore", "c0", GUIDANCE],
			["encore", "c1", GUIDANCE],
		]);
		expect(t.starts.map((a) => a.slice(-4))).toEqual([
			pinned(MAIN),
			pinned("rev1"),
		]);
		expect(t.starts.flat()).not.toContain("--preset");
	});

	test("gives each concert, an encore too, the tools its own cut pins", async () => {
		const t = setup();
		t.sources["rev1:mise.toml"] = "old pins";
		t.sources[`${MAIN}:mise.toml`] = "new pins";
		t.pinned["old pins"] = ["/old/bun", "/old/just"];
		t.pinned["new pins"] = ["/new/bun", "/new/just"];
		await startSlice(t.tick, issue, BUILD_INPUT);
		await startSlice(t.tick, issue, {
			...BUILD_INPUT,
			encore: "c1",
			revisionBase: "rev1",
		});
		expect(t.starts.map((a) => a.slice(-4, -2))).toEqual([
			onPath(["/new/bun", "/new/just"]),
			onPath(["/old/bun", "/old/just"]),
		]);
	});

	test("a pinned tool that cannot be had halts as a refused start and starts nothing", async () => {
		const t = setup();
		t.refuseTools("mise install bun@1.5.0 exited 1");
		expect(await kinds.slice(t)).toBeUndefined();
		expect(t.starts).toEqual([]);
		expect(t.writes).toEqual([
			"file #100 Tour manager halted: build of #7 did not start: maestro-tm:halt",
		]);
		expect(t.find(100).body).toContain("mise install bun@1.5.0 exited 1");
	});

	test("a triage encore leaves sightings and presets to its recorded params and config", async () => {
		for (const input of [
			{ ...TRIAGE_INPUT, encore: "c0" },
			{ text: "#7", backlog: "/run/backlog.md", respec: true, encore: "c0" },
		]) {
			const t = setup();
			await startTriage(t.tick, issue, input);
			expect(t.starts).toEqual([
				[
					"encore",
					"c0",
					GUIDANCE,
					...triageFlags("--respec"),
					...NAMED,
					...pinned(MAIN),
				],
			]);
		}
	});

	test.each([
		["names no commit", `${TREES}/not-a-commit/.maestro`, "not-a-commit"],
		[
			"is at a commit the repository lacks",
			`${TREES}/${TREE_COMMIT}/.maestro`,
			"does not have",
		],
	])("an encore whose tree %s halts without starting", async (_, dir, text) => {
		const t = setup();
		t.moduleDirById.c0 = dir;
		t.unknown.add(TREE_COMMIT);
		expect(
			await startTriage(t.tick, issue, { ...TRIAGE_INPUT, encore: "c0" }),
		).toBeUndefined();
		expect(t.trees).toEqual([]);
		expect(t.starts).toEqual([]);
		expect(t.writes).toEqual([
			"file #100 Tour manager halted: triage of #7 did not start: maestro-tm:halt",
		]);
		expect(t.find(100).body).toContain(text);
		expect(t.find(100).body).toContain("Start a fresh concert");
	});

	test.each([
		["a fresh concert", TRIAGE_INPUT],
		["an encore", { ...TRIAGE_INPUT, encore: "c0" }],
	])(
		"%s whose tree cannot be made fails the tick, with no halt and no start",
		async (_, input) => {
			const t = setup({ treeFails: true });
			await expect(startTriage(t.tick, issue, input)).rejects.toThrow(
				"bun install exited 1",
			);
			expect(t.starts).toEqual([]);
			expect(t.writes).toEqual([]);
		},
	);

	test.each(Object.entries(kinds))(
		"a refused %s files a halt issue and returns no id",
		async (kind, start) => {
			const t = setup();
			t.refuse("maestro: no such preset");
			expect(await start(t)).toBeUndefined();
			expect(t.starts).toEqual([]);
			const title = `Tour manager halted: ${WHAT[kind as keyof typeof WHAT]} did not start`;
			expect(t.writes).toEqual([`file #100 ${title}: maestro-tm:halt`]);
			expect(t.find(100).body).toContain("maestro: no such preset");
		},
	);

	test("a refused publish gives the refusal and files no halt issue", async () => {
		const t = setup();
		t.refuse("maestro: no such preset");
		const refusal = await startPublish(t.tick, issue, PUBLISH_INPUT);
		expect(refusal).toEqual(new Error("maestro: no such preset"));
		expect(t.writes).toEqual([]);
	});
});

test("a start keeps the trees of the running concerts, of any kind, and not those of settled ones", async () => {
	const busy = "a".repeat(40);
	const done = "b".repeat(40);
	const publishing = "f".repeat(40);
	const t = setup({
		concerts: [
			{
				id: "run",
				tour: MILESTONE,
				status: "running",
				pack: "slice",
				composition: "slice",
			},
			{
				id: "pub",
				tour: MILESTONE,
				status: "running",
				pack: "publish",
				composition: "publish",
			},
			{
				id: "old",
				tour: MILESTONE,
				status: "ok",
				pack: "triage",
				composition: "triage",
			},
		],
	});
	t.moduleDirById.run = `${TREES}/${busy}/.maestro`;
	t.moduleDirById.pub = `${TREES}/${publishing}/.maestro`;
	t.moduleDirById.old = `${TREES}/${done}/.maestro`;
	await startTriage(t.tick, issue, TRIAGE_INPUT);
	t.moduleDirById.c0 = `${TREES}/${done}/.maestro`;
	await startTriage(t.tick, issue, { ...TRIAGE_INPUT, encore: "c0" });
	expect(t.kept).toEqual([
		[busy, publishing],
		[busy, publishing],
	]);
});

type RecordRow = Concert & { dir?: string; error?: string };

// The start seam uses the real reader and landing; only the maestro process and forge are external boundaries.
function treeFixture() {
	const home = mkdtempSync(join(tmpdir(), "factory-start-"));
	const repo = join(home, "repo");
	const cache = join(home, "cache");
	const root = join(cache, "trees");
	const bin = join(home, "maestro");
	const records = join(home, "records.json");
	const calls = join(home, "calls");
	const command = (cwd: string, ...args: string[]) => {
		const result = Bun.spawnSync(args, {
			cwd,
			env: {
				...process.env,
				JJ_USER: "Owner",
				JJ_EMAIL: "owner@example.com",
				JJ_CONFIG: "",
			},
		});
		if (result.exitCode !== 0) throw new Error(result.stderr.toString());
		return result.stdout.toString().trim();
	};
	command(home, "mkdir", repo);
	command(repo, "jj", "git", "init");
	writeFileSync(
		join(repo, "package.json"),
		'{"name":"fixture","private":true}\n',
	);
	command(repo, "bun", "install");
	const commits: string[] = [];
	for (let i = 0; i < 6; i++) {
		writeFileSync(join(repo, "version"), `${i}\n`);
		command(repo, "jj", "commit", "-m", `version ${i}`);
		commits.push(
			command(repo, "jj", "log", "-r", "@-", "--no-graph", "-T", "commit_id"),
		);
	}
	writeFileSync(
		bin,
		`#!${process.execPath}
const fs = require('node:fs');
const text = fs.readFileSync(${JSON.stringify(records)}, 'utf8');
const rows = JSON.parse(text);
const args = process.argv.slice(2);
if (args[0] === 'ls') {
  // The running listing is the only \`ls\` the start makes; any other fails, so a new call shows up in the tests.
  if (JSON.stringify(args) !== '["ls","--status","running","--all","--json"]') { console.error('unexpected ls ' + args.slice(1).join(' ')); process.exit(1); }
  if (rows === null) { console.log(JSON.stringify({ok:false,error:'listing unavailable'})); process.exit(1); }
  process.stdout.write(text);
} else if (args[0] === 'config') {
  const row = rows?.find(r => r.id === args[1]);
  console.log(JSON.stringify(row?.error ? {ok:false,error:row.error} : {values:[],moduleDir:row?.dir}));
  if (row?.error) process.exit(1);
} else if (args[0] === 'perform') {
  fs.writeFileSync(${JSON.stringify(calls)}, JSON.stringify({cwd:process.cwd(),args}));
  console.log(JSON.stringify({id:'started'}));
}
`,
	);
	chmodSync(bin, 0o755);
	const t = setup();
	t.tick.workspaceCache = cache;
	t.tick.main = commits[5] ?? "";
	t.tick.maestro = maestro(bin);
	t.tick.landing = landing(repo, {
		login: BOT,
		name: BOT,
		email: "bot@example.com",
	});
	return { home, root, commits, records, calls, t };
}

async function existingTrees(f: ReturnType<typeof treeFixture>, count: number) {
	const kept: string[] = [];
	for (const commit of f.commits.slice(0, count)) {
		await f.t.tick.landing.tree(commit, f.root, kept);
		kept.push(commit);
	}
}

const row = (
	id: string,
	pack: string,
	dir: string,
	status = "running",
): RecordRow => ({
	id,
	pack,
	composition: pack,
	status,
	tour: "v0.2.0.i1",
	dir,
});

test("a start keeps every milestone's running factory trees and removes settled trees", async () => {
	const f = treeFixture();
	try {
		await existingTrees(f, 5);
		const dirs = f.commits.map((c) => join(f.root, c, ".maestro"));
		// The settled tree, of commit 4, is one no listed row keeps.
		const rows = [
			row("last-slice", "slice", dirs[0] ?? ""),
			row("triage", "triage", dirs[1] ?? ""),
			row("review", "review", dirs[2] ?? ""),
			{
				...row("masterclass", "masterclass", dirs[3] ?? ""),
				tour: "v0.2.0.masterclass",
			},
			{ ...row("unrelated", "other", ""), error: "unrelated record is broken" },
		];
		writeFileSync(f.records, JSON.stringify(rows));
		expect(
			await startTriage(f.t.tick, issue, TRIAGE_INPUT).catch(() => undefined),
		).toBe("started");
		expect(readdirSync(f.root).sort()).toEqual(
			[...f.commits.slice(0, 4), f.t.tick.main].sort(),
		);
	} finally {
		rmSync(f.home, { recursive: true, force: true });
	}
});

test("a running concert outside the root does not save a same-named tree", async () => {
	const f = treeFixture();
	try {
		await existingTrees(f, 1);
		const outside = join(f.home, "elsewhere", f.commits[0] ?? "", ".maestro");
		writeFileSync(
			f.records,
			JSON.stringify([
				{ ...row("manual", "slice", outside), tour: `${MILESTONE}.i1` },
			]),
		);
		expect(
			await startTriage(f.t.tick, issue, TRIAGE_INPUT).catch(() => undefined),
		).toBe("started");
		expect(readdirSync(f.root)).toEqual([f.t.tick.main]);
	} finally {
		rmSync(f.home, { recursive: true, force: true });
	}
});

test("an unreadable running concert leaves all trees, logs its reason and still starts", async () => {
	const f = treeFixture();
	try {
		await existingTrees(f, 2);
		const half = join(f.root, f.commits[5] ?? "", "half");
		mkdirSync(join(f.root, f.commits[5] ?? ""));
		writeFileSync(half, "unfinished");
		writeFileSync(
			f.records,
			JSON.stringify([
				{
					...row("broken", "slice", ""),
					tour: `${MILESTONE}.i1`,
					error: "snapshot does not compose",
				},
				{
					...row(
						"healthy",
						"triage",
						join(f.root, f.commits[0] ?? "", ".maestro"),
					),
					tour: `${MILESTONE}.i2`,
				},
			]),
		);
		expect(
			await startTriage(f.t.tick, issue, TRIAGE_INPUT).catch(() => undefined),
		).toBe("started");
		expect(readdirSync(f.root).sort()).toEqual(
			[...f.commits.slice(0, 2), f.t.tick.main].sort(),
		);
		const matching = f.t.said.filter(
			(line) =>
				line.includes("broken") && line.includes("snapshot does not compose"),
		);
		expect(matching).toHaveLength(1);
		expect(matching[0]).not.toContain("\n");
		expect(existsSync(half)).toBe(false);
		expect(existsSync(f.calls)).toBe(true);
		expect(JSON.parse(readFileSync(f.calls, "utf8")).cwd).toBe(
			join(f.root, f.commits[5] ?? "", "maestro-tm"),
		);
		expect(f.t.writes).toEqual([]);
	} finally {
		rmSync(f.home, { recursive: true, force: true });
	}
});

test("a multiline read failure is logged on one line", async () => {
	const f = treeFixture();
	try {
		writeFileSync(
			f.records,
			JSON.stringify([
				{ ...row("broken", "slice", ""), error: "first line\nsecond line" },
			]),
		);
		await startTriage(f.t.tick, issue, TRIAGE_INPUT).catch(() => undefined);
		const lines = f.t.said.filter((l) => l.includes("broken"));
		expect(lines).toHaveLength(1);
		expect(lines[0]).toContain("first line second line");
	} finally {
		rmSync(f.home, { recursive: true, force: true });
	}
});

test("a running concert recorded through a symlink to the cache, or deeper in its tree, keeps its tree", async () => {
	const f = treeFixture();
	try {
		await existingTrees(f, 3);
		const link = join(f.home, "link");
		symlinkSync(join(f.home, "cache"), link);
		writeFileSync(
			f.records,
			JSON.stringify([
				row(
					"linked",
					"slice",
					join(link, "trees", f.commits[0] ?? "", ".maestro"),
				),
				row("nested", "triage", join(f.root, f.commits[1] ?? "", "a", "b")),
			]),
		);
		await startTriage(f.t.tick, issue, TRIAGE_INPUT).catch(() => undefined);
		expect(readdirSync(f.root).sort()).toEqual(
			[...f.commits.slice(0, 2), f.t.tick.main].sort(),
		);
	} finally {
		rmSync(f.home, { recursive: true, force: true });
	}
});

test("a running concert recorded by its real path keeps its tree when the cache is reached through a symlink", async () => {
	const f = treeFixture();
	try {
		await existingTrees(f, 2);
		const link = join(f.home, "link");
		symlinkSync(join(f.home, "cache"), link);
		f.t.tick.workspaceCache = link;
		writeFileSync(
			f.records,
			JSON.stringify([
				row("real", "slice", join(f.root, f.commits[0] ?? "", ".maestro")),
			]),
		);
		await startTriage(f.t.tick, issue, TRIAGE_INPUT).catch(() => undefined);
		expect(readdirSync(f.root).sort()).toEqual(
			[f.commits[0] ?? "", f.t.tick.main].sort(),
		);
	} finally {
		rmSync(f.home, { recursive: true, force: true });
	}
});

test("a failed running concert listing makes no tree and files no halt", async () => {
	const f = treeFixture();
	try {
		writeFileSync(f.records, "null");
		await expect(startTriage(f.t.tick, issue, TRIAGE_INPUT)).rejects.toThrow(
			"listing unavailable",
		);
		expect(existsSync(f.root)).toBe(false);
		expect(existsSync(f.calls)).toBe(false);
		expect(f.t.writes).toEqual([]);
	} finally {
		rmSync(f.home, { recursive: true, force: true });
	}
});

describe("recognising a concert", () => {
	const concert = (pack: string, tour?: string) => ({
		id: "c",
		status: "ok",
		pack,
		composition: pack,
		tour,
	});

	test("tells each kind by its pack and composition", () => {
		const kinds = [
			["triage", isTriage],
			["slice", isSlice],
			["review", isStackReview],
			["publish", isPublish],
		] as const;
		expect(kinds.map(([, is]) => kinds.map(([p]) => is(concert(p))))).toEqual(
			kinds.map(([pack]) => kinds.map(([p]) => p === pack)),
		);
		expect(
			kinds.map(([pack, is]) => is({ ...concert(pack), composition: "other" })),
		).toEqual(kinds.map(() => false));
	});

	test("takes a masterclass only on its milestone's tour", () => {
		const mine = concert("masterclass", `${MILESTONE}.masterclass`);
		expect(isMasterclass(mine, MILESTONE)).toBe(true);
		expect(isMasterclass(mine, "v0.2.0")).toBe(false);
		expect(isMasterclass(concert("triage", mine.tour), MILESTONE)).toBe(false);
	});
});

describe("the busy slots", () => {
	const running = (pack: string): Concert => ({
		id: "c1",
		status: "running",
		pack,
		composition: pack,
	});

	test.each([
		["slice", { code: true, second: false }],
		["review", { code: true, second: false }],
		["restack", { code: true, second: false }],
		["triage", { code: false, second: true }],
		["publish", { code: false, second: true }],
		["masterclass", { code: false, second: true }],
	])("a running %s fills its slot", (pack, slots) => {
		expect(busySlots([running(pack)], 1)).toEqual(slots);
	});

	test.each([
		[["slice"], false],
		[["slice", "restack"], true],
	])("with two code slots, running %j leaves it busy: %p", (packs, code) => {
		expect(busySlots(packs.map(running), 2).code).toBe(code);
	});

	test("a settled concert fills no slot", () => {
		expect(busySlots([{ ...running("slice"), status: "ok" }], 1)).toEqual({
			code: false,
			second: false,
		});
	});
});

describe("listing a milestone's concerts", () => {
	test("orders concerts with the same start time by descending id, as maestro does", async () => {
		const slice: Concert = {
			id: "a1",
			status: "ok",
			pack: "slice",
			composition: "slice",
			tour: `${MILESTONE}.i7`,
			startedAt: 5,
		};
		const triage: Concert = {
			...slice,
			id: "b2",
			status: "running",
			pack: "triage",
			composition: "triage",
		};
		const publish: Concert = {
			...slice,
			id: "c3",
			pack: "publish",
			composition: "publish",
		};
		const { maestro } = fakeMaestro([slice, triage, publish], {}, {});
		const listed = await listConcerts(maestro, MILESTONE);
		expect(listed.map((c) => c.id)).toEqual(["c3", "b2", "a1"]);
	});
});

test("a started ticket concert is marked to keep, a masterclass is not", async () => {
	const t = setup();
	await startTriage(t.tick, issue, TRIAGE_INPUT);
	await startMasterclass(t.tick, FILES);
	expect(t.marks).toEqual(["keep started"]);
});

test("a started concert that cannot be marked is still the ticket's, with no halt", async () => {
	const t = setup();
	t.unmarkable.add("started");
	expect(await startTriage(t.tick, issue, TRIAGE_INPUT)).toBe("started");
	expect(t.writes).toEqual([]);
	expect(() => t.tick.keeper.check()).toThrow("started");
});

test("the concerts of a span are the factory kinds' on the tour manager's tours, started or settled in it", async () => {
	const on = (id: string, over: Partial<Concert> = {}): Concert => ({
		id,
		status: "ok",
		pack: "slice",
		composition: "slice",
		tour: "v0.1.0.i7",
		startedAt: 10,
		settledAt: 30,
		...over,
	});
	const { maestro } = fakeMaestro(
		[
			on("ticket"),
			on("master", {
				pack: "masterclass",
				composition: "masterclass",
				tour: `${MILESTONE}.masterclass`,
			}),
			on("notes", {
				pack: "bump-notes",
				composition: "bump-notes",
				tour: bumpNotesTour(MILESTONE, "k"),
			}),
			on("digest", {
				pack: "digest",
				composition: "digest",
				tour: "digest.2027-01-02",
			}),
			on("settled", { startedAt: 1, settledAt: 10 }),
			on("before", { startedAt: 1, settledAt: 9 }),
			on("after", { startedAt: 20, settledAt: 25 }),
			on("bench-milestone", { tour: "bench.i7" }),
			on("replay", { tour: "bench.main.i7" }),
			on("hand", { tour: "mine" }),
			on("landing", { pack: "landing-check", composition: "landing-check" }),
		],
		{},
		{},
	);
	const found = await concertsBetween(maestro, 10, 20);
	expect(found.map((c) => c.id).sort()).toEqual([
		"bench-milestone",
		"digest",
		"landing",
		"master",
		"notes",
		"settled",
		"ticket",
	]);
});
