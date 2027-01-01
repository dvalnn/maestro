import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import {
	chmodSync,
	cpSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmdirSync,
	rmSync,
	statSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { cp } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, relative } from "node:path";
import { stripVTControlCharacters } from "node:util";
import type { Host } from "@maestro/core/host";
import { openRecord } from "@maestro/core/perform";
import { antigravityHarness } from "@maestro/harness-antigravity";
import { claudeHarness } from "@maestro/harness-claude";
import { piHarness } from "@maestro/harness-pi";
import { findPartial, repoHost, targetGitDir } from "@maestro/host-repo";
import { type Harness, stubHarness } from "@maestro/host-repo/harness";
import { canonicalJson, parseIr } from "@maestro/ir";
import { shellArg } from "@maestro/render-text/live";
import { fixedRun, transcript, until } from "@maestro/transcript";
import { cleanup, FIXTURES, scratch } from "./fixtures/packs";
import {
	GIT_ENV,
	gitIn,
	performKept,
	profileIn,
	repoWorld,
	SMOKE_RUNTIME,
	toyTarget,
} from "./fixtures/repo-world";
import { configValues, idOf, json, shortOf } from "./fixtures/world";
import { diffColored } from "./output";

afterEach(cleanup);

const REPO = join(FIXTURES, "repo");

test("ls carries the performed checkout facts without a readable snapshot and omits them for an older concert", async () => {
	const w = await repoWorld();
	writeFileSync(
		join(w.cwd, ".maestro/config.yaml"),
		`target: { repo: ${relative(w.cwd, w.target)}, base: main }\n`,
	);
	const head = Bun.spawnSync(["git", "rev-parse", "main"], {
		cwd: w.target,
		env: GIT_ENV,
	});
	expect(head.exitCode).toBe(0);
	const performed = await w.call(["perform", join(REPO, "mark.ts")]);
	expect(performed.code).toBe(0);
	const id = idOf(performed);
	const legacy = Bun.randomUUIDv7();
	const db = new Database(join(w.env.XDG_DATA_HOME, "maestro/record.db"));
	db.run(
		`INSERT INTO concerts (id, composition, pack, ir_zstd, pid, status, started_at, workspace, module_dir)
		SELECT ?, composition, pack, ir_zstd, pid, status, started_at, workspace, module_dir FROM concerts WHERE id = ?`,
		[legacy, id],
	);
	db.run("UPDATE concerts SET snapshot = ? WHERE id = ?", ["[", id]);
	db.close();
	const listed = await w.call(["ls", "--json"]);
	expect(listed.code).toBe(0);
	const rows = json(listed);
	const row = rows.find((r: { id: string }) => r.id === id);
	expect(row).toMatchObject({
		facts: {
			repo: {
				target: w.target,
				base: "main",
				sparse: null,
				revision: head.stdout.toString().trim(),
				profiles: expect.any(String),
			},
		},
	});
	expect(rows.find((r: { id: string }) => r.id === legacy)).not.toHaveProperty(
		"facts",
	);
	const single = await w.call(["ls", id, "--json"]);
	expect(single.code).toBe(0);
	expect(json(single).facts).toEqual(row.facts);
	expect(json(single)).not.toHaveProperty("snapshot");
	const old = await w.call(["ls", legacy, "--json"]);
	expect(old.code).toBe(0);
	expect(json(old)).not.toHaveProperty("facts");
});

test("a missing target.repo exits 2 when -c gave it, and 1 when a config file did", async () => {
	const w = await repoWorld();
	const missing = join(w.cwd, "gone");
	const script = join(REPO, "mark.ts");
	const flagged = await w.call([
		"compose",
		script,
		"-c",
		`target.repo=${missing}`,
	]);
	expect(flagged.code).toBe(2);
	expect(flagged.err).toContain("does not exist");
	writeFileSync(
		join(w.cwd, ".maestro/config.yaml"),
		`target:\n  repo: ${missing}\n  base: main\n`,
	);
	const filed = await w.call(["compose", script]);
	expect(filed.code).toBe(1);
	expect(filed.err).toContain("does not exist");
});

test("a lane ref names a version by the instance id ls shows, ls shows its disk use and prune frees it", async () => {
	const w = await repoWorld();
	const marked = await w.call(["perform", join(REPO, "mark.ts")]);
	expect(marked).toMatchObject({ code: 0 });
	const id = idOf(marked);

	const shown = "parMap[risk]/skeptic";
	expect((await w.call(["ls", id])).out).toContain(shown);
	const { instances } = json(await w.call(["ls", id, "--json"]));
	const ref = `${id}.${shown}`;
	expect(
		instances.find((i: { node: string }) => i.node === "parMap/skeptic")?.name,
	).toBe(shown);
	const followed = await w.call([
		"perform",
		join(REPO, "follow.ts"),
		"--from",
		ref,
	]);
	expect(followed).toMatchObject({ code: 0 });

	const diskOf = async () =>
		json(await w.call(["ls", "--json"])).find(
			(r: { id: string }) => r.id === id,
		)?.diskUse;
	expect(await diskOf()).toBeLessThan(64 * 1024);
	expect(await w.call(["prune", id, "--yes"])).toMatchObject({ code: 0 });
	expect(await diskOf()).toBeUndefined();
	expect(
		await w.call(["perform", join(REPO, "follow.ts"), "--from", ref]),
	).toMatchObject({ code: 1 });
});

async function smokeFile() {
	const file = join(await scratch(), "smoke.ts");
	writeFileSync(
		file,
		`import { check, fresh, JsonOut, MarkdownOut, read, seat } from "@maestro/host-repo-sdk";
import { composition, List, Struct, Text } from "@maestro/sdk";

const Rows = Struct({ rows: List(Struct({ name: Text() })) });

export const smoke = composition("smoke", { examples: [{}] }, () => {
	const a = seat("smoke")({
		label: "a",
		task: "nothing",
		lane: fresh(),
		out: { rows: JsonOut("rows.json", Rows), notes: MarkdownOut("notes.md") },
	});
	return check(read(a.out.lane), { run: "true" }, { label: "ok" });
});
`,
	);
	return file;
}

test("prune frees a repo concert's artifacts, sessions and lane version refs without a snapshot", async () => {
	const w = await repoWorld(SMOKE_RUNTIME("stub"));
	const performed = await w.call(["perform", await smokeFile()]);
	expect(performed.code).toBe(0);
	const id = idOf(performed);
	const data = join(w.env.XDG_DATA_HOME, "maestro");
	const store = join(data, "hosts/repo");
	const [target = ""] = readdirSync(store);
	const root = join(store, target);
	const artifacts = join(data, "concerts", id, "artifacts");
	const sessions = join(root, "sessions");
	const refs = () =>
		gitIn(
			root,
			"--git-dir=store.git",
			"for-each-ref",
			"--format=%(refname)",
			`refs/maestro/${id}/`,
		);
	expect(readdirSync(artifacts).length).toBeGreaterThan(0);
	expect(readdirSync(sessions).length).toBeGreaterThan(0);
	expect(refs()).not.toBe("");

	const [{ diskUse }] = json(await w.call(["ls", "--json"]));
	const db = new Database(join(data, "record.db"));
	db.run("UPDATE concerts SET snapshot = NULL, disk_use = NULL WHERE id = ?", [
		id,
	]);
	db.close();
	const pruned = await w.call(["prune", id, "--yes", "--json"]);
	expect(pruned).toMatchObject({ code: 0 });
	expect(json(pruned)).toEqual({ pruned: [id], freed: diskUse, failures: [] });
	expect(json(await w.call(["ls", "--json"]))).toEqual([]);
	expect(existsSync(artifacts)).toBe(false);
	expect(existsSync(sessions) ? readdirSync(sessions) : []).toEqual([]);
	expect(refs()).toBe("");
});

type RepoWorld = Awaited<ReturnType<typeof repoWorld>>;

function repositoryFolder(w: RepoWorld, target = w.target) {
	const host = join(w.env.XDG_DATA_HOME, "maestro/hosts/repo");
	const gitDir = targetGitDir(host, target);
	if (gitDir === undefined) throw new Error(`no store for ${target}`);
	return dirname(gitDir);
}

function ageStore(folder: string) {
	const stamp = new Date(Date.now() - 2 * 86_400_000);
	utimesSync(join(folder, "store.git/HEAD"), stamp, stamp);
}

async function markRepository(w: RepoWorld, target = w.target) {
	const done = await w.call([
		"perform",
		join(REPO, "mark.ts"),
		"-c",
		`target.repo=${target}`,
	]);
	expect(done.code).toBe(0);
	return idOf(done);
}

const pruneRepos = (w: RepoWorld, ...args: string[]) =>
	w.call(["prune", ...args, "--yes", "--json"]);

describe("prune repository folders", () => {
	test("a whole prune clears both an older concert's store and an unused store left by an earlier prune", async () => {
		const w = await repoWorld();
		await markRepository(w);
		const unused = repositoryFolder(w);
		ageStore(unused);
		await markRepository(w);
		expect((await pruneRepos(w, "--all")).code).toBe(0);
		expect(existsSync(unused)).toBe(true);
		ageStore(unused);

		const other = await toyTarget();
		const legacy = await markRepository(w, other);
		const current = await markRepository(w, other);
		const older = repositoryFolder(w, other);
		ageStore(older);
		using db = new Database(join(w.env.XDG_DATA_HOME, "maestro/record.db"));
		db.run("UPDATE concerts SET facts = NULL WHERE id = ?", [legacy]);

		expect(json(await pruneRepos(w, current)).pruned).toEqual([current]);
		expect(existsSync(unused)).toBe(true);
		expect(json(await pruneRepos(w, "--all")).pruned).toEqual([legacy]);
		expect([unused, older].filter(existsSync)).toEqual([]);
	});

	test("work-only and dry-run prunes leave an eligible repository folder alone", async () => {
		const w = await repoWorld();
		const first = await markRepository(w);
		const unused = repositoryFolder(w);
		expect(json(await pruneRepos(w, first)).pruned).toEqual([first]);
		ageStore(unused);

		const id = await markRepository(w, await toyTarget());
		expect((await pruneRepos(w, "--dry-run", id)).code).toBe(0);
		expect(existsSync(unused)).toBe(true);
		expect((await pruneRepos(w, "--work", id)).code).toBe(0);
		expect(existsSync(unused)).toBe(true);
		expect(json(await pruneRepos(w, id)).pruned).toEqual([id]);
		expect(existsSync(unused)).toBe(false);
	});

	test.each([
		["ref", true],
		["file beside the store", false],
	] as const)(
		"prune keeps a repository folder with a %s until it is gone",
		async (_, isRef) => {
			const w = await repoWorld();
			const id = await markRepository(w);
			const folder = repositoryFolder(w);
			const git = (...args: string[]) =>
				gitIn(folder, "--git-dir=store.git", ...args);
			const ref = "refs/tags/keep";
			const file = join(folder, "keep.txt");
			if (!isRef) writeFileSync(file, "keep");
			else {
				const commit = git(
					"for-each-ref",
					"--count=1",
					"--format=%(objectname)",
				);
				git("update-ref", ref, commit);
			}
			ageStore(folder);
			const later = await markRepository(w, await toyTarget());
			expect(json(await pruneRepos(w, id)).pruned).toEqual([id]);
			expect(existsSync(folder)).toBe(true);
			const kept = isRef
				? git("for-each-ref", "--format=%(refname)")
				: readFileSync(file, "utf8");
			expect(kept).toBe(isRef ? ref : "keep");
			if (isRef) git("update-ref", "-d", ref);
			else rmSync(file);
			ageStore(folder);
			expect(json(await pruneRepos(w, later)).pruned).toEqual([later]);
			expect(existsSync(folder)).toBe(false);
		},
	);

	test("retention after a perform removes the unused repository of the concert it prunes", async () => {
		const w = await repoWorld();
		const old = await markRepository(w);
		const folder = repositoryFolder(w);
		ageStore(folder);
		const settled = Date.now() - 2 * 86_400_000;
		using db = new Database(join(w.env.XDG_DATA_HOME, "maestro/record.db"));
		db.run("UPDATE concerts SET started_at = ?, settled_at = ? WHERE id = ?", [
			settled - 1000,
			settled,
			old,
		]);
		const rule = join(w.env.XDG_CONFIG_HOME, "maestro/config.yaml");
		await Bun.write(rule, "retention: { maxCount: 1 }\n");

		const fresh = await markRepository(w, await toyTarget());
		const rows = json(await w.call(["ls", "--all", "--json"]));
		expect(rows.map((row: { id: string }) => row.id)).toEqual([fresh]);
		expect(existsSync(folder)).toBe(false);
	});

	test.skipIf(process.getuid?.() === 0)(
		"a blocked repository removal warns without undoing the concert prune and is retried later",
		async () => {
			const w = await repoWorld();
			const id = await markRepository(w);
			const folder = repositoryFolder(w);
			ageStore(folder);
			const later = await markRepository(w, await toyTarget());
			chmodSync(folder, 0o555);
			try {
				const pruned = await pruneRepos(w, id);
				expect(json(pruned).pruned).toEqual([id]);
				expect(pruned.err).not.toBe("");
				expect(existsSync(folder)).toBe(true);
			} finally {
				if (existsSync(folder)) chmodSync(folder, 0o755);
			}
			expect(json(await pruneRepos(w, later)).pruned).toEqual([later]);
			expect(existsSync(folder)).toBe(false);
		},
	);
});

// Seams: compose's full JSON and saved IR, perform's exit and diagnostics, and the public record reader.
async function schemaFile() {
	const file = join(await scratch(), "schemas.ts");
	await Bun.write(
		file,
		`import { fresh, seat } from "@maestro/host-repo-sdk";
import { composition, iter, Json, Text, use } from "@maestro/sdk";

const First = Json({ type: "object", properties: { name: { type: "string", minLength: 1 } } });
const Second = Json({ properties: { name: { minLength: 1, type: "string" } }, type: "object" });
const inner = composition("inner", { ports: { task: Text() } }, (_, { task }) =>
	seat("smoke")({ task, lane: fresh(), reply: { first: First, second: Second } }),
);
export const schemas = composition("schemas", { examples: [{}] }, () => {
	use(inner, { task: "nothing" });
	return iter.parMap(["x", "y"], () => use(inner, { task: "nothing" }), { onError: "stop" });
});
`,
	);
	return file;
}

test("compose names every node, inner and scope port schema once, merging equal canonical JSON", async () => {
	const w = await repoWorld(SMOKE_RUNTIME("stub"));
	const file = await schemaFile();
	const shown = await w.call(["compose", file, "--json"]);
	expect(shown.code).toBe(0);
	const { ir } = json(shown).plan;
	expect(ir.irVersion).toBe("1.7");
	expect(ir.schemas).toBeObject();
	const maps: Record<string, unknown>[] = [
		...ir.nodes.flatMap((n: { in?: object; out?: object; inner?: object }) => [
			n.in ?? {},
			n.out ?? {},
			n.inner ?? {},
		]),
		...ir.scopes.map((s: { ports: object }) => s.ports),
	];
	const keys = maps.flatMap((ports) => Object.values(ports));
	expect(keys.length).toBeGreaterThan(0);
	expect(keys.filter((key) => typeof key !== "string")).toEqual([]);
	expect(keys.filter((key) => !Object.hasOwn(ir.schemas, String(key)))).toEqual(
		[],
	);
	const entries = Object.values(ir.schemas).map((schema) =>
		canonicalJson(schema),
	);
	expect(new Set(entries).size).toBe(entries.length);
	expect(new Set(keys)).toEqual(new Set(Object.keys(ir.schemas)));
	const equalSchema = {
		type: "object",
		properties: { name: { type: "string", minLength: 1 } },
	};
	expect(
		Object.values(ir.schemas).filter(
			(s) => canonicalJson(s) === canonicalJson(equalSchema),
		),
	).toEqual([equalSchema]);
	const agents = ir.nodes.filter(
		(n: { kind: string }) => n.kind === "repo.agent",
	);
	expect(agents.length).toBeGreaterThan(0);
	expect(
		agents.filter(
			(agent: { out: { first: unknown; second: unknown } }) =>
				agent.out.first !== agent.out.second,
		),
	).toEqual([]);
	expect(
		ir.nodes.some(
			(n: { inner?: object }) => Object.keys(n.inner ?? {}).length > 0,
		),
	).toBe(true);
	expect(
		ir.scopes.some((s: { ports: object }) => Object.keys(s.ports).length > 0),
	).toBe(true);
	const again = await w.call(["compose", file, "--json"]);
	expect(again.code).toBe(0);
	expect(json(again).plan.ir).toEqual(ir);
});

test("compose --out saves the same shared IR as the full JSON document", async () => {
	const w = await repoWorld(SMOKE_RUNTIME("stub"));
	const file = await schemaFile();
	const out = join(w.cwd, "shared.json");
	const shown = await w.call(["compose", file, "--json", "--out", out]);
	expect(shown.code).toBe(0);
	const saved = await Bun.file(out).json();
	expect(saved).toHaveProperty("schemas");
	expect(saved).toEqual(json(shown).plan.ir);
	expect(parseIr(saved).ok).toBe(true);
});

test("perform loads saved shared plan IR and its inline twin with the same record and refusal", async () => {
	const w = await repoWorld(SMOKE_RUNTIME("stub"));
	const shown = await w.call(["compose", await artsFile(), "--json"]);
	expect(shown.code).toBe(0);
	const loaded = parseIr(json(shown).plan.ir);
	expect(loaded.ok).toBe(true);
	if (!loaded.ok) return;
	const inline = loaded.ir;
	const agent = inline.nodes.find((n) => n.kind === "repo.agent");
	expect(agent?.out?.lane).toBeDefined();
	const shared = {
		...inline,
		schemas: { lane: agent?.out?.lane },
		nodes: inline.nodes.map((n) =>
			n.id === agent?.id ? { ...n, out: { ...n.out, lane: "lane" } } : n,
		),
	};
	const file = join(w.cwd, "plan.json");
	await Bun.write(file, JSON.stringify(inline));
	const first = await w.call(["perform", file]);
	expect(first.code).toBe(0);
	const id = idOf(first);
	await Bun.write(file, JSON.stringify(shared));
	const performed = await w.call(["perform", file]);
	expect(performed.code).toBe(0);
	const reader = openRecord(join(w.env.XDG_DATA_HOME, "maestro/record.db"));
	try {
		expect(reader.find(id)?.ir).toEqual(inline);
		expect(reader.find(idOf(performed))?.ir).toEqual(inline);
	} finally {
		reader.close();
	}
	writeFileSync(
		join(w.cwd, ".maestro/config.yaml"),
		`target: { repo: ${w.target}, base: main }\n`,
	);
	const sharedRefusal = await w.call(["perform", file, "--json"]);
	expect(sharedRefusal.code).not.toBe(0);
	await Bun.write(file, JSON.stringify(inline));
	const inlineRefusal = await w.call(["perform", file, "--json"]);
	expect(sharedRefusal).toEqual(inlineRefusal);
});

test("compose prints the plan, its graph and its flow, and refuses a param in a seat input, a bad `writes` pattern and config off its schema", async () => {
	const w = await repoWorld();
	const view = async (flag: string) => {
		const shown = await w.section(`maestro compose mark.ts ${flag}`, 100, [
			"compose",
			join(REPO, "mark.ts"),
			flag,
		]);
		expect(shown.code).toBe(0);
		expect(shown.err).toBe("");
		return shown;
	};
	const refused = async (given: keyof typeof SEAT_INPUTS) =>
		w.section(
			`maestro compose refused.ts --request request.md, the param given as ${given}`,
			100,
			await refusedCompose(w, SEAT_INPUTS[given]),
		);
	const badWrites = await w.section(
		"maestro compose refused.ts --request request.md, a `writes` pattern with a `..` segment",
		100,
		await refusedCompose(w, 'writes: ["docs/../README.md"]'),
	);
	const offSchema = (values: string, sets: string[]) =>
		w.section(`maestro compose mark.ts, with ${values}`, 100, [
			"compose",
			join(REPO, "mark.ts"),
			...sets.flatMap((set) => ["-c", set]),
		]);
	const unclaimed = () =>
		w.section(
			"maestro compose mark.ts, with a key nobody claims, 40 columns",
			40,
			[
				"compose",
				join(REPO, "mark.ts"),
				"-c",
				"nonsense_top_level_key_that_nobody_owns=1",
			],
		);
	await transcript(new URL("./transcripts/compose.txt", import.meta.url), [
		await view("--plan"),
		await view("--graph"),
		await view("--flow"),
		await refused("relay"),
		await refused("attachments"),
		badWrites,
		await offSchema(
			"-c values and keys off the schemas of `profiles` and `seats`",
			[
				"profiles.a.context.at=150%",
				"profiles.a.readOnly=[docs]",
				"profiles.Foo={}",
				"seats.foo=a",
				"seats.a/b/c=Bad",
			],
		),
		await offSchema("a bad `env` key in `target.prepare`", [
			"target.prepare.run=just build",
			"target.prepare.env.A-B=x",
		]),
		await offSchema("a number as `target.prepare`", ["target.prepare=7"]),
		await unclaimed(),
	]);
});

const STUB_DELAY_MS = 700;

test("the built-in stub harness, delayed per turn, performs an agent that declares outputs, and the check after it settles ok", async () => {
	const file = await smokeFile();
	const w = await repoWorld(SMOKE_RUNTIME("stub"), {
		MAESTRO_STUB_DELAY: `${STUB_DELAY_MS}ms`,
	});
	const began = Date.now();
	const done = await w.call(["perform", file]);
	expect(Date.now() - began).toBeGreaterThanOrEqual(STUB_DELAY_MS);
	expect(done).toMatchObject({ code: 0 });
	const { instances } = json(await w.call(["ls", idOf(done), "--json"]));
	expect(instances.map((i: { status: string }) => i.status)).toEqual([
		"ok",
		"ok",
	]);
});

test("a malformed MAESTRO_STUB_DELAY fails the stub agent, naming it", async () => {
	const w = await repoWorld(SMOKE_RUNTIME("stub"), {
		MAESTRO_STUB_DELAY: "soon",
	});
	const done = await w.call(["perform", await smokeFile()]);
	expect(done.code).not.toBe(0);
	expect(done.out + done.err).toContain("MAESTRO_STUB_DELAY");
});

async function artsFile() {
	const file = join(await scratch(), "arts.ts");
	writeFileSync(
		file,
		`import { fresh, MarkdownOut, seat } from "@maestro/host-repo-sdk";
import { composition, iter, use } from "@maestro/sdk";

const smoke = seat("smoke");

const inner = composition("inner", { examples: [{}] }, () =>
	smoke({
		label: "a",
		task: "nothing",
		lane: fresh(),
		out: { notes: MarkdownOut("notes.md") },
	}),
);

export const arts = composition("arts", { examples: [{}] }, () => {
	use(inner, {});
	return iter.parMap(["x", "y"], () =>
		smoke({ label: "b", task: "nothing", lane: fresh() }),
		{ onError: "stop" },
	);
});
`,
	);
	return file;
}

test("a stub seat declaring a reply field ends ok, a code node reads the placeholder, and ls gives both as outputs", async () => {
	const w = await repoWorld(SMOKE_RUNTIME("stub"));
	const file = join(await scratch(), "typed.ts");
	writeFileSync(
		file,
		`import { fresh, seat } from "@maestro/host-repo-sdk";
import { code, composition, Enum, Struct, Text } from "@maestro/sdk";

const smoke = seat("smoke");

export const tierOf = ({ map }: { map: { tier: string } }) => {
	if (map.tier !== "small") throw new Error(\`read \${map.tier}\`);
	return { tier: map.tier };
};

export const typed = composition("typed", { examples: [{}] }, () => {
	const agent = smoke({
		task: "nothing",
		lane: fresh(),
		reply: { map: Struct({ tier: Enum(["small", "large"]) }) },
	});
	return code(tierOf, { in: { map: agent.out.map }, out: { tier: Text() } });
});
`,
	);
	const done = await w.call(["perform", file]);
	expect(done).toMatchObject({ code: 0 });
	const id = idOf(done);
	const outputsOf = async (instance: string) =>
		json(await w.call(["ls", id, instance, "--json"])).outputs;
	expect(await outputsOf("agent")).toEqual({ map: { tier: "small" } });
	expect(await outputsOf("tierOf")).toEqual({ tier: "small" });
	expect(
		(await w.call(["art", "show", id, "agent", "staged/outputs.yaml"])).out,
	).toBe("map:\n  tier: small");
});

test("ls shows current-attempt spend, activity and lane changes before an agent settles", async () => {
	const limits = "    limits: { timeout: 1m, tokens: 250 }\n";
	const w = await repoWorld(SMOKE_RUNTIME("stub", "listing-model") + limits);
	const file = join(await scratch(), "draft.ts");
	await Bun.write(
		file,
		`import { changeset, fresh, seat } from "@maestro/host-repo-sdk";
import { composition } from "@maestro/sdk";
export const draft = composition("draft", { examples: [{}] }, () =>
	changeset(seat("smoke")({ label: "build", task: "edit", lane: fresh() }).out.lane),
);
`,
	);
	const failed = await w.call(["perform", file], {
		hosts: [
			repoHost({
				harnesses: [
					stubHarness([
						{ emit: { type: "usage", tokens_in: 100 } },
						{
							emit: {
								type: "tool",
								name: "bash",
								input: { command: "earlier-attempt" },
							},
						},
						{ emit: { type: "fault", reason: "try again" } },
					]),
				],
			}),
		],
	});
	expect(failed.code).toBe(1);
	const id = idOf(failed);
	const stub = stubHarness([
		{ write: "draft.txt", content: "first\nsecond\n" },
		// The text is also the stub's final reply.
		{
			emit: {
				type: "text",
				text: '{"report":{"summary":"checking the draft"}}',
			},
		},
		{
			emit: {
				type: "tool",
				id: "one",
				name: "bash",
				input: { command: "just test" },
			},
		},
		{ emit: { type: "tool_result", id: "one", bytes: 42 } },
		{
			emit: {
				type: "tool",
				id: "two",
				name: "bash",
				input: { command: "just test" },
			},
		},
		{ emit: { type: "usage", tokens_in: 12, tokens_out: 3 } },
		{ emit: { type: "context", used: 120 } },
	]);
	const { harness, ready, release } = beforeSettlement(stub);
	const host = repoHost({ harnesses: [harness] });
	const call = (args: string[]) => w.call(args, { hosts: [host] });
	const resumed = call(["resume", id]);
	try {
		expect(await Promise.race([ready.then(() => "running"), resumed])).toBe(
			"running",
		);
		const listed = await call(["ls", id, "--json"]);
		expect(listed.code).toBe(0);
		const rows = json(listed).instances.filter(
			(i: { name: string; status: string }) =>
				i.name === "build" && i.status === "running",
		);
		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({
			status: "running",
			harness: "stub",
			model: "listing-model",
			tokens: 27,
			limits: { timeoutMs: 60_000, tokens: 250 },
			last: {
				at: expect.any(Number),
				kind: "tool",
				text: 'bash {"command":"just test"}',
			},
			repeats: { count: 2, text: 'bash {"command":"just test"}' },
			lane: { files: 1, added: 2, removed: 0 },
		});
	} finally {
		release();
		await resumed;
	}
	expect((await resumed).code).toBe(0);
	const settled = json(await call(["ls", id, "--json"])).instances.find(
		(i: { name: string }) => i.name === "build",
	);
	expect(settled.status).toBe("ok");
	const patch = await call(["changeset", "show", id]);
	expect(patch.code).toBe(0);
	expect(patch.out).toContain("+first\n+second");
	for (const key of ["limits", "last", "repeats", "lane"])
		expect(settled).not.toHaveProperty(key);
	expect((await call(["ls", id])).out).not.toContain("\nRunning\n");
});

function beforeSettlement(stub: Harness) {
	const ready = Promise.withResolvers<string>();
	const release = Promise.withResolvers<void>();
	const harness: Harness = {
		...stub,
		run(req) {
			const run = stub.run(req);
			async function* events() {
				for await (const event of run.events) {
					if (event.kind === "settled") {
						ready.resolve(req.lane);
						await release.promise;
					}
					yield event;
				}
			}
			return { ...run, events: events() };
		},
	};
	return { harness, ready: ready.promise, release: release.resolve };
}

test("ls counts changed nested repositories without running their config or staging the lane", async () => {
	const w = await repoWorld(SMOKE_RUNTIME("stub"));
	const source = await toyTarget();
	for (const name of ["same", "moved", "gone"])
		gitIn(w.target, "clone", "-q", source, name);
	await Bun.write(join(w.target, "tracked.txt"), "before\nkeep\n");
	await Bun.write(
		join(w.target, ".gitmodules"),
		'[submodule "moved"]\n\tpath = moved\n\turl = ./moved\n\tignore = all\n',
	);
	gitIn(w.target, "add", "same", "moved", "gone", "tracked.txt", ".gitmodules");
	gitIn(w.target, "commit", "-qm", "tracked work");
	const live = beforeSettlement(stubHarness([]));
	const host = repoHost({ harnesses: [live.harness] });
	const call = (args: string[]) => w.call(args, { hosts: [host] });
	const performing = call(["perform", join(REPO, "failing.ts")]);
	try {
		const dir = await Promise.race([live.ready, performing.then(() => "")]);
		expect(dir).not.toBe("");
		const [concert] = json(await call(["ls", "--json"]));
		const read = async () => {
			const result = await call(["ls", concert.id, "--json"]);
			expect(result.code).toBe(0);
			return json(result).instances.find(
				(row: { name: string }) => row.name === "build",
			);
		};
		const marker = join(w.root, "nested-command-ran");
		for (const name of ["same", "moved", "new"]) {
			rmSync(join(dir, name), { recursive: true, force: true });
			gitIn(dir, "clone", "-q", source, name);
		}
		gitIn(join(dir, "moved"), "commit", "-qm", "move", "--allow-empty");
		for (const name of ["same", "new"])
			gitIn(join(dir, name), "config", "core.fsmonitor", `touch '${marker}'`);
		rmSync(join(dir, "gone"), { recursive: true, force: true });
		await Bun.write(join(dir, "tracked.txt"), "after\nkeep\nextra\n");
		const staged = gitIn(dir, "ls-files", "--stage");
		const row = await read();
		expect(existsSync(marker)).toBe(false);
		expect(gitIn(dir, "ls-files", "--stage")).toBe(staged);
		expect(readFileSync(join(dir, "tracked.txt"), "utf8")).toBe(
			"after\nkeep\nextra\n",
		);
		expect(row).toMatchObject({
			limits: {},
			repeats: null,
			lane: { files: 4, added: 2, removed: 1 },
		});
		const db = new Database(join(w.env.XDG_DATA_HOME, "maestro/record.db"));
		try {
			db.run("UPDATE concerts SET snapshot = ? WHERE id = ?", [
				"[",
				concert.id,
			]);
		} finally {
			db.close();
		}
		expect(await read()).toHaveProperty("lane", {
			files: 4,
			added: 2,
			removed: 1,
		});
		const stamp = new Date(Date.now() + 60_000);
		utimesSync(join(dir, ".gitmodules"), stamp, stamp);
		await Bun.write(
			join(dir, "large.txt"),
			`${"x".repeat(16 * 1024 * 1024)}\nlast\n`,
		);
		expect(await read()).toHaveProperty("lane", {
			files: 5,
			added: 4,
			removed: 1,
		});
		const away = `${dir}.away`;
		renameSync(dir, away);
		try {
			expect(await read()).toHaveProperty("lane", null);
			const listed = await call(["ls", concert.id]);
			expect(runningDetails(listed.out, "build").length).toBeGreaterThan(0);
		} finally {
			renameSync(away, dir);
		}
	} finally {
		live.release();
		await performing;
	}
});

function runningDetails(out: string, instance: string) {
	const running = out.split("\nRunning\n")[1]?.split("\n") ?? [];
	const head = running.findIndex((line) => line.split(/\s+/)[0] === instance);
	expect(head).toBeGreaterThanOrEqual(0);
	const next = running.findIndex((line, i) => i > head && /^\S/.test(line));
	return running
		.slice(head + 1, next < 0 ? undefined : next)
		.filter((line) => line.trim() !== "" && !/^\s+\S+ ago {2}/.test(line));
}

test("ls shows no lane line for an agent that only opened a lane to read", async () => {
	const w = await repoWorld(SMOKE_RUNTIME("stub"));
	const file = join(await scratch(), "readonly.ts");
	await Bun.write(
		file,
		`import { check, fresh, read, seat } from "@maestro/host-repo-sdk";
import { composition } from "@maestro/sdk";
export const readonly = composition("readonly", { examples: [{}] }, () => {
	const seed = check(fresh(), { run: "true" });
	return seat("smoke")({ label: "reader", task: "read", lane: read(seed.out.lane) });
});
`,
	);
	const live = beforeSettlement(stubHarness([]));
	const host = repoHost({ harnesses: [live.harness] });
	const call = (args: string[]) => w.call(args, { hosts: [host] });
	const performing = call(["perform", file]);
	try {
		expect(
			await Promise.race([live.ready.then(() => "running"), performing]),
		).toBe("running");
		const [concert] = json(await call(["ls", "--json"]));
		const listed = await call(["ls", concert.id]);
		expect(listed.code).toBe(0);
		expect(runningDetails(listed.out, "reader")).toEqual([]);
	} finally {
		live.release();
		await performing;
	}
});

const CLI_SCRIPT = join(import.meta.dir, "maestro.ts");

async function laneReadGate(concert: string) {
	const bin = await scratch();
	const gate = join(bin, "gate");
	const marker = join(bin, "pid");
	const mode = join(bin, "mode");
	const realGit = shellArg(Bun.which("git") ?? "");
	const fifo = Bun.spawnSync(["mkfifo", gate]);
	expect(fifo.exitCode).toBe(0);
	const git = join(bin, "git");
	await Bun.write(
		git,
		`#!/bin/sh
case "$PWD \${GIT_WORK_TREE-} $*" in
	*"/${concert}/build/work"*)
		read -r mode <${shellArg(mode)}
		if [ "$mode" = fail ]; then exit 1; fi
		if [ "$mode" = pause ]; then
			exec 3<>${shellArg(gate)}
			printf '%s\\n' "$$" >${shellArg(marker)}
			exec ${realGit} hash-object --stdin <&3
		fi
		;;
esac
exec ${realGit} "$@"
`,
	);
	chmodSync(git, 0o755);
	return { marker, mode, path: `${bin}:${GIT_ENV.PATH}` };
}

async function withListedLane(
	run: (
		list: (mode: "read" | "pause" | "fail") => ReturnType<typeof spawnListing>,
		marker: string,
		temp: string,
	) => Promise<void>,
) {
	const w = await repoWorld(SMOKE_RUNTIME("stub"));
	const { id, stop } = await performKept(w, Date.now());
	try {
		const gate = await laneReadGate(id);
		const temp = await scratch();
		await run(
			(mode) => {
				writeFileSync(gate.mode, `${mode}\n`);
				return spawnListing(w, id, { PATH: gate.path, TMPDIR: temp });
			},
			gate.marker,
			temp,
		);
	} finally {
		await stop();
	}
}

function spawnListing(
	w: Awaited<ReturnType<typeof repoWorld>>,
	id: string,
	env: Record<string, string>,
) {
	return Bun.spawn([process.execPath, CLI_SCRIPT, "ls", id, "--json"], {
		cwd: w.cwd,
		env: { ...process.env, ...w.env, ...env },
		stdout: "pipe",
		stderr: "pipe",
		timeout: 5000,
		killSignal: "SIGKILL",
	});
}

test("ls leaves no temporary files after a successful or failed lane read", async () => {
	await withListedLane(async (list, _, temp) => {
		for (const mode of ["read", "fail"] as const) {
			const child = list(mode);
			const [out, code] = await Promise.all([
				new Response(child.stdout).text(),
				child.exited,
			]);
			expect(code).toBe(0);
			const { instances } = JSON.parse(out);
			expect(instances).toContainEqual(
				expect.objectContaining({
					name: "build",
					status: "running",
					lane: mode === "read" ? { files: 1, added: 2, removed: 1 } : null,
				}),
			);
			expect(readdirSync(temp)).toEqual([]);
		}
	});
});

test.each([
	["SIGINT", 130],
	["SIGTERM", 143],
	["SIGHUP", 129],
] as const)(
	"%s stops ls during a lane read without printing a listing or leaving work behind",
	async (signal, status) => {
		await withListedLane(async (list, marker, temp) => {
			const child = list("pause");
			const out = new Response(child.stdout).text();
			let gitPid = 0;
			try {
				await until(
					() =>
						existsSync(marker) && readFileSync(marker, "utf8").endsWith("\n"),
					3000,
				);
				gitPid = Number(readFileSync(marker, "utf8"));
				expect(gitPid).toBeGreaterThan(1);
				child.kill(signal);
				const code = await child.exited;
				const left = {
					code,
					out: await out,
					gitRunning: existsSync(`/proc/${gitPid}`),
					temporary: readdirSync(temp),
				};
				expect(left).toEqual({
					code: status,
					out: "",
					gitRunning: false,
					temporary: [],
				});
			} finally {
				try {
					if (gitPid > 1) process.kill(gitPid, "SIGKILL");
				} catch {
					// Git already exited.
				}
				child.kill("SIGKILL");
				await child.exited;
			}
		});
	},
	10_000,
);

test("watch records profile limits on the agent start event", async () => {
	const w = await repoWorld(
		`${SMOKE_RUNTIME("stub")}    limits: { timeout: 2m, tokens: 900 }\n`,
	);
	const done = await w.call(["perform", join(REPO, "failing.ts")]);
	expect(done.code).toBe(0);
	const watched = await w.call(["watch", idOf(done), "--events", "--json"]);
	expect(watched.code).toBe(0);
	const events = watched.out.split("\n").map((line) => JSON.parse(line));
	const started = events.find((e) => e.event?.kind === "agent");
	expect(started?.event).toHaveProperty("limits", {
		timeoutMs: 120_000,
		tokens: 900,
	});
});

function stringLeaves(value: unknown): string[] {
	if (typeof value === "string") return [value];
	if (typeof value !== "object" || value === null) return [];
	return Object.values(value).flatMap(stringLeaves);
}

test("ls <concert> <instance> --json gives one step in full without duplicate report or host bookkeeping", async () => {
	const scripts = await scratch();
	await Bun.write(join(scripts, "a/map.json"), '{"tier":"small"}');
	await Bun.write(join(scripts, "a/notes.md"), "the artifact\n");
	await Bun.write(
		join(scripts, "a/events.jsonl"),
		[
			'{"type":"environment","mcp":["github"]}',
			'{"type":"environment","tools":[],"skills":["deploy"]}',
			'{"type":"answer","model":"scripted"}',
			'{"type":"usage","tokens_in":12,"tokens_out":3}',
			"",
		].join("\n"),
	);
	const w = await repoWorld(SMOKE_RUNTIME("stub"), {
		MAESTRO_STUB_OUTPUTS: scripts,
	});
	const file = join(await scratch(), "listing.ts");
	await Bun.write(
		file,
		`import { fresh, MarkdownOut, seat } from "@maestro/host-repo-sdk";
import { code, composition, Markdown, Struct, Text } from "@maestro/sdk";

export const task = () => ({ text: "inspect the artifact" });
export const consume = (_: { notes: string }) => ({ text: "consumed" });

export const listing = composition("listing", { examples: [{}] }, () => {
	const source = code(task, { out: { text: Text() } });
	const agent = seat("smoke")({
		label: "a",
		task: source.out.text,
		lane: fresh(),
		reply: { map: Struct({ tier: Text() }) },
		out: { notes: MarkdownOut("notes.md") },
	});
	return code(consume, { in: { notes: agent.out.notes }, out: { text: Text() } });
});
`,
	);
	const done = await w.call(["perform", file]);
	expect(done.code).toBe(0);
	const id = idOf(done);
	const listed = await w.call(["ls", id, "--json"]);
	expect(listed.code).toBe(0);
	const row = json(listed).instances.find(
		(i: { name: string }) => i.name === "a",
	);
	const stepKeys = [
		"name",
		"node",
		"kind",
		"expansion",
		"status",
		"stale",
		"startedAt",
		"settledAt",
		"elapsedMs",
		"tokens",
		"harness",
		"model",
		"profile",
		"notes",
	];
	const shown = await w.call(["ls", id, "a", "--json"]);
	expect(shown.code).toBe(0);
	expect(shown.err).toBe("");
	const detail = json(shown);
	expect(Object.keys(detail).sort()).toEqual(
		[
			...stepKeys,
			"metrics",
			"report",
			"outputs",
			"inputs",
			"artifacts",
			"session",
			"ranOn",
			"environment",
		].sort(),
	);
	expect(Object.keys(row).sort()).toEqual(stepKeys.sort());
	expect(detail).toMatchObject(row);
	// Bun's toMatchObject writes its asymmetric matchers into the object it is given, so it gets a copy of detail.
	expect(json(shown)).toMatchObject({
		name: "a",
		node: "a",
		expansion: "",
		status: "ok",
		stale: false,
		harness: "stub",
		model: "none",
		profile: "smoke",
		tokens: 27,
		metrics: { tokens_in: 12, tokens_out: 3 },
		report: { summary: "stub" },
		inputs: { prompt: "inspect the artifact" },
		outputs: { map: { tier: "small" }, notes: expect.any(String) },
		notes: { Environment: ["skills: deploy loaded, not declared"] },
		session: { id: `${id}.a`, dir: expect.any(String) },
		ranOn: { model: "scripted" },
	});
	expect(detail.report).toEqual({ summary: "stub" });
	for (const port of ["report", "session", "lane"])
		expect(detail.outputs).not.toHaveProperty(port);
	expect(Object.keys(detail.session).sort()).toEqual(["dir", "id"]);
	expect(statSync(detail.session.dir).isDirectory()).toBe(true);
	expect(Object.keys(detail.environment)).toEqual(["faults"]);
	const faults = stringLeaves(detail.environment.faults);
	expect(faults).toContain("deploy loaded, not declared");
	expect(faults).not.toContain("github loaded, not declared");
	const arts = await w.call(["art", "ls", id, "--json"]);
	expect(arts.code).toBe(0);
	const area = join(w.root, "data/maestro/concerts", id, "artifacts");
	const agentArts: { port: string; path: string }[] = json(arts).filter(
		(a: { instance: string }) => a.instance === "a",
	);
	expect(agentArts.map((a) => a.port).sort()).toEqual(["notes", "staged"]);
	const paths = agentArts.map(({ port, path }) => ({
		port,
		path: relative(area, path),
	}));
	expect(
		detail.artifacts.toSorted((a: { port: string }, b: { port: string }) =>
			a.port.localeCompare(b.port),
		),
	).toEqual(paths.toSorted((a, b) => a.port.localeCompare(b.port)));
	const note = agentArts.find((a) => a.port === "notes");
	expect(note).toBeDefined();
	const absolute = note?.path ?? "";
	const relativePath = relative(area, absolute);
	expect([absolute, relativePath]).toContain(detail.outputs.notes);
	const consumed = await w.call(["ls", id, "consume", "--json"]);
	expect(consumed.code).toBe(0);
	expect([absolute, relativePath]).toContain(json(consumed).inputs.notes);
	expect(json(consumed).outputs).toEqual({ text: "consumed" });
});

test("artifact ls dims the dash of an artifact no output port holds, on a terminal only", async () => {
	const w = await repoWorld(SMOKE_RUNTIME("stub"));
	const done = await w.call(["perform", await artsFile()]);
	expect(done).toMatchObject({ code: 0 });
	const id = idOf(done);
	const db = new Database(join(w.root, "data/maestro/record.db"));
	db.run("UPDATE instances SET outputs = NULL");
	db.close();
	const terminal = () => ({ columns: 200, rows: 24 });
	const dash = RegExp.escape("\u001b[2m-\u001b[22m");
	const on = await w.call(["art", "ls", id, "--color"], { terminal });
	expect(on.out).toMatch(new RegExp(`^inner/a +${dash} +\\w+/`, "m"));
	const piped = await w.call(["art", "ls", id]);
	expect(piped.out).toMatch(/^inner\/a +- +\w+\//m);
});

test("artifact lists a concert's artifacts, prints an instance's files by a unique ending, and refuses what names none", async () => {
	const w = await repoWorld(SMOKE_RUNTIME("stub"));
	const done = await w.call(["perform", await artsFile()]);
	expect(done).toMatchObject({ code: 0 });
	const id = idOf(done);
	const area = join(w.root, "data/maestro/concerts", id, "artifacts");
	const listed: { instance: string; port: string; path: string }[] = json(
		await w.call(["art", "ls", id, "--json"]),
	);
	expect(
		listed
			.filter((a) => a.instance === "inner/a")
			.map((a) => [a.port, a.path.startsWith(`${area}/`)]),
	).toEqual([
		["notes", true],
		["staged", true],
	]);
	const [head, ...table] = (await w.call(["artifact", "ls", id])).out.split(
		"\n",
	);
	expect(head).toBe(`artifacts  ${area}`);
	expect(table[0]).toMatch(/^instance +port +stale +path$/);
	const notesPath = listed.find((a) => a.port === "notes")?.path ?? "";
	expect(table).toContain(
		`inner/a      notes          ${notesPath.slice(area.length + 1)}`,
	);
	expect((await w.call(["art", "ls", id, "--path"])).out).toBe(
		listed.map((a) => a.path).join("\n"),
	);

	const staged = (name: string) =>
		readFileSync(
			join(listed.find((a) => a.port === "staged")?.path ?? "", name),
			"utf8",
		);
	const notes = listed.find((a) => a.port === "notes")?.path ?? "";
	const raw = async (...args: string[]) => {
		const written: string[] = [];
		const done = await w.call(["art", "show", id, ...args], {
			stdout: (line) => written.push(`${line}\n`),
			stdoutBytes: (bytes) => written.push(new TextDecoder().decode(bytes)),
		});
		expect(done.code).toBe(0);
		return written.join("");
	};
	const patch =
		"diff --git a/f b/f\n--- a/f\n+++ b/f\n@@ -1 +1 @@\n-old\n+new\n";
	writeFileSync(
		join(listed.find((a) => a.port === "staged")?.path ?? "", "x.patch"),
		patch,
	);
	expect(await raw("a", "staged/x.patch")).toBe(patch);
	expect(await raw("a", "staged/x.patch", "--color")).toBe(diffColored(patch));
	expect(await raw("a", "staged/x.patch", "--color", "--no-color")).toBe(patch);
	expect(await raw("a", "staged/prompt.md", "--color")).toBe(
		staged("prompt.md"),
	);
	const latin1 = Buffer.from(
		"diff --git a/f b/f\n--- a/f\n+++ b/f\n@@ -1 +1 @@\n-caf\xe9\n+na\xefve\n",
		"latin1",
	);
	writeFileSync(
		join(listed.find((a) => a.port === "staged")?.path ?? "", "x.patch"),
		latin1,
	);
	const bytes: Buffer[] = [];
	await w.call(["art", "show", id, "a", "staged/x.patch", "--color"], {
		stdoutBytes: (b) => bytes.push(Buffer.from(b)),
	});
	expect(Buffer.concat(bytes).includes(Buffer.from("caf\xe9", "latin1"))).toBe(
		true,
	);
	rmSync(join(listed.find((a) => a.port === "staged")?.path ?? "", "x.patch"));
	const prompt = staged("prompt.md");
	expect(await raw("a", "staged/prompt.md")).toBe(prompt);
	const ended = (text: string) =>
		text === "" || text.endsWith("\n") ? text : `${text}\n`;
	expect(await raw("inner/a")).toBe(
		`══ notes.md\n${ended(readFileSync(notes, "utf8"))}══ staged/instructions.md\n${ended(staged("instructions.md"))}══ staged/prompt.md\n${prompt}`,
	);
	expect(await raw("a", "notes.md", "--path")).toBe(`${notes}\n`);
	const instances = json(await w.call(["ls", id, "--json"])).instances;
	const b = instances.find(
		(i: { node: string; expansion: string }) =>
			i.node === "parMap/b" && i.expansion === "[x]",
	);
	expect(b.name).toBe("parMap[x]/b");
	expect(listed.filter((a) => a.instance === b.name).length).toBeGreaterThan(0);
	const bStaged = listed.find((a) => a.instance === "parMap[x]/b")?.path ?? "";
	expect(await raw("parMap[x]/b")).toBe(
		`══ staged/instructions.md\n${readFileSync(join(bStaged, "instructions.md"), "utf8")}══ staged/prompt.md\n${readFileSync(join(bStaged, "prompt.md"), "utf8")}`,
	);

	expect(await w.call(["art", "show", id, "parMap"])).toMatchObject({
		code: 1,
		err: `error: instance 'parMap' of concert ${id} has no artifacts yet\n  See where it stands with 'maestro ls ${id}'`,
	});
	for (const ending of ["b", "parMap/b"])
		expect(await w.call(["art", "show", id, ending])).toMatchObject({
			code: 2,
			err: `error: '${ending}' ends 2 instances: parMap[x]/b, parMap[y]/b\n  Name one of them in full`,
		});
	const HELP = "or see 'maestro artifact --help' for examples";
	const LS = `Name one as 'maestro ls' lists it, ${HELP}`;
	const SHOW = `Name one as 'maestro artifact ls <concert>' lists it, ${HELP}`;
	const MANY = `Name a file by its name, or leave it out to print every file, ${HELP}`;
	const FIX =
		"Run 'maestro artifact ls <concert>', or 'maestro artifact show <concert> <instance>'";
	for (const [args, last] of [
		[["ls"], LS] as const,
		[["ls", id, "a"], LS] as const,
		[["show", id], SHOW] as const,
		[["show", id, "a", "b", "c"], MANY] as const,
		[["show", id, "nope"], `List them with 'maestro ls ${id}'`] as const,
		[
			["show", id, "a", "nope.md"],
			`List them with maestro art show ${id} inner/a --path`,
		] as const,
		[
			["show", id, "a", "--json"],
			"Drop --json to print the instance's files",
		] as const,
		[["ls", id, "--json", "--path"], "Drop one of them"] as const,
		[[id], FIX] as const,
		[[id, "a"], FIX] as const,
		[[], FIX] as const,
	]) {
		const refused = await w.call(["art", ...args]);
		expect(refused.code).toBe(2);
		const text: string = refused.err || json(refused).error;
		expect(text.split("\n").at(-1)?.trim()).toBe(last);
	}
	expect((await w.call(["art", id])).err).toStartWith(
		`error: expected ls or show, got '${id}'`,
	);
	const db = new Database(join(w.root, "data/maestro/record.db"));
	db.run(
		"UPDATE instances SET stale = 1 WHERE (node, expansion) IN (SELECT node, expansion FROM artifacts WHERE path LIKE '%notes.md')",
	);
	db.close();
	const note = "warning: instance 'inner/a' is stale, from an earlier attempt";
	const marked: { instance: string; stale?: true }[] = json(
		await w.call(["art", "ls", id, "--json"]),
	);
	expect(
		marked.map((a) => [a.instance === "inner/a", "stale" in a, a.stale]),
	).toEqual(
		marked.map((a) =>
			a.instance === "inner/a" ? [true, true, true] : [false, false, undefined],
		),
	);
	expect(
		(await w.call(["art", "ls", id])).out
			.split("\n")
			.filter((l) => /^\S+ +\S+ +stale +\S+\/\S+$/.test(l))
			.map((l) => l.split(" ")[0]),
	).toEqual(["inner/a", "inner/a"]);
	for (const args of [["a"], ["a", "notes.md"], ["a", "--path"]])
		expect((await w.call(["art", "show", id, ...args])).err).toBe(note);
	expect((await w.call(["art", "show", id, "parMap[x]/b"])).err).toBe("");
	rmSync(notes);
	expect(await w.call(["art", "show", id, "a", "notes.md"])).toMatchObject({
		code: 1,
		err: `error: the artifact is not at ${notes}\n  Perform the concert again, or pick another instance`,
	});
});

async function gated(gate = "/"): Promise<string> {
	const file = join(await scratch(), "gated.ts");
	writeFileSync(
		file,
		`import { existsSync } from "node:fs";
import { check, fresh, read, seat } from "@maestro/host-repo-sdk";
import { code, composition, Text } from "@maestro/sdk";

export function opened() {
	if (!existsSync("${gate}")) throw new Error("gate closed");
	return { text: "go" };
}

export const gated = composition("gated", { examples: [{}] }, () => {
	const gate = code(opened, { in: {}, out: { text: Text() } });
	const a = seat("smoke")({ label: "a", task: gate.out.text, lane: fresh() });
	return check(read(a.out.lane), { run: "true" }, { label: "ok" });
});
`,
	);
	return file;
}

async function pairFile() {
	const file = join(await scratch(), "pair.ts");
	writeFileSync(
		file,
		`import { fresh, seat } from "@maestro/host-repo-sdk";
import { composition } from "@maestro/sdk";

export const pair = composition("pair", { examples: [{}] }, () => {
	seat("smoke")({ label: "a", task: "nothing", lane: fresh() });
	return seat("other")({ label: "b", task: "nothing", lane: fresh() });
});
`,
	);
	return file;
}

async function trioFile() {
	const file = join(await scratch(), "trio.ts");
	writeFileSync(
		file,
		`import { fresh, seat } from "@maestro/host-repo-sdk";
import { composition } from "@maestro/sdk";

export const trio = composition("trio", { examples: [{}] }, () => {
	seat("smoke")({ label: "a", task: "nothing", lane: fresh() });
	seat("other")({ label: "b", task: "nothing", lane: fresh() });
	return seat("third")({ label: "c", task: "nothing", lane: fresh() });
});
`,
	);
	return file;
}

test("compose seats a profile on the antigravity harness", async () => {
	const w = await repoWorld(SMOKE_RUNTIME("antigravity", "gemini-4-neon-high"));
	const composed = await w.call(["compose", await smokeFile()]);
	expect(composed.err).not.toContain("is not loaded");
	expect(composed.code).toBe(0);
});

test("compose refuses harness extras on a profile seated on the antigravity harness", async () => {
	const w = await repoWorld();
	profileIn(
		w.cwd,
		"smoke",
		"runtime: { harness: antigravity, model: gemini-4-neon-high }\nharnessExtras: extras\n",
	);
	mkdirSync(join(w.cwd, ".maestro/profiles/smoke/extras"));
	const composed = await w.call(["compose", await smokeFile()]);
	expect(composed.code).toBe(1);
	expect(composed.err).toContain("profiles.smoke.harnessExtras");
});

const SEAT_INPUTS = {
	relay: "relay: { brief: request }",
	attachments: 'attachments: { brief: { artifact: request, hint: "input" } }',
};

async function refusedCompose(w: { cwd: string }, input: string) {
	const file = join(w.cwd, "refused.ts");
	await Bun.write(join(w.cwd, "request.md"), "Read me.\n");
	await Bun.write(
		file,
		`import { fresh, seat } from "@maestro/host-repo-sdk";
import { composition, Markdown } from "@maestro/sdk";

export const refused = composition("refused", { params: { request: Markdown() }, examples: [{}] },
	({ request }) => seat("smoke")({ task: "Review the input", lane: fresh(), ${input} }),
);
`,
	);
	return ["compose", file, "--request", "request.md"];
}

// The human output is in compose.txt.
test.each([
	["TYPE.relay", SEAT_INPUTS.relay],
	["TYPE.attachments", SEAT_INPUTS.attachments],
])(
	"compose diagnoses a root file param in a seat input as %s",
	async (code, input) => {
		const w = await repoWorld(SMOKE_RUNTIME("stub"));
		const args = await refusedCompose(w, input);
		const reported = await w.call([...args, "--json"]);
		expect(reported.code).not.toBe(0);
		const document = reported.out ? json(reported) : reported.err;
		// Read before toMatchObject: Bun's arrayContaining leaves the matched array without its methods.
		const diagnostic = document.diagnostics?.find(
			(d: { code: string }) => d.code === code,
		);
		expect(document).toMatchObject({
			diagnostics: expect.arrayContaining([expect.objectContaining({ code })]),
		});
		expect(diagnostic.hint).toMatch(/\bcode\b/);
		expect(diagnostic.hint).toMatch(/\bliteral\b/);
		expect(reported.out).not.toContain("This is a bug in maestro");
		expect(reported.err).not.toContain("This is a bug in maestro");

		const shown = await w.call(args);
		expect(shown.code).not.toBe(0);
	},
);

describe("profiles with no runtime", () => {
	test("--json on a gapped composition gives one JSON document", async () => {
		const w = await repoWorld();
		const composed = await w.call(["compose", await smokeFile(), "--json"]);
		expect(composed.code).toBe(1);
		expect(json(composed)).toMatchObject({ ok: false });
	});

	test("several gaps end on one line naming every preset that sets all of them", async () => {
		const w = await repoWorld();
		for (const name of ["other", "third"])
			profileIn(w.cwd, name, "instructions: instructions.md\n", {
				"instructions.md": "terse",
			});
		const both =
			"profiles:\n  '*':\n    runtime: { harness: stub, model: none }\n";
		await Bun.write(join(w.cwd, ".maestro/presets/alpha.yaml"), both);
		await Bun.write(join(w.cwd, ".maestro/presets/beta.yaml"), both);
		const composed = await w.call(["compose", await trioFile()]);
		expect(composed.err.split("\n")).toEqual([
			"error: profile smoke: no harness or model",
			"error: profile other: no harness or model",
			"error: profile third: no harness or model",
			"  Pass --preset alpha or --preset beta, which each set all of these",
		]);
		const closing =
			"Pass --preset alpha or --preset beta, which each set all of these";
		const { diagnostics } = json(
			await w.call(["compose", await trioFile(), "--json"]),
		);
		expect(diagnostics.map((d: { hint: string }) => d.hint)).toEqual([
			closing,
			closing,
			closing,
		]);
	});

	test("with no preset setting every gap, each gap gets the presets that set it, else the config fix", async () => {
		const w = await repoWorld();
		profileIn(w.cwd, "other", "instructions: instructions.md\n", {
			"instructions.md": "terse",
		});
		await Bun.write(
			join(w.cwd, ".maestro/presets/harness.yaml"),
			"profiles:\n  '*':\n    runtime: { harness: stub }\n",
		);
		await Bun.write(
			join(w.cwd, ".maestro/presets/just-smoke.yaml"),
			"profiles:\n  smoke:\n    runtime: { harness: stub, model: none }\n",
		);
		const composed = await w.call(["compose", await pairFile()]);
		expect(composed.err.split("\n")).toEqual([
			"error: profile smoke: no harness or model",
			"  Pass --preset just-smoke",
			"error: profile other: no harness or model",
			"  Set profiles.other.runtime.harness and profiles.other.runtime.model",
		]);
	});

	test("compose prints the graph on stdout, the gaps on stderr ending on the preset that sets them all, and exits 1", async () => {
		const w = await repoWorld();
		profileIn(w.cwd, "other", "instructions: instructions.md\n", {
			"instructions.md": "terse",
		});
		const both =
			"profiles:\n  '*':\n    runtime: { harness: stub, model: none }\n";
		await Bun.write(join(w.cwd, ".maestro/presets/all.yaml"), both);
		await Bun.write(
			join(w.cwd, ".maestro/presets/some.yaml"),
			"profiles:\n  smoke:\n    runtime: { harness: stub, model: none }\n",
		);
		const file = await pairFile();
		const out = join(await scratch(), "saved.json");
		const composed = await w.call(["compose", file, "--graph", "--out", out]);
		expect(composed.code).toBe(1);
		expect(composed.out).toContain("flowchart");
		expect(composed.err.split("\n")).toEqual([
			"error: profile smoke: no harness or model",
			"error: profile other: no harness or model",
			"  Pass --preset all, which sets all of these",
		]);
		expect(await Bun.file(out).exists()).toBe(false);
		expect(
			(await w.call(["compose", file, "--graph", "--preset", "all"])).code,
		).toBe(0);
	});

	test("a refusal from a -c exits as --json does", async () => {
		const w = await repoWorld();
		const args = [
			"compose",
			await smokeFile(),
			"-c",
			"profiles.smoke.runtime.harness=gone",
			"-c",
			"profiles.smoke.runtime.model=none",
		];
		const text = await w.call(args);
		expect(text.code).toBe((await w.call([...args, "--json"])).code);
	});

	test("one profile with neither is one error", async () => {
		const w = await repoWorld();
		const composed = await w.call(["compose", await smokeFile()]);
		expect(composed.code).toBe(1);
		expect(composed.out).toContain("instances");
		expect(composed.err.split("\n")).toEqual([
			"error: profile smoke: no harness or model",
			"  Set profiles.smoke.runtime.harness and profiles.smoke.runtime.model",
		]);
	});

	test("perform refuses a gap naming the preset that fills it", async () => {
		const w = await repoWorld();
		await Bun.write(
			join(w.cwd, ".maestro/presets/all.yaml"),
			"profiles:\n  '*':\n    runtime: { harness: stub, model: none }\n",
		);
		const refused = await w.call(["perform", await smokeFile()]);
		expect(refused.code).toBe(1);
		expect(refused.err.split("\n")).toEqual([
			"error: profile smoke: no harness or model",
			"  Pass --preset all",
		]);
	});

	test("a check config lacks is a gap carrying the setting it lacks, and a preset that sets it is the fix", async () => {
		const w = await repoWorld(SMOKE_RUNTIME("stub"));
		const file = (await smokeFile()).replace(".ts", "-checked.ts");
		writeFileSync(
			file,
			readFileSync(await smokeFile(), "utf8").replace(
				'task: "nothing",',
				'task: "nothing", checks: ["absent"],',
			),
		);
		await Bun.write(
			join(w.cwd, ".maestro/presets/checked.yaml"),
			'target:\n  checks:\n    absent: { run: "true", hint: it passes }\n',
		);
		const composed = await w.call(["compose", file]);
		expect(composed.code).toBe(1);
		expect(composed.err.split("\n")).toEqual([
			"error: 'a' may run check 'absent', which config 'target.checks' does not have",
			"  Pass --preset checked",
		]);
		const { diagnostics } = json(await w.call(["compose", file, "--json"]));
		expect(diagnostics[0].unset).toEqual([[["target", "checks", "absent"]]]);
		expect((await w.call(["compose", file, "--preset", "checked"])).code).toBe(
			0,
		);
	});
});

describe("profiles", () => {
	test("resume and encore keep stub profile layers and the recorded workspace outside it", async () => {
		const w = await repoWorld();
		profileIn(
			w.cwd,
			"smoke",
			"runtime: { harness: unavailable, model: expensive, thinking: high }\ninstructions: instructions.md\n",
			{ "instructions.md": "directory instructions" },
		);
		const preset = join(w.cwd, ".maestro/presets/stub.yaml");
		await Bun.write(
			preset,
			'profiles:\n  "*":\n    runtime: !replace { harness: stub }\n    instructions: !delete\n',
		);
		const gate = join(w.root, "gate");
		const file = await gated(gate);
		const performed = await w.call(["perform", file, "--preset", "stub"]);
		expect(performed.code).toBe(1);
		const id = idOf(performed);
		expect(id).not.toBe("");
		writeFileSync(gate, "");
		rmSync(preset);
		writeFileSync(join(w.cwd, ".maestro/config.yaml"), "[broken YAML");
		const foreign = await scratch();
		profileIn(
			foreign,
			"smoke",
			"runtime: { harness: unavailable, model: foreign }\n",
		);
		writeFileSync(join(foreign, ".maestro/config.yaml"), "[broken YAML");
		const outside = { cwd: foreign };
		const resumed = await w.call(["resume", id, "--json"], outside);
		expect(resumed.code).toBe(0);
		const encore = await w.call(
			["encore", id, "Improve it", "-c", "concurrency=2", "--json"],
			outside,
		);
		expect(encore.code).toBe(0);
		const neutral = { cwd: await scratch() };
		for (const concert of [id, json(encore).id]) {
			const listed = await w.call(["ls", concert, "--json"], outside);
			expect(listed.code).toBe(0);
			const instances: { node: string }[] = json(listed).instances;
			const agent = instances.find((instance) => instance.node === "a");
			expect(agent).toMatchObject({ harness: "stub", model: "stub" });
			expect(agent).not.toHaveProperty("thinking");
			const staged = await w.call(
				["art", "show", concert, "a", "staged/instructions.md"],
				neutral,
			);
			expect(staged.code).toBe(0);
			expect(staged.out.split("\n")).not.toContain("directory instructions");
		}
	});

	test("a runtime field on the command line or in a preset beats the config file's", async () => {
		const w = await repoWorld(SMOKE_RUNTIME("gone"));
		const file = await gated();
		await Bun.write(
			join(w.cwd, ".maestro/presets/free.yaml"),
			"profiles:\n  smoke:\n    runtime:\n      harness: stub\n",
		);
		const refused = await w.call(["perform", file]);
		expect(refused).toMatchObject({ code: 1 });
		expect(refused.err).toContain("profile smoke runs on harness 'gone'");
		for (const flags of [
			["--preset", "free"],
			["-c", "profiles.smoke.runtime.harness=stub"],
		])
			expect(await w.call(["perform", file, ...flags])).toMatchObject({
				code: 0,
			});
	});

	test("compose lists each agent's node, seat, profile, harness, model and thinking, in text and JSON", async () => {
		const w = await repoWorld(
			"profiles:\n  smoke:\n    runtime:\n      harness: stub\n      model: none\n      thinking: low\n",
		);
		const file = await smokeFile();
		expect(
			json(
				await w.call([
					"compose",
					file,
					"--json",
					"-c",
					"profiles.smoke.runtime.model=big",
				]),
			).agents,
		).toEqual([
			{
				node: "a",
				seat: "smoke/smoke/smoke",
				profile: "smoke",
				harness: "stub",
				model: "big",
				thinking: "low",
			},
		]);
		expect((await w.call(["compose", file, "--plan"])).out).toMatch(
			/\nagents:\n {2}node +seat +profile +harness +model +thinking\n {2}a +smoke\/smoke\/smoke +smoke +stub +none +low$/,
		);
	});

	test("compose --plan --json includes resolved agents in the lean plan", async () => {
		const w = await repoWorld(
			"profiles:\n  smoke:\n    runtime:\n      harness: stub\n      model: none\n      thinking: low\n",
		);
		const shown = await w.call([
			"compose",
			await smokeFile(),
			"--plan",
			"--json",
			"-c",
			"profiles.smoke.runtime.model=big",
		]);
		expect(shown.code).toBe(0);
		const document = json(shown);
		expect(document.agents).toEqual([
			{
				node: "a",
				seat: "smoke/smoke/smoke",
				profile: "smoke",
				harness: "stub",
				model: "big",
				thinking: "low",
			},
		]);
		expect(document.plan.nodes).toEqual(
			expect.arrayContaining([{ id: "a", kind: "repo.agent", inputs: [] }]),
		);
	});

	test("--plan with a profile that leaves its harness and model unset prints the plan, then the diagnostics, and exits 1", async () => {
		const w = await repoWorld();
		const file = await smokeFile();
		profileIn(w.cwd, "smoke", "limits: { tokens: 1 }\n");
		const done = await w.call(["compose", file, "--plan"]);
		expect(done.code).toBe(1);
		expect(done.out).toMatch(
			/\nagents:\n {2}node +seat +profile +harness +model +thinking\n {2}a +smoke\/smoke\/smoke +smoke +- +- +-$/,
		);
		expect(done.err).toContain("profile smoke: no harness or model");
	});

	test("--plan with a profile config refuses for another fault still prints the plan, its runtime shown as dashes", async () => {
		const w = await repoWorld(SMOKE_RUNTIME("stub"));
		const done = await w.call([
			"compose",
			await smokeFile(),
			"-c",
			"profiles.smoke.limits.timeout=bogus",
			"--plan",
		]);
		expect(done.code).not.toBe(0);
		expect(done.out).toMatch(/\n {2}a +smoke\/smoke\/smoke +smoke +- +- +-$/);
		expect(done.err).toContain("limits.timeout 'bogus'");
	});

	test("seats rebinds a seat by <pack>/<composition>/<seat>, a bare file's pack its file name less the extension: the preset over the workspace config, -c over the preset, the plan showing the key", async () => {
		const w = await repoWorld("seats:\n  mine/smoke/smoke: ws\n");
		for (const name of ["ws", "pre", "flag"])
			profileIn(w.cwd, name, `runtime: { harness: stub, model: ${name} }\n`);
		await Bun.write(
			join(w.cwd, ".maestro/presets/p.yaml"),
			"seats:\n  mine/smoke/smoke: pre\n",
		);
		const file = join(dirname(await smokeFile()), "mine.ts");
		renameSync(join(dirname(file), "smoke.ts"), file);
		const bound = async (...flags: string[]) =>
			json(await w.call(["compose", file, "--json", ...flags])).agents[0]
				.profile;
		expect(await bound()).toBe("ws");
		expect(await bound("--preset", "p")).toBe("pre");
		expect(
			await bound("--preset", "p", "-c", "seats.mine/smoke/smoke=flag"),
		).toBe("flag");
		const plan = await w.call(["compose", file, "--plan"]);
		expect(plan.out).toMatch(/\n {2}a +mine\/smoke\/smoke +ws +stub +ws +-$/m);
	});

	test("a resume resolves its profiles anew", async () => {
		const w = await repoWorld();
		const gate = join(w.cwd, "gate");
		const runtime = (harness: string) =>
			profileIn(
				w.cwd,
				"smoke",
				`runtime: { harness: ${harness}, model: none }\n`,
			);
		runtime("stub");
		const failed = await w.call(["perform", await gated(gate)]);
		expect(failed).toMatchObject({ code: 1 });
		expect(failed.err).toContain("gate closed");
		writeFileSync(gate, "");
		runtime("gone");
		const resume = ["resume", idOf(failed)];
		expect(await w.call(resume)).toMatchObject({
			code: 1,
			err: expect.stringContaining("harness 'gone', which is not loaded"),
		});
		runtime("stub");
		expect(await w.call(resume)).toMatchObject({ code: 0 });
	});

	test("an IR built before profiles is refused, to be performed anew", async () => {
		const w = await repoWorld(SMOKE_RUNTIME("stub"));
		// A genuine 1.0 shape: inline ports and no schemas table, which 1.3 added.
		const legacy = (shared: unknown) => {
			const parsed = parseIr(shared);
			if (!parsed.ok) throw new Error("composed IR does not parse");
			const ir = parsed.ir;
			const agent = ir.nodes.find((n) => n.id === "a");
			if (agent)
				Object.assign(agent, {
					config: { role: { name: "smoke" }, lane: { mode: "fresh" } },
				});
			return { ...ir, irVersion: "1.0" };
		};
		const refusal =
			"agent node 'a' names a role: it was built before profiles replaced roles\n  Perform its composition anew with this maestro";

		const irFile = join(w.cwd, "old.json");
		writeFileSync(
			irFile,
			JSON.stringify(
				legacy(
					json(await w.call(["compose", await smokeFile(), "--json"])).plan.ir,
				),
			),
		);
		expect(await w.call(["perform", irFile])).toMatchObject({
			code: 1,
			err: expect.stringContaining(refusal),
		});
	});
});

// pi's model is one the presets seat. claude thinks at high: at low, haiku streams no thinking text and drops the
// instructed word.
type RealHarness = {
	gate: string;
	harness: string;
	model: string;
	thinking: string;
};

const PI: RealHarness = {
	gate: "MAESTRO_PI",
	harness: "pi",
	model: process.env.MAESTRO_PI_MODEL ?? "github-copilot/gpt-6-luna",
	thinking: "low",
};

const CLAUDE: RealHarness = {
	gate: "MAESTRO_CLAUDE",
	harness: "claude",
	model: process.env.MAESTRO_CLAUDE_MODEL ?? "haiku",
	thinking: "high",
};

async function performWriter({ harness, model, thinking }: RealHarness) {
	const w = await repoWorld();
	profileIn(
		w.cwd,
		"writer",
		`runtime: { harness: ${harness}, model: ${model}, thinking: ${thinking} }\ninstructions: instructions.md\n`,
		{
			"instructions.md":
				"You end every report summary you give with the word kumquat.",
		},
	);
	const done = await w.call(["perform", join(REPO, "write.ts")]);
	return { w, done };
}

type Performed = Awaited<ReturnType<typeof performWriter>>;

async function expectWriterPerformed({ w, done }: Performed) {
	expect(done).toMatchObject({ code: 0 });
	const agent = json(await w.call(["ls", idOf(done), "write", "--json"]));
	expect(agent.report.summary.toLowerCase()).toContain("kumquat");
	expect(agent.metrics.tokens_in).toBeGreaterThan(0);
	const [instructions] = [
		...new Bun.Glob("**/staged/instructions.md").scanSync({
			cwd: w.root,
			absolute: true,
		}),
	];
	expect(readFileSync(instructions ?? "", "utf8")).toContain("kumquat");
}

test.skipIf(!process.env[PI.gate])(
	"pi performs an agent with instructions, and its file is in the version a check reads",
	async () => {
		await expectWriterPerformed(await performWriter(PI));
	},
	180_000,
);

test.skipIf(!process.env[CLAUDE.gate])(
	"claude performs an agent with instructions, its file is in the version a check reads, and its thinking is recorded",
	async () => {
		const performed = await performWriter(CLAUDE);
		await expectWriterPerformed(performed);
		const watched = await performed.w.call([
			"watch",
			idOf(performed.done),
			"--events",
			"--json",
		]);
		const events = watched.out
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line));
		expect(
			events.some(
				(e) =>
					e.type === "progress" &&
					e.event?.kind === "thinking" &&
					typeof e.event.text === "string" &&
					e.event.text.length > 0,
			),
		).toBe(true);
	},
	180_000,
);

// Seams: changeset show/apply output and exit, and the instances and pointer in ls <concert> --json.
function seedDroppedInstance(dataHome: string, id: string) {
	const db = new Database(join(dataHome, "maestro/record.db"));
	db.run(
		"INSERT INTO instances (concert, node, expansion, status, stale) VALUES (?, ?, ?, 'ok', 1)",
		[id, "rounds/gone/x", "[0][a]"],
	);
	db.close();
}

describe("changeset", () => {
	async function edited(file = "edit.ts", base = "one\n", seeded?: string) {
		const w = await repoWorld();
		writeFileSync(join(w.target, "a.txt"), base);
		gitIn(w.target, "add", "a.txt");
		gitIn(w.target, "commit", "-q", "-m", "two");
		if (seeded !== undefined) writeFileSync(join(w.target, "a.txt"), seeded);
		const seed =
			seeded === undefined
				? []
				: ["-c", "target.base=!delete", "-c", "target.seed=working-copy"];
		const done = await w.call(["perform", join(REPO, file), ...seed]);
		expect(done).toMatchObject({ code: 0 });
		const cs = (...args: string[]) => w.call(["cs", ...args], { env: GIT_ENV });
		return { ...w, id: idOf(done), cs };
	}

	const a = (repo: string) => readFileSync(join(repo, "a.txt"), "utf8");

	type World = Awaited<ReturnType<typeof edited>>;

	async function artifactPath(w: World, id: string, instance: string) {
		const artifacts = await w.call(["art", "ls", id, "--json"]);
		expect(artifacts.code).toBe(0);
		const artifact = json(artifacts).find(
			(a: { instance: string; port: string }) =>
				a.instance === instance && a.port === "changeset",
		);
		expect(artifact).toBeDefined();
		const waited = await w.call(["wait", id, "--json"]);
		expect(waited.code).toBe(0);
		const path = relative(json(waited).artifacts, artifact.path);
		return { absolute: artifact.path as string, path };
	}

	const amend = (w: World, sql: string, args: (string | number)[]) => {
		const db = new Database(join(w.env.XDG_DATA_HOME, "maestro/record.db"));
		db.run(sql, args);
		db.close();
	};

	test("prune --work measures afresh and keeps the concert and its changeset without a snapshot", async () => {
		const w = await edited();
		const { id } = w;
		const store = join(w.env.XDG_DATA_HOME, "maestro/hosts/repo");
		const [target = ""] = readdirSync(store);
		const lane = join(store, target, "lanes", id, "edit");
		// An older concert on disk still has its working copy and per-lane git directory.
		for (const part of ["work", "git"]) {
			mkdirSync(join(lane, part), { recursive: true });
			writeFileSync(join(lane, part, "legacy"), "x".repeat(128 * 1024));
		}
		const shown = await w.cs("show", id);
		expect(shown.code).toBe(0);
		expect(shown.out.split("\n")).toContain("+edited");

		const diskUse = async () => {
			const listing = await w.call(["ls", "--json"]);
			expect(listing.code).toBe(0);
			return json(listing).find((row: { id: string }) => row.id === id)
				?.diskUse;
		};
		const freshUse = async () => {
			amend(w, "UPDATE concerts SET disk_use = NULL WHERE id = ?", [id]);
			const dry = await w.call(["prune", id, "--dry-run", "--json"]);
			expect(dry.code).toBe(0);
			return json(dry).wouldFree;
		};
		const before = await freshUse();
		amend(w, "UPDATE concerts SET disk_use = 1 WHERE id = ?", [id]);
		const excluded = await w.call([
			"prune",
			"--work",
			"--status",
			"failed",
			"--dry-run",
			"--json",
		]);
		expect(excluded.code).toBe(0);
		expect(json(excluded).wouldPrune).toEqual([]);
		const dry = await w.call(["prune", "--work", "--all", "-n", "--json"]);
		expect(dry.code).toBe(0);
		expect(json(dry)).toMatchObject({
			pruned: [],
			wouldPrune: [{ id, bytes: before }],
		});
		expect(typeof json(dry).wouldFree).not.toBe("number");
		expect(await diskUse()).toBe(1);
		for (const part of ["work", "git"]) {
			expect(readFileSync(join(lane, part, "legacy"), "utf8")).toBe(
				"x".repeat(128 * 1024),
			);
		}

		const db = new Database(join(w.env.XDG_DATA_HOME, "maestro/record.db"));
		const saved = db
			.query<{ snapshot: string | null }, [string]>(
				"SELECT snapshot FROM concerts WHERE id = ?",
			)
			.get(id);
		expect(saved?.snapshot).toEqual(expect.any(String));
		db.run("UPDATE concerts SET snapshot = NULL WHERE id = ?", [id]);
		db.close();
		const pruned = await w.call(["prune", "--work", id, "--yes", "--json"]);
		expect(pruned.code).toBe(0);
		expect(existsSync(lane)).toBe(false);
		const recorded = await diskUse();
		const after = await freshUse();
		expect(recorded).toBe(after);
		expect(before).toBeGreaterThan(after);
		expect(json(pruned)).toMatchObject({
			pruned: [id],
			freed: before - after,
			failures: [],
		});
		if (saved?.snapshot != null)
			amend(w, "UPDATE concerts SET snapshot = ? WHERE id = ?", [
				saved.snapshot,
				id,
			]);
		expect(await w.cs("show", id)).toMatchObject({ code: 0, out: shown.out });
		expect((await w.cs("apply", id)).code).toBe(0);
		expect(a(w.target)).toBe("edited\n");
	});

	async function twoSets(w: World, name: string) {
		const file = join(await scratch(), `${name}.ts`);
		await Bun.write(
			file,
			`import { changeset, check, fresh } from "@maestro/host-repo-sdk";
import { composition } from "@maestro/sdk";

export const ${name} = composition("${name}", { examples: [{}] }, () => {
	changeset(check(fresh(), { run: "echo first > a.txt" }, { label: "first" }).out.lane, { label: "firstSet" });
	changeset(check(fresh(), { run: "echo later > a.txt" }, { label: "later" }).out.lane, { label: "laterSet" });
	return check(fresh(), { run: "true" }, { label: "result" });
});
`,
		);
		const done = await w.call(["perform", file]);
		expect(done).toMatchObject({ code: 0 });
		return idOf(done);
	}

	const settle = (
		w: World,
		id: string,
		node: string,
		at: number,
		status = "ok",
	) =>
		amend(
			w,
			"UPDATE instances SET settled_at = ?, status = ? WHERE concert = ? AND node LIKE ?",
			[at, status, id, `%${node}`],
		);

	// The record lists the steps by insertion.
	const recordInOrder = (w: World, id: string, nodes: string[]) => {
		nodes.forEach((node, i) => {
			amend(
				w,
				"UPDATE instances SET rowid = ? WHERE concert = ? AND node LIKE ?",
				[1_000_000 + i, id, `%${node}`],
			);
		});
	};

	const swapItem = (instance: string) =>
		instance.includes("[lens]")
			? instance.replace("[lens]", "[risk]")
			: instance.replace("[risk]", "[lens]");

	// Its diff adds its item's name, not `nested`.
	async function markDiff(w: World, id: string, instance: string) {
		const item = instance.includes("[lens]") ? "lens" : "risk";
		const { absolute } = await artifactPath(w, id, instance);
		const files = new Bun.Glob("**/*").scanSync({
			cwd: absolute,
			absolute: true,
		});
		for (const file of files) {
			const text = readFileSync(file, "utf8");
			writeFileSync(file, text.replace("+nested", `+${item}`));
		}
	}

	test("changeset show resolves a listed instance beside a dropped group", async () => {
		const w = await edited("fan.ts");
		const name = "rounds[0]/fan[risk]/nestedSet";
		const before = await w.cs("show", w.id, "--node", name);
		const beforeListing = await w.call(["ls", w.id, "--json"]);
		expect(beforeListing.code).toBe(0);
		expect(json(beforeListing).changeset).toBeDefined();
		expect(before.code).toBe(0);
		expect(before.out).toContain("+nested");
		seedDroppedInstance(w.env.XDG_DATA_HOME, w.id);

		const listed = await w.call(["ls", w.id, "--json"]);
		expect(listed.code).toBe(0);
		expect(
			json(listed).instances.map((i: { name: string }) => i.name),
		).toContain(name);
		expect(json(listed).changeset).toEqual(json(beforeListing).changeset);
		const shown = await w.cs("show", w.id, "--node", name);
		expect(shown.code).toBe(0);
		expect(shown.out).toBe(before.out);
		expect(shown.err).toContain(`(node ${name}, concert ok)`);
	});

	test("changeset apply stages a listed instance beside a dropped group", async () => {
		const w = await edited("fan.ts");
		const name = "rounds[0]/fan[risk]/nestedSet";
		seedDroppedInstance(w.env.XDG_DATA_HOME, w.id);
		const applied = await w.cs("apply", w.id, "--node", name);
		expect(applied.code).toBe(0);
		expect(applied.err).toContain(`(node ${name}, concert ok)`);
		expect(a(w.target)).toBe("nested\n");
		expect(gitIn(w.target, "diff", "--cached", "--name-only")).toBe("a.txt");
	});

	test("a dropped instance is unknown to changeset --node", async () => {
		const w = await edited("fan.ts");
		seedDroppedInstance(w.env.XDG_DATA_HOME, w.id);
		const name = "rounds[0]/gone[a]/x";
		for (const action of ["show", "apply"]) {
			const refused = await w.cs(action, w.id, "--node", name);
			expect(refused.code).toBe(2);
			expect(refused.out).toBe("");
			expect(refused.err.split(/[\s'"`,:;()]+/)).toContain(name);
		}
	});

	test("equal settle times choose the changeset recorded last", async () => {
		const w = await edited();
		const id = await twoSets(w, "tiedsets");
		recordInOrder(w, id, ["laterSet", "firstSet"]);
		settle(w, id, "firstSet", 1000);
		settle(w, id, "laterSet", 1000);
		const shown = await w.cs("show", id);
		expect(shown.code).toBe(0);
		expect(shown.out).toContain("+first");
		const { path } = await artifactPath(w, id, "firstSet");
		expect(json(await w.call(["ls", id, "--json"])).changeset).toEqual({
			name: "firstSet",
			path,
		});
	});

	test("default changesets exclude an instance the listing cannot reach", async () => {
		const w = await edited();
		const file = join(await scratch(), "nestedfans.ts");
		await Bun.write(
			file,
			`import { changeset, check, fresh } from "@maestro/host-repo-sdk";
import { composition, iter } from "@maestro/sdk";
export const nestedfans = composition("nestedfans", { examples: [{}] }, () => {
	iter.parMap(["lens", "risk"], () => iter.parMap(["a", "b"], () =>
		changeset(check(fresh(), { run: "echo nested > a.txt" }).out.lane, { label: "nestedSet" }),
		{ label: "inner", onError: "stop" }), { label: "outer", onError: "stop" });
	return check(fresh(), { run: "true" }, { label: "result" });
});
`,
		);
		const performed = await w.call(["perform", file]);
		expect(performed).toMatchObject({ code: 0 });
		const id = idOf(performed);
		amend(
			w,
			`INSERT INTO instances (concert, node, expansion, status, outputs, settled_at, stale)
			SELECT concert, node, '[ghost][a]', 'ok', outputs, 9999999999999, 1 FROM instances
			WHERE concert = ? AND node = 'outer/inner/nestedSet' AND expansion = '[risk][a]'`,
			[id],
		);
		const listed = await w.call(["ls", id, "--json"]);
		expect(listed.code).toBe(0);
		const listing = json(listed);
		expect(
			listing.instances.map((i: { name: string }) => i.name),
		).not.toContain("outer[ghost]/inner[a]/nestedSet");
		expect(listing.instances.map((i: { name: string }) => i.name)).toContain(
			listing.changeset.name,
		);
		const shown = await w.cs("show", id);
		const named = await w.cs("show", id, "--node", listing.changeset.name);
		expect(shown.code).toBe(0);
		expect(named.code).toBe(0);
		expect(shown.out).toBe(named.out);
		expect(shown.err).toContain(`(node ${listing.changeset.name}, concert ok)`);
		amend(
			w,
			"UPDATE instances SET status = 'failed' WHERE concert = ? AND expansion != '[ghost][a]'",
			[id],
		);
		const none = await w.call(["ls", id, "--json"]);
		expect(none.code).toBe(0);
		expect(json(none)).not.toHaveProperty("changeset");
		expect((await w.cs("show", id)).code).toBe(1);
	});

	test("ls names the result node's changeset even when another settles later", async () => {
		const w = await edited("pick.ts");
		const shown = await w.cs("show", w.id);
		expect(shown.code).toBe(0);
		expect(shown.out).toContain("+kept");
		expect((await w.cs("show", w.id, "--node", "keptSet")).out).toBe(shown.out);
		const { path } = await artifactPath(w, w.id, "keptSet");
		const listed = await w.call(["ls", w.id, "--json"]);
		expect(listed.code).toBe(0);
		expect(json(listed).changeset).toEqual({ name: "keptSet", path });
	});

	test("ls names the last ok changeset when the result has none", async () => {
		const w = await edited();
		const id = await twoSets(w, "fallback");
		recordInOrder(w, id, ["laterSet", "firstSet"]);
		settle(w, id, "firstSet", 1000);
		settle(w, id, "laterSet", 2000);
		const shown = await w.cs("show", id);
		expect(shown.code).toBe(0);
		expect((await w.cs("show", id, "--node", "laterSet")).out).toBe(shown.out);
		const { path } = await artifactPath(w, id, "laterSet");
		const listed = await w.call(["ls", id, "--json"]);
		expect(listed.code).toBe(0);
		expect(json(listed).changeset).toEqual({ name: "laterSet", path });
	});

	test("ls names the changeset that settled last, not the one recorded last", async () => {
		const w = await edited();
		const id = await twoSets(w, "settleorder");
		recordInOrder(w, id, ["firstSet", "laterSet"]);
		settle(w, id, "firstSet", 3000);
		settle(w, id, "laterSet", 1000);
		const shown = await w.cs("show", id);
		expect(shown.out).toContain("+first");
		const { path } = await artifactPath(w, id, "firstSet");
		const listed = await w.call(["ls", id, "--json"]);
		expect(json(listed).changeset).toEqual({ name: "firstSet", path });
	});

	test("ls skips a changeset step that did not settle ok, and omits the field when none did", async () => {
		const w = await edited();
		const id = await twoSets(w, "failedlater");
		const { path } = await artifactPath(w, id, "firstSet");
		settle(w, id, "firstSet", 1000);
		settle(w, id, "laterSet", 2000, "failed");
		const earlier = json(await w.call(["ls", id, "--json"]));
		expect(earlier.changeset).toEqual({ name: "firstSet", path });
		settle(w, id, "firstSet", 1000, "failed");
		const none = json(await w.call(["ls", id, "--json"]));
		expect(none).not.toHaveProperty("changeset");
	});

	test("ls names an expanded changeset step as cs show reports it", async () => {
		const w = await edited();
		const fan = idOf(await w.call(["perform", join(REPO, "fan.ts")]));
		const listed = json(await w.call(["ls", fan, "--json"]));
		const name: string = listed.changeset.name;
		expect(name).toMatch(/^rounds\[0\]\/fan\[(lens|risk)\]\/nestedSet$/);
		const other = swapItem(name);
		await markDiff(w, fan, name);
		await markDiff(w, fan, other);
		const shown = await w.cs("show", fan);
		expect(shown.code).toBe(0);
		const own = await w.cs("show", fan, "--node", name);
		expect(own.out).toBe(shown.out);
		expect((await w.cs("show", fan, "--node", other)).out).not.toBe(shown.out);
		const { path } = await artifactPath(w, fan, name);
		expect(listed.changeset.path).toBe(path);
	});

	test("ls keeps the changeset pointer when its snapshot, checkout and artifact are unavailable", async () => {
		const w = await edited("pick.ts");
		const { absolute, path } = await artifactPath(w, w.id, "keptSet");
		amend(w, "UPDATE concerts SET snapshot = ? WHERE id = ?", ["[", w.id]);
		rmSync(w.target, { recursive: true });
		rmSync(absolute, { recursive: true });
		const listed = await w.call(["ls", w.id, "--json"], {
			cwd: await scratch(),
			env: { PATH: "" },
		});
		expect(listed.code).toBe(0);
		expect(json(listed).changeset).toEqual({ name: "keptSet", path });
	});

	test("changeset show and apply use the snapshot checkout from any folder, without config files or the preset performed with", async () => {
		const w = await edited();
		const preset = join(w.cwd, ".maestro/presets/free.yaml");
		await Bun.write(preset, "{}\n");
		writeFileSync(
			join(w.cwd, ".maestro/config.yaml"),
			`target: { repo: ${relative(w.cwd, w.target)}, base: main }\n`,
		);
		const id = idOf(
			await w.call(["perform", join(REPO, "edit.ts"), "--preset", "free"]),
		);
		const expected = (await w.cs("show", id)).out;
		const clone = join(await scratch(), "clone");
		gitIn(w.target, "clone", "-q", w.target, clone);
		writeFileSync(
			join(w.cwd, ".maestro/config.yaml"),
			`target: { repo: ${clone} }\n`,
		);
		await Bun.write(
			join(w.env.XDG_CONFIG_HOME, "maestro/config.yaml"),
			"[broken YAML",
		);
		rmSync(preset);
		const outside = { cwd: await scratch(), env: GIT_ENV };
		expect(
			configValues(await w.call(["config", id, "--json"], outside))[
				"target.repo"
			],
		).toBe(w.target);
		const show = (...args: string[]) =>
			w.call(["cs", "show", id, ...args], outside);
		expect(await show()).toMatchObject({ code: 0, out: expected });
		expect(await show("-C", w.target)).toMatchObject({
			code: 0,
			out: expected,
		});
		expect(await w.cs("show", id)).toMatchObject({ code: 0, out: expected });
		expect(a(w.target)).toBe("one\n");
		expect((await w.call(["cs", "apply", id], outside)).code).toBe(0);
		expect(a(w.target)).toBe("edited\n");
		expect(gitIn(w.target, "diff", "--cached", "--name-only")).toBe("a.txt");
		expect(a(clone)).toBe("one\n");
	});

	test("changeset show and apply suggest -C when the recorded config no longer composes", async () => {
		const w = await edited();
		const host = repoHost({ harnesses: [] });
		const former: Host = {
			...host,
			config: { ...host.config, retired: { type: "object" } },
			deferred: [...(host.deferred ?? []), ["retired"]],
		};
		writeFileSync(
			join(w.cwd, ".maestro/config.yaml"),
			`target: { repo: ${w.target}, base: main }\nretired:\n  missing: !delete\n`,
		);
		const performed = await w.call(["perform", join(REPO, "edit.ts")], {
			hosts: [former],
		});
		expect(performed.code).toBe(0);
		const id = idOf(performed);
		const outside = { cwd: await scratch(), env: GIT_ENV };
		for (const action of ["show", "apply"]) {
			const refused = await w.call(["cs", action, id], outside);
			expect(refused.code).not.toBe(0);
			expect(refused.out).toBe("");
			const words = refused.err.split(/[\s'"`,:;()]+/);
			expect(words).toEqual(
				expect.arrayContaining(["retired.missing", "-C", "<repo>"]),
			);
			expect(words).not.toContain("-c");
		}
		expect(a(w.target)).toBe("one\n");
		const recovered = await w.call(["cs", "show", id, "-C", w.target], outside);
		expect(recovered.code).toBe(0);
		expect(recovered.out).toBe((await w.cs("show", w.id)).out);
		expect(
			(await w.call(["cs", "apply", id, "-C", w.target], outside)).code,
		).toBe(0);
		expect(a(w.target)).toBe("edited\n");
	});

	test("changeset show and apply read the recorded checkout without scanning installed packs", async () => {
		const w = await edited();
		const expected = (await w.cs("show", w.id)).out;
		writeFileSync(
			join(w.env.XDG_DATA_HOME, "maestro/packs"),
			"not a directory\n",
		);
		const outside = { cwd: await scratch(), env: GIT_ENV };
		const shown = await w.call(["cs", "show", w.id], outside);
		expect(shown.code).toBe(0);
		expect(shown.out).toBe(expected);
		expect((await w.call(["cs", "apply", w.id], outside)).code).toBe(0);
		expect(a(w.target)).toBe("edited\n");
	});

	const storeOf = (w: World) => {
		const targets = join(w.env.XDG_DATA_HOME, "maestro/hosts/repo");
		return join(targets, readdirSync(targets)[0] ?? "", "store.git");
	};

	test("a gone checkout is shown and counted from the store by the base's attributes, and apply still asks for one", async () => {
		const w = await edited();
		writeFileSync(join(w.target, ".gitattributes"), "a.txt -diff\n");
		gitIn(w.target, "add", ".gitattributes");
		gitIn(w.target, "commit", "-q", "-m", "attributes");
		const id = idOf(await w.call(["perform", join(REPO, "edit.ts")]));
		const expected = (await w.cs("show", id)).out;
		expect(expected).toContain("Binary files");
		// A checkout that exists is read with its own settings, and a wrong `-C` is never replaced by the store.
		const local = join(w.target, ".git/info/attributes");
		mkdirSync(dirname(local), { recursive: true });
		writeFileSync(local, "a.txt diff\n");
		expect((await w.cs("show", id)).out).toContain("+edited");
		expect(await w.cs("show", id, "-C", join(w.root, "typo"))).toMatchObject({
			code: 1,
			out: "",
		});
		rmSync(w.target, { recursive: true });
		const env = {
			...GIT_ENV,
			GIT_CONFIG_COUNT: "1",
			GIT_CONFIG_KEY_0: "safe.bareRepository",
			GIT_CONFIG_VALUE_0: "explicit",
		};
		const outside = { cwd: await scratch(), env };
		expect(await w.call(["cs", "show", id], outside)).toMatchObject({
			code: 0,
			out: expected,
		});

		const refused = async (action: string) => {
			const ran = await w.call(["cs", action, id], outside);
			expect(ran).toMatchObject({ code: 1, out: "" });
			const words = ran.err.split(/[\s'"`,:;.()]+/);
			expect(words).toEqual(expect.arrayContaining([w.target, "-C", "<repo>"]));
			return ran.err;
		};
		expect(await refused("apply")).not.toContain("base");
		expect(existsSync(w.target)).toBe(false);
		renameSync(storeOf(w), join(w.root, "gone"));
		const missing = await refused("show");
		expect(missing).toContain("maestro's store");
		expect(missing).not.toContain("Fetch");
	});

	test("without a target fact, a gone checkout is read from its store, through links or past a file", async () => {
		const w = await edited();
		const parent = join(w.root, "parent");
		symlinkSync(dirname(w.target), parent);
		const leaf = join(w.root, "leaf");
		symlinkSync(w.target, leaf);
		// A `..` in a link's text follows the link before it.
		const real = join(w.root, "real/project");
		gitIn(w.target, "clone", "-q", w.target, real);
		mkdirSync(join(w.root, "real/child"));
		symlinkSync(join(w.root, "real/child"), join(w.root, "inner"));
		const dotted = join(w.root, "dotted");
		symlinkSync("inner/../project", dotted);
		const filed = join(w.root, "filed/project");
		gitIn(w.target, "clone", "-q", w.target, filed);
		const performed: { id: string; out: string }[] = [];
		for (const repo of [
			join(parent, basename(w.target)),
			leaf,
			dotted,
			filed,
		]) {
			const id = idOf(
				await w.call([
					"perform",
					join(REPO, "edit.ts"),
					"-c",
					`target.repo=${repo}`,
				]),
			);
			performed.push({ id, out: (await w.cs("show", id)).out });
		}
		amend(w, "UPDATE concerts SET facts = NULL", []);
		for (const gone of [w.target, real, dirname(filed)])
			rmSync(gone, { recursive: true });
		writeFileSync(dirname(filed), "");
		const shown = [];
		for (const { id } of performed) shown.push(await w.cs("show", id));
		expect(shown).toMatchObject(performed.map(({ out }) => ({ code: 0, out })));
	});

	test("with the checkout gone, show and wait print as transcripts/gone-checkout.txt shows", async () => {
		const run = fixedRun(Date.UTC(2026, 0, 1));
		try {
			const w = await repoWorld();
			fixDates(w.target);
			// Artifact directories have random names, so the result is a value and the closing block names none.
			const file = join(await scratch(), "checked.ts");
			await Bun.write(
				file,
				`import { changeset, check, fresh } from "@maestro/host-repo-sdk";
import { code, composition, Text } from "@maestro/sdk";
export const reply = () => ({ text: "done" });
export const checked = composition("checked", { examples: [{}] }, () => {
	changeset(check(fresh(), { run: "echo edited > a.txt" }, { label: "edit" }).out.lane, { label: "saved" });
	return code(reply, { out: { text: Text() } });
});
`,
			);
			const id = idOf(await w.call(["perform", file]));
			rmSync(w.target, { recursive: true });
			const sections = [];
			for (const [name, command] of [
				["maestro changeset show", ["cs", "show", id]],
				["maestro wait", ["wait", id]],
			] as const) {
				const done = await w.section(
					`${name}, with the checkout gone`,
					100,
					[...command],
					{ env: GIT_ENV },
				);
				expect(done.code).toBe(0);
				sections.push(done);
			}
			await transcript(
				new URL("./transcripts/gone-checkout.txt", import.meta.url),
				sections,
			);
		} finally {
			run.restore();
		}
	});

	test("older concerts stay listed and refuse snapshot commands but show and apply accept -C", async () => {
		const w = await edited();
		const expected = (await w.cs("show", w.id)).out;
		const legacy = Bun.randomUUIDv7();
		const db = new Database(join(w.env.XDG_DATA_HOME, "maestro/record.db"));
		// Copy only columns an older store knew, leaving the snapshot absent after its upgrade.
		db.run(
			`INSERT INTO concerts (id, composition, pack, ir_zstd, pid, status, started_at, settled_at, reason, workspace, module_dir, file)
			SELECT ?, composition, pack, ir_zstd, pid, 'failed', 1, 3, 'stopped', workspace, module_dir, file FROM concerts WHERE id = ?`,
			[legacy, w.id],
		);
		db.run(
			`INSERT INTO instances (concert, node, expansion, status, outputs, stale)
			SELECT ?, node, expansion, status, outputs, 0 FROM instances WHERE concert = ?`,
			[legacy, w.id],
		);
		db.close();
		const area = join(w.env.XDG_DATA_HOME, "maestro/concerts");
		await cp(join(area, w.id), join(area, legacy), {
			recursive: true,
			verbatimSymlinks: true,
		});
		const listed = await w.call(["ls", "--json"]);
		expect(listed.code).toBe(0);
		expect(json(listed).map((row: { id: string }) => row.id)).toContain(legacy);
		for (const args of [
			["compose", "--concert", legacy],
			["resume", legacy],
			["encore", legacy, "Improve it"],
		]) {
			const refused = await w.call(args, { env: GIT_ENV });
			expect(refused.code).not.toBe(0);
			const words = refused.err.split(/[\s'"`,:;.()]+/);
			expect(words).toContain("perform");
		}
		for (const verb of ["show", "apply"]) {
			const refused = await w.call(["cs", verb, legacy], { env: GIT_ENV });
			expect(refused.code).not.toBe(0);
			expect(refused.err.split(/[\s'"`,:;.()]+/)).toContain("-C");
		}
		const clone = join(await scratch(), "clone");
		gitIn(w.target, "clone", "-q", w.target, clone);
		rmSync(w.target, { recursive: true });
		await Bun.write(
			join(w.env.XDG_CONFIG_HOME, "maestro/config.yaml"),
			"[broken YAML",
		);
		const outside = { cwd: await scratch(), env: GIT_ENV };
		const shown = await w.call(["cs", "show", legacy, "-C", clone], outside);
		expect(shown.code).toBe(0);
		expect(shown.out).toBe(expected);
		expect(
			(await w.call(["cs", "apply", legacy, "-C", clone], outside)).code,
		).toBe(0);
		expect(a(clone)).toBe("edited\n");
		expect(gitIn(clone, "diff", "--cached", "--name-only")).toBe("a.txt");
	});

	test("show prints the diff byte for byte, so a patch ending on a blank context line applies", async () => {
		const w = await edited("blank.ts", "one\n\n");
		const shown = await w.cs("show", w.id);
		expect(shown).toMatchObject({ code: 0 });
		expect(shown.out.endsWith("+edited\n ")).toBe(true);
		const patch = join(w.root, "shown.patch");
		writeFileSync(patch, `${shown.out}\n`);
		gitIn(w.target, "apply", "--check", patch);
		expect(a(w.target)).toBe("one\n\n");
	});

	test("show prints the diff on its base and leaves the checkout as it is; --node takes a named instance's", async () => {
		const w = await edited();
		const shown = await w.cs("show", w.id);
		const diff = shown.out;
		expect(shown).toMatchObject({
			code: 0,
			out: expect.stringContaining("-one\n+edited"),
			err: expect.stringMatching(/\(node \S+, concert ok\) on base \w+ two$/),
		});
		expect(a(w.target)).toBe("one\n");
		expect(gitIn(w.target, "status", "--porcelain")).toBe("");
		expect((await w.cs("show", w.id, "--stat")).out).toContain("a.txt | 2");
		expect((await w.cs("show", w.id, "--summary")).out).toMatch(
			/^tour {3}-\ntitle {2}-\nM\ta\.txt$/,
		);

		const { instances } = json(await w.call(["ls", w.id, "--json"]));
		const details = await Promise.all(
			instances.map(async ({ name }: { name: string }) =>
				json(await w.call(["ls", w.id, name, "--json"])),
			),
		);
		const made = details.find(
			(i: { outputs?: object }) => i.outputs && "changeset" in i.outputs,
		);
		expect((await w.cs("show", w.id, "--node", made.node)).out).toBe(diff);
		expect(await w.cs("show", w.id, "--node", "edit")).toMatchObject({
			code: 1,
			err: expect.stringContaining("instance 'edit' of concert"),
		});
		expect(await w.cs("show", w.id, "--node", "nope")).toMatchObject({
			code: 2,
		});

		const fan = idOf(await w.call(["perform", join(REPO, "fan.ts")]));
		expect((await w.cs("show", fan, "--node", "innerSet")).out).toContain(
			"+inner",
		);
		const nested = json(await w.call(["ls", fan, "--json"])).instances.find(
			(i: { node: string; expansion: string }) =>
				i.node === "rounds/fan/nestedSet" && i.expansion === "[0][lens]",
		);
		expect(nested.name).toBe("rounds[0]/fan[lens]/nestedSet");
		const artifacts: { instance: string; port: string }[] = json(
			await w.call(["art", "ls", fan, "--json"]),
		);
		expect(artifacts).toContainEqual(
			expect.objectContaining({ instance: nested.name, port: "changeset" }),
		);
		expect(await w.cs("show", fan, "--node", "set")).toMatchObject({
			code: 2,
			err: "error: 'set' ends 2 instances: parMap[x]/set, parMap[y]/set\n  Name one of them in full",
		});

		const checked = await w.call([
			"perform",
			join(REPO, "edit.ts"),
			"-c",
			'target.checks.lint={run: "true"}',
		]);
		const unset = ["-c", "target.checks.lint=!delete"];
		expect(await w.cs("show", idOf(checked), ...unset)).toMatchObject({
			code: 2,
		});
	});

	test("changeset show highlights its concert and base on terminal stderr", async () => {
		const w = await edited();
		const stderrTerminal = () => ({ columns: 120, rows: 24 });
		const args = ["cs", "show", w.id];
		const piped = await w.call(args, { env: GIT_ENV });
		const shown = await w.call(args, { env: GIT_ENV, stderrTerminal });
		const short = shortOf(w.id);
		const base = gitIn(w.target, "rev-parse", "--short", "HEAD");
		expect(piped.code).toBe(0);
		expect(shown.code).toBe(0);
		expect(shown.err).toStartWith(
			`\u001b[1m${short[0]}\u001b[22m\u001b[2m${short.slice(1)}\u001b[22m`,
		);
		expect(shown.err).toContain("concert \u001b[32mok\u001b[39m");
		expect(shown.err).toContain(`on base \u001b[33m${base}\u001b[39m two`);
		expect(stripVTControlCharacters(shown.err)).toBe(piped.err);
		expect(shown.out).toBe(piped.out);
	});

	test("changeset show lengthens the bold id prefix when another concert's short id collides", async () => {
		const w = await edited();
		// Change the fifth of the 15 digits the short id spells: the two ids share four letters.
		const at = 25;
		const digit = (Number.parseInt(w.id[at] ?? "0", 16) + 1) % 16;
		const twin = `${w.id.slice(0, at)}${digit.toString(16)}${w.id.slice(at + 1)}`;
		const db = new Database(join(w.env.XDG_DATA_HOME, "maestro/record.db"));
		db.run("CREATE TEMP TABLE twin AS SELECT * FROM concerts WHERE id = ?", [
			w.id,
		]);
		db.run("UPDATE twin SET id = ?", [twin]);
		db.run("INSERT INTO concerts SELECT * FROM twin");
		db.close();
		const shown = await w.call(["cs", "show", w.id], {
			env: GIT_ENV,
			stderrTerminal: () => ({ columns: 120, rows: 24 }),
		});
		expect(shown.code).toBe(0);
		const short = shortOf(w.id);
		expect(shown.err).toStartWith(
			`\u001b[1m${short.slice(0, 5)}\u001b[22m\u001b[2m${short.slice(5)}\u001b[22m `,
		);
	});

	test("changeset show summary dims its labels on a terminal and leaves piped output plain", async () => {
		const w = await edited();
		const terminal = () => ({ columns: 120, rows: 24 });
		const args = ["cs", "show", w.id, "--summary"];
		const piped = await w.call(args, { env: GIT_ENV });
		const shown = await w.call(args, { env: GIT_ENV, terminal });
		expect(piped.code).toBe(0);
		expect(shown.code).toBe(0);
		expect(piped.out).toBe("tour   -\ntitle  -\nM\ta.txt");
		const [tour = "", title = ""] = shown.out.split("\n");
		for (const [line, label] of [
			[tour, "tour"] as const,
			[title, "title"] as const,
		]) {
			expect(line.startsWith(`\u001b[2m${label}`)).toBe(true);
			const [dimmed, value] = line.split("\u001b[22m");
			expect(dimmed?.trimEnd()).toBe(`\u001b[2m${label}`);
			expect(value?.trimStart()).toBe("\u001b[2m-");
		}
		expect(stripVTControlCharacters(shown.out)).toBe(piped.out);
	});

	test("the closing block shows what the changeset touches on a terminal stdout only", async () => {
		const w = await edited();
		const terminal = () => ({ columns: 80, rows: 24 });
		const env = { ...GIT_ENV, NO_COLOR: "1" };
		for (const args of [
			["wait", w.id],
			["watch", w.id],
			["perform", join(REPO, "edit.ts")],
		])
			expect((await w.call(args, { terminal, env })).out).toMatch(
				/\nchanges {4}1 file {2}\+1 \u22121\nDetails: maestro ls \S+ --json$/,
			);
		expect((await w.call(["wait", w.id], { env })).out).not.toMatch(
			/^changes /m,
		);
	});

	test("a changeset's message is shown first, and apply --commit makes one commit with it, refusing a changeset without one", async () => {
		const bare = await edited();
		expect(await bare.cs("apply", bare.id, "--commit")).toMatchObject({
			code: 1,
			err: expect.stringContaining("Drop --commit"),
		});
		expect(gitIn(bare.target, "diff", "--cached", "--name-only")).toBe("");
		expect(a(bare.target)).toBe("one\n");

		const w = await edited("message.ts");
		expect((await w.cs("show", w.id)).out).toMatch(
			/^Edit a\.txt\n\nIt now says edited\.\n/,
		);
		const head = gitIn(w.target, "rev-parse", "HEAD");
		expect(await w.cs("apply", w.id, "--commit", "--color")).toMatchObject({
			code: 0,
			err: expect.stringContaining(
				"\u001b[32mok\u001b[39m) and committed it as",
			),
		});
		expect(gitIn(w.target, "rev-list", "--count", `${head}..HEAD`)).toBe("1");
		expect(gitIn(w.target, "log", "-1", "--format=%B")).toBe(
			"Edit a.txt\n\nIt now says edited.",
		);
		expect(gitIn(w.target, "log", "-1", "--format=%an")).toBe("op");
		expect(gitIn(w.target, "status", "--porcelain")).toBe("");
		expect(a(w.target)).toBe("edited\n");
	});

	test("apply stages the changeset on HEAD, refuses uncommitted changes, and drop resets it", async () => {
		const w = await edited();
		const applied = await w.cs("apply", w.id);
		expect(applied).toMatchObject({
			code: 0,
			out: expect.stringContaining("a.txt | 2"),
			err: expect.stringMatching(
				/^applied \S+ \(node \S+, concert ok\) on \w+, staged\nNext: commit it, or 'maestro cs drop'$/,
			),
		});
		expect(gitIn(w.target, "diff", "--cached", "--name-only")).toBe("a.txt");
		expect(await w.cs("apply", w.id)).toMatchObject({
			code: 1,
			err: `error: ${w.target} has uncommitted changes\n  Commit or stash them first`,
		});
		for (const refused of [
			["apply", w.id, "--stat"],
			["show", w.id, "--stat", "--summary"],
			["drop", w.id],
		])
			expect(await w.cs(...refused)).toMatchObject({ code: 2 });
		expect(await w.cs("drop")).toMatchObject({
			code: 2,
			err: expect.stringContaining("Pass --yes"),
		});
		expect(await w.cs("drop", "--yes")).toMatchObject({ code: 0 });
		expect(a(w.target)).toBe("one\n");
		expect(await w.cs("drop", "--yes")).toMatchObject({
			code: 0,
			err: `nothing to drop: ${w.target} has no uncommitted changes`,
		});
	});

	test("a patch that conflicts with HEAD exits 3 and leaves the markers", async () => {
		const w = await edited();
		writeFileSync(join(w.target, "a.txt"), "other\n");
		gitIn(w.target, "commit", "-q", "-am", "three");
		expect(await w.cs("apply", w.id)).toMatchObject({
			code: 3,
			err: expect.stringContaining("Resolve the conflicts and commit"),
		});
		expect(a(w.target)).toContain("<<<<<<<");
	});

	test("-C works in another checkout, and refuses one whose base neither it nor the store holds", async () => {
		const w = await edited();
		const clone = join(await scratch(), "clone:two");
		gitIn(w.target, "clone", "-q", w.target, clone);
		expect(await w.cs("apply", w.id, "-C", clone)).toMatchObject({ code: 0 });
		expect(gitIn(clone, "diff", "--cached", "--name-only")).toBe("a.txt");
		expect(gitIn(w.target, "status", "--porcelain")).toBe("");

		const other = join(await scratch(), "other");
		gitIn(w.target, "init", "-q", other);
		const { out } = await w.cs("show", w.id);
		expect(await w.cs("show", w.id, "-C", other)).toMatchObject({
			code: 0,
			out,
		});

		const link = join(w.root, "link");
		symlinkSync(w.target, link);
		const linked = await w.call([
			"perform",
			join(REPO, "edit.ts"),
			"-c",
			`target.repo=${link}`,
		]);
		expect(await w.cs("show", idOf(linked), "-C", other)).toMatchObject({
			code: 0,
			out,
		});

		const moved = `${w.target}-moved`;
		renameSync(w.target, moved);
		expect(await w.cs("show", w.id, "-C", other)).toMatchObject({
			code: 0,
			out,
		});
		renameSync(moved, w.target);

		renameSync(storeOf(w), join(w.root, "gone"));
		expect(await w.cs("show", w.id, "-C", clone)).toMatchObject({
			code: 0,
			out,
		});
		const base = gitIn(w.target, "rev-parse", "HEAD");
		for (const action of ["show", "apply"])
			expect(await w.cs(action, w.id, "-C", other)).toMatchObject({
				code: 1,
				err: expect.stringContaining(base),
			});
		const env = {
			...GIT_ENV,
			GIT_ALTERNATE_OBJECT_DIRECTORIES: join(w.target, ".git/objects"),
		};
		expect(
			await w.call(["cs", "show", w.id, "-C", other], { env }),
		).toMatchObject({ code: 0, out });
	});

	// Every file under `.git` with its content: refs, index and objects.
	const gitFiles = (repo: string) => {
		const cwd = join(repo, ".git");
		const files = [...new Bun.Glob("**/*").scanSync({ cwd, dot: true })];
		return new Map(
			files.sort().map((f) => [f, readFileSync(join(cwd, f), "base64")]),
		);
	};

	const scratchLeft = () =>
		readdirSync(tmpdir()).filter((f) => f.startsWith("maestro-changeset-"));

	const LINES = Array.from({ length: 20 }, (_, i) => `${i}\n`).join("");

	// The changeset's base is the first check's version, which only the host store holds.
	const sinceSeed = () => edited("since.ts", LINES);

	test("apply says to commit the seeded work, not to stash it, and then applies on it", async () => {
		const seeded = LINES.replace("2\n", "seeded\n");
		const w = await edited("edit.ts", LINES, seeded);
		expect(await w.cs("apply", w.id)).toMatchObject({
			code: 1,
			err: expect.stringContaining("seeded work"),
		});
		expect(gitIn(w.target, "diff", "--cached")).toBe("");
		expect(a(w.target)).toBe(seeded);
		gitIn(w.target, "commit", "-q", "-am", "seeded");
		expect(await w.cs("apply", w.id)).toMatchObject({ code: 0 });
	});

	test("apply refuses unrelated edits without calling them seeded work when the seed added nothing", async () => {
		const w = await edited("edit.ts", LINES, LINES);
		writeFileSync(join(w.target, "a.txt"), "unrelated\n");
		expect(await w.cs("apply", w.id)).toMatchObject({
			code: 1,
			err: expect.not.stringContaining("seeded"),
		});
		expect(a(w.target)).toBe("unrelated\n");
	});

	test("a changeset still shows its store-only base after the concert that made the lane is pruned", async () => {
		const w = await repoWorld();
		const lane = join(w.cwd, "lane.ts");
		await Bun.write(
			lane,
			`
import { check, fork, fresh } from "@maestro/host-repo-sdk";
import { composition } from "@maestro/sdk";
export const lane = composition("lane", { examples: [{}] }, () => {
	const first = check(fresh(), { run: "echo only-in-store > a.txt" }, { label: "first" });
	return check(fork(first.out.lane), { run: "echo changed > a.txt" }, { label: "second" });
});
`,
		);
		const staged = await w.call(["perform", lane]);
		expect(staged.code).toBe(0);
		const source = idOf(staged);
		const save = join(w.cwd, "save.ts");
		await Bun.write(
			save,
			`
import { changeset } from "@maestro/host-repo-sdk";
import { composition } from "@maestro/sdk";
export const save = composition("save", { examples: [{}] }, () =>
	changeset("${source}.second", { since: "${source}.first" }),
);
`,
		);
		const saved = await w.call(["perform", save]);
		expect(saved.code).toBe(0);
		const id = idOf(saved);
		const show = () => w.call(["cs", "show", id], { env: GIT_ENV });
		const before = await show();
		expect(before.code).toBe(0);
		expect(before.out).toContain("-only-in-store\n+changed");
		const folder = repositoryFolder(w);
		ageStore(folder);
		const other = await toyTarget();
		const disposable = await markRepository(w, other);
		const unused = repositoryFolder(w, other);
		ageStore(unused);

		const pruned = json(await pruneRepos(w, source, disposable));
		expect([...pruned.pruned].sort()).toEqual([source, disposable].sort());
		expect(await show()).toMatchObject({ code: 0, out: before.out });
		expect(json(await pruneRepos(w, id)).pruned).toEqual([id]);
		expect(existsSync(folder)).toBe(true);
		expect(existsSync(unused)).toBe(false);
	});

	test("a changeset whose base only the store holds is shown and counted, and the checkout stays as it was", async () => {
		const w = await sinceSeed();
		gitIn(w.target, "config", "core.splitIndex", "true");
		const before = gitFiles(w.target);
		const { code, out } = await w.cs("show", w.id);
		expect(code).toBe(0);
		expect(out).toContain("-15\n+agent");
		expect(out).toContain(" seed\n");
		const terminal = () => ({ columns: 80, rows: 24 });
		const env = { ...GIT_ENV, NO_COLOR: "1" };
		expect((await w.call(["wait", w.id], { terminal, env })).out).toMatch(
			/\nchanges {4}3 files {2}\+3 \u22121\n/,
		);
		expect(gitFiles(w.target)).toEqual(before);

		const { absolute } = await artifactPath(w, w.id, "changeset");
		writeFileSync(join(absolute, "0001.patch"), "no patch\n");
		expect(await w.cs("show", w.id)).toMatchObject({ code: 1 });
		expect(scratchLeft()).toEqual([]);
	});

	test("apply merges a changeset whose base only the store holds, and the checkout then needs no store", async () => {
		const w = await sinceSeed();
		// A lane seals no new submodule, but a commit it takes from the target may move one.
		const { absolute } = await artifactPath(w, w.id, "changeset");
		const sub = "1".repeat(40);
		writeFileSync(
			join(absolute, "0002.patch"),
			`diff --git a/sub b/sub\nnew file mode 160000\nindex 0000000..${sub}\n--- /dev/null\n+++ b/sub\n@@ -0,0 +1 @@\n+Subproject commit ${sub}\n`,
		);
		const refs = gitIn(w.target, "for-each-ref");
		expect(await w.cs("apply", w.id)).toMatchObject({
			code: 0,
			out: expect.stringContaining("a.txt"),
		});
		const staged = gitIn(w.target, "status", "--porcelain");
		expect(await w.cs("apply", w.id)).toMatchObject({
			code: 1,
			err: expect.not.stringContaining("seeded"),
		});
		expect(gitIn(w.target, "status", "--porcelain")).toBe(staged);
		renameSync(storeOf(w), join(w.root, "gone"));
		expect(a(w.target)).toBe(LINES.replace("15", "agent"));
		expect(gitIn(w.target, "status", "--porcelain")).toBe(
			"M  a.txt\nA  link\nA  new.txt\nA  sub",
		);
		expect(gitIn(w.target, "diff", "--cached")).toContain("+agent");
		expect(gitIn(w.target, "for-each-ref")).toBe(refs);
		expect(existsSync(join(w.target, ".git/FETCH_HEAD"))).toBe(false);
		gitIn(w.target, "commit", "-q", "-m", "applied");
		expect(gitIn(w.target, "show", "HEAD:new.txt")).toBe("new");
		gitIn(w.target, "fsck", "--full", "--strict");
	});

	test("a conflict on a base only the store holds leaves all three versions in the checkout", async () => {
		const w = await sinceSeed();
		writeFileSync(join(w.target, "a.txt"), LINES.replace("15", "head"));
		gitIn(w.target, "commit", "-q", "-am", "three");
		expect(await w.cs("apply", w.id)).toMatchObject({ code: 3 });
		renameSync(storeOf(w), join(w.root, "gone"));
		expect(a(w.target)).toContain("<<<<<<<");
		expect(gitIn(w.target, "show", ":1:a.txt")).toContain("seed");
		expect(gitIn(w.target, "show", ":2:a.txt")).toContain("head");
		expect(gitIn(w.target, "show", ":3:a.txt")).toContain("agent");
		gitIn(w.target, "commit", "-q", "-am", "resolved");
	});

	test("changeset takes the result's changeset, else the last ok one with a warning, and refuses an empty one", async () => {
		const w = await edited("pick.ts");
		expect((await w.cs("show", w.id)).out).toContain("+kept");
		expect(await w.cs("show", w.id, "--node", "emptySet")).toMatchObject({
			code: 1,
			err: expect.stringContaining("is empty\n  Pick another node with --node"),
		});
		const failed = await w.call(["perform", join(REPO, "reject.ts")]);
		expect(failed).toMatchObject({ code: 3 });
		const shown = await w.cs("show", idOf(failed));
		expect(shown.out).toContain("+kept");
		expect(shown.err).toMatch(
			/^warning: concert \S+ is rejected; this is keptSet's changeset, not a delivered result$/m,
		);
	});

	test("kill gives a rejected concert's changeset with changes, and not a later empty one or a file at a port of that name", async () => {
		const w = await repoWorld();
		const file = join(await scratch(), "emptied.ts");
		await Bun.write(
			file,
			`import { changeset, check, fresh, read } from "@maestro/host-repo-sdk";
import { code, composition, File } from "@maestro/sdk";
export async function noted(_: { logs: string }, ctx: { scratch: string }) {
	const path = ctx.scratch + "/changes.md";
	await Bun.write(path, "# Changes");
	return { changeset: path };
}
export const emptied = composition("emptied", { examples: [{}] }, () => {
	const kept = check(fresh(), { run: "echo kept > new.txt" }, { label: "kept" });
	changeset(kept.out.lane, { label: "keptSet" });
	const none = check(fresh(), { run: ["sleep 0.5", "true"] }, { label: "none" });
	changeset(none.out.lane, { label: "emptySet" });
	code(noted, { in: { logs: none.out.logs }, out: { changeset: File() } });
	return check(read(none.out.lane), { run: ["sleep 0.5", "false"] }, { label: "late" });
});
`,
		);
		const rejected = await w.call(["perform", file]);
		expect(rejected).toMatchObject({ code: 3 });
		const id = idOf(rejected);
		const { changeset, instances } = json(await w.call(["ls", id, "--json"]));
		expect(changeset.name).not.toBe("keptSet");
		expect(instances).toContainEqual(
			expect.objectContaining({ name: "noted", status: "ok" }),
		);
		expect(json(await w.call(["kill", id, "--json"])).kept).toEqual({
			partials: [],
			changeset: { name: "keptSet", path: expect.any(String) },
		});
	});
});

test("kill keeps the partial and nonempty changeset, and changeset show gives both", async () => {
	const w = await repoWorld(SMOKE_RUNTIME("stub"));
	const { id, changeset, stop } = await performKept(w, Date.now());
	try {
		const stopped = await w.call(["kill", id]);
		expect(stopped).toMatchObject({
			code: 0,
			err: expect.stringMatching(
				/--node build --partial\n(.*\n)*A resume discards .*\n.*maestro resume /,
			),
		});
		for (const options of [
			["--node", "build", "--partial"],
			["--node", changeset.name],
		]) {
			expect((await w.call(["changeset", "show", id, ...options])).code).toBe(
				0,
			);
		}
		const again = await w.call(["kill", id, "--json"]);
		expect(again.code).toBe(0);
		expect(json(again)).toHaveProperty("kept", {
			partials: ["build"],
			changeset,
		});
	} finally {
		await stop();
	}
});

// A transcript names the base commit, so its dates are fixed.
function fixDates(target: string) {
	const date = "2026-01-01T00:00:00Z";
	const env = { ...GIT_ENV, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date };
	const amend = ["--amend", "--no-edit", "--reset-author"];
	Bun.spawnSync(["git", "commit", "--allow-empty", ...amend], {
		cwd: target,
		env,
	});
}

describe("changeset --partial", () => {
	const failer = repoHost({
		harnesses: [
			stubHarness([
				{ write: "a.txt", content: "lost\n" },
				{ emit: { type: "fault", reason: "boom" } },
			]),
		],
	});

	async function failed(
		file = join(REPO, "failing.ts"),
		prepare: (w: Awaited<ReturnType<typeof repoWorld>>) => void = () => {},
	) {
		const w = await repoWorld(SMOKE_RUNTIME("stub"));
		prepare(w);
		const done = await w.call(["perform", file], {
			hosts: [failer],
		});
		expect(done).toMatchObject({ code: 1 });
		const cs = (...args: string[]) => w.call(["cs", ...args], { env: GIT_ENV });
		return { ...w, id: idOf(done), cs };
	}

	test("kill prints a shell command that names an expanded instance as one word", async () => {
		const file = join(await scratch(), "expanded.ts");
		await Bun.write(
			file,
			`import { fresh, seat } from "@maestro/host-repo-sdk";
import { composition, iter } from "@maestro/sdk";
export const expanded = composition("expanded", { examples: [{}] }, () =>
	iter.parMap(["west"], () => seat("smoke")({ label: "build", task: "edit", lane: fresh() }), { label: "fan", onError: "stop" }),
);
`,
		);
		const w = await failed(file);
		const stopped = await w.call(["kill", w.id]);
		expect(stopped.code).toBe(0);
		const commands = stopped.err.split("\n").flatMap((line) => {
			const start = line.search(/\bmaestro (?:changeset|cs) /);
			return start === -1 ? [] : [line.slice(start)];
		});
		expect(commands).toHaveLength(1);
		// An unquoted bracket expression would expand to this other name in the operator's shell.
		for (const glob of ["fanw", "--node=fanw"]) {
			mkdirSync(join(w.cwd, glob));
			await Bun.write(join(w.cwd, glob, "build"), "");
		}
		const shell = Bun.spawnSync(
			["sh", "-c", `maestro() { printf '%s\\n' "$@"; }\n${commands[0]}`],
			{ cwd: w.cwd },
		);
		expect(shell.exitCode).toBe(0);
		const args = shell.stdout.toString().trimEnd().split("\n");
		expect(await w.call(args)).toMatchObject({
			code: 0,
			out: expect.stringContaining("+lost"),
		});
	});

	test("partial show resolves a live instance beside a dropped group", async () => {
		const w = await failed();
		seedDroppedInstance(w.env.XDG_DATA_HOME, w.id);
		const shown = await w.cs("show", w.id, "--node", "build", "--partial");
		expect(shown.code).toBe(0);
		expect(shown.out).toContain("+lost");
	});

	test("show and apply take the work a failed agent left", async () => {
		const w = await failed();
		expect(
			await w.cs("show", w.id, "--node", "build", "--partial"),
		).toMatchObject({ code: 0, out: expect.stringContaining("+lost") });
		expect(await w.cs("show", w.id, "--node", "build")).toMatchObject({
			code: 1,
			err: expect.stringContaining("made no changeset"),
		});
		expect(
			await w.cs("apply", w.id, "--node", "build", "--partial"),
		).toMatchObject({ code: 0 });
		expect(readFileSync(join(w.target, "a.txt"), "utf8")).toBe("lost\n");
	});

	async function resumedOk(w: Awaited<ReturnType<typeof failed>>) {
		const done = JSON.stringify({ report: { summary: "done" } });
		const passer = repoHost({
			harnesses: [stubHarness([{ emit: { type: "text", text: done } }])],
		});
		expect(await w.call(["resume", w.id], { hosts: [passer] })).toMatchObject({
			code: 0,
		});
	}

	test("after a resume ends the agent ok, show and apply print as transcripts/partial-resumed.txt shows", async () => {
		const run = fixedRun(Date.UTC(2026, 0, 1));
		try {
			const w = await failed(undefined, ({ target }) => fixDates(target));
			await resumedOk(w);
			const sections = [];
			for (const action of ["show", "apply"]) {
				const command = ["cs", action, w.id, "--node", "build", "--partial"];
				const done = await w.section(
					`maestro changeset ${action} --partial, after a resume`,
					100,
					command,
					{ hosts: [failer], env: GIT_ENV },
				);
				expect(done.code).toBe(0);
				sections.push(done);
			}
			await transcript(
				new URL("./transcripts/partial-resumed.txt", import.meta.url),
				sections,
			);
			expect(gitIn(w.target, "diff", "--cached")).toContain("+lost");
		} finally {
			run.restore();
		}
	});

	const keptIn = (w: Awaited<ReturnType<typeof failed>>) => {
		const store = join(w.env.XDG_DATA_HOME, "maestro/hosts/repo");
		return findPartial(store, w.id, "build") ?? "";
	};
	const SHOW = ["--node", "build", "--partial"];

	// A copy of the partial `kept`, as a later failed run that wrote "newer" leaves it at `newer`.
	function publish(kept: string, newer: string) {
		cpSync(kept, newer, { recursive: true, verbatimSymlinks: true });
		const patch = join(newer, "0001.patch");
		writeFileSync(
			patch,
			readFileSync(patch, "utf8").replace("+lost", "+newer"),
		);
	}

	test("show keeps the partial the row names over a newer one in another target's store", async () => {
		const w = await failed();
		const kept = keptIn(w);
		const other = join(kept, "../../../..", "0".repeat(16), "partials");
		publish(kept, join(other, basename(dirname(kept)), "0000000002"));
		expect(await w.cs("show", w.id, ...SHOW)).toMatchObject({
			code: 0,
			out: expect.stringContaining("+lost"),
		});
	});

	test("show takes a partial on seeded work while a resume has cleared the facts", async () => {
		const w = await failed(undefined, ({ cwd, target }) => {
			const config = join(cwd, ".maestro/config.yaml");
			const text = readFileSync(config, "utf8");
			writeFileSync(config, text.replace("base: main", "seed: working-copy"));
			writeFileSync(join(target, "a.txt"), "seeded\n");
		});
		const db = new Database(join(w.env.XDG_DATA_HOME, "maestro/record.db"));
		db.run("UPDATE concerts SET facts = NULL");
		db.close();
		expect(await w.cs("show", w.id, ...SHOW)).toMatchObject({
			code: 0,
			out: expect.stringContaining("-seeded"),
		});
	});

	test("a partial in the old layout is shown while its row names it, and refused after", async () => {
		const w = await failed();
		const store = join(w.env.XDG_DATA_HOME, "maestro/hosts/repo");
		const kept = findPartial(store, w.id, "build") ?? "";
		const old = dirname(kept);
		for (const file of readdirSync(kept))
			renameSync(join(kept, file), join(old, file));
		rmdirSync(kept);
		const db = new Database(join(w.env.XDG_DATA_HOME, "maestro/record.db"));
		db.run("UPDATE instances SET enrichment = replace(enrichment, ?, ?)", [
			kept,
			old,
		]);
		db.close();
		const show = ["show", w.id, "--node", "build", "--partial"];
		expect(await w.cs(...show)).toMatchObject({
			code: 0,
			out: expect.stringContaining("+lost"),
		});
		await resumedOk(w);
		expect(await w.cs(...show)).toMatchObject({ code: 1 });
	});

	test("--partial without --node is a usage error, and an instance with no partial is refused", async () => {
		const w = await failed();
		expect(await w.cs("show", w.id, "--partial")).toMatchObject({
			code: 2,
			err: expect.stringContaining("--partial needs --node"),
		});
		const ok = idOf(await w.call(["perform", join(REPO, "edit.ts")]));
		expect(await w.cs("show", ok, "--node", "edit", "--partial")).toMatchObject(
			{
				code: 1,
				err: expect.stringMatching(
					/kept no partial work\n {2}Pick a failed agent from 'maestro ls \S+'$/,
				),
			},
		);
	});
});

describe("MAESTRO_STUB_OUTPUTS", () => {
	async function fixtures(files: Record<string, string>) {
		const dir = await scratch();
		for (const [path, text] of Object.entries(files)) {
			mkdirSync(dirname(join(dir, path)), { recursive: true });
			writeFileSync(join(dir, path), text);
		}
		return dir;
	}

	const perform = async (dir: string | undefined, file: string) => {
		const w = await repoWorld(
			SMOKE_RUNTIME("stub"),
			dir === undefined ? {} : { MAESTRO_STUB_OUTPUTS: dir },
		);
		const done = await w.call(["perform", file]);
		const listing = (await w.call(["ls", idOf(done)])).out;
		const instances = listing
			.split("\n")
			.map((l) => l.trim().split(/\s+/))
			.filter(([id]) => id?.endsWith("review"))
			.map(([id, status]) => ({ id: id ?? "", status: status ?? "" }));
		return { w, done, instances };
	};

	const ROUNDS = join(REPO, "rounds.ts");

	test("fixtures that reject round 0 and approve round 1 end a loop after two rounds", async () => {
		const dir = await fixtures({
			"review/verdict": "rejected missing a test\n",
			"rounds[0]/review/verdict": "ok",
		});
		const { w, done, instances } = await perform(dir, ROUNDS);
		expect(done).toMatchObject({ code: 0 });
		expect(instances.map((i) => [i.id, i.status])).toEqual([
			["review", "rejected"],
			["rounds[0]/review", "ok"],
		]);
		const listed = json(await w.call(["ls", idOf(done), "--json"]));
		expect(listed.instances).toContainEqual(
			expect.objectContaining({
				name: "review",
				status: "rejected",
				reason: "missing a test",
			}),
		);
	});

	test("a node id's fixture serves every round, and a node without one gets the placeholder", async () => {
		const dir = await fixtures({
			"review/verdict": "rejected never good enough",
			"rounds/review/verdict": "rejected still not",
		});
		const { instances } = await perform(dir, ROUNDS);
		expect(instances.map((i) => i.id)).toEqual([
			"review",
			"rounds[0]/review",
			"rounds[1]/review",
			"rounds[2]/review",
		]);
		const bare = await perform(await fixtures({ "x/y/z": "" }), ROUNDS);
		expect(bare.instances.map((i) => i.status)).toEqual(["ok"]);
	});

	test("an instance id's fixture wins over its node id's", async () => {
		const dir = await fixtures({
			"review/verdict": "rejected first",
			"rounds/review/verdict": "rejected every round",
			"rounds[0]/review/verdict": "ok",
		});
		const { instances } = await perform(dir, ROUNDS);
		expect(instances.map((i) => [i.id, i.status])).toEqual([
			["review", "rejected"],
			["rounds[0]/review", "ok"],
		]);
	});

	test("a scripted output is copied as is, and one the schema refuses fails the node naming it", async () => {
		const dir = await fixtures({ "a/rows.json": "not json" });
		const { done } = await perform(dir, await smokeFile());
		expect(done.code).not.toBe(0);
		expect(done.out + done.err).toContain("rows.json");
	});

	async function tagged() {
		const file = join(await scratch(), "tagged.ts");
		writeFileSync(
			file,
			`import { fresh, seat } from "@maestro/host-repo-sdk";
import { code, composition, loop, not, Text } from "@maestro/sdk";

const smoke = seat("smoke", { verdict: true });
const a = () => smoke({ label: "a", task: "nothing", lane: fresh(), reply: { tag: Text() } });

export const tagOf = ({ tag }: { tag: string }) => {
	throw new Error(\`read \${tag}\`);
};

export const tagged = composition("tagged", { examples: [{}] }, () => {
	const rounds = loop.while((s) => not(s.ok), {
		init: a(),
		step: () => a(),
		max: 2,
		tolerate: "rejected",
		label: "rounds",
	});
	return code(tagOf, { in: { tag: rounds.out.tag }, out: { tag: Text() } });
});
`,
		);
		return file;
	}

	test("a scripted reply field reaches its port, an instance id's file wins over its node id's, and a file that is not JSON fails the agent naming it", async () => {
		const file = await tagged();
		const refused = async (files: Record<string, string>) => {
			const { done } = await perform(await fixtures(files), file);
			return done.out + done.err;
		};
		expect(
			await refused({
				"a/verdict": "rejected go on",
				"rounds/a/tag.json": '"node"',
			}),
		).toContain("read node");
		expect(
			await refused({
				"a/verdict": "rejected go on",
				"rounds/a/tag.json": '"node"',
				"rounds[0]/a/tag.json": '"instance"',
			}),
		).toContain("read instance");
		expect(
			await refused({
				"a/verdict": "rejected go on",
				"rounds/a/tag.json": "node",
			}),
		).toContain(join("rounds", "a", "tag.json"));
	});

	test("a verdict file that is neither ok nor rejected with a reason fails the agent naming the file", async () => {
		const dir = await fixtures({ "review/verdict": "maybe" });
		const { done } = await perform(dir, ROUNDS);
		expect(done.code).not.toBe(0);
		expect(done.out + done.err).toContain("verdict");
	});

	test("an events file's tool calls and results reach watch, and a line that is not an object fails the agent", async () => {
		const dir = await fixtures({
			"review/events.jsonl": [
				'{"type":"tool","id":"t1","name":"Bash","input":{"command":"ls"}}',
				'{"type":"tool_result","id":"t1","bytes":120,"error":true}',
				'{"type":"usage","tokens_in":2,"tokens_out":1500}',
				'{"type":"context","used":44699}',
				'{"type":"usage","tokens_in":3,"tokens_out":900}',
				"",
			].join("\n"),
		});
		const { w, done } = await perform(dir, ROUNDS);
		const events = (await w.call(["watch", idOf(done), "--events"])).out;
		expect(events).toMatch(/Bash.*ls/);
		expect(events).toMatch(/result +120 · error/);
		expect(events).toMatch(/context +44\.7k · in 2 · out 1\.5k · cache 0\n/);
		expect(events).toMatch(/usage +in 3 · out 900 · cache 0\n/);
		expect(events).not.toMatch(/usage +in 2 · out 1\.5k/);
		const bad = await perform(
			await fixtures({ "review/events.jsonl": "[1]\n" }),
			ROUNDS,
		);
		expect(bad.done.code).not.toBe(0);
		expect(bad.done.out + bad.done.err).toContain("events.jsonl");
	});

	test("ls shows the faults of an instance's latest environment report only", async () => {
		const dir = await fixtures({
			"review/events.jsonl": [
				'{"type":"environment","mcp":["github"]}',
				'{"type":"environment","tools":[],"skills":["deploy"]}',
				"",
			].join("\n"),
		});
		const { w, done } = await perform(dir, ROUNDS);
		const id = idOf(done);
		const listed = (await w.call(["ls", id])).out;
		expect(listed).toContain(
			"\nEnvironment\nreview  skills: deploy loaded, not declared",
		);
		expect(listed).not.toContain("github");
		const detail = json(await w.call(["ls", id, "review", "--json"]));
		expect(Object.keys(detail.environment)).toEqual(["faults"]);
		expect(Object.keys(detail.environment.faults)).toEqual(["skills"]);
		expect(detail.environment.faults.skills).toHaveLength(1);
		expect(detail.environment.faults.skills[0]).toContain("deploy");
	});

	test("a missing directory fails the stub agent naming the variable and the path", async () => {
		const missing = join(await scratch(), "nowhere");
		const { done } = await perform(missing, ROUNDS);
		expect(done.code).not.toBe(0);
		expect(done.out + done.err).toContain("MAESTRO_STUB_OUTPUTS");
		expect(done.out + done.err).toContain(missing);
	});
});

describe("agent prompt", () => {
	test("prints the node's system prompt on stdout and its seat binding on stderr, with --json carrying both", async () => {
		const w = await repoWorld(SMOKE_RUNTIME("stub"));
		profileIn(w.cwd, "flag", "runtime: { harness: stub, model: flag }\n");
		const file = await smokeFile();
		const id = idOf(await w.call(["perform", file]));
		const staged = (
			await w.call(["art", "show", id, "a", "staged/instructions.md"])
		).out;
		expect(staged).toStartWith("terse\n\n# Your run");
		const shown = await w.call(["agent", "prompt", file, "a"]);
		expect(shown).toMatchObject({
			code: 0,
			out: staged,
			err: "a · seat smoke/smoke/smoke · smoke",
		});
		const rebound = await w.call([
			"agent",
			"prompt",
			file,
			"a",
			"-c",
			"seats.smoke/smoke/smoke=flag",
		]);
		expect(rebound.err).toBe("a · seat smoke/smoke/smoke · flag [-c]");
		expect(
			json(await w.call(["agent", "prompt", file, "a", "--json"])),
		).toEqual({
			node: "a",
			seat: { key: "smoke/smoke/smoke", profile: "smoke" },
			prompt: staged,
		});
	});

	test("an unknown node is a usage error naming the nearest one", async () => {
		const w = await repoWorld(SMOKE_RUNTIME("stub"));
		const file = join(REPO, "rounds.ts");
		expect(await w.call(["agent", "prompt", file, "reviw"])).toMatchObject({
			code: 2,
			err: `error: ${file} has no agent node 'reviw'\n  Did you mean 'review'?`,
		});
	});

	test("a profile with no runtime still gives its node's prompt", async () => {
		const w = await repoWorld();
		const shown = await w.call(["agent", "prompt", await smokeFile(), "a"]);
		expect(shown).toMatchObject({
			code: 0,
			err: "a · seat smoke/smoke/smoke · smoke",
		});
		expect(shown.out).toContain("# Your run");
	});

	test("a node whose prompt could not be built fails", async () => {
		const w = await repoWorld(SMOKE_RUNTIME("stub"));
		const file = (await smokeFile()).replace(".ts", "-checked.ts");
		writeFileSync(
			file,
			readFileSync(await smokeFile(), "utf8").replace(
				'task: "nothing",',
				'task: "nothing", checks: ["absent"],',
			),
		);
		expect((await w.call(["agent", "prompt", file, "a"])).code).not.toBe(0);
	});
});

const agentReply = JSON.stringify(
	JSON.stringify({ report: { summary: "done" } }),
);

async function maestroVersion(w: Awaited<ReturnType<typeof repoWorld>>) {
	const version = await w.call(["--version"]);
	expect(version.code).toBe(0);
	const [, release] = version.out.split(" ");
	if (!release) throw new Error("--version did not name the maestro release");
	return release;
}

function claudeReply() {
	return recording("claude")
		.replaceAll('"text":"ok"', `"text":${agentReply}`)
		.replaceAll('"result":"ok"', `"result":${agentReply}`);
}

async function claudeReplay(stream: string) {
	const bin = await replayBin(stream);
	return [
		repoHost({ harnesses: [claudeHarness({ bin, token: "fake-token" })] }),
	];
}

const fixturesOf = (harness: string) =>
	join(import.meta.dir, `../../harness-${harness}/fixtures`);

function recordedRelease(harness: string) {
	const [release] = readdirSync(fixturesOf(harness));
	if (!release) throw new Error(`no recording for ${harness}`);
	return release;
}

function recording(harness: string, name = "run") {
	const release = recordedRelease(harness);
	return readFileSync(
		join(fixturesOf(harness), release, `${name}.jsonl`),
		"utf8",
	).trim();
}

// pi's recording, its last answer from `latest` and each one before it from another model.
function piAnswers(latest: string | undefined) {
	const lines = recording("pi")
		.replaceAll('"text":"done"', `"text":${agentReply}`)
		.split("\n")
		.map((line) => JSON.parse(line));
	for (const { message } of lines)
		if (message?.role === "assistant")
			message.responseModel =
				message.stopReason === "stop" ? latest : "earlier-answer";
	return lines.map((line) => JSON.stringify(line)).join("\n");
}

async function replayBin(stream: string) {
	const dir = await scratch();
	const bin = join(dir, "replay");
	writeFileSync(join(dir, "stream.jsonl"), stream + "\n");
	writeFileSync(
		bin,
		'#!/bin/sh\ncat >/dev/null\ncat "$(dirname "$0")/stream.jsonl"\n',
		{
			mode: 0o755,
		},
	);
	return bin;
}

async function listAgent(
	w: Awaited<ReturnType<typeof repoWorld>>,
	id: string,
	hosts?: Host[],
) {
	const listed = await w.call(
		["ls", id, "build", "--json"],
		hosts && { hosts },
	);
	expect(listed.code).toBe(0);
	return json(listed);
}

function factLabels(out: string, value: string) {
	const lines = out.split("\n").map((line) => line.trim());
	return lines.flatMap((line, index) => {
		if (line === value) return [lines[index - 1] ?? ""];
		if (line.endsWith(` ${value}`))
			return [line.slice(0, -value.length).trimEnd()];
		return [];
	});
}

describe("ls agent run facts", () => {
	test("ls separates Claude's latest answering model from the requested and startup models without adding an event", async () => {
		const source = claudeReply()
			.replace('"model":"claude-haiku-5-5"', '"model":"startup-alias"')
			.replace('"model":"claude-haiku-5-5"', '"model":"earlier-answer"');
		const w = await repoWorld(SMOKE_RUNTIME("claude", "haiku"));
		const perform = async (stream: string) => {
			const hosts = await claudeReplay(stream);
			const done = await w.call(["perform", join(REPO, "failing.ts")], {
				hosts,
			});
			expect(done).toMatchObject({ code: 0 });
			return { id: idOf(done), hosts };
		};
		const named = await perform(source);
		const unnamed = await perform(
			source.replace(/"model":"(?:earlier-answer|claude-haiku-5-5)",/g, ""),
		);
		const kinds = async ({ id, hosts }: typeof named) => {
			const watched = await w.call(["watch", id, "--events", "--json"], {
				hosts,
			});
			expect(watched.code).toBe(0);
			return watched.out
				.trim()
				.split("\n")
				.map((line) => {
					const event = JSON.parse(line);
					return [event.type, event.event?.kind];
				});
		};
		const published = await kinds(named);
		expect(published).toEqual(await kinds(unnamed));
		expect(published.flat()).not.toContain("answer");
		expect(await listAgent(w, unnamed.id, unnamed.hosts)).toHaveProperty(
			"ranOn.model",
			null,
		);
		const version = await maestroVersion(w);
		const release = recordedRelease("claude");
		expect(await listAgent(w, named.id, named.hosts)).toMatchObject({
			model: "haiku",
			ranOn: {
				model: "claude-haiku-5-5",
				harnessVersion: release,
				maestroVersion: version,
			},
		});
		const text = await w.call(["ls", named.id, "build"], {
			hosts: named.hosts,
		});
		expect(text.code).toBe(0);
		const labels = ["claude-haiku-5-5", release, version].map((value) =>
			factLabels(text.out, value),
		);
		expect(labels.map((label) => label.length)).toEqual([1, 1, 1]);
		expect(new Set(labels.flat()).size).toBe(3);
	});

	test("a Claude error does not replace the preceding answering model", async () => {
		const source = recording("claude").split("\n").slice(0, -1);
		const error = recording("claude", "error-not-logged-in")
			.split("\n")
			.slice(-2);
		const w = await repoWorld(SMOKE_RUNTIME("claude", "haiku"));
		const hosts = await claudeReplay([...source, ...error].join("\n"));
		const done = await w.call(["perform", join(REPO, "failing.ts")], { hosts });
		expect(done.code).toBe(1);
		const [concert] = json(await w.call(["ls", "--json"], { hosts }));
		expect(await listAgent(w, concert.id, hosts)).toHaveProperty(
			"ranOn.model",
			"claude-haiku-5-5",
		);
	});

	test("a pi answer with no reported model clears a preceding fallback", async () => {
		const w = await repoWorld(
			SMOKE_RUNTIME("pi", "github-copilot/claude-haiku-4.5"),
		);
		for (const latest of ["latest-answer", undefined]) {
			const bin = await replayBin(piAnswers(latest));
			const hosts = [
				repoHost({
					harnesses: [piHarness({ bin, agentDir: await scratch() })],
				}),
			];
			const done = await w.call(["perform", join(REPO, "failing.ts")], {
				hosts,
			});
			expect(done).toMatchObject({ code: 0 });
			expect(await listAgent(w, idOf(done), hosts)).toMatchObject({
				model: "github-copilot/claude-haiku-4.5",
				ranOn: { model: latest ?? null },
			});
		}
	});

	test("an agy startup model is not an answering model and agy reports no version", async () => {
		const stream = recording("antigravity", "text")
			.replace('"Remembered: pumpernickel.\\n"', agentReply)
			.replace('"Remembered: pumpernickel."', agentReply);
		const bin = await replayBin(stream);
		const geminiDir = await scratch();
		mkdirSync(join(geminiDir, "antigravity-cli"));
		writeFileSync(
			join(geminiDir, "antigravity-cli/antigravity-oauth-token"),
			'{"access_token":"fake-token"}',
		);
		const w = await repoWorld(
			SMOKE_RUNTIME("antigravity", "gemini-4-hydrogen-low"),
		);
		const hosts = [
			repoHost({ harnesses: [antigravityHarness({ bin, geminiDir })] }),
		];
		const done = await w.call(["perform", join(REPO, "failing.ts")], { hosts });
		expect(done).toMatchObject({ code: 0 });
		expect(await listAgent(w, idOf(done), hosts)).toMatchObject({
			ranOn: { model: null, harnessVersion: null },
		});
	});

	test("a settled stub run names the running maestro and an older record has no known run facts", async () => {
		const w = await repoWorld(SMOKE_RUNTIME("stub"));
		const done = await w.call(["perform", join(REPO, "failing.ts")]);
		expect(done.code).toBe(0);
		const id = idOf(done);
		const version = await maestroVersion(w);
		expect(await listAgent(w, id)).toMatchObject({
			harness: "stub",
			model: "none",
			ranOn: { model: null, harnessVersion: null, maestroVersion: version },
		});

		const db = new Database(join(w.env.XDG_DATA_HOME, "maestro/record.db"));
		try {
			// A pre-change settlement names the harness and requested model, but has no run facts.
			db.run(
				"UPDATE instances SET enrichment = ? WHERE concert = ? AND node = 'build'",
				[JSON.stringify({ harness: "stub", model: "none" }), id],
			);
		} finally {
			db.close();
		}
		expect((await listAgent(w, id)).ranOn).toEqual({
			model: null,
			harnessVersion: null,
			maestroVersion: null,
		});
		const text = await w.call(["ls", id, "build"]);
		expect(text.code).toBe(0);
		const labels = factLabels(text.out, "not known");
		expect(labels).toHaveLength(3);
		expect(new Set(labels).size).toBe(3);
	});

	test("a resumed concert keeps all three run facts for a reused agent", async () => {
		const flags = await scratch();
		const gate = join(flags, "go");
		const w = await repoWorld(
			`${SMOKE_RUNTIME("claude", "haiku")}sandbox: { readOnly: [${flags}] }\n`,
		);
		const file = join(flags, "gated.ts");
		writeFileSync(
			file,
			`import { check, fresh, read, seat } from "@maestro/host-repo-sdk";
import { composition } from "@maestro/sdk";
export const gated = composition("gated", { examples: [{}] }, () => {
	const build = seat("smoke")({ label: "build", task: "edit", lane: fresh() });
	return check(read(build.out.lane), { run: ${JSON.stringify(`test -f ${gate}`)} }, { label: "gate" });
});\n`,
		);
		const hosts = await claudeReplay(claudeReply());
		const done = await w.call(["perform", file], { hosts });
		expect(done.code).toBe(3);
		const [concert] = json(await w.call(["ls", "--json"], { hosts }));
		expect(await listAgent(w, concert.id, hosts)).toHaveProperty(
			"status",
			"ok",
		);
		writeFileSync(gate, "");
		const again = await w.call(["resume", concert.id], { hosts });
		expect(again).toMatchObject({ code: 0 });
		const watched = await w.call(["watch", concert.id, "--events", "--json"], {
			hosts,
		});
		expect(watched.code).toBe(0);
		const events = watched.out
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line));
		expect(events).toContainEqual(
			expect.objectContaining({ type: "reused", node: "build" }),
		);
		const kept = await listAgent(w, concert.id, hosts);
		expect(kept.ranOn).toEqual({
			model: "claude-haiku-5-5",
			harnessVersion: recordedRelease("claude"),
			maestroVersion: await maestroVersion(w),
		});
	});

	test("ls gives only a current settlement that names its harness the run facts", async () => {
		const w = await repoWorld(SMOKE_RUNTIME("stub"));
		const live = beforeSettlement(stubHarness([]));
		const hosts = [repoHost({ harnesses: [live.harness] })];
		const performing = w.call(["perform", join(REPO, "failing.ts")], { hosts });
		const version = await maestroVersion(w);
		const absent = async (id: string) => {
			expect(await listAgent(w, id, hosts)).not.toHaveProperty("ranOn");
			const text = await w.call(["ls", id, "build"], { hosts });
			expect(text.code).toBe(0);
			expect(factLabels(text.out, version)).toEqual([]);
			expect(factLabels(text.out, "not known")).toEqual([]);
		};
		let id: string;
		try {
			expect(
				await Promise.race([live.ready, performing.then(() => "")]),
			).not.toBe("");
			const [concert] = json(await w.call(["ls", "--json"]));
			id = concert.id;
			await absent(id);
		} finally {
			live.release();
			await performing;
		}
		expect((await listAgent(w, id, hosts)).ranOn).toHaveProperty(
			"maestroVersion",
			version,
		);
		const db = new Database(join(w.env.XDG_DATA_HOME, "maestro/record.db"));
		try {
			db.run(
				"UPDATE instances SET stale = 1 WHERE concert = ? AND node = 'build'",
				[id],
			);
			await absent(id);
			db.run(
				"UPDATE instances SET stale = 0, enrichment = json_remove(enrichment, '$.harness') WHERE concert = ? AND node = 'build'",
				[id],
			);
			await absent(id);
		} finally {
			db.close();
		}
	});
});

describe("ls Environment notes", () => {
	test("lists the faults of an agent's environment report, one line each, and none for a clean one; --json carries the faults", async () => {
		const faulty = await repoWorld(SMOKE_RUNTIME("stub"), {
			MAESTRO_STUB_ENVIRONMENT: JSON.stringify({ mcp: ["github"] }),
		});
		const file = join(REPO, "rounds.ts");
		const done = await faulty.call(["perform", file]);
		expect(done).toMatchObject({ code: 0 });
		const id = idOf(done);
		const listed = await faulty.call(["ls", id]);
		expect(listed.out).toContain(
			"\nEnvironment\nreview  mcp: github loaded, not declared",
		);
		const detail = json(await faulty.call(["ls", id, "review", "--json"]));
		expect(Object.keys(detail.environment.faults)).toEqual(["mcp"]);
		expect(detail.environment.faults.mcp).toHaveLength(1);
		expect(detail.environment.faults.mcp[0]).toContain("github");

		const clean = await repoWorld(SMOKE_RUNTIME("stub"));
		const ok = idOf(await clean.call(["perform", file]));
		expect((await clean.call(["ls", ok])).out).not.toContain("Environment");
		const cleanDetail = json(await clean.call(["ls", ok, "review", "--json"]));
		expect(cleanDetail.report).toBeDefined();
		expect(cleanDetail.environment).toEqual({ faults: {} });
	});

	test("a cut Environment note points to the instance's notes holding the full fault", async () => {
		const name =
			"repository-environment-service-with-a-name-too-long-for-the-terminal";
		const w = await repoWorld(SMOKE_RUNTIME("stub"), {
			MAESTRO_STUB_ENVIRONMENT: JSON.stringify({ mcp: [name] }),
		});
		const done = await w.call(["perform", join(REPO, "rounds.ts")]);
		expect(done.code).toBe(0);
		const id = idOf(done);
		const listed = await w.call(["ls", id], {
			terminal: () => ({ columns: 40, rows: 24 }),
			env: { NO_COLOR: "1" },
		});
		expect(listed.code).toBe(0);
		const lines = listed.out.split("\n");
		expect(lines).toContain("Environment");
		const note = lines[lines.indexOf("Environment") + 1] ?? "";
		expect(note.endsWith("…")).toBe(true);
		expect(Bun.stringWidth(note)).toBeLessThanOrEqual(40);
		expect(lines.at(-1)?.trim()).toBe(
			`Full notes: maestro ls ${shortOf(id)} --json | jq '.instances[].notes'`,
		);
		const full = await w.call(["ls", shortOf(id), "review", "--json"]);
		expect(full.code).toBe(0);
		const [entry, ...more] = json(full).notes.Environment;
		expect(more).toEqual([]);
		expect(entry).toContain(name);
	});
});

test("config --json shows expanded ~ and workspace-anchored sandbox entries", async () => {
	const w = await repoWorld(
		`${SMOKE_RUNTIME("stub")}sandbox:\n  readOnly: [vendor, ~/tools]\n`,
	);
	const file = await smokeFile();
	const shown = await w.call(["config", file, "--json"]);
	expect(shown.code).toBe(0);
	expect(configValues(shown)["sandbox.readOnly"]).toEqual([
		join(w.cwd, "vendor"),
		join(homedir(), "tools"),
	]);
});

test("compose accepts a relative sandbox.readOnly entry that exists in the workspace", async () => {
	const w = await repoWorld(
		`${SMOKE_RUNTIME("stub")}sandbox:\n  readOnly: [vendor]\n`,
	);
	mkdirSync(join(w.cwd, "vendor"), { recursive: true });
	const composed = await w.call(["compose", await smokeFile(), "--json"]);
	expect(composed.code).toBe(0);
	expect(json(composed).ok).toBe(true);
});
