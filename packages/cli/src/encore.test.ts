import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type ConfigSnapshot, openRecord } from "@maestro/core/perform";
import { repoHost } from "@maestro/host-repo";
import {
	type HarnessRequest,
	type StubStep,
	stubHarness,
} from "@maestro/host-repo/harness";
import { fixedRun, transcript } from "@maestro/transcript";
import { cleanup, scratch } from "./fixtures/packs";
import {
	configValues,
	idOf,
	json,
	type Outcome,
	shortOf,
	world,
} from "./fixtures/world";

afterEach(cleanup);

const GIT_ENV = {
	PATH: process.env.PATH ?? "/usr/bin:/bin",
	GIT_CONFIG_NOSYSTEM: "1",
	GIT_CONFIG_GLOBAL: "/dev/null",
	GIT_AUTHOR_NAME: "op",
	GIT_AUTHOR_EMAIL: "op@x",
	GIT_COMMITTER_NAME: "op",
	GIT_COMMITTER_EMAIL: "op@x",
};

const IMPORTS = `import { changeset, check, extend, fresh, read, seat } from "@maestro/host-repo-sdk";
import { code, composition, Dir, loop, not, reject, type ArtifactRef, Text } from "@maestro/sdk";

export const passOn = ({ changeset }: { changeset: ArtifactRef }) => ({ changeset });
export const rejects = (_: { changeset: ArtifactRef }) => reject("");

`;

const PACK = {
	pair: `export const pair = composition(
	"pair",
	{ params: { request: Text({ default: "Add the flag" }) }, examples: [{}] },
	({ request }) => {
		const built = seat("builder")({ label: "build", task: request, lane: fresh() });
		changeset(built.out.lane, { label: "patches" });
		return seat("judge", { verdict: true })({ label: "lens", task: "Judge it", lane: read(built.out.lane) });
	},
);
`,
	// Its result is a code node that passes a changeset on.
	passed: `export const passed = composition("passed", { examples: [{}] }, () => {
	const { lane } = check(fresh(), { run: "sed -i s/^one$/ONE/ a.txt" }, { label: "edit" }).out;
	return code(passOn, { in: { changeset: changeset(lane).out.changeset }, out: { changeset: Dir() } });
});
`,
	silent: `export const silent = composition("silent", { examples: [{}] }, () => {
	const built = seat("builder")({ label: "build", task: "Improve it", lane: fresh() });
	return code(rejects, { in: { changeset: changeset(built.out.lane).out.changeset } });
});
`,
	// Its result is a changeset of the second change alone.
	split: `export const split = composition("split", { examples: [{}] }, () => {
	const first = check(fresh(), { run: "sed -i s/^one$/ONE/ a.txt" }, { label: "first" }).out.lane;
	const second = check(extend(first), { run: "sed -i s/^two$/TWO/ a.txt" }, { label: "second" }).out.lane;
	changeset(second, { label: "whole" });
	const last = check(extend(second), { run: "cat a.txt" }, { label: "seen" }).out.lane;
	return changeset(last, { since: first, label: "last" });
});
`,
	pinned: `export const pinned = composition("pinned", { examples: [{}] }, () => check(fresh("main"), { run: "true" }));
`,
	rounds: `export const rounds = composition("rounds", { examples: [{}] }, () =>
	loop.while((s) => not(s.ok), {
		init: seat("judge", { verdict: true })({ label: "start", task: "Judge it", lane: fresh() }),
		step: () => {
			const built = seat("builder")({ label: "build", task: "Improve it", lane: fresh() });
			return seat("judge", { verdict: true })({ label: "lens", task: "Judge it", lane: extend(built.out.lane) });
		},
		max: 2,
		tolerate: "rejected",
		label: "tries",
	}),
);
`,
	fixed: `export const fixed = composition("fixed", { examples: [{}] }, () => {
	const { lane, session } = seat("judge")({ label: "first", task: "Build it", lane: fresh() }).out;
	return seat("builder")({ label: "build", task: "Fix it", lane: extend(lane), session });
});
`,
	// Each ends in a check that the edit reached its lane: the builder's, or a fresh one.
	onbuild: `export const onbuild = composition("onbuild", { examples: [{}] }, () => {
	const built = seat("builder")({ label: "build", task: "Improve it", lane: fresh() });
	return check(extend(built.out.lane), { run: "grep -q edited a.txt" }, { label: "look" });
});
`,
	afresh: `export const afresh = composition("afresh", { examples: [{}] }, () => {
	seat("builder")({ label: "build", task: "Improve it", lane: fresh() });
	check(fresh("HEAD"), { run: "true" }, { label: "based" });
	return check(fresh(), { run: "grep -q edited a.txt" }, { label: "look" });
});
`,
	looked: `export const looked = composition("looked", { examples: [{}] }, () => check(fresh(), { run: "true" }));
`,
};

const LINES = ["one", "two", "three", "four", "five", "six", "seven"];
const WORDS = "Simpler, and drop the new flag.";
const startsFrom = ({ err }: Outcome) =>
	err.split("\n").find((l) => l.startsWith("Starts from:")) ?? "";

const reply = (envelope: object): StubStep => ({
	emit: {
		type: "text",
		text: JSON.stringify({ report: { summary: "done" }, ...envelope }),
	},
});
const swap = (from: string, to: string): StubStep => ({
	sh: `sed -i 's/^${from}$/${to}/' /lane/a.txt`,
});

type Script = {
	build: StubStep[] | ((prompt: string) => StubStep[]);
	lens?: object;
};

async function improving() {
	const w = await world();
	const target = await scratch();
	const git = (...args: string[]) => {
		const p = Bun.spawnSync(["git", "-C", target, ...args], { env: GIT_ENV });
		if (p.exitCode !== 0) throw new Error(`git ${args[0]}: ${p.stderr}`);
		return p.stdout.toString().trim();
	};
	const commit = (lines: string[]) => {
		writeFileSync(join(target, "a.txt"), `${lines.join("\n")}\n`);
		git("add", "-A");
		git("commit", "-q", "--allow-empty", "-m", "work");
		return git("rev-parse", "HEAD");
	};
	git("init", "-q", "-b", "main");
	const base = commit(LINES);
	writeFileSync(
		join(w.cwd, ".maestro/config.yaml"),
		`target:\n  repo: ${target}\n  base: main\n`,
	);
	for (const name of ["builder", "judge"]) {
		const dir = join(w.cwd, ".maestro/profiles", name);
		mkdirSync(dir, { recursive: true });
		writeFileSync(
			join(dir, "profile.yaml"),
			"instructions: instructions.md\nruntime: { harness: stub }\ncontext: { strategy: handoff, at: 100, max: 1 }\n",
		);
		writeFileSync(join(dir, "instructions.md"), "terse");
	}
	for (const [name, body] of Object.entries(PACK))
		writeFileSync(join(w.cwd, `${name}.ts`), IMPORTS + body);
	let script: Script = { build: [] };
	const sent: Record<string, string[]> = { build: [], lens: [] };
	const starts: string[] = [];
	const stub = stubHarness((req: HarnessRequest) => {
		const node = (req.instance ?? "")
			.replace(/^.*\//, "")
			.replace("start", "lens");
		sent[node]?.push(req.prompt);
		if (node === "lens") return [reply(script.lens ?? { outcome: "ok" })];
		starts.push(readFileSync(join(req.lane, "a.txt"), "utf8"));
		const steps =
			typeof script.build === "function"
				? script.build(req.prompt)
				: script.build;
		return [...steps, reply({})];
	});
	const hosts = [repoHost({ harnesses: [stub] })];
	const call = (args: string[], over: Parameters<typeof w.call>[1] = {}) =>
		w.call(args, { hosts, env: GIT_ENV, ...over });
	const run = async (args: string[], next: Script): Promise<Outcome> => {
		script = next;
		return call(args);
	};
	const performed = async (
		next: Script,
		name: keyof typeof PACK = "pair",
		...args: string[]
	) => {
		const path = join(w.cwd, `${name}.ts`);
		const done = await run(["perform", path, ...args], next);
		expect(idOf(done), done.err).not.toBe("");
		return idOf(done);
	};
	const encored = (id: string, args: string[], next: Script = { build: [] }) =>
		run(["encore", id, ...args], next);
	const patch = async (id: string, ...args: string[]) =>
		(await call(["cs", "show", id, ...args])).out
			.split("\n")
			.filter((l) => /^[+-](?![+-])/.test(l));
	const last = (node: "build" | "lens") => sent[node]?.at(-1);
	const recordPath = join(w.env.XDG_DATA_HOME, "maestro/record.db");
	const snapshotOf = (id: string) => {
		const record = openRecord(recordPath);
		try {
			return record.find(id)?.snapshot;
		} finally {
			record.close();
		}
	};
	const configOf = async (id: string) => {
		const shown = await call(["config", id, "--json"]);
		expect(shown.code, shown.err).toBe(0);
		return shown;
	};
	const edit = (over: Record<string, string>) =>
		writeFileSync(join(target, "a.txt"), text(over));
	const nest = () => {
		const nested = join(target, "nested");
		Bun.spawnSync(["git", "init", "-q", nested], { env: GIT_ENV });
		writeFileSync(join(nested, "a"), "a");
	};
	return {
		edit,
		nest,
		dataHome: w.env.XDG_DATA_HOME,
		recordPath,
		snapshotOf,
		configOf,
		target,
		base,
		call,
		commit,
		encored,
		last,
		patch,
		performed,
		sent,
		starts,
	};
}

const lines = (over: Record<string, string>) => LINES.map((l) => over[l] ?? l);
const text = (over: Record<string, string>) => `${lines(over).join("\n")}\n`;
const short = (commit: string) => commit.slice(0, 8);

const legacyAsk = (by: "maestro encore" | "maestro resume", text: string) => ({
	text: `encore: !replace ${text}\n`,
	from: { layer: "flag" as const, flag: by, key: "encore", base: "/" },
});

describe("a resume after the target's files changed", () => {
	const SEEDED = [
		"-c",
		"target.base=!delete",
		"-c",
		"target.seed=working-copy",
	];
	const warning = (id: string) => `warning: files changed after build ran
  build and the steps that use its work still have the old files
  To use the new files, run it again: maestro resume ${shortOf(id)} --from build
`;
	const seeded = async (
		name: keyof typeof PACK,
		next: Script = { build: [] },
	) => {
		const w = await improving();
		w.edit({ one: "seeded" });
		const id = await w.performed(next, name, ...SEEDED);
		return {
			...w,
			id,
			resume: (...args: string[]) => w.call(["resume", id, ...args]),
		};
	};

	test("warns of a kept step on the older files at each resume, until --from runs it on the new ones", async () => {
		const w = await seeded("onbuild");
		expect((await w.resume()).err).not.toContain("warning:");
		w.edit({ one: "edited" });
		// The check works in the kept builder's lane, so the edit does not reach it.
		for (let i = 0; i < 2; i++) {
			const again = await w.resume();
			expect(again.code).toBe(3);
			expect(again.err).toStartWith(warning(w.id));
		}
		const from = await w.resume("--from", "build");
		expect(from.code).toBe(0);
		expect(from.err).not.toContain("warning:");
	});

	test("the warning wraps on a narrow stderr as transcripts/resume-older-files.txt shows", async () => {
		const run = fixedRun(Date.UTC(2026, 0, 1));
		try {
			const w = await seeded("onbuild");
			w.edit({ one: "edited" });
			const columns = 40;
			const resumed = await w.call(["resume", w.id], {
				stderrTerminal: () => ({ columns }),
			});
			await transcript(
				new URL("./transcripts/resume-older-files.txt", import.meta.url),
				[
					{
						name: "maestro resume, after the target's files changed",
						columns,
						shown: resumed.err.split(/^concert /m)[0]?.trimEnd() ?? "",
					},
				],
			);
		} finally {
			run.restore();
		}
	});

	test("the edit reaches a step that opens a fresh lane, and a step on its own base is not named", async () => {
		const w = await seeded("afresh");
		w.edit({ one: "edited" });
		const resumed = await w.resume();
		expect(resumed.code).toBe(0);
		expect(resumed.err).toStartWith(warning(w.id));
	});

	test("warns when target.base moved to other files, not when a commit leaves them alone", async () => {
		const w = await improving();
		const id = await w.performed({ build: [] }, "onbuild");
		w.commit(LINES);
		expect((await w.call(["resume", id])).err).not.toContain("warning:");
		w.commit(lines({ one: "edited" }));
		expect((await w.call(["resume", id])).err).toStartWith(warning(id));
	});

	test("names each kept step of a loop, as --from takes it", async () => {
		const w = await improving();
		const no = { outcome: "rejected", report: { summary: "no" } };
		const id = await w.performed({ build: [], lens: no }, "rounds");
		w.commit(lines({ one: "edited" }));
		expect((await w.call(["resume", id])).err).toStartWith(
			`warning: files changed after start, tries[0]/build, tries[1]/build ran
  these and the steps that use their work still have the old files
  To use the new files, run one again: maestro resume ${shortOf(id)} --from <step>
`,
		);
	});

	test("a seed that cannot be taken stops only a step that opens a fresh lane, with no warning", async () => {
		const kept = await seeded("onbuild");
		kept.nest();
		const stopped = await kept.resume();
		expect(stopped.code).toBe(3);
		expect(stopped.err).not.toContain("warning:");
		const w = await seeded("afresh");
		w.nest();
		const failed = await w.resume();
		expect(failed.code).toBe(1);
		expect(failed.err).not.toContain("warning:");
		expect(failed.err).toContain("nested");
	});

	test("an encore starts from the earlier work on the seed as it is now", async () => {
		const w = await seeded("pair", { build: [swap("two", "TWO")] });
		w.edit({ one: "seeded", four: "4" });
		await w.encored(w.id, [WORDS]);
		expect(w.starts.at(-1)).toBe(
			text({ one: "seeded", two: "TWO", four: "4" }),
		);
	});

	test("an encore on the base names the seeded commit its lanes start at", async () => {
		const w = await seeded("pair", { build: [swap("two", "TWO")] });
		w.edit({ one: "seeded", four: "4" });
		const encore = await w.encored(w.id, [WORDS, "--on", "base"]);
		// The builder is told the commit its lane is on.
		const commit = w.last("build")?.match(/[0-9a-f]{40}/)?.[0];
		expect(commit).toBeDefined();
		expect(commit).not.toBe(w.base);
		expect(startsFrom(encore)).toContain(short(commit ?? ""));
	});

	test("says nothing in an encore that recorded where its lanes start, until a target is typed", async () => {
		const w = await improving();
		const id = await w.performed({ build: [] });
		const no = { outcome: "rejected", report: { summary: "no" } };
		const encore = idOf(await w.encored(id, [WORDS], { build: [], lens: no }));
		w.commit(lines({ one: "edited" }));
		expect((await w.call(["resume", encore])).err).not.toContain("warning:");
		const typed = await w.call(["resume", encore, "-c", "target.base=main"]);
		expect(typed.err).toStartWith(warning(encore));
	});
});

describe("an encore with guidance", () => {
	test("config shows the whole request and ls JSON leaves it out", async () => {
		const w = await improving();
		const id = await w.performed({
			build: [swap("one", "ONE")],
			lens: { outcome: "rejected", report: { summary: "too long" } },
		});
		const encore = await w.encored(id, [WORDS]);
		expect(encore.code, encore.err).toBe(0);
		const asked = idOf(encore);
		const config = await w.configOf(asked);
		expect(json(config).encore).toEqual({
			of: id,
			guidance: [WORDS],
			rejected: "too long",
			start: expect.objectContaining({ base: w.base }),
		});
		expect(
			Object.keys(configValues(config)).some((key) =>
				/^encore(?:\.|$)/.test(key),
			),
		).toBe(false);
		for (const args of [[], ["--all"], [asked]]) {
			const listed = await w.call(["ls", ...args, "--json"]);
			expect(listed.code, listed.err).toBe(0);
			expect(listed.out).not.toContain(WORDS);
		}
	});

	test("ls shows an encore's last words even without a readable snapshot", async () => {
		const w = await improving();
		const id = await w.performed({ build: [] }, "looked");
		const encore = await w.encored(id, [WORDS]);
		expect(encore.code, encore.err).toBe(0);
		const asked = idOf(encore);
		{
			using db = new Database(w.recordPath);
			db.run("UPDATE concerts SET snapshot = ? WHERE id = ?", ["[", asked]);
		}
		const shown = await w.call(["ls", asked]);
		expect(shown.code, shown.err).toBe(0);
		expect(shown.out).toContain(WORDS);
	});

	test("sends the builder the words alone and the lens its task with them, on the earlier code", async () => {
		const w = await improving();
		const id = await w.performed({ build: [swap("one", "ONE")] });
		const encore = await w.encored(id, [WORDS], {
			build: [swap("seven", "SEVEN")],
		});
		expect(encore.code).toBe(0);
		expect(startsFrom(encore)).toContain(shortOf(id));
		expect(startsFrom(encore)).toContain(short(w.base));
		expect(w.last("build")).toBe(WORDS);
		expect(w.last("lens")).toContain("Judge it");
		expect(w.last("lens")).toContain(WORDS);
		expect(w.starts.at(-1)).toBe(text({ one: "ONE" }));
		expect(await w.patch(idOf(encore))).toEqual([
			"-one",
			"+ONE",
			"-seven",
			"+SEVEN",
		]);
		const listed = await w.call(["ls", idOf(encore)]);
		expect(listed.out).toContain(`Encore asked: ${WORDS}`);
	});

	test("carries the earlier change onto a moved target, and tells the builder what moved", async () => {
		const w = await improving();
		const id = await w.performed({
			build: [swap("one", "ONE")],
			lens: { outcome: "rejected", report: { summary: "too long" } },
		});
		const moved = w.commit(lines({ seven: "7" }));
		const encore = await w.encored(id, [WORDS]);
		expect(encore.code).toBe(0);
		expect(w.last("build")).toStartWith(WORDS);
		for (const told of ["too long", w.base, moved])
			expect(w.last("build")).toContain(told);
		expect(w.last("lens")).toContain(WORDS);
		expect(w.last("lens")).toContain("too long");
		expect(w.starts.at(-1)).toBe(text({ one: "ONE", seven: "7" }));
		expect(await w.patch(idOf(encore))).toEqual(["-one", "+ONE"]);
	});

	test("starts from the current commit when that holds the earlier change, so its changeset holds the new part alone", async () => {
		const w = await improving();
		const id = await w.performed({ build: [swap("one", "ONE")] });
		w.commit(lines({ one: "ONE", four: "4" }));
		const encore = await w.encored(id, [WORDS], {
			build: [swap("seven", "SEVEN")],
		});
		expect(encore.code).toBe(0);
		expect(w.starts.at(-1)).toBe(text({ one: "ONE", four: "4" }));
		expect(await w.patch(idOf(encore))).toEqual(["-seven", "+SEVEN"]);
	});

	test("stops before any spend when the target changed the same lines, and --on picks a side", async () => {
		const w = await improving();
		const id = await w.performed({ build: [swap("one", "ONE")] });
		const moved = w.commit(lines({ one: "uno" }));
		const before = w.starts.length;
		const clash = await w.encored(id, [WORDS]);
		expect(clash).toMatchObject({ code: 1, out: "" });
		for (const named of [short(moved), "a.txt", "--on base", "--on result"])
			expect(clash.err).toContain(named);
		expect(json(await w.encored(id, [WORDS, "--json"]))).toMatchObject({
			ok: false,
			diagnostics: [{ severity: "error" }],
		});
		expect(w.starts).toHaveLength(before);
		expect(json(await w.call(["ls", "--json"]))).toHaveLength(1);

		const onBase = await w.encored(id, [WORDS, "--on", "base"]);
		expect(startsFrom(onBase)).toContain(short(moved));
		expect(startsFrom(onBase)).not.toContain(shortOf(id));
		expect(w.last("build")).toStartWith(WORDS);
		expect(w.last("build")).toContain(moved);
		expect(w.starts.at(-1)).toBe(text({ one: "uno" }));

		const onResult = await w.encored(id, [WORDS, "--on", "result"], {
			build: [swap("seven", "SEVEN")],
		});
		expect(startsFrom(onResult)).toContain(shortOf(id));
		expect(startsFrom(onResult)).toContain(short(w.base));
		expect(w.starts.at(-1)).toBe(text({ one: "ONE" }));
		expect(await w.patch(idOf(onResult))).toEqual([
			"-one",
			"+ONE",
			"-seven",
			"+SEVEN",
		]);
	});

	test("a target.base typed on the encore starts exactly there, and refuses --on result", async () => {
		const w = await improving();
		const id = await w.performed({ build: [swap("one", "ONE")] });
		const typed = ["-c", `target.base=${w.base}`];
		const encore = await w.encored(id, [WORDS, ...typed], {
			build: [swap("two", "TWO")],
		});
		expect(startsFrom(encore)).toContain(short(w.base));
		expect(startsFrom(encore)).not.toContain(shortOf(id));
		expect(w.starts.at(-1)).toBe(text({}));
		// Recorded by the earlier concert, not typed on this encore.
		await w.encored(idOf(encore), [WORDS]);
		expect(w.starts.at(-1)).toBe(text({ two: "TWO" }));
		const both = await w.encored(id, [WORDS, ...typed, "--on", "result"]);
		expect(both).toMatchObject({
			code: 2,
			err: expect.stringContaining("--on result and -c target.base"),
		});
	});

	test("gives an agent whose task changed its task and the words", async () => {
		const w = await improving();
		const id = await w.performed({ build: [] });
		await w.encored(id, [WORDS, "--request", "Add --quiet"]);
		expect(w.last("build")).toContain("Add --quiet");
		expect(w.last("build")).toContain(WORDS);
	});

	test("adds the words of each encore up for an agent that has not had them, and gives the others the last", async () => {
		const w = await improving();
		const id = await w.performed({ build: [swap("one", "ONE")] });
		const second = idOf(await w.encored(id, ["First ask"]));
		const failing = { build: [], lens: {} };
		const failed = await w.encored(second, ["Second ask"], failing);
		expect(failed.code).toBe(1);
		expect(w.last("build")).toBe("Second ask");
		await w.encored(idOf(failed), ["Third ask"]);
		expect(w.last("build")).toBe("Third ask");
		expect(w.last("lens")).toMatch(
			/First ask[\s\S]*Second ask[\s\S]*Third ask/,
		);
	});

	test("a resume of it still gives the words to an agent that had not finished", async () => {
		const w = await improving();
		const id = await w.performed({ build: [swap("one", "ONE")] });
		const stopped = await w.encored(id, [WORDS], { build: [], lens: {} });
		expect(stopped.code).toBe(1);
		const sent = w.sent.lens?.length;
		const resumed = await w.call(["resume", idOf(stopped)]);
		expect(resumed.code).toBe(1);
		expect(w.sent.lens?.length).toBeGreaterThan(sent ?? 0);
		expect(w.sent.lens?.[sent ?? 0]).toContain(WORDS);
	});

	test("goes on from the result before an encore that failed, with its words and the rejection", async () => {
		const w = await improving();
		const id = await w.performed({
			build: [swap("one", "ONE")],
			lens: { outcome: "rejected", report: { summary: "too long" } },
		});
		const failed = await w.encored(id, ["First ask"], {
			build: [{ emit: { type: "fault", reason: "quota" } }],
		});
		expect(failed.code).toBe(1);
		const encore = await w.encored(idOf(failed), ["Second ask"]);
		expect(startsFrom(encore)).toContain(shortOf(id));
		expect(startsFrom(encore)).toContain(short(w.base));
		expect(w.starts.at(-1)).toBe(text({ one: "ONE" }));
		expect(w.last("lens")).toMatch(/First ask[\s\S]*Second ask[\s\S]*too long/);
	});

	test("tells its agents of no rejection when that one gave no reason", async () => {
		const w = await improving();
		const id = await w.performed({ build: [] }, "silent");
		const encore = idOf(await w.encored(id, [WORDS]));
		expect(w.last("build")).toBe(WORDS);
		expect(json(await w.configOf(encore)).encore).not.toHaveProperty(
			"rejected",
		);
	});

	test("does not look past an encore on the base, nor repeat a rejection its result answered", async () => {
		const w = await improving();
		const id = await w.performed({
			build: [swap("one", "ONE")],
			lens: { outcome: "rejected", report: { summary: "too long" } },
		});
		const quota = { build: [{ emit: { type: "fault", reason: "quota" } }] };
		const onBase = await w.encored(id, [WORDS, "--on", "base"], quota);
		await w.encored(idOf(onBase), [WORDS]);
		expect(w.starts.at(-1)).toBe(text({}));

		const answered = await w.encored(id, [WORDS], { build: [], lens: {} });
		await w.encored(idOf(answered), ["Second ask"]);
		expect(w.last("build")).toBe("Second ask");
	});

	test("is refused when the concert whose result it would start from was pruned, but for --on base", async () => {
		const w = await improving();
		const id = await w.performed({ build: [swap("one", "ONE")] });
		const failed = idOf(
			await w.encored(id, [WORDS], {
				build: [{ emit: { type: "fault", reason: "quota" } }],
			}),
		);
		const request = json(await w.configOf(failed)).encore;
		expect((await w.call(["prune", id, "--yes"])).code).toBe(0);
		expect(json(await w.configOf(failed)).encore).toEqual(request);
		expect(request).toMatchObject({ of: id, guidance: [WORDS] });
		expect(await w.encored(failed, [WORDS])).toMatchObject({
			code: 1,
			err: expect.stringContaining("was pruned\n  Pass --on base"),
		});
		expect((await w.encored(failed, [WORDS, "--on", "base"])).code).toBe(0);
	});

	test("starts from all the work of the lane when its changeset holds the last part", async () => {
		const w = await improving();
		const id = await w.performed({ build: [] }, "split");
		w.commit(lines({ seven: "7" }));
		const encore = await w.encored(id, [WORDS]);
		expect(encore).toMatchObject({ code: 0 });
		expect(await w.patch(idOf(encore), "--node", "whole")).toEqual([
			"-one",
			"-two",
			"+ONE",
			"+TWO",
		]);
	});

	test("refuses --on when no lane starts at the target's base", async () => {
		const w = await improving();
		const id = await w.performed({ build: [] }, "pinned");
		expect(await w.encored(id, [WORDS, "--on", "result"])).toMatchObject({
			code: 2,
			err: expect.stringContaining("--on has nothing to pick"),
		});
		expect((await w.encored(id, [WORDS])).err).not.toContain("Starts from");
	});

	test("a resume of it that types target.base starts there", async () => {
		const w = await improving();
		const id = await w.performed({ build: [swap("one", "ONE")] });
		const failed = await w.encored(id, [WORDS], {
			build: [{ emit: { type: "fault", reason: "quota" } }],
		});
		w.commit(lines({ seven: "7" }));
		await w.call(["resume", idOf(failed), "-c", "target.base=main"]);
		expect(w.last("build")).toContain(WORDS);
		expect(w.starts.at(-1)).toBe(text({ seven: "7" }));
	});

	test("a resume keeps the words and rejection but drops the start for good when a target is typed", async () => {
		const w = await improving();
		const id = await w.performed(
			{
				build: [swap("one", "ONE")],
				lens: { outcome: "rejected", report: { summary: "too long" } },
			},
			"pair",
			"-c",
			"target.base=!delete",
		);
		const retained = { of: id, guidance: [WORDS], rejected: "too long" };
		for (const flags of [
			["-c", `target.repo=${w.target}`],
			["-c", "target.base=main"],
			["-c", "target.seed=working-copy"],
		]) {
			const failed = await w.encored(id, [WORDS], {
				build: [{ emit: { type: "fault", reason: "quota" } }],
			});
			expect(failed.code).toBe(1);
			const asked = idOf(failed);
			const before = json(await w.configOf(asked)).encore;
			expect(before).toMatchObject({ ...retained, start: expect.any(Object) });
			const resume = async (...flags: string[]) => {
				const previous = w.starts.length;
				const done = await w.call(["resume", asked, ...flags]);
				expect(w.starts.length, done.err).toBeGreaterThan(previous);
				return json(await w.configOf(asked)).encore;
			};
			expect(await resume()).toEqual(before);
			expect(await resume(...flags)).toEqual(retained);
			expect(await resume()).toEqual(retained);
		}
	});

	test("is refused as still running before the code it would start from is looked at", async () => {
		const w = await improving();
		const id = await w.performed({ build: [swap("one", "ONE")] });
		w.commit(lines({ one: "uno" }));
		const db = new Database(join(w.dataHome, "maestro/record.db"));
		db.run("UPDATE concerts SET status = 'running', pid = ?", [process.pid]);
		db.close();
		expect(await w.encored(id, [WORDS])).toMatchObject({
			code: 1,
			err: expect.stringContaining("still running"),
		});
	});

	test("is refused as being pruned while a prune has the concert it starts from", async () => {
		const w = await improving();
		const id = await w.performed({ build: [swap("one", "ONE")] });
		const db = new Database(join(w.dataHome, "maestro/record.db"));
		db.run("UPDATE concerts SET pruner = ?", [process.pid]);
		db.close();
		expect(await w.encored(id, [WORDS])).toMatchObject({
			code: 1,
			err: expect.stringContaining(id),
		});
	});

	test("records words said twice in a row once", async () => {
		const w = await improving();
		const id = await w.performed({ build: [] });
		const again = idOf(await w.encored(id, [WORDS], { build: [], lens: {} }));
		await w.encored(again, [WORDS]);
		expect(w.last("lens")?.split(WORDS)).toHaveLength(2);
	});

	test("a repeated ask moves to the end without growing the config snapshot", async () => {
		const w = await improving();
		const id = await w.performed({ build: [] }, "looked");
		const first = await w.encored(id, ["First ask"]);
		const second = await w.encored(idOf(first), ["Second ask"]);
		const repeated = await w.encored(idOf(second), ["First ask"]);
		expect(repeated.code, repeated.err).toBe(0);
		const asked = idOf(repeated);
		const snapshot = w.snapshotOf(id);
		expect(snapshot).toMatchObject({ layers: expect.any(Array) });
		const layerCount = (snapshot: ConfigSnapshot | "unreadable" | undefined) =>
			snapshot && snapshot !== "unreadable"
				? snapshot.layers.length
				: undefined;
		expect(layerCount(w.snapshotOf(idOf(second)))).toBe(layerCount(snapshot));
		expect(layerCount(w.snapshotOf(asked))).toBe(layerCount(snapshot));
		expect(json(await w.configOf(asked)).encore).toMatchObject({
			guidance: ["Second ask", "First ask"],
		});
	});

	test("an older record moves the last request out of each readable snapshot and resumes with it", async () => {
		const w = await improving();
		const id = await w.performed({ build: [] });
		const unreadable = idOf(
			await w.encored(id, ["Unreadable ask"], { build: [], lens: {} }),
		);
		const readable = idOf(
			await w.encored(id, ["Original ask"], { build: [], lens: {} }),
		);
		const original = w.snapshotOf(id);
		expect(original).toMatchObject({ layers: expect.any(Array) });
		if (!original || original === "unreadable") return;
		const broken = {
			...original,
			layers: [...original.layers, legacyAsk("maestro encore", "{")],
		};
		const older = {
			...original,
			layers: [
				...original.layers,
				legacyAsk("maestro encore", '{"guidance":["Superseded ask"]}'),
				legacyAsk(
					"maestro resume",
					'{"guidance":["First ask","Latest ask"],"rejected":"too long"}',
				),
			],
		};
		{
			using db = new Database(w.recordPath);
			db.run("DROP TABLE IF EXISTS encores");
			db.run("PRAGMA user_version = 16");
			for (const [concert, snapshot] of [
				[unreadable, broken],
				[readable, older],
			] as const) {
				db.run("UPDATE concerts SET snapshot = ? WHERE id = ?", [
					JSON.stringify(snapshot),
					concert,
				]);
			}
		}
		expect(json(await w.configOf(readable)).encore).toEqual({
			of: id,
			guidance: ["First ask", "Latest ask"],
			rejected: "too long",
		});
		expect(w.snapshotOf(readable)).toEqual(original);
		expect(w.snapshotOf(unreadable)).toEqual(broken);
		const sent = w.sent.lens?.length ?? 0;
		await w.call(["resume", readable]);
		const prompt = w.sent.lens?.[sent];
		expect(prompt).toContain("Latest ask");
		expect(prompt).toContain("too long");
		expect(prompt).not.toContain("Superseded ask");
	});

	test("takes guidance that starts with a dash", async () => {
		const w = await improving();
		const id = await w.performed({ build: [] });
		const list = "- drop the flag\n- generic";
		expect((await w.encored(id, [list, "--on", "base"])).code).toBe(0);
		expect(w.last("build")).toBe(list);
		const refused = await w.encored(id, [list, "--json", "--on", "main"]);
		expect(json(refused)).toMatchObject({ ok: false });
	});

	test("gives a later iteration in the same session its task again, not the words alone", async () => {
		const w = await improving();
		const lens = { outcome: "rejected", report: { summary: "too long" } };
		const id = await w.performed({ build: [], lens }, "rounds");
		const before = w.sent.build?.length ?? 0;
		await w.encored(id, [WORDS], { build: [], lens });
		const [first, second] = w.sent.build?.slice(before) ?? [];
		expect(first).toStartWith(WORDS);
		expect(first).toContain("too long");
		expect(first).not.toContain("Improve it");
		for (const told of ["Improve it", WORDS, "too long"])
			expect(second).toContain(told);
	});

	test("leaves the words out for an agent in the session of one that had them, and hands them to its successor", async () => {
		const w = await improving();
		const id = await w.performed({ build: [] }, "fixed");
		const before = w.sent.build?.length ?? 0;
		const encore = await w.encored(id, [WORDS], {
			build: (prompt) => {
				if (prompt.startsWith("# Handoff")) return [];
				return prompt.includes("# Task")
					? [{ emit: { type: "context", used: 150 } }, { hang: true }]
					: [{ write: "/session/handoff.md", content: "half done\n" }];
			},
		});
		expect(encore.code).toBe(0);
		const [task, , successor] = w.sent.build?.slice(before) ?? [];
		expect(task).toEndWith("Fix it");
		expect(task).not.toContain(WORDS);
		expect(successor).toContain("Fix it");
		expect(successor).toContain(WORDS);
	});

	test("hands its agent on with the whole task, though the agent was told the words alone", async () => {
		const w = await improving();
		const id = await w.performed({ build: [swap("one", "ONE")] });
		const encore = await w.encored(id, [WORDS], {
			build: (prompt) => {
				if (prompt === WORDS)
					return [{ emit: { type: "context", used: 150 } }, { hang: true }];
				return prompt.startsWith("# Handoff")
					? []
					: [{ write: "/session/handoff.md", content: "half done\n" }];
			},
		});
		expect(encore.code).toBe(0);
		const [words, , successor] = w.sent.build?.slice(1) ?? [];
		expect(words).toBe(WORDS);
		expect(successor).toStartWith("# Handoff");
		expect(successor).toContain("Add the flag");
		expect(successor).toContain(WORDS);
	});

	test("starts from the changeset a code node passed on as the result", async () => {
		const w = await improving();
		const id = await w.performed({ build: [] }, "passed");
		const encore = await w.encored(id, [WORDS]);
		expect(startsFrom(encore)).toContain(shortOf(id));
		expect(startsFrom(encore)).toContain(short(w.base));
	});

	test("starts from the current commit after a concert that made no changeset, and refuses --on result", async () => {
		const w = await improving();
		const id = await w.performed({ build: [] }, "looked");
		const encore = await w.encored(id, [WORDS]);
		for (const named of [short(w.base), shortOf(id), "no changeset"])
			expect(startsFrom(encore)).toContain(named);
		expect(await w.encored(id, [WORDS, "--on", "result"])).toMatchObject({
			code: 1,
			err: expect.stringContaining("so it has no earlier code to start from"),
		});
		expect(await w.encored(id, [WORDS, "--on", "main"])).toMatchObject({
			code: 2,
			err: expect.stringContaining("--on takes base or result, not 'main'"),
		});
	});

	test.each([
		["none", []],
		["a blank one", [" "]],
		["a param's value alone", ["--request", "Add --quiet"]],
	])("is refused, given %s", async (_, args) => {
		const w = await improving();
		const id = await w.performed({ build: [] });
		expect(await w.encored(id, args)).toMatchObject({
			code: 2,
			out: "",
			err: expect.stringContaining("guidance"),
		});
		expect(json(await w.call(["ls", "--json"]))).toHaveLength(1);
	});
});
