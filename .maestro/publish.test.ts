import { expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ArtifactRef, CodeContext, Settled } from "@maestro/sdk";
import { checksOf, published } from "./publish";
import { call, classics, maestro, scratch, targetRepo } from "./testing/stub";

type Node = {
	id: string;
	config: { attachments?: Record<string, unknown>; relay?: { name: string }[] };
	out?: Record<string, unknown>;
};
type Edge = {
	from: { node: string; port?: string };
	to: { node: string; port?: string };
	tolerate?: string;
};

/** The files a publish is given: its spec, its upheld findings and its last review. */
const files = mkdtempSync(join(scratch, "given-"));
for (const name of ["spec", "upheld", "review"])
	writeFileSync(join(files, `${name}.md`), `${name}\n`);
const given = (name: string) => [`--${name}`, join(files, `${name}.md`)];

/** The arguments that run `verb` on `.maestro/publish.ts` under the low preset, with the packed classics. */
const publishing = async (verb: string, ...flags: string[]) => [
	verb,
	".maestro/publish.ts",
	"--preset",
	"low",
	"--revs",
	"HEAD^!",
	...given("spec"),
	...given("upheld"),
	...flags,
	"--json",
	"-c",
	`packs=[${await classics}]`,
];

const from = (edges: Edge[], node: string, port: string) =>
	edges
		.filter((e) => e.to.node === node && e.to.port === port)
		.map((e) => e.from);

/** The nodes and edges of `.maestro/publish.ts` composed with `flags`. */
async function planOf(flags: readonly string[]) {
	const out = await maestro(await publishing("compose", ...flags));
	return JSON.parse(out).plan.ir as { nodes: Node[]; edges: Edge[] };
}

test.each([
	{
		flags: [] as string[],
		attached: ["guards", "patches", "seen", "spec"] as string[],
		relayed: ["upheld"] as string[],
		proved: false,
	},
	{
		flags: [
			...given("review"),
			"--brief",
			'{"summary":"s","gaps":[]}',
			"--claims",
			"P1 a\nP2 b",
			"--contract",
			"the harness value",
		],
		attached: [
			"guards",
			"patches",
			"proof",
			"review",
			"seen",
			"spec",
		] as string[],
		relayed: ["upheld", "builder", "door"] as string[],
		proved: true,
	},
])(
	"with flags $flags, the writer reads $attached and is relayed $relayed, a prover and the door are composed: $proved, and the checks run on the range's base, tolerated, in the lane the writer reads",
	async ({ flags, attached, relayed, proved }) => {
		const { nodes, edges } = await planOf(flags);
		const node = (id: string) => JSON.stringify(nodes.find((n) => n.id === id));
		const writer = nodes.find((n) => n.id === "writer");
		expect(Object.keys(writer?.config.attachments ?? {}).sort()).toEqual(
			attached,
		);
		expect((writer?.config.relay ?? []).map((r) => r.name)).toEqual(relayed);
		expect(
			nodes
				.map((n) => n.id)
				.filter((id) => ["prover", "proved", "door"].includes(id))
				.sort(),
		).toEqual(proved ? ["door", "proved", "prover"] : []);
		expect(node("prover")?.includes("P1") ?? false).toBe(proved);
		expect(node("door")?.includes("the harness value") ?? false).toBe(proved);
		// A claim's check runs on the prover's lane, the others on the writer's.
		expect(node("seen")).toContain("just pictures");
		expect(node("guarded")).toContain("just guards");
		const checks = proved ? ["seen", "guarded", "proved"] : ["seen", "guarded"];
		const base = (id: string) => node(id).includes('"$MAESTRO_LANE_BASE\\"');
		const tolerated = (id: string) =>
			edges.some((e) => e.to.node === id && e.tolerate === "rejected");
		expect(checks.map((id) => [id, base(id), tolerated(id)])).toEqual(
			checks.map((id) => [id, true, true]),
		);
		expect(["seen", "guarded"].map((id) => from(edges, id, "lane"))).toEqual([
			from(edges, "writer", "lane"),
			from(edges, "writer", "lane"),
		]);
		// The writer waits on the checks, so it reads what they measured; and the result leaves them as outputs.
		expect(
			["seen", "guards", ...(proved ? ["proof"] : [])].map((port) =>
				from(edges, "writer", port),
			),
		).toEqual(
			["seen", "guards", ...(proved ? ["proof"] : [])].map((port) => [
				{ node: "checks", port },
			]),
		);
		expect(
			Object.keys(nodes.find((n) => n.id === "result")?.out ?? {}).sort(),
		).toEqual(["guards", "pr", "proof", "seen"]);
	},
);

test.each(["low", "medium", "high"])(
	"under --preset %s, the writer runs on claude-sonnet-5-5 at high thinking",
	async (risk) => {
		const out = await maestro([
			...(await publishing("compose")),
			"--preset",
			risk,
		]);
		const { agents } = JSON.parse(out) as {
			agents: {
				profile: string;
				harness: string;
				model: string;
				thinking: string;
			}[];
		};
		expect(
			agents.map((a) => [a.profile, a.harness, a.model, a.thinking]),
		).toEqual([["writer", "claude", "claude-sonnet-5-5", "high"]]);
	},
);

test("a stub perform over a commit's range settles ok, with an empty body and an empty directory for each check", async () => {
	const target = targetRepo();
	writeFileSync(join(target, "b.ts"), "b\n");
	const git = Bun.spawnSync(
		["git", "-C", target, "commit", "-qam", "b", "--allow-empty"],
		{
			env: {
				...process.env,
				GIT_AUTHOR_NAME: "t",
				GIT_AUTHOR_EMAIL: "t@t",
				GIT_COMMITTER_NAME: "t",
				GIT_COMMITTER_EMAIL: "t@t",
			},
		},
	);
	expect(git.exitCode).toBe(0);
	const args = await publishing("perform", "--preset", "stub");
	const ran = await call(
		[...args, "-c", `target.repo=${target}`, "-c", 'target.prepare="true"'],
		mkdtempSync(join(scratch, "data-")),
	);
	expect(JSON.parse(ran.out).status).toBe("ok");
});

test("checksOf passes each check's output on, and an empty directory for one that did not settle ok or, for proof, was not composed", () => {
	const ctx = mkdtempSync(join(scratch, "checks-"));
	const ref = (path: string) => ({ path, contentHash: "sha256:7" });
	const run = (
		seen: Settled<ArtifactRef>[],
		guarded: Settled<ArtifactRef>[],
		proved?: Settled<ArtifactRef>[],
	) =>
		checksOf({ seen, guarded, proved }, {
			scratch: ctx,
		} as unknown as CodeContext);
	const ok = (path: string): Settled<ArtifactRef>[] => [
		{ outcome: "ok", value: ref(path) },
	];
	expect(run(ok("s"), ok("g"), ok("p"))).toEqual({
		seen: ref("s"),
		guards: ref("g"),
		proof: ref("p"),
	});
	// A rejected check's output is no result, though it carries one.
	const rejected: Settled<ArtifactRef>[] = [
		{ outcome: "rejected", value: ref("r"), reason: "x" },
	];
	const failed: Settled<ArtifactRef>[] = [{ outcome: "failed", reason: "x" }];
	expect(run(rejected, ok("g"), failed)).toEqual({
		seen: join(ctx, "seen"),
		guards: ref("g"),
		proof: join(ctx, "proof"),
	});
	expect(run(ok("s"), rejected)).toEqual({
		seen: ref("s"),
		guards: join(ctx, "guards"),
		proof: join(ctx, "proof"),
	});
	expect(readdirSync(ctx).sort()).toEqual(["guards", "proof", "seen"]);
	expect(
		["guards", "proof", "seen"].flatMap((d) => readdirSync(join(ctx, d))),
	).toEqual([]);
});

test("published returns the writer's body unchanged, an empty body when the writer failed, and the checks' outputs either way", () => {
	const ctx = mkdtempSync(join(scratch, "published-"));
	const ref = (path: string) => ({ path, contentHash: "sha256:8" });
	const checks = { seen: ref("s"), guards: ref("g"), proof: ref("f") };
	const run = (written: Settled<ArtifactRef>[]) =>
		published({ written, ...checks }, {
			scratch: ctx,
		} as unknown as CodeContext);
	expect(run([{ outcome: "ok", value: ref("p") }])).toEqual({
		pr: ref("p"),
		...checks,
	});
	expect(run([{ outcome: "failed", reason: "x" }])).toEqual({
		pr: join(ctx, "pr.md"),
		...checks,
	});
	expect(readFileSync(join(ctx, "pr.md"), "utf8")).toBe("");
});
