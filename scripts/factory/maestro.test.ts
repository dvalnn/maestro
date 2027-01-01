import { expect, test } from "bun:test";
import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as maestroModule from "./maestro";
import { checkMaestroVersion, maestro } from "./maestro";

test("the README states the exported maestro floor", () => {
	const floor: unknown = Reflect.get(maestroModule, "MAESTRO_FLOOR");
	expect(floor).toBe("0.4.0-rc.2");
	expect(readFileSync(join(import.meta.dir, "README.md"), "utf8")).toContain(
		String(floor),
	);
});

// Seam: checkMaestroVersion against executable stubs, which answer only `--version`.
function versionStub(stdout: string, stderr = "", exit = 0) {
	const stubDir = mkdtempSync(join(tmpdir(), "factory-version-stub-"));
	const stub = join(stubDir, "maestro");
	writeFileSync(
		stub,
		`#!/bin/sh\n[ "$1" = "--version" ] || exit 64\nprintf '%s\\n' '${stdout}'\nprintf '%s\\n' '${stderr}' >&2\nexit ${exit}\n`,
	);
	chmodSync(stub, 0o755);
	return stub;
}

test("checkMaestroVersion refuses a stub older than the floor", async () => {
	await expect(
		checkMaestroVersion(versionStub("maestro 0.4.0-rc.1 (sdk 0.4.0-rc.1)")),
	).rejects.toThrow(
		"maestro 0.4.0-rc.1 is older than 0.4.0-rc.2, which the tour manager needs; install a newer maestro",
	);
});

test("checkMaestroVersion accepts a stub at the floor and later", async () => {
	for (const v of ["0.4.0-rc.2", "0.4.0", "0.10.0-rc.1", "0.4.0+build.1"]) {
		await checkMaestroVersion(versionStub(`maestro ${v} (sdk x)`));
	}
});

test("checkMaestroVersion quotes both streams of a failed version command", async () => {
	await expect(
		checkMaestroVersion(versionStub("maestro 0.4.0-rc.2", "boom", 3)),
	).rejects.toThrow(/"maestro 0\.4\.0-rc\.2"[\s\S]*"boom"/);
});

test("checkMaestroVersion accepts a version whose number exceeds 64 bits", async () => {
	await checkMaestroVersion(versionStub("maestro 18446744073709551616.0.0"));
});

test("checkMaestroVersion names the fix when maestro cannot run", async () => {
	await expect(checkMaestroVersion("/nonexistent/maestro")).rejects.toThrow(
		/PATH/,
	);
});

const dir = mkdtempSync(join(tmpdir(), "factory-maestro-"));
const bin = join(dir, "maestro");
writeFileSync(
	bin,
	`#!/bin/sh
case "$1 $2 $3" in
	"ls c"?" build/tester") echo '{"name":"build/tester","node":"build/tester","harness":"stub","outputs":{"map":{"pinned":[{},{},{}],"deferred":[{}],"untestable":[]}}}' ;;
	"ls c"?" build/lens") echo '{"name":"build/lens","node":"build/lens","harness":"stub","report":{"summary":"s","obstacles":["not read"]}}' ;;
	"ls c"?" build") echo '{"name":"build","node":"build","harness":"stub","report":{"summary":"s","obstacles":["no rg"],"sightings":[{"path":"a.ts","cites":"R1","text":"drops x"},{"path":"b.ts","text":"no cites"}]}}' ;;
	"ls c"?" fixes/reviewer") echo '{"name":"fixes/reviewer","node":"fixes/reviewer","harness":"stub","report":{"summary":"s","lessons":["run just fmt first"]}}' ;;
	"ls c5 tester") echo '{"name":"tester","node":"tester","harness":"stub","outputs":{"map":{"pinned":[{}],"deferred":[],"untestable":[]}}}' ;;
	"ls c2 --json"|"ls c3 --json"|"ls c4 --json"|"ls c6 --json"|"ls ca --json") echo '{"short":"c2","encoreOf":"c1","elapsedMs":90000,"metrics":{"tokens_in":100,"tokens_out":20,"tokens_cache_read":5000,"tokens_cache_write":300,"tokens_reasoning":7},"tokens":5420,"instances":[{"name":"build/tester","node":"build/tester","harness":"stub"},{"name":"build","node":"build","harness":"stub","notes":{"Obstacles":["no rg"]}},{"name":"build/lens","node":"build/lens","harness":"stub"},{"name":"fixes[0]/fix","node":"fixes/fix","expansion":"[0]"},{"name":"fix_until_clean/fixes[1]/fix","node":"fix_until_clean/fixes/fix","expansion":"[1]"},{"name":"fix_until_clean/fixes/brief","node":"fix_until_clean/fixes/brief"},{"name":"fixes/reviewer","node":"fixes/reviewer","harness":"stub","notes":{"Lessons":["run just fmt first"]}},{"name":"fix_until_clean/fixes[0]/tiered_review/tieredOf","status":"ok","startedAt":5},{"name":"fix_until_clean/fixes[0]/tiered_review/lens[lens]/lens","harness":"pi","model":"m2","thinking":"high","status":"rejected","reason":"F1 stands","startedAt":5},{"name":"fix_until_clean/fixes[0]/tiered_review/consolidator","harness":"claude","model":"m3","status":"ok","startedAt":6},{"name":"fix_until_clean/tiered_review/lens[lens]/lens","harness":"stub","model":"m1","status":"ok","startedAt":1},{"name":"writer","harness":"stub","status":"ok","startedAt":9}]}' ;;
	"config tree --json") echo '{"values":[],"presets":[],"flags":[],"params":{},"moduleDir":"/cache/trees/abc/.maestro","file":"slice.ts"}' ;;
	"config d"*) echo '{"values":[],"presets":[],"flags":[],"params":{}}' ;;
	"config gone --json") echo '{"ok":false,"error":"no concert gone in the record"}' ;;
	"config l200 --json") echo '{"values":[{"key":"x","value":1,"layer":"file"},{"key":"target.base","value":"abc","layer":"file"}],"presets":[],"flags":[],"params":{}}' ;;
	"config l20 --json") echo '{"values":[],"presets":[],"flags":[],"params":{}}' ;;
	"config l201 --json") echo '{"values":[{"key":"target.base","value":null,"layer":"unset"}],"presets":[],"flags":[],"params":{}}' ;;
	"config l202 --json") echo "no record" >&2; exit 1 ;;
	"config l203 --json") echo '{"ok":false,"error":"no concert l203 in the record"}' ;;
	"config l204 --json") echo '{"values":[{"key":"target.base","value":"","layer":"file"}],"presets":[],"flags":[],"params":{}}' ;;
	"ls c7 --json") echo '{"instances":[{"node":"run.fold[0]/first/apply","status":"rejected"},{"node":"run.fold[1]/step/apply","status":"rejected"},{"node":"run.fold[2]/step/apply","status":"ok"},{"node":"run.fold[0]/first/resolve","status":"rejected"}]}' ;;
	"ls c8 --json") echo '{"ok":false,"error":"no concert c8 in the record"}' ;;
	"ls c9 --json") echo '[]' ;;
	"ls c5 --json") echo '{"instances":[{"name":"tester","node":"tester","harness":"stub"}]}' ;;
	"cs apply a0") [ "$4" = "-C" ] && [ "$5" = "${dir}" ] || exit 64 ;;
	"cs apply a3") [ "$4" = "-C" ] && [ "$5" = "${dir}" ] || exit 64; printf '%s\n' 'conflict in greet.sh' >&2; exit 3 ;;
	"cs apply a1") printf '%s\n' 'checkout is dirty' >&2; exit 1 ;;
	"cs apply a2") exit 2 ;;
esac
case "$1 $2" in
	"ls --status") echo '[{"id":"r1","status":"running","pack":"slice","composition":"slice","tour":"v1.i1"},{"id":"r2","status":"running","pack":"triage","composition":"triage","tour":"v2.i3"}]' ;;
	"ls --tour") [ "$4" = "--all" ] && { tour=$3; shift 4; set -- ls --tour "$tour" --limit all "$@"; }; [ "$6" = "--composition" ] && by="-$7"; echo '[{"id":"l'"$5$by"'","status":"ok","pack":"slice","composition":"slice","tour":"'"$3"'.i1","startedAt":10,"settledAt":25}]' ;;
	"wait c2") echo '{"status":"ok","artifacts":"${dir}","outputs":{"upheld":{"path":"upheld.md"},"draft":true,"delivered":2,"touched":["a.ts"],"tier":"tiny","notice":{"path":"notice.md"},"pr":{"path":"pr.md"},"seen":{"path":"seen"},"changeset":{"path":"c-added"}}}' ;;
	"wait c4") echo '{"status":"rejected","artifacts":"${dir}","outputs":{"review":{"path":"review.md"},"upheld":[{"id":"F1","lens":"spec","where":"a.ts:3","issue":"A seam breaks","cites":"R1"}]}}' ;;
	"wait c6") echo '{"status":"ok","artifacts":"${dir}","outputs":{"upheld":{"path":"upheld.md"},"spec":{"path":"spec.md"},"review":{"path":"review.md"},"brief":{"summary":"s","gaps":["g"]}}}' ;;
	"wait ca") echo '{"status":"ok","artifacts":"${dir}","outputs":{"upheld":{"path":"upheld.md"},"spec":{"path":"spec.md"},"review":{"path":"empty.md"}}}' ;;
	"wait c3"|"wait c5") echo '{"status":"ok","artifacts":"${dir}","outputs":{"upheld":{"path":"missing.md"},"pr":{"path":"empty.md"},"seen":{"path":"gone"}}}' ;;
	"ls gone") echo '{"ok":false,"error":"no concert gone in the record"}' ;;
	"ls d"*) echo '{}' ;;
	"wait d"*) echo '{"status":"ok","outputs":{"delivered":'"\${2#d}"'}}' ;;
	"wait p1") echo '{"status":"ok","artifacts":"${dir}","outputs":{"page":[{"path":"x/digest.html"}]}}' ;;
	"wait p0") echo '{"status":"ok","artifacts":"${dir}","outputs":{"page":[]}}' ;;
	"wait k1") echo '{"status":"rejected","reason":"check exited 1","artifacts":"${dir}","outputs":{"logs":{"path":"k-long.log"},"changeset":{"path":"k-bare"}}}'; exit 3 ;;
	"wait k2") echo '{"status":"rejected","reason":"check exited 1","artifacts":"${dir}","outputs":{"logs":{"path":"k-empty.log"},"changeset":{"path":"k-bare"}}}'; exit 3 ;;
	"wait k3") echo '{"status":"ok","artifacts":"${dir}","outputs":{"changeset":{"path":"k-patched"}}}' ;;
	"wait k4") echo '{"status":"ok","artifacts":"${dir}","outputs":{"changeset":{"path":"k-bare"}}}' ;;
	"wait k5") echo '{"status":"failed","reason":"sandbox crashed"}'; exit 1 ;;
	"wait c1") echo '{"id":"c1","status":"failed","reason":"boom"}'; exit 1 ;;
	"perform refused") echo "refused.ts does not compose" >&2; exit 2 ;;
	"perform diagnosed") echo '{"ok":false,"diagnostics":[{"code":"CFG.preset","severity":"error","message":"--preset x names no file","hint":"Create x.yaml"},{"code":"HOST.profile","severity":"error","message":"profile p is in no profile root"}]}'; exit 2 ;;
	"perform errored") printf '%s\n' '{"ok":false,"error":"no such file: x.ts\\nCheck the path","exit":2}'; exit 2 ;;
	"perform where") echo '{"id":"'"$(pwd -P)"'"}' ;;
	"perform "*) echo '{"id":"c9","status":"running"}' ;;
esac
`,
);
chmodSync(bin, 0o755);
writeFileSync(
	join(dir, "upheld.md"),
	"# Upheld findings\n\n- F1, a.ts:3: too wide\n",
);
writeFileSync(join(dir, "notice.md"), "Draft: x\n");
writeFileSync(join(dir, "pr.md"), "## Summary\n\nx\n");
writeFileSync(join(dir, "review.md"), "# Review\n\nA seam breaks.\n");
writeFileSync(join(dir, "empty.md"), "");
writeFileSync(join(dir, "spec.md"), "# Spec\n");
mkdirSync(join(dir, "seen"));
writeFileSync(join(dir, "k-long.log"), `HEAD${"0".repeat(2000)}`);
writeFileSync(join(dir, "k-empty.log"), "");
mkdirSync(join(dir, "k-patched"));
writeFileSync(join(dir, "k-patched", "0001.patch"), "x\n");
mkdirSync(join(dir, "c-added"));
writeFileSync(
	join(dir, "c-added", "0001.patch"),
	`From ${"a".repeat(40)} Mon Sep 17 00:00:00 2001\nSubject: [PATCH] x\n\n---\ndiff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1 +1,3 @@\n x\n+y\n+z\n-- \n2.43.0\n\n`,
);
mkdirSync(join(dir, "k-bare"));
writeFileSync(join(dir, "k-bare", "base"), "x\n");
const fake = maestro(bin);

test("reads a settled concert's result whatever wait exits with", async () => {
	expect(await fake.result("c1")).toEqual({
		status: "failed",
		reason: "boom",
		outputs: {},
	});
});

test("reads a concert's report: each agent's obstacles, lessons and well-formed sightings, the upheld findings, how many lenses delivered, the paths touched, the PR body, the agents of the review round that started last, and a review's text and upheld findings", async () => {
	expect(await fake.report("c2")).toEqual({
		obstacles: ["no rg"],
		lessons: ["run just fmt first"],
		sightings: [{ path: "a.ts", cites: "R1", text: "drops x" }],
		upheld: "- F1, a.ts:3: too wide",
		draft: true,
		delivered: 2,
		tier: "tiny",
		notice: "Draft: x",
		prBody: "## Summary\n\nx",
		seenDir: join(dir, "seen"),
		tests: { pinned: 3, deferred: 1, untestable: 0 },
		touched: ["a.ts"],
		added: { "a.ts": 2 },
		reviewers: [
			{
				name: "lens/lens",
				runtime: "pi · m2 · high",
				status: "rejected",
				reason: "F1 stands",
			},
			{ name: "consolidator", runtime: "claude · m3", status: "ok" },
		],
	});
	expect(await fake.report("c4")).toMatchObject({
		review: "# Review\n\nA seam breaks.",
		blocking: ["a.ts:3: A seam breaks"],
	});
});

test("reads the test map of a concert whose tester node has the earlier id, and no reviewers when it ran no review", async () => {
	const report = await fake.report("c5");
	expect(report.tests).toEqual({
		pinned: 1,
		deferred: 0,
		untestable: 0,
	});
	expect(report.reviewers).toEqual([]);
});

test("reads the .maestro/ directory an encore of a concert reruns", async () => {
	expect(await fake.tree("tree")).toBe("/cache/trees/abc/.maestro");
	await expect(fake.tree("d1")).rejects.toThrow("names no tree");
	await expect(fake.tree("gone")).rejects.toThrow(
		"no concert gone in the record",
	);
});

test("reads a concert's spend: its time, tokens by kind and fix rounds", async () => {
	expect(await fake.spend("c2")).toEqual({
		short: "c2",
		elapsedMs: 90_000,
		input: 100,
		output: 20,
		cacheRead: 5_000,
		cacheWrite: 300,
		fixes: 2,
		encore: true,
	});
});

test("counts the rejected apply steps of a restack, and refuses a listing that is not a well-formed document", async () => {
	expect(await fake.rejected("c7")).toBe(2);
	await expect(fake.rejected("c8")).rejects.toThrow(
		"no concert c8 in the record",
	);
	await expect(fake.rejected("c9")).rejects.toThrow("holds no instances");
	await expect(fake.rejected("d1")).rejects.toThrow("holds no instances");
});

test("lists a tour's concerts up to the limit, the tick's window by default, or all of them", async () => {
	expect(await fake.concerts("v", 200)).toEqual([
		{
			id: "l200",
			status: "ok",
			pack: "slice",
			composition: "slice",
			tour: "v.i1",
			startedAt: 10,
			settledAt: 25,
		},
	]);
	expect((await fake.concerts("v")).map((c) => c.id)).toEqual(["l20"]);
	expect((await fake.concerts("v", "all")).map((c) => c.id)).toEqual(["lall"]);
	const kind = { pack: "triage", composition: "triage" };
	expect((await fake.concerts("v", 20, kind)).map((c) => c.id)).toEqual([
		"l20-triage.triage",
	]);
});

test("running lists every running concert on every tour", async () => {
	expect((await fake.running()).map((c) => [c.id, c.tour])).toEqual([
		["r1", "v1.i1"],
		["r2", "v2.i3"],
	]);
});

test("a concert's base is its target.base config value, and undefined when that value is empty or its config cannot be read", async () => {
	const ids = ["l200", "l20", "l201", "l202", "l203", "l204"];
	expect(await Promise.all(ids.map(fake.base))).toEqual([
		"abc",
		undefined,
		undefined,
		undefined,
		undefined,
		undefined,
	]);
});

test("a rejected landing check keeps the last 2000 characters of its logs, else its reason", async () => {
	const long = await fake.check("k1");
	expect(long.status === "rejected" && long.tail).toBe("0".repeat(2000));
	expect(await fake.check("k2")).toEqual({
		status: "rejected",
		tail: "check exited 1",
	});
});

test("an ok landing check has a patch only when its changeset holds one, and a failed one says why", async () => {
	expect(await fake.check("k3")).toEqual({ status: "ok", patch: true });
	expect(await fake.check("k4")).toEqual({ status: "ok", patch: false });
	expect(await fake.check("k5")).toEqual({
		status: "failed",
		reason: "sandbox crashed",
	});
});

test("a concert with no draft output is a draft when it upheld findings", async () => {
	expect((await fake.report("c6")).draft).toBe(true);
});

test("a report whose upheld file or seen directory is gone has neither, one whose PR body is empty has none, and one whose delivered is not a whole number has no count", async () => {
	const report = await fake.report("c3");
	expect([
		report.upheld,
		report.prBody,
		report.draft,
		report.notice,
		report.delivered,
		report.seenDir,
	]).toEqual([undefined, undefined, false, undefined, undefined, undefined]);
	const delivered = async (value: string) =>
		(await fake.report(`d${value}`)).delivered;
	expect(await Promise.all(["0", "1.5", '"2"'].map(delivered))).toEqual([
		0,
		undefined,
		undefined,
	]);
});

test("a slice's report names the files and brief its publish reads: the review only when one ruled, and none when it left no spec", async () => {
	expect((await fake.report("c6")).built).toEqual({
		spec: join(dir, "spec.md"),
		upheld: join(dir, "upheld.md"),
		review: join(dir, "review.md"),
		brief: '{"summary":"s","gaps":["g"]}',
	});
	expect((await fake.report("ca")).built).toEqual({
		spec: join(dir, "spec.md"),
		upheld: join(dir, "upheld.md"),
	});
	expect((await fake.report("c2")).built).toBeUndefined();
});

test("keep marks a concert and takes the mark off, and fails with maestro's message", async () => {
	const calls = join(dir, "keep.calls");
	const stub = join(dir, "keep-stub");
	writeFileSync(
		stub,
		`#!/bin/sh\nprintf '%s\\n' "$*" >>'${calls}'\ncase "$*" in *gone) echo "no concert gone" >&2; exit 2;; esac\n`,
	);
	chmodSync(stub, 0o755);
	const marking = maestro(stub);
	await marking.keep("c1", true);
	await marking.keep("c1", false);
	expect(readFileSync(calls, "utf8")).toBe("keep c1\nkeep --clear c1\n");
	await expect(marking.keep("gone", true)).rejects.toThrow("no concert gone");
	expect(await marking.hasKeep()).toBe(true);
	// A maestro with no `keep` command exits 2 on it, as on any unknown command.
	writeFileSync(stub, "#!/bin/sh\nexit 2\n");
	expect(await marking.hasKeep()).toBe(false);
	writeFileSync(stub, "#!/bin/sh\nexit 1\n");
	await expect(marking.hasKeep()).rejects.toThrow("exit 1");
});

test("reads where a digest's page is, and none for a quiet day", async () => {
	expect(await fake.page("p1")).toBe(join(dir, "x/digest.html"));
	expect(await fake.page("p0")).toBeUndefined();
});

test("a perform started in the background returns its concert", async () => {
	expect(await fake.start(["perform", "x.ts"])).toBe("c9");
});

test("a perform started in a directory runs there", async () => {
	expect(await fake.start(["perform", "where"], undefined, dir)).toBe(
		realpathSync(dir),
	);
});

test("a perform started with a log writes what it printed there", async () => {
	const log = join(dir, "perform.log");
	await expect(fake.start(["perform", "refused"], log)).rejects.toThrow();
	expect(readFileSync(log, "utf8")).toBe("refused.ts does not compose\n");
});

test("cs apply reads exit 0 as applied and exit 3 as conflicted", async () => {
	expect(await fake.apply("a0", dir)).toBe("applied");
	expect(await fake.apply("a3", dir)).toBe("conflicted");
});

test("cs apply fails with maestro's message on any other exit code", async () => {
	await expect(fake.apply("a1", dir)).rejects.toThrow(
		"maestro cs apply: checkout is dirty",
	);
	await expect(fake.apply("a2", dir)).rejects.toThrow(
		"maestro cs apply: exit 2",
	);
});

test.each([
	["its stderr", "refused", "maestro perform: refused.ts does not compose"],
	[
		"its diagnostics, one per line",
		"diagnosed",
		"maestro perform:\nCFG.preset: --preset x names no file\n  Create x.yaml\nHOST.profile: profile p is in no profile root",
	],
	[
		"its error",
		"errored",
		"maestro perform:\nno such file: x.ts\nCheck the path",
	],
])("a perform that starts no concert throws %s", async (_, arg, thrown) => {
	await expect(fake.start(["perform", arg])).rejects.toThrow(thrown);
});

const CLI = join(import.meta.dir, "../../packages/cli/src/maestro.ts");
// The code-only fixture the real CLI performs: its default name is "you", and `exclaim` adds a "!".
const HELLO = join(import.meta.dir, "../../packages/cli/src/fixtures/hello.ts");
const FIXTURES = join(import.meta.dir, "../../packages/cli/src/fixtures");
const ABSENT = "00000000-0000-0000-0000-000000000000";
const BASE = "abc123";
const TOUR = "v.i1";

const quote = (path: string) => `'${path.replaceAll("'", "'\\''")}'`;

test("reads each field the factory's maestro readers need from a concert the real CLI performs offline", async () => {
	const root = mkdtempSync(join(tmpdir(), "factory-real-"));
	try {
		const repo = join(root, "repo");
		mkdirSync(repo);
		// The CLI's home and XDG directory are `root`, so it writes nothing beyond it; the wrapper sits in `bin/`. `TMPDIR` too,
		// as a detached perform writes its output under the system temp directory.
		mkdirSync(join(root, "bin"));
		mkdirSync(join(root, "tmp"));
		const cli = join(root, "bin", "maestro");
		writeFileSync(
			cli,
			`#!/bin/sh\ncd ${quote(root)} || exit 1\nexec env HOME=${quote(root)} XDG_CONFIG_HOME=${quote(root)} XDG_DATA_HOME=${quote(root)} TMPDIR=${quote(join(root, "tmp"))} ${quote(process.execPath)} ${quote(CLI)} "$@"\n`,
		);
		chmodSync(cli, 0o755);
		const run = async (args: string[]) => {
			const child = Bun.spawn([cli, ...args], {
				stdout: "pipe",
				stderr: "pipe",
			});
			const [out] = await Promise.all([
				new Response(child.stdout).text(),
				new Response(child.stderr).text(),
				child.exited,
			]);
			return JSON.parse(out);
		};
		// The raw `--json` document, for the keys a reader hides when they are absent.
		const document = (args: string[]) => run([...args, "--json"]);
		const reader = maestro(cli);

		const { id } = await run([
			"perform",
			HELLO,
			"--tour",
			TOUR,
			"-c",
			`target.repo=${repo}`,
			"-c",
			`target.base=${BASE}`,
			"--detach",
			"--json",
		]);

		// `wait` blocks until the concert settles, so every reader below reads a settled record.
		const settled = await reader.result(id);
		expect(settled.status).toBe("ok");
		expect(settled.outputs).toEqual({ text: "you!" });
		expect(await document(["wait", id])).toEqual(
			expect.objectContaining({
				status: "ok",
				outputs: { text: "you!" },
				artifacts: expect.any(String),
			}),
		);

		expect(await reader.concerts("v")).toEqual([
			{
				id,
				status: "ok",
				pack: "hello",
				composition: "hello",
				tour: TOUR,
				startedAt: expect.any(Number),
				settledAt: expect.any(Number),
				keep: false,
				workMs: expect.any(Number),
			},
		]);
		expect(await reader.hasKeep()).toBe(true);
		await reader.keep(id, true);
		expect((await reader.concerts("v"))[0]?.keep).toBe(true);
		await reader.keep(id, false);
		expect((await reader.concerts("v"))[0]?.keep).toBe(false);
		// The reader drops a missing time or tour without a sign, so the list's raw rows are read too.
		expect(await document(["ls", "--tour", "v"])).toEqual([
			expect.objectContaining({
				tour: TOUR,
				startedAt: expect.any(Number),
				settledAt: expect.any(Number),
			}),
		]);

		expect(await document(["config", id])).toEqual(
			expect.objectContaining({
				values: expect.arrayContaining([
					expect.objectContaining({ key: "target.base", value: BASE }),
				]),
			}),
		);
		expect(await reader.base(id)).toBe(BASE);
		expect(await reader.tree(id)).toBe(realpathSync(FIXTURES));

		expect(await document(["ls", id])).toEqual(
			expect.objectContaining({
				short: expect.any(String),
				elapsedMs: expect.any(Number),
				instances: expect.any(Array),
			}),
		);
		expect(await reader.spend(id)).toEqual({
			short: expect.any(String),
			elapsedMs: expect.any(Number),
			// hello spends no tokens, runs no fix round and is no encore
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			fixes: 0,
			encore: false,
		});
		expect(await reader.report(id)).toMatchObject({
			obstacles: [],
			lessons: [],
			sightings: [],
		});

		expect(await reader.has(id)).toBe(true);
		expect(await reader.has(ABSENT)).toBe(false);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("isPerforming finds a live process that performs on exactly the tour, and none once it ended", async () => {
	const tour = `v1.n${crypto.randomUUID()}`;
	const child = Bun.spawn(
		["sh", "-c", "echo; read -r _", "maestro", "--tour", tour],
		{
			stdin: "pipe",
		},
	);
	// Until it prints, a new process can still show an empty command line.
	await child.stdout.getReader().read();
	expect(await maestro().isPerforming(tour)).toBe(true);
	expect(await maestro().isPerforming(tour.slice(0, -1))).toBe(false);
	child.kill();
	await child.exited;
	expect(await maestro().isPerforming(tour)).toBe(false);
});

// Seam: the slice read against a stub that prints what `ls`, `ls <instance>` and `config` recorded of a slice.
function recordStub(documents: Record<string, unknown>) {
	const stubDir = mkdtempSync(join(tmpdir(), "factory-slice-stub-"));
	const stub = join(stubDir, "maestro");
	const cases = Object.entries(documents).map(([args, doc], i) => {
		writeFileSync(join(stubDir, `${i}.json`), JSON.stringify(doc));
		return `"${args}") cat "${stubDir}/${i}.json" ;;`;
	});
	writeFileSync(stub, `#!/bin/sh\ncase "$*" in\n${cases.join("\n")}\nesac\n`);
	chmodSync(stub, 0o755);
	return maestro(stub);
}

const ROUND = "fix_until_clean/tiered_review";
const agent = (
	name: string,
	node: string,
	profile: string,
	tokens: number,
) => ({
	name,
	node,
	status: "ok",
	harness: "pi",
	model: "m",
	thinking: "high",
	profile,
	tokens,
});
const tally = (name: string, startedAt: number) => ({
	name,
	node: name.replace(/\[\d+\]/, ""),
	status: "rejected",
	startedAt,
	tokens: 0,
});
const finding = (id: string) => ({ id, lens: "lens" });
const ruledBy = (duplicates: { finding: string; of: string }[]) => [
	{ outcome: "ok", value: { verdict: { duplicates } } },
];

test("reads a slice's risk, seats, reviews, fix rounds and the tokens of replaced attempts", async () => {
	const reader = recordStub({
		"ls s1 --json": {
			metrics: { tokens_in: 9_000 },
			instances: [
				agent("build/build", "build/build", "classics/builder", 1_000),
				agent(
					`${ROUND}/lens[lens]/lens`,
					`${ROUND}/lens/lens`,
					"classics/lens",
					200,
				),
				agent(
					`${ROUND}/consolidate[consolidator]/consolidator`,
					`${ROUND}/consolidate/consolidator`,
					"classics/consolidator",
					300,
				),
				// left by an attempt a resume replaced: no seat claims it
				{
					...agent("tester", "tester", "classics/tester", 4_000),
					stale: true,
				},
				agent(
					"fix_until_clean/fixes[0]/fix",
					"fix_until_clean/fixes/fix",
					"classics/builder",
					500,
				),
				tally("fix_until_clean/fixes[0]/tiered_review/tally", 2),
				tally(`${ROUND}/tally`, 1),
				// a review that passed settles ok
				{
					...tally("fix_until_clean/fixes[1]/tiered_review/tally", 3),
					status: "ok",
				},
			],
		},
		"config s1 --json": { presets: ["high", "area-cli"] },
		[`ls s1 ${ROUND}/tally --json`]: {
			inputs: {
				delivered: 1,
				held: ["lens/F1", "lens/F2", "lens/F3"].map(finding),
				ruled: ruledBy([
					{ finding: "lens/F2", of: "lens/F1" },
					{ finding: "lens/F3", of: "lens/F9" },
				]),
			},
			outputs: { upheld: [finding("lens/F1")] },
		},
		"ls s1 fix_until_clean/fixes[0]/tiered_review/tally --json": {
			// no consolidator ruled, so its finding has no ruling
			inputs: { delivered: 1, held: [finding("lens/R2-F1")], ruled: [] },
			outputs: { upheld: [finding("lens/R2-F1")] },
		},
		"ls s1 fix_until_clean/fixes[1]/tiered_review/tally --json": {
			inputs: { delivered: 2, held: [], ruled: [] },
			outputs: { upheld: [] },
		},
	});
	const lens = `${ROUND}/lens[lens]/lens`;
	expect(await reader.slice("s1")).toMatchObject({
		risk: "high",
		fixes: 1,
		unclaimedTokens: 7_000,
		seats: [
			{ profile: "classics/builder", role: "work", tokens: 1_000 },
			{ profile: "classics/lens", role: "lens", model: "m", thinking: "high" },
			{ profile: "classics/consolidator", role: "consolidator" },
			{ profile: "classics/builder", role: "work" },
		],
		reviews: [
			{
				delivered: 1,
				upheld: 1,
				ruled: [
					{ lens, upheld: true },
					{ lens, upheld: true },
					{ lens, upheld: false },
				],
			},
			{ delivered: 1, upheld: 1, ruled: [] },
			{ delivered: 2, upheld: 0, ruled: [] },
		],
	});
});

test("reads the review of a slice recorded under the earlier node names and finding ids", async () => {
	const held = (lens: string) => ({ id: "F1", lens });
	const reader = recordStub({
		"ls s5 --json": {
			instances: [
				agent(
					`${ROUND}/consolidator`,
					`${ROUND}/consolidator`,
					"classics/consolidator",
					300,
				),
				tally(`${ROUND}/upheld`, 1),
			],
		},
		"config s5 --json": { presets: ["low"] },
		[`ls s5 ${ROUND}/upheld --json`]: {
			inputs: {
				delivered: 2,
				// each lens numbered its own findings
				held: [held("lens"), held("deep-lens")],
				verdict: { upholds: ["lens/F1"] },
			},
			outputs: { upheld: [held("lens")] },
		},
	});
	expect(await reader.slice("s5")).toMatchObject({
		seats: [{ role: "consolidator" }],
		reviews: [
			{
				delivered: 2,
				upheld: 1,
				ruled: [
					{ lens: `${ROUND}/lens[lens]/lens`, upheld: true },
					{ lens: `${ROUND}/deep-lens[deep-lens]/lens`, upheld: false },
				],
			},
		],
	});
});

test("reads a revision as one, and a slice whose composition has no tiered review as untiered", async () => {
	const reader = recordStub({
		"ls s2 --json": {
			instances: [{ name: "revised", node: "revised", status: "ok" }],
		},
		"ls s3 --json": {
			instances: [{ name: "review", node: "review", status: "ok" }],
			pending: [],
		},
		"ls s4 --json": {
			// the one token over is the rounding of the instances' totals
			metrics: { tokens_in: 11 },
			instances: [
				agent("build/build", "build/build", "classics/builder", 10),
				{ ...tally(`${ROUND}/tally`, 0), status: "skipped" },
				{ name: "fixes/fix", node: "fixes/fix", status: "skipped" },
			],
			pending: [],
		},
		"config s4 --json": { presets: ["stub"] },
		// the process died during the build, so the review is only pending
		"ls s6 --json": {
			instances: [
				{ name: "build/build", node: "build/build", status: "failed" },
			],
			pending: [{ id: `${ROUND}/tally`, status: "failed" }],
		},
		"config s6 --json": { presets: ["low"] },
	});
	expect(await reader.slice("s2")).toBe("revision");
	expect(await reader.slice("s3")).toBe("untiered");
	// a review that never ran is still listed
	expect(await reader.slice("s4")).toMatchObject({
		reviews: [],
		fixes: 0,
		unclaimedTokens: 0,
	});
	expect(await reader.slice("s6")).toMatchObject({ reviews: [] });
});

test("lists every concert of one composition on every tour", async () => {
	const reader = recordStub({
		"ls --all --composition slice.slice --json": [
			{
				id: "e1",
				status: "ok",
				pack: "slice",
				composition: "slice",
				tour: "v.i1",
				encoreOf: "c0",
			},
		],
	});
	expect(
		await reader.ofKind({ pack: "slice", composition: "slice" }),
	).toMatchObject([{ id: "e1", tour: "v.i1", encoreOf: "c0" }]);
});

test("a listed concert's working time leaves out what it was held or stopped, and is all of it with no split", async () => {
	const stub = join(mkdtempSync(join(tmpdir(), "factory-work-")), "maestro");
	const row = { id: "a", status: "ok", pack: "p", composition: "c" };
	const rows = [
		{ ...row, elapsedMs: 100, heldMs: 30, stoppedMs: 20 },
		{ ...row, id: "b", elapsedMs: 100 },
	];
	writeFileSync(stub, `#!/bin/sh\necho '${JSON.stringify(rows)}'\n`);
	chmodSync(stub, 0o755);
	const listed = await maestro(stub).ofKind({ pack: "p", composition: "c" });
	expect(listed.map((c) => c.workMs)).toEqual([50, 100]);
});
