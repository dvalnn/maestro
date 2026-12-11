import { expect, test } from "bun:test";
import {
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { type ArtifactRef, type CodeContext, reject } from "@maestro/sdk";
import { proving } from "./shared";
import { requirePatch } from "./slice";
import { call, classics, maestro, scratch, targetRepo } from "./testing/stub";

const finding = (id: string) => ({
	id,
	where: "a.ts:1",
	issue: "breaks CODING_STANDARDS.md Shape",
	cites: "Shape",
});

/** The check a script can always fix, which no agent is offered (ADR 0016). */
const FORMAT_TOOLS = ["fmt"];

/** Every check of the project's own config but fmt: those an agent that works on the lane may run. */
const projectConfig = Bun.YAML.parse(
	readFileSync(".maestro/config.yaml", "utf8"),
) as {
	target: { checks: Record<string, { run: string }> };
	profiles: { "classics/lens": { attachments: Record<string, unknown> } };
};
/** The profiles of the agents that write the lane; the lenses only read a tree the gate passed. */
const WRITERS = ["classics/builder", "classics/tester"];
const projectChecks = Object.keys(projectConfig.target.checks).filter(
	(name) => !FORMAT_TOOLS.includes(name),
);

test("the target offers neither a format check nor an all check, so a gate runs the suite once", () => {
	expect(Object.keys(projectConfig.target.checks)).not.toContainAnyValues([
		"format",
		"all",
	]);
});

const granular = ["lint", "types", "test", "fmt"].flatMap((name) => [
	"-c",
	`target.checks.${name}={run: "true", hint: ${name}}`,
]);

type Runtime = [string, string, string];
const LENSES: Record<string, Runtime> = {
	"classics/lens": ["claude", "claude-haiku-5-5", "medium"],
	"classics/deep-lens": ["claude", "claude-sonnet-5-5", "medium"],
	"classics/top-lens": ["claude", "claude-opus-5-5", "medium"],
	"classics/cross-lens": ["pi", "github-copilot/gpt-6.2-sol", "medium"],
};

/** The runtime of each profile a risk preset seats, as `.maestro/presets/<risk>.yaml` and the config set it. */
const seated: [string, Record<string, Runtime>][] = [
	[
		"low",
		{
			...LENSES,
			"classics/lens": ["pi", "github-copilot/gpt-6-luna", "medium"],
			"classics/deep-lens": ["pi", "github-copilot/gpt-6.1-terra", "medium"],
			"classics/builder": ["claude", "claude-haiku-5-5", "medium"],
			"classics/consolidator": ["claude", "claude-sonnet-5-5", "high"],
		},
	],
	[
		"medium",
		{
			...LENSES,
			"classics/lens": ["pi", "github-copilot/gpt-6-luna", "high"],
			"classics/deep-lens": ["pi", "github-copilot/gpt-6.1-terra", "high"],
			"classics/builder": ["claude", "claude-sonnet-5-5", "medium"],
			"classics/consolidator": ["claude", "claude-sonnet-5-5", "high"],
			"classics/tester": ["pi", "github-copilot/gpt-6.1-terra", "medium"],
		},
	],
	[
		"high",
		{
			...LENSES,
			"classics/top-lens": ["claude", "claude-opus-5-5", "high"],
			"classics/cross-lens": ["pi", "github-copilot/gpt-6.2-sol", "high"],
			"classics/builder": ["claude", "claude-opus-5-5", "medium"],
			"classics/consolidator": ["claude", "claude-sonnet-5-5", "high"],
			"classics/tester": ["pi", "github-copilot/gpt-6.2-sol", "medium"],
		},
	],
];

/** The arguments that run `verb` on `.maestro/slice.ts` under the `presets`, with the packed classics. */
const slice = async (verb: string, ...presets: string[]) => [
	verb,
	".maestro/slice.ts",
	...presets.flatMap((p) => ["--preset", p]),
	"--request",
	"x",
	"--json",
	"-c",
	`packs=[${await classics}]`,
];

type Node = {
	id: string;
	config: {
		checks?: string[];
		check?: string;
		attachments?: Record<string, unknown>;
	};
	literals?: { floor?: string };
	out?: Record<string, unknown>;
};
type Edge = {
	from: { node: string; port?: string };
	to: { node: string; port?: string };
	tolerate?: string;
};

/** Each distinct `compute` call once: no test mutates what it returns. */
function once<A extends unknown[], R>(compute: (...args: A) => Promise<R>) {
	const seen = new Map<string, Promise<R>>();
	return (...args: A) => {
		const key = JSON.stringify(args);
		const result = seen.get(key) ?? compute(...args);
		seen.set(key, result);
		return result;
	};
}

/** The plan and agents of `.maestro/slice.ts` composed under the `presets`, with `flags` after its request. */
const composed = once(async (presets: string[], ...flags: string[]) => {
	const out = await maestro([
		...(await slice("compose", ...presets)),
		...flags,
	]);
	const { plan, agents } = JSON.parse(out);
	return {
		nodes: plan.ir.nodes as Node[],
		edges: plan.ir.edges as Edge[],
		agents: agents as {
			node: string;
			profile: string;
			harness: string;
			model: string;
			thinking: string;
		}[],
	};
});

const from = (edges: Edge[], node: string, port: string) =>
	edges
		.filter((e) => e.to.node === node && e.to.port === port)
		.map((e) => e.from);

test.each(seated)(
	"under --preset %s, each agent runs its profile's runtime, and only the agents that write the lane may run the project's checks",
	async (risk, runtimes) => {
		const { nodes, agents } = await composed([risk]);
		expect(agents.map((a) => [a.harness, a.model, a.thinking])).toEqual(
			agents.map((a) => runtimes[a.profile] ?? []),
		);
		expect(new Set(agents.map((a) => a.profile))).toEqual(
			new Set(Object.keys(runtimes)),
		);
		expect(
			agents.map(
				(a) => nodes.find((n) => n.id === a.node)?.config.checks ?? [],
			),
		).toEqual(
			agents.map((a) => (WRITERS.includes(a.profile) ? projectChecks : [])),
		);
		const fixes = nodes.filter((n) =>
			/gate\/(loop\[\d+\]\/)?(fix|refix)$/.test(n.id),
		);
		expect(fixes.length).toBeGreaterThan(0);
		expect(
			fixes.filter((n) => n.config.check !== "fmt").map((n) => n.id),
		).toEqual([]);
	},
);

test.each([
	["low", false, undefined],
	["medium", true, undefined],
	["high", true, "large"],
])(
	"under --preset %s, a tester is composed: %s, the build extends its lane, and the lenses read the build's spec; the review's floor is %s",
	async (risk, tested, floor) => {
		const { nodes, edges } = await composed([risk]);
		const ids = nodes.map((n) => n.id);
		expect(ids.includes("build/tester")).toBe(tested);
		const buildLane = tested ? [{ node: "build/tester", port: "lane" }] : [];
		expect(from(edges, "build/build", "lane")).toEqual(buildLane);
		expect(ids).toContain("build/build");
		const spec = [{ node: "build/spec", port: "file" }];
		const lenses = ids.filter((id) => /tiered_review\/[^/]+\/lens$/.test(id));
		expect(lenses.length).toBeGreaterThan(0);
		expect(lenses.map((id) => from(edges, id, "spec"))).toEqual(
			lenses.map(() => spec),
		);
		const tiered = nodes.filter((n) => n.id.endsWith("/tieredOf"));
		expect(tiered.length).toBeGreaterThan(0);
		expect(tiered.map((n) => n.literals?.floor)).toEqual(
			tiered.map(() => floor),
		);
	},
);

test("under --preset low, the build keeps the project's checks", async () => {
	const { nodes } = await composed(["low"]);
	expect(nodes.find((n) => n.id === "build/build")?.config.checks).toEqual(
		projectChecks,
	);
});

test("with only the stub preset, no tester is composed", async () => {
	const { nodes } = await composed(["stub"]);
	expect(nodes.map((n) => n.id)).not.toContain("build/tester");
});

test.each([
	"--risk",
	"--tier",
	"--max-fixes",
	"--max-repairs",
	"--claims",
	"--contract",
])("slice refuses %s as an unknown flag", async (flag) => {
	const ran = await call([...(await slice("compose", "low")), flag, "1"]);
	expect(ran.code).toBe(2);
	expect(ran.out).toContain(`unknown flag ${flag}`);
});

test.each([
	[[], 0],
	[["--revises", "HEAD^!"], 1],
])(
	"under flags %j, the result node takes the prior patches %j times, is told how many lenses delivered and leaves the count, the last review, the spec and the brief as outputs, and no writer or check is composed",
	async (flags, revised) => {
		const { nodes, edges } = await composed(["low"], ...flags);
		expect(from(edges, "result", "revised").length).toBe(revised);
		expect(from(edges, "result", "delivered")).toEqual([
			{ node: "fix_until_clean/fixes", port: "delivered" },
		]);
		// The last round's review reaches the result, which leaves it as an output.
		expect(from(edges, "result", "review")).toEqual([
			{ node: "fix_until_clean/fixes", port: "review" },
		]);
		expect(from(edges, "result", "tier")).toEqual([
			{ node: "fix_until_clean/fixes", port: "tier" },
		]);
		expect(from(edges, "result", "spec")).toEqual([
			{ node: "build/spec", port: "file" },
		]);
		const out = nodes.find((n) => n.id === "result")?.out ?? {};
		for (const name of ["delivered", "review", "tier", "spec", "brief"])
			expect(out).toHaveProperty(name);
		for (const name of ["pr", "seen", "guards", "proof"])
			expect(out).not.toHaveProperty(name);
		const ids = nodes.map((n) => n.id);
		for (const id of ["writer", "seen", "guarded", "prover", "checks"])
			expect(ids).not.toContain(id);
	},
);

test("prove.ts composes with claims and revs: a prover, then its check on the lane's base", async () => {
	const out = await maestro([
		"compose",
		".maestro/prove.ts",
		"--claims",
		"P1 a",
		"--revs",
		"HEAD^!",
		"--json",
		"-c",
		`packs=[${await classics}]`,
	]);
	const { nodes } = JSON.parse(out).plan.ir as { nodes: Node[] };
	expect(nodes.map((n) => n.id)).toEqual(
		expect.arrayContaining(["prover", "proved"]),
	);
	expect(JSON.stringify(nodes.find((n) => n.id === "proved"))).toContain(
		"$MAESTRO_LANE_BASE",
	);
});

// Seam: the slice's composed seats and the effective profile attachments exposed by agent show.
const profileAttachments = once(
	async (profile: string, ...presets: string[]) => {
		const shown = JSON.parse(
			await maestro([
				"agent",
				"show",
				profile,
				...presets.flatMap((p) => ["--preset", p]),
				"--json",
				"-c",
				`packs=[${await classics}]`,
			]),
		) as { attachments: Record<string, { path: string; hint: string }> };
		return shown.attachments;
	},
);

/** Asserts every composed judge profile has the lens's attachment keys, with the lens's paths; returns the lens's attachments. */
async function expectJudgeParity(presets: string[], expectedKeys?: string[]) {
	const { nodes, agents } = await composed(presets);
	const judges = nodes.filter(
		(n) => n.id.endsWith("/skeptic") || n.id.endsWith("/consolidator"),
	);
	expect(judges.length).toBeGreaterThan(0);
	const profiles = new Set([
		"classics/skeptic",
		"classics/consolidator",
		...judges.map((n) => agents.find((a) => a.node === n.id)?.profile ?? ""),
	]);
	const lens = await profileAttachments("classics/lens", ...presets);
	const keys = expectedKeys ?? Object.keys(lens).sort();
	const attached = await Promise.all(
		[...profiles].map((profile) => profileAttachments(profile, ...presets)),
	);
	expect(
		attached.map((one) => ({
			keys: Object.keys(one).sort(),
			paths: keys.map((key) => one[key]?.path),
		})),
	).toEqual(
		attached.map(() => ({ keys, paths: keys.map((key) => lens[key]?.path) })),
	);
	return lens;
}

test.each(["low", "medium", "high"])(
	"under --preset %s, ruling profiles carry the lens's attachment keys and paths",
	async (risk) => {
		await expectJudgeParity(
			[risk],
			Object.keys(projectConfig.profiles["classics/lens"].attachments).sort(),
		);
	},
);

test("under --preset area-cli, ruling profiles carry the lens's area attachment", async () => {
	const lens = await expectJudgeParity(["low", "area-cli"]);
	expect(lens.area?.path).toBeTruthy();
});

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

const attachmentKeys = (entry: unknown): string[] =>
	isRecord(entry) && isRecord(entry.attachments)
		? Object.keys(entry.attachments)
		: [];

function missingJudgeAttachments(file: string): string[] {
	const parsed = Bun.YAML.parse(readFileSync(file, "utf8"));
	const profiles =
		isRecord(parsed) && isRecord(parsed.profiles) ? parsed.profiles : {};
	const required = [
		...new Set(
			Object.entries(profiles)
				.filter(([name]) => /^classics\/.*lens$/.test(name))
				.flatMap(([, entry]) => attachmentKeys(entry)),
		),
	].sort();
	return ["classics/skeptic", "classics/consolidator"].flatMap((judge) => {
		const held = attachmentKeys(profiles[judge]);
		return required
			.filter((key) => !held.includes(key))
			.map((key) => `${file}: ${judge} lacks ${key}`);
	});
}

test("each config and preset file gives classics/skeptic and classics/consolidator every attachment key of its classics/*lens profiles", () => {
	const files = [
		".maestro/config.yaml",
		...readdirSync(".maestro/presets")
			.filter((name) => name.endsWith(".yaml"))
			.sort()
			.map((name) => join(".maestro/presets", name)),
	];
	expect(files.flatMap(missingJudgeAttachments)).toEqual([]);
});

test("requirePatch returns a changeset that holds a patch, the spec and the brief it was given, the review given or an empty one, and the delivered count, 0 included, and rejects one that holds none; it renders the upheld findings once, grouped by cite", () => {
	const made = (...files: string[]) => {
		const dir = mkdtempSync(join(scratch, "changeset-"));
		for (const f of files) writeFileSync(join(dir, f), "x");
		return dir;
	};
	const ref = { path: "c", contentHash: "sha256:0" };
	const spec = { path: "s", contentHash: "sha256:1" };
	const review = { path: "v", contentHash: "sha256:3" };
	const brief = { summary: "did it", gaps: [] };
	const ctx = mkdtempSync(join(scratch, "result-"));
	const upheldFile = join(ctx, "upheld.md");
	const run = (
		dir: string,
		upheld: Parameters<typeof requirePatch>[0]["upheld"] = [],
		delivered = 1,
	) =>
		requirePatch({ changeset: ref, upheld, delivered, review, spec, brief }, {
			path: () => dir,
			scratch: ctx,
		} as unknown as CodeContext);
	const patched = made("base", "0001.patch");
	expect(run(patched)).toEqual({
		changeset: ref,
		spec,
		upheld: upheldFile,
		draft: false,
		notice: join(ctx, "notice.md"),
		delivered: 1,
		review,
		touched: [],
		brief,
	});
	expect(readFileSync(join(ctx, "notice.md"), "utf8")).toBe("");
	expect(readFileSync(upheldFile, "utf8")).toBe("# Upheld findings\n\nNone.\n");
	expect(run(patched, [], 0)).toMatchObject({
		delivered: 0,
	});
	// A review no consolidator ruled leaves an empty file.
	const unruled = requirePatch(
		{ changeset: ref, upheld: [], delivered: 1, spec },
		{ path: () => patched, scratch: ctx } as unknown as CodeContext,
	);
	expect(unruled).toMatchObject({ review: join(ctx, "review.md") });
	expect(readFileSync(join(ctx, "review.md"), "utf8")).toBe("");
	expect(run(made("base"))).toEqual(reject("the slice changed nothing"));

	run(patched, [
		{ ...finding("F1"), lens: "lens", why: "a.ts:1 shows it" },
		{ ...finding("F2"), lens: "deep-lens" },
		{ ...finding("F3"), lens: "deep-lens", cites: "R3" },
	]);
	expect(readFileSync(upheldFile, "utf8")).toBe(
		[
			"# Upheld findings",
			"",
			"### Shape",
			"",
			"- lens/F1, a.ts:1: breaks CODING_STANDARDS.md Shape",
			"  Upheld: a.ts:1 shows it",
			"- deep-lens/F2, a.ts:1: breaks CODING_STANDARDS.md Shape",
			"",
			"### R3",
			"",
			"- deep-lens/F3, a.ts:1: breaks CODING_STANDARDS.md Shape",
			"",
		].join("\n"),
	);
});

test("requirePatch drafts a change that leaves findings upheld, edits a held path or got no review, naming each reason in its notice, and lists the paths touched", () => {
	const ctx = mkdtempSync(join(scratch, "draft-"));
	const dir = mkdtempSync(join(scratch, "patches-"));
	let touched: unknown;
	const run = (
		patch: string,
		upheld: Parameters<typeof requirePatch>[0]["upheld"],
		delivered = 1,
		revised?: string,
	) => {
		const mail = (diffs: string) =>
			`From ${"a".repeat(40)} Mon Sep 17 00:00:00 2001\nSubject: [PATCH] x\n\n---\n${diffs}-- \n2.43.0\n`;
		writeFileSync(join(dir, "0001.patch"), mail(patch));
		const earlier = mkdtempSync(join(scratch, "revised-"));
		if (revised) writeFileSync(join(earlier, "0001.patch"), mail(revised));
		const none = { path: "n", contentHash: "sha256:9" };
		const out = requirePatch(
			{
				changeset: { path: "c", contentHash: "sha256:0" },
				...(revised && { revised: { path: "r", contentHash: "sha256:1" } }),
				upheld,
				delivered,
				spec: none,
			},
			{
				path: (ref: ArtifactRef) => (ref.path === "r" ? earlier : dir),
				scratch: ctx,
			} as unknown as CodeContext,
		);
		touched = "touched" in out && out.touched;
		return [
			"draft" in out && out.draft,
			readFileSync(join(ctx, "notice.md"), "utf8"),
		];
	};
	const touching = (path: string) =>
		`diff --git a/${path} b/${path}\nold mode 100644\nnew mode 100755\n`;
	expect(run(touching("docs/rulings.md"), [])).toEqual([
		true,
		"Draft: this change edits `docs/rulings.md`, which the owner holds.\n",
	]);
	const quoted =
		'diff --git "a/docs/adr/\\303\\251.md" "b/docs/adr/\\303\\251.md"\nold mode 100644\nnew mode 100755\n';
	expect(run(quoted, [])[1]).toContain("`docs/adr/é.md`");
	expect(touched).toEqual(["docs/adr/é.md"]);
	expect(
		run(
			touching("src/b.ts") + touching("src/a.ts"),
			[],
			1,
			touching("docs/rulings.md") + touching("src/a.ts"),
		)[1],
	).toBe(
		"Draft: this change edits `docs/rulings.md`, which the owner holds.\n",
	);
	expect(touched).toEqual(["docs/rulings.md", "src/a.ts", "src/b.ts"]);
	const rename =
		"diff --git a/docs/adr/0001.md b/archive/0001.md\nsimilarity index 100%\nrename from docs/adr/0001.md\nrename to archive/0001.md\n";
	expect(run(rename, [])[0]).toBe(true);
	expect(touched).toEqual(["archive/0001.md", "docs/adr/0001.md"]);
	expect(run(touching("src/a.ts"), [], 1, rename)[0]).toBe(true);
	expect(touched).toEqual(["archive/0001.md", "docs/adr/0001.md", "src/a.ts"]);
	expect(run(touching("src/a.ts"), [], 0)).toEqual([
		true,
		"Draft: no lens delivered a review of this change.\n",
	]);
	expect(run(touching("docs/rulings.md"), [], 0)[1]).toBe(
		"Draft: no lens delivered a review of this change.\nDraft: this change edits `docs/rulings.md`, which the owner holds.\n",
	);
	expect(
		run(touching("src/a.ts"), [{ ...finding("F1"), lens: "spec" }]),
	).toEqual([
		true,
		"Draft: 1 finding remains upheld after the last fix round; see Findings.\n",
	]);
	expect(
		run(touching("docs/adr/0001.md"), [{ ...finding("F1"), lens: "spec" }])[1],
	).toBe(
		"Draft: 1 finding remains upheld after the last fix round; see Findings.\nDraft: this change edits `docs/adr/0001.md`, which the owner holds.\n",
	);
});

test.each(["low", "medium", "high"])(
	"a stub perform under --preset %s --preset stub settles ok and leaves the tier its review measured",
	async (risk) => {
		const args = await slice("perform", risk, "stub");
		const ran = await call(
			[
				...args,
				"-c",
				`target.repo=${targetRepo()}`,
				"-c",
				'target.prepare="true"',
				// The stub agents change nothing, so a check that the gate runs makes the change.
				"-c",
				'target.checks.touch={run: "echo x > b.ts", hint: touch}',
				...granular,
			],
			mkdtempSync(join(scratch, "data-")),
		);
		const result = JSON.parse(ran.out);
		// The gate's one-line change is tiny; only high's floor lifts its review.
		expect(result.outputs.tier).toBe(risk === "high" ? "large" : "tiny");
		expect(result.status).toBe("ok");
	},
);

test("the proving shell runs the prover's script on the base's tree and on the lane, and copies the script files beside the results", () => {
	const repo = mkdtempSync(join(scratch, "proving-"));
	const sh = (cmd: string) =>
		expect(Bun.spawnSync(["sh", "-c", cmd], { cwd: repo }).exitCode).toBe(0);
	const commit = (value: string) =>
		sh(
			`echo ${value} >value.txt && git add -A && git -c user.name=t -c user.email=t@t commit -qm ${value}`,
		);
	sh("git init -q");
	writeFileSync(join(repo, "package.json"), '{"name":"p","version":"1.0.0"}\n');
	sh("bun install");
	commit("before");
	mkdirSync(join(repo, ".proof"));
	writeFileSync(
		join(repo, ".proof/prove.sh"),
		'echo "$(cat "$1/value.txt") $(cat "$2/value.txt")" >"$3/1.json"\n',
	);
	commit("after");
	const out = mkdtempSync(join(scratch, "proved-"));
	const ran = Bun.spawnSync(["sh", "-c", proving("HEAD~1")], {
		cwd: repo,
		env: { ...process.env, MAESTRO_CHECK_OUTPUT: out },
	});
	expect(ran.stderr.toString()).toBe("");
	expect(readFileSync(join(out, "1.json"), "utf8")).toBe("before after\n");
	expect(readFileSync(join(out, "scripts/prove.sh"), "utf8")).toContain(
		"1.json",
	);
});
