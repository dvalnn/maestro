import { afterAll, describe, expect, test } from "bun:test";
import {
	linkSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { isTourSlug } from "@maestro/core";
import { transcript } from "@maestro/transcript";
import { begin, enter, finish, lockBump, type Outcome } from "./bump-runs";
import { tick } from "./index";
import type { Result } from "./maestro";
import {
	BOT,
	fakeBumps,
	fakeForge,
	fakeLanding,
	fakeMaestro,
	fakeTools,
	MILESTONE,
	MILESTONE_ID,
	type Recorded,
	type Stored,
} from "./test-support";

// Seam: one tick over an open Renovate PR, with real run folders and the bump itself at the process boundary.
const root = mkdtempSync(join(tmpdir(), "factory-bumps-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const NOW = Date.UTC(2026, 11, 10);
const PR = 41;
const BRANCH = "renovate/pi-1.x";
const HEAD = "a".repeat(40);
const MOVED = "b".repeat(40);

const NOTES = "### Release Notes\n\n### [`v1.12.0`](x)\n\nA quiet mode.";
const BODY = `| pi | \`1.11.0\` -> \`1.12.0\` |\n\n${NOTES}\n\n### Configuration\n\nRebasing: never.`;

const ticket: Stored = {
	number: 7,
	url: "https://forge.example/issues/7",
	title: "Greet by name",
	body: "Make greet.sh greet by name.",
	labels: ["kind/enhancement", "state/needs-triage"],
	milestone: MILESTONE_ID,
	open: true,
	comments: [],
};

function setup({
	issues = [] as Stored[],
	milestone = MILESTONE,
	body = BODY,
	base = "main",
	fork = undefined as true | undefined,
	age = (3 * DAY) as number | null,
} = {}) {
	const pr: Stored = {
		number: PR,
		url: `https://forge.example/pulls/${PR}`,
		title: "Update dependency pi to v1.12.0",
		body,
		labels: [],
		open: false,
		comments: [],
	};
	const landing = fakeLanding();
	const forge = fakeForge([pr, ...issues], undefined, [], milestone);
	const concerts: Recorded[] = [];
	const results: Record<string, Result> = {};
	const maestro = fakeMaestro(concerts, results, {});
	const tools = fakeTools();
	const bumps = fakeBumps();
	const cache = mkdtempSync(join(root, "cache-"));
	const run = { cache, harness: "pi" as const, commit: HEAD };
	const pull = {
		number: PR,
		title: pr.title,
		body,
		head: BRANCH,
		sha: HEAD,
		base,
		additions: 1,
		deletions: 1,
		files: 1,
		fork,
	};
	forge.pulls.push(pull);
	tools.releases.push({
		version: "1.12.0",
		published: age === null ? undefined : NOW - age,
	});
	landing.sources["sha-main:mise.toml"] = '[tools]\npi = "1.11.0"\n';
	for (const commit of [HEAD, MOVED])
		landing.sources[`${commit}:mise.toml`] = '[tools]\npi = "1.12.0"\n';
	const said: string[] = [];
	const snapshotDir = join(cache, "snapshots");
	mkdirSync(snapshotDir);
	const ticked = (routeOnly = false) =>
		tick(
			{
				forge: forge.forge,
				maestro: maestro.maestro,
				landing: landing.landing,
				tools: tools.tools,
				bumps: bumps.bumps,
				now: () => NOW,
				lock: () => true,
				say: (line) => said.push(line),
				warn: (line) => said.push(line),
				has: () => false,
			},
			{
				milestone,
				presets: [],
				codeSlots: 1,
				snapshotDir,
				workspaceCache: cache,
				digestDir: join(cache, "digests"),
				routeOnly,
			},
		);
	return {
		...forge,
		...maestro,
		...bumps,
		landing,
		concerts,
		said,
		run,
		pull,
		pr,
		releases: tools.releases,
		ticked,
		ended(step: string, outcome?: Outcome, ago = MINUTE) {
			begin(run, NOW - ago);
			enter(run, step);
			if (outcome) finish(run, outcome);
		},
		// What became of the read the last tick started.
		read(status: string, result?: Omit<Result, "status">, onTour?: string) {
			const kind = { pack: "bump-notes", composition: "bump-notes" };
			const args = maestro.starts.at(-1) ?? [];
			const tour =
				onTour ?? args[args.indexOf("--tour") + 1] ?? `${milestone}.n0`;
			concerts.splice(0, 1, { id: "started", status, tour, ...kind });
			if (result) results.started = { status, ...result };
		},
		commits: () => bumps.bumped.map((r) => r.commit),
		comments: (about: RegExp) =>
			pr.comments.map((c) => c.body).filter((b) => about.test(b)),
		started: () => maestro.starts.map((args) => basename(args[1] ?? "")).sort(),
	};
}

const ABOUT_RUN = /^<!-- maestro-tm-bump -->/;
const ABOUT_NOTES = /^<!-- maestro-tm-bump-notes pi 1\.12\.0 -->/;

const failed: Outcome = {
	outcome: "failed",
	step: "run the live tests",
	text: "2 fail\n<!-- x -->",
};

describe("the bump of a harness PR", () => {
	test("starts once per commit that Renovate pushes, while the tick goes on to start a concert", async () => {
		const t = setup({ issues: [ticket] });
		await t.ticked();
		expect(t.started()).toEqual(["bump-notes.ts"]);
		await t.ticked();
		expect(t.commits()).toEqual([HEAD]);
		t.pull.sha = MOVED;
		await t.ticked();
		expect(t.commits()).toEqual([HEAD, MOVED]);
	});

	test("does not keep the tick from triage when its PR cannot be read", async () => {
		const t = setup({ issues: [ticket] });
		delete t.landing.sources[`${HEAD}:mise.toml`];
		await t.ticked();
		expect(t.started()).toEqual(["triage.ts"]);
		expect(t.said.join("\n")).toContain(`PR #${PR} of pi: `);
	});

	test.each([
		["is younger than 3 days", { age: 3 * DAY - 1 }],
		["has no publish date", { age: null }],
	])("does not start for a release that %s", async (_, options) => {
		const t = setup(options);
		await t.ticked();
		expect(t.commits()).toEqual([]);
	});

	test("leaves alone a PR from a fork, one to another base and one that moves no pin", async () => {
		const same = setup();
		same.landing.sources["sha-main:mise.toml"] = '[tools]\npi = "1.12.0"\n';
		for (const t of [setup({ fork: true }), setup({ base: "next" }), same]) {
			await t.ticked();
			expect(t.commits()).toEqual([]);
			expect(t.starts).toEqual([]);
			expect(t.pr.comments).toEqual([]);
		}
	});

	test("starts one of two PRs of a harness, and none while a bump of it holds the lock", async () => {
		const t = setup();
		t.pulls.push({ ...t.pull, head: "renovate/pi-2.x", sha: MOVED });
		const free = lockBump(t.run);
		await t.ticked();
		expect(t.commits()).toEqual([]);
		free?.();
		await t.ticked();
		expect(t.commits()).toEqual([HEAD]);
	});

	test("a failure is told once with its step and output, and is not tried again", async () => {
		const t = setup();
		t.ended("run the live tests", failed);
		await t.ticked();
		await t.ticked();
		const told = t.comments(ABOUT_RUN);
		expect(told).toHaveLength(1);
		expect(told[0]).toContain("`run the live tests`");
		expect(told[0]).toContain(HEAD);
		expect(told[0]).toContain("2 fail\n<! -- x -->");
		expect(t.commits()).toEqual([]);
	});

	test("a run with no result counts as running for its first minute or while it holds the lock, then as failed at its last step", async () => {
		const t = setup();
		t.ended("install the release", undefined, MINUTE - 1);
		await t.ticked();
		expect(t.comments(ABOUT_RUN)).toEqual([]);
		t.ended("install the release");
		const free = lockBump(t.run);
		await t.ticked();
		expect(t.comments(ABOUT_RUN)).toEqual([]);
		free?.();
		await t.ticked();
		const told = t.comments(ABOUT_RUN);
		expect(told).toHaveLength(1);
		expect(told[0]).toContain("`install the release`");
		expect(t.commits()).toEqual([]);
	});

	test("a run whose PR moved is no failure, and the new head gets its own", async () => {
		const t = setup();
		t.ended("push the commit", failed);
		// It moves after the tick listed it, so the list still gives the old head.
		const { head } = t.forge;
		t.forge.head = async (branch) => (branch === BRANCH ? MOVED : head(branch));
		await t.ticked();
		expect(t.comments(ABOUT_RUN)).toEqual([]);
		expect(t.commits()).toEqual([]);
		t.pull.sha = MOVED;
		await t.ticked();
		expect(t.comments(ABOUT_RUN)).toEqual([]);
		expect(t.commits()).toEqual([MOVED]);
	});

	test("a run that ended because the PR moved is started again when the PR is back at its commit", async () => {
		const t = setup();
		t.ended("fetch the PR", { outcome: "moved" });
		await t.ticked();
		expect(t.commits()).toEqual([HEAD]);
	});
});

describe("a tested harness PR", () => {
	const tested = () => {
		const t = setup();
		t.pull.sha = MOVED;
		t.signed.add(MOVED);
		return t;
	};

	test("is held once, never armed, though its run confirmed no push", async () => {
		const t = tested();
		t.ended("push the commit", failed);
		await t.ticked();
		await t.ticked();
		const told = t.comments(ABOUT_RUN);
		expect(told).toHaveLength(1);
		expect(told[0]).not.toContain("push the commit");
		expect(t.commits()).toEqual([]);
		expect(t.writes.filter((w) => /^(arm|push)/.test(w))).toEqual([]);
	});

	test("is told as held again once a failure was told after the first hold", async () => {
		const t = tested();
		await t.ticked();
		t.pull.sha = HEAD;
		t.ended("run the live tests", failed);
		await t.ticked();
		t.pull.sha = MOVED;
		await t.ticked();
		const told = t.comments(ABOUT_RUN);
		expect(told).toHaveLength(3);
		expect(told[2]).toBe(told[0] ?? "");
	});

	test("counts as untested when its signed commit is not the only one past main", async () => {
		const t = tested();
		t.landing.behind.add("sha-main");
		await t.ticked();
		expect(t.comments(ABOUT_RUN)).toEqual([]);
		expect(t.commits()).toEqual([MOVED]);
	});

	test("is rebased when main moves past it, and stays held with no new bump", async () => {
		const t = tested();
		t.landing.behind.add(MOVED);
		t.signed.add(`rebased-${MOVED}`);
		t.landing.sources[`rebased-${MOVED}:mise.toml`] =
			'[tools]\npi = "1.12.0"\n';
		await t.ticked();
		await t.ticked();
		const pushes = t.writes.filter((w) => w.startsWith("push"));
		expect(pushes).toHaveLength(1);
		expect(pushes[0]).toStartWith(`push rebased-${MOVED} as ${BRANCH} `);
		expect(t.landing.steps.at(-1)).toStartWith("close ");
		expect(t.comments(ABOUT_RUN)).toHaveLength(1);
		expect(t.commits()).toEqual([]);
		expect(t.writes.filter((w) => w.startsWith("arm"))).toEqual([]);
	});

	test("is left for Renovate when the rebase conflicts", async () => {
		const t = tested();
		t.landing.behind.add(MOVED);
		t.landing.rebasing.add(MOVED);
		await t.ticked();
		expect(t.writes.filter((w) => w.startsWith("push"))).toEqual([]);
		expect(t.landing.steps.at(-1)).toStartWith("close ");
		expect(t.commits()).toEqual([]);
	});

	test("keeps a head that moves during the rebase", async () => {
		const t = tested();
		t.landing.behind.add(MOVED);
		const { rebase } = t.landing.landing;
		t.landing.landing.rebase = async (...args) => {
			t.pull.sha = HEAD;
			return rebase(...args);
		};
		await t.ticked();
		expect(t.writes.filter((w) => w.startsWith("push"))).toEqual([]);
		expect(t.pull.sha).toBe(HEAD);
	});
});

describe("the release notes of a harness PR", () => {
	const answer = {
		owner: ["1.12.0 drops `--quiet`.\nThe adapter passes it."],
		adopt: ["<!-- a new event"],
		unread: ["1.11.1"],
	};

	test("are read once, with each release the PR brings and the notes alone", async () => {
		const t = setup();
		for (const version of ["1.11.0", "1.13.0", "1.12.0-rc.1", "1.11.10"])
			t.releases.push({ version });
		t.releases.push({ version: "1.11.2" });
		await t.ticked();
		expect(t.started()).toEqual(["bump-notes.ts"]);
		const [args = []] = t.starts;
		const after = (flag: string) => args[args.indexOf(flag) + 1] ?? "";
		expect(after("--releases")).toBe("1.11.2,1.11.10,1.12.0");
		expect(readFileSync(after("--notes"), "utf8").trim()).toBe(NOTES);
	});

	test("are read under a tour maestro takes for the longest milestone", async () => {
		const milestone = "m".repeat(52);
		const t = setup({ milestone });
		await t.ticked();
		const [args = []] = t.starts;
		const tour = args[args.indexOf("--tour") + 1] ?? "";
		expect(tour).toStartWith(`${milestone}.`);
		expect(isTourSlug(tour)).toBe(true);
	});

	test("are read for one PR per tick", async () => {
		const t = setup();
		const pins = (pi: string, claude: string) =>
			`[tools]\npi = "${pi}"\nclaude = "${claude}"\n`;
		t.landing.sources["sha-main:mise.toml"] = pins("1.11.0", "2.1.357");
		t.landing.sources[`${HEAD}:mise.toml`] = pins("1.12.0", "2.1.357");
		t.landing.sources[`${MOVED}:mise.toml`] = pins("1.11.0", "2.1.358");
		t.pulls.push({ ...t.pull, head: "renovate/claude-2.x", sha: MOVED });
		await t.ticked();
		expect(t.starts).toHaveLength(1);
		await t.ticked();
		expect(t.starts).toHaveLength(2);
	});

	test("are not read again while a read runs, waits to be posted or was posted", async () => {
		const t = setup();
		await t.ticked();
		t.read("running", { outputs: { read: answer } });
		await t.ticked();
		expect(t.comments(ABOUT_NOTES)).toEqual([]);
		t.read("ok", { outputs: { read: answer } });
		// The comment fails once, so the settled read is still to post.
		const { comment } = t.forge;
		t.forge.comment = async () => {
			throw new Error("forge: 502");
		};
		await t.ticked();
		t.forge.comment = comment;
		await t.ticked();
		await t.ticked();
		expect(t.starts).toHaveLength(1);
		expect(t.comments(ABOUT_NOTES)).toHaveLength(1);
	});

	test("are posted once when the read settles while another concert runs, what needs the owner apart from what to adopt", async () => {
		const t = setup();
		await t.ticked();
		t.read("ok", { outputs: { read: answer } });
		const kind = { pack: "triage", composition: "triage" };
		t.concerts.push({ id: "other", status: "running", ...kind });
		await t.ticked();
		await t.ticked();
		const told = t.comments(ABOUT_NOTES);
		expect(told).toHaveLength(1);
		const [, unread, owner, adopt] = told[0]?.split("#### ") ?? [];
		expect(unread).toContain("- 1.11.1");
		expect(owner).toContain(
			"- 1.12.0 drops `--quiet`.\n  The adapter passes it.",
		);
		expect(adopt).toContain("- <! -- a new event");
		expect(readdirSync(join(t.run.cache, "bump-notes"))).toEqual([]);
	});

	test("are posted when the read settles after the PR moved to a newer release", async () => {
		const t = setup();
		await t.ticked();
		t.pull.sha = MOVED;
		t.landing.sources[`${MOVED}:mise.toml`] = '[tools]\npi = "1.12.1"\n';
		t.read("ok", { outputs: { read: answer } });
		await t.ticked();
		const told = t.comments(ABOUT_NOTES);
		expect(told).toHaveLength(1);
		expect(told[0]).toContain("- 1.11.1");
		expect(t.starts).toHaveLength(2);
		const [first, second] = t.starts.map(
			(args) => args[args.indexOf("--tour") + 1],
		);
		expect(second).not.toBe(first);
	});

	test("are not posted again when the tick stopped right after it posted them", async () => {
		const t = setup();
		await t.ticked();
		t.read("ok", { outputs: { read: answer } });
		const body = "<!-- maestro-tm-bump-notes pi 1.12.0 -->\n\nx";
		t.pr.comments.push({ id: 1, author: BOT, body });
		await t.ticked();
		expect(t.comments(ABOUT_NOTES)).toEqual([body]);
		expect(t.starts).toHaveLength(1);
	});

	test("are posted once and not read again when the tick died before maestro recorded the read it launched", async () => {
		const t = setup();
		const { start, isPerforming } = t.maestro;
		const { promise, resolve } = Promise.withResolvers<void>();
		t.maestro.start = async (args) => {
			await start(args);
			t.performing.add(args[args.indexOf("--tour") + 1] ?? "");
			resolve();
			return new Promise<never>(() => {});
		};
		void t.ticked();
		await promise;
		t.maestro.start = start;
		await t.ticked();
		expect(t.starts).toHaveLength(1);
		// Maestro records the read, and its process ends, just before the tick looks for that process.
		t.maestro.isPerforming = async (tour) => {
			t.performing.clear();
			t.read("running");
			return isPerforming(tour);
		};
		await t.ticked();
		// Found once, it is posted though the owner takes it off its tour.
		t.read("ok", { outputs: { read: answer } }, "elsewhere");
		await t.ticked();
		await t.ticked();
		expect(t.starts).toHaveLength(1);
		expect(t.comments(ABOUT_NOTES)).toHaveLength(1);
	});

	test("are posted when the owner takes the read off its tour", async () => {
		const t = setup();
		await t.ticked();
		t.read("running", { outputs: { read: answer } }, "elsewhere");
		await t.ticked();
		expect(t.comments(ABOUT_NOTES)).toEqual([]);
		t.read("ok", { outputs: { read: answer } }, "elsewhere");
		await t.ticked();
		const told = t.comments(ABOUT_NOTES);
		expect(told).toHaveLength(1);
		expect(told[0]).toContain("- 1.11.1");
	});

	test("keep the record of their read whole when a tick is cut as it updates it", async () => {
		const t = setup();
		const dir = join(t.run.cache, "bump-notes");
		const record = join(dir, `${PR}-pi-1.12.0.json`);
		const before = join(t.run.cache, "before");
		const { start } = t.maestro;
		// A second link sees each write into the file, and none that replaces it.
		t.maestro.start = async (...args) => {
			linkSync(record, before);
			return start(...args);
		};
		await t.ticked();
		expect(readFileSync(record, "utf8")).toContain('"concert"');
		expect(readFileSync(before, "utf8")).not.toContain('"concert"');
		// What a cut leaves beside the record is no read.
		writeFileSync(`${record}.new`, "");
		await t.ticked();
		expect(t.said.join("\n")).not.toContain(".new");
	});

	test("are read by a later tick when one ended before the read started", async () => {
		const t = setup();
		const { tree } = t.landing.landing;
		t.landing.landing.tree = async () => {
			throw new Error("no space left on device");
		};
		await t.ticked();
		expect(t.starts).toEqual([]);
		t.landing.landing.tree = tree;
		await t.ticked();
		expect(t.starts).toHaveLength(1);
		expect(t.comments(ABOUT_NOTES)).toEqual([]);
	});

	test("are posted though Renovate drops them from the PR while the read runs", async () => {
		const t = setup();
		await t.ticked();
		t.pull.body = "No notes.";
		t.read("running");
		await t.ticked();
		expect(t.comments(ABOUT_NOTES)).toEqual([]);
		t.read("ok", { outputs: { read: answer } });
		await t.ticked();
		const told = t.comments(ABOUT_NOTES);
		expect(told).toHaveLength(1);
		expect(told[0]).toContain("- 1.11.1");
	});

	test("are said to be unread when the PR has none, with no read", async () => {
		const t = setup({ body: "No notes." });
		await t.ticked();
		await t.ticked();
		expect(t.comments(ABOUT_NOTES)).toHaveLength(1);
		expect(t.starts).toEqual([]);
	});

	test.each<[string, (t: ReturnType<typeof setup>) => void, string]>([
		[
			"failed",
			(t) => t.read("failed", { reason: "out of tokens", outputs: {} }),
			"out of tokens",
		],
		[
			"gave no valid answer",
			(t) => t.read("ok", { outputs: { read: { owner: [] } } }),
			"",
		],
		["is gone from maestro's record", (t) => t.pruned.add("started"), ""],
	])("are said to be unread when the read %s", async (_, settle, reason) => {
		const t = setup();
		await t.ticked();
		settle(t);
		await t.ticked();
		await t.ticked();
		const told = t.comments(ABOUT_NOTES);
		expect(told).toHaveLength(1);
		expect(told[0]).toContain(reason);
		// Something is said under the heading, and none of it is a part of an answer.
		expect(told[0]).toMatch(/\n### .+\n+\S/);
		expect(told[0]).not.toContain("\n#### ");
		expect(t.starts).toHaveLength(1);
	});

	test("are posted for one PR when the record of another read is broken", async () => {
		const t = setup();
		await t.ticked();
		const broken = { version: "1.12.0", pull: PR, tour: "x" };
		const file = join(t.run.cache, "bump-notes/0.json");
		writeFileSync(file, JSON.stringify(broken));
		t.read("ok", { outputs: { read: answer } });
		await t.ticked();
		expect(t.comments(/bump-notes/)).toHaveLength(1);
		expect(t.said.join("\n")).toContain(file);
	});

	test("are said to be unread when the read does not start, with no halt", async () => {
		const t = setup();
		t.refuse("no such preset");
		await t.ticked();
		await t.ticked();
		const told = t.comments(ABOUT_NOTES);
		expect(told).toHaveLength(1);
		expect(told[0]).toContain("no such preset");
		expect(t.writes.filter((w) => w.startsWith("file"))).toEqual([]);
	});

	test("are neither read nor tested by a route-only tick", async () => {
		const t = setup();
		await t.ticked(true);
		expect(t.starts).toEqual([]);
		expect(t.commits()).toEqual([]);
	});
});

test("the tick says what it did with a harness PR", async () => {
	const fresh = setup();
	await fresh.ticked();
	const behind = () => {
		const t = setup();
		t.signed.add(HEAD);
		t.landing.behind.add(HEAD);
		t.read("running");
		return t;
	};
	const rebased = behind();
	await rebased.ticked();
	const conflicted = behind();
	conflicted.landing.rebasing.add(HEAD);
	await conflicted.ticked();
	await transcript(
		new URL("./transcripts/factory-harness-bumps.txt", import.meta.url),
		[
			{ name: "Renovate opens a harness PR", said: fresh.said },
			{ name: "main moves past a tested harness PR", said: rebased.said },
			{
				name: "main moves past a tested harness PR and conflicts",
				said: conflicted.said,
			},
		].map(({ name, said }) => ({
			name,
			columns: 120,
			shown: said.join("\n"),
		})),
	);
});
