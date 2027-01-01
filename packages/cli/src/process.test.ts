import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { cp, mkdir, rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import type { Host } from "@maestro/core/host";
import { fakeHost } from "@maestro/testkit";
import { transcript, until } from "@maestro/transcript";
import { cleanup, demoSource, packOf, scratch } from "./fixtures/packs";
import { GIT_ENV, gitIn, repoWorld } from "./fixtures/repo-world";
import {
	closingOf,
	configValues,
	ECHO,
	FIRST,
	GREET,
	hostOf,
	idOf,
	json,
	shortOf,
	world,
} from "./fixtures/world";
import { isMaestro } from "./session";

afterEach(cleanup);

const CLI = join(import.meta.dir, "cli");
const SPEC = join(import.meta.dir, "fixtures/spec.ts");
const FILES = join(import.meta.dir, "fixtures/files.ts");
const APPROVE = join(import.meta.dir, "fixtures/approve.ts");
const NONBLOCKING = join(import.meta.dir, "fixtures/nonblocking.ts");
const ROUNDS = join(import.meta.dir, "fixtures/rounds.ts");
const TESTKIT = join(import.meta.dir, "../../testkit/src/index");
const SIGNALS = join(import.meta.dir, "signals");
const WAIT_LIMIT_MS = 5000;
const SLOW_READER_MS = 500;

async function fakeMaestro(hostOptions: string) {
	const file = join(await scratch(), "maestro.ts");
	await Bun.write(
		file,
		`import { main } from "${CLI}";
import { fakeHost } from "${TESTKIT}";
const host = fakeHost(${hostOptions});
process.exit(
	await main(process.argv.slice(2), {
		hosts: [host],
		cwd: process.cwd(),
		env: process.env,
		stdout: (line) => void process.stdout.write(\`\${line}\\n\`),
		stdoutBytes: (bytes) => void process.stdout.write(bytes),
		stderrBytes: (bytes) => void process.stderr.write(bytes),
		stderr: (line) => void process.stderr.write(\`\${line}\\n\`),
	}),
);
`,
	);
	return file;
}

// Bun ends a process that has only an unsettled promise left, so the timer keeps the step running.
const hanging = () =>
	fakeMaestro(`{
	steps: {
		first: [{ outcome: "ok", outputs: { text: "hi" } }],
		"echo/echo": [new Promise(() => setInterval(() => {}, 1000))],
	},
}`);

const warningDetach = () =>
	fakeMaestro(`{
	validate: () => [
		{
			code: "fake",
			severity: "warning",
			message: "before\\nconcert fake\\nafter",
			hint: "",
		},
	],
	steps: {
		first: [{ outcome: "ok", outputs: { text: "hi" } }],
		"echo/echo": [{ outcome: "ok", outputs: { text: "done" } }],
	},
}`);

// The sixth field of its `/proc/<pid>/stat`.
function sessionOf(pid: number) {
	const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
	return Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[3]);
}

test("a second stop signal of another kind ends a process whose stop hangs", async () => {
	const file = join(await scratch(), "hang.ts");
	await Bun.write(
		file,
		`import { stoppable } from "${SIGNALS}";
setInterval(() => {}, 1000);
await stoppable(["SIGINT", "SIGTERM"], (signal) => {
	signal.addEventListener("abort", () => console.log("stopping"));
	console.log("ready");
	return new Promise(() => {});
});
`,
	);
	const child = Bun.spawn([process.execPath, file], { stdout: "pipe" });
	const reader = child.stdout.getReader();
	try {
		await reader.read();
		child.kill("SIGINT");
		await reader.read();
		child.kill("SIGTERM");
		await Promise.race([child.exited, Bun.sleep(WAIT_LIMIT_MS)]);
		expect(child.signalCode).toBe("SIGTERM");
	} finally {
		child.kill("SIGKILL");
	}
});

test("wait exits 4 at an approval hold, and kill still settles the held concert failed", async () => {
	const w = await world();
	const child = w.spawn(["perform", APPROVE], await hanging());
	const reader = child.stderr.getReader();
	const id =
		/^concert (\S+)$/m.exec(
			new TextDecoder().decode((await reader.read()).value),
		)?.[1] ?? "";
	const held = await w.call(["wait", id]);
	expect(held.code).toBe(4);
	expect(held.err).toMatch(/\b(go|fan\[eu\]\/publish)\b/);
	expect(json(await w.call(["kill", id, "--json"]))).toMatchObject({
		id,
		status: "failed",
	});
	await child.exited;
});

async function startReview(
	w: Awaited<ReturnType<typeof world>>,
	trace: string,
) {
	const child = w.spawn(["perform", ROUNDS, "--trace", trace]);
	const reader = child.stderr.getReader();
	const decoder = new TextDecoder();
	let err = "";
	for (;;) {
		const chunk = await reader.read();
		if (chunk.done) throw new Error(err);
		err += decoder.decode(chunk.value, { stream: true });
		const id = idOf({ err, code: 0, out: "" });
		if (id && err.includes(`concert ${id}\n`)) {
			reader.releaseLock();
			return { child, id };
		}
	}
}

async function reviewAt(
	w: Awaited<ReturnType<typeof world>>,
	id: string,
	index: number,
	draft: string,
) {
	const waited = await w.call(["wait", id, "--timeout", "3s", "--json"]);
	expect(waited.code).toBe(4);
	expect(json(waited).approvals).toMatchObject([
		{ instance: `rounds[${index}]/review`, prompt: `Review: ${draft}` },
	]);
}

const HEADER_REASON = "the header hides the total";

async function lostReview(w: ReviewWorld, trace: string) {
	const { child, id } = await startReview(w, trace);
	try {
		await reviewAt(w, id, 0, "first draft");
		return id;
	} finally {
		child.kill("SIGKILL");
		await child.exited;
	}
}

function reusePid(w: ReviewWorld, id: string, pid: number) {
	using db = new Database(join(w.env.XDG_DATA_HOME, "maestro/record.db"));
	if (
		db
			.query(
				"SELECT name FROM pragma_table_info('concerts') WHERE name = 'process'",
			)
			.get()
	) {
		db.run(
			"UPDATE concerts SET pid = ?, process = replace(process, ' pid=' || pid || ' ', ' pid=' || ? || ' ') WHERE id = ?",
			[pid, pid, id],
		);
	} else {
		db.run("UPDATE concerts SET pid = ? WHERE id = ?", [pid, id]);
	}
}

test("a lost review with a reused pid takes a ruling that its resume performs", async () => {
	const w = await world();
	const id = await lostReview(w, join(w.root, "lost"));
	const live = await startReview(w, join(w.root, "live"));
	try {
		await reviewAt(w, live.id, 0, "first draft");
		reusePid(w, id, live.child.pid);
		const ruling = await w.call(["approval", id, "ok", "accept", "--json"]);
		expect(ruling.code).toBe(0);
		expect(json(ruling)).toMatchObject({ outcome: "ok", live: false });
		const resumed = await w.call(["resume", id, "--json"], {
			hosts: [hostOf()],
		});
		expect(resumed.code).toBe(0);
		expect(json(resumed)).toMatchObject({ id, status: "ok" });
		const watched = await w.call(["watch", id, "--events", "--json"]);
		expect(ruledEvents(watched.out)).toEqual([
			expect.objectContaining({ outcome: "ok", answer: "accept" }),
		]);
	} finally {
		live.child.kill("SIGKILL");
		await live.child.exited;
	}
}, 15_000);

test("ls settles a lost concert whose pid belongs to another concert", async () => {
	const w = await world();
	const id = await lostReview(w, join(w.root, "lost"));
	const live = await startReview(w, join(w.root, "live"));
	try {
		await reviewAt(w, live.id, 0, "first draft");
		reusePid(w, id, live.child.pid);
		expect(json(await w.call(["ls", "--json"]))).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ id, status: "failed" }),
				expect.objectContaining({ id: live.id, status: "running" }),
			]),
		);
	} finally {
		live.child.kill("SIGKILL");
		await live.child.exited;
	}
}, 15_000);

test("kill of a lost concert leaves the concert using its pid running", async () => {
	const w = await world();
	const id = await lostReview(w, join(w.root, "lost"));
	const live = await startReview(w, join(w.root, "live"));
	try {
		await reviewAt(w, live.id, 0, "first draft");
		reusePid(w, id, live.child.pid);
		expect(json(await w.call(["kill", id, "--json"]))).toMatchObject({
			id,
			status: "failed",
		});
		await reviewAt(w, live.id, 0, "first draft");
	} finally {
		live.child.kill("SIGKILL");
		await live.child.exited;
	}
}, 15_000);

test("kill still stops a maestro process that the record does not identify", async () => {
	const w = await world();
	const { child, id } = await startReview(w, join(w.root, "trace"));
	try {
		await reviewAt(w, id, 0, "first draft");
		{
			using db = new Database(join(w.env.XDG_DATA_HOME, "maestro/record.db"));
			db.run("UPDATE concerts SET process = NULL WHERE id = ?", [id]);
		}
		expect((await w.call(["kill", id])).code).toBe(0);
		expect(await child.exited).toBe(143);
	} finally {
		child.kill("SIGKILL");
		await child.exited;
	}
}, 15_000);

async function inOtherPidNamespace(w: ReviewWorld, args: string[]) {
	const run = Bun.spawn(
		[
			"bwrap",
			"--unshare-pid",
			"--bind",
			"/",
			"/",
			"--proc",
			"/proc",
			"--dev",
			"/dev",
			process.execPath,
			join(import.meta.dir, "maestro.ts"),
			...args,
		],
		{
			cwd: w.cwd,
			env: { ...process.env, ...w.env },
			stdout: "pipe",
			stderr: "pipe",
		},
	);
	const [code, out, err] = await Promise.all([
		run.exited,
		new Response(run.stdout).text(),
		new Response(run.stderr).text(),
	]);
	return { code, out, err };
}

test.skipIf(!Bun.which("bwrap"))(
	"another pid namespace reads a held concert as running and kills only its record",
	async () => {
		const w = await world();
		const { child, id } = await startReview(w, join(w.root, "trace"));
		try {
			await reviewAt(w, id, 0, "first draft");
			const listed = await inOtherPidNamespace(w, ["ls", "--json"]);
			expect(listed.code, listed.err).toBe(0);
			expect(json(listed)).toMatchObject([{ id, status: "running" }]);
			const killed = await inOtherPidNamespace(w, ["kill", id, "--json"]);
			expect(killed.code, killed.err).toBe(0);
			expect(json(killed)).toMatchObject({ id, status: "failed" });
			expect(killed.err.length).toBeGreaterThan(0);
			expect(() => process.kill(child.pid, 0)).not.toThrow();
		} finally {
			child.kill("SIGKILL");
			await child.exited;
		}
	},
	15_000,
);

function ruledEvents(out: string): unknown[] {
	return out
		.trim()
		.split("\n")
		.map((line): unknown => JSON.parse(line))
		.filter(
			(event) =>
				typeof event === "object" &&
				event !== null &&
				"type" in event &&
				event.type === "ruled",
		);
}

test("watch keeps a discarded approval's ruling in the full event stream only", async () => {
	const w = await world();
	const id = await lostReview(w, join(w.root, "trace"));
	const instance = "rounds[0]/review";
	await rejectLostReview(w, id, instance);
	const watch = (flags: string[]) => w.call(["watch", id, ...flags]);
	const full = async () =>
		ruledEvents((await watch(["--events", "--json"])).out);
	const ruling = expect.objectContaining({
		type: "ruled",
		prompt: "Review: first draft",
		inputs: { page: "first draft" },
		answerType: { kind: "option", options: ["accept"] },
		outcome: "rejected",
		reason: HEADER_REASON,
	});
	expect(await full()).toEqual([ruling]);
	await cutBeforeReview(w, id, instance, "--from");
	expect(await full()).toEqual([ruling]);
	expect(ruledEvents((await watch(["--json"])).out)).toEqual([]);
}, 15_000);

test("a review that loses its process takes a ruling and a detached resume goes on to the next round", async () => {
	const w = await world();
	const trace = join(w.root, "trace");
	const { child, id } = await startReview(w, trace);
	try {
		await reviewAt(w, id, 0, "first draft");
		expect((await w.call(["approval", id, "reject", "draft again"])).code).toBe(
			0,
		);
		await reviewAt(w, id, 1, "draft again");
		const request = {
			instance: "rounds[1]/review",
			prompt: "Review: draft again",
		};
		const list = async () => json(await w.call(["approval", "--json"]));
		const rows = async () => json(await w.call(["ls", "--json"]));
		child.kill("SIGKILL");
		await child.exited;
		expect(await list()).toMatchObject([{ ...request, live: false }]);
		expect(await rows()).toMatchObject([
			{ id, status: "failed", held: { ...request, live: false } },
		]);
		const killed = await w.call(["kill", id, "--json"]);
		expect(killed.code).toBe(0);
		expect(json(killed)).toMatchObject({ id, status: "failed" });
		const waited = await w.call(["wait", id, "--json"]);
		expect(waited.code).toBe(1);
		expect(json(waited)).toMatchObject({ id, status: "failed", approvals: [] });

		const invalid = await w.call(["approval", id, "ok", "unknown option"]);
		expect(invalid.code).not.toBe(0);
		expect(await list()).toMatchObject([{ ...request, live: false }]);
		const ruling = await w.callRaw(["approval", id, "reject", HEADER_REASON]);
		expect(ruling.code).toBe(0);
		const next = /\bmaestro resume ([\w-]+)\b/.exec(ruling.shown)?.[1];
		expect(next).toBeDefined();
		expect(await rows()).toMatchObject([{ id, status: "failed", held: null }]);
		expect(await Bun.file(trace).text()).toBe(
			"revise 0\nrender 0\nrevise 1\nrender 1\n",
		);
		expect(
			(await w.call(["approval", id, "reject", "a second ruling"])).code,
		).not.toBe(0);

		expect((await w.call(["resume", next ?? "", "--detach"])).code).toBe(0);
		await reviewAt(w, id, 2, HEADER_REASON);
		expect(await list()).toMatchObject([{ instance: "rounds[2]/review" }]);
		expect(await Bun.file(trace).text()).toBe(
			"revise 0\nrender 0\nrevise 1\nrender 1\nrevise 2\nrender 2\n",
		);
	} finally {
		child.kill("SIGKILL");
		await child.exited;
		await w.call(["kill", id]);
	}
}, 15_000);

type ReviewWorld = Awaited<ReturnType<typeof world>>;

async function checkBeforeReview(w: ReviewWorld, id: string, instance: string) {
	expect(json(await w.call(["approval", "--json"]))).toEqual([]);
	expect(json(await w.call(["ls", "--json"]))).toMatchObject([
		{ id, status: "running", held: null },
	]);
	const waited = await w.call(["wait", id, "--timeout", "50ms", "--json"]);
	expect(waited.code).not.toBe(4);
	expect(json(waited).approvals).toEqual([]);
	expect(
		(
			await w.call([
				"approval",
				id,
				"reject",
				"too soon",
				"--instance",
				instance,
			])
		).code,
	).not.toBe(0);
}

async function cutBeforeReview(
	w: ReviewWorld,
	id: string,
	instance: string,
	cut: string,
) {
	const from = cut === "--from" ? ["--from", instance] : [];
	const host: Host = {
		...fakeHost(),
		resume: async () => {
			if (cut === "unruled request") await checkBeforeReview(w, id, instance);
			throw new Error("cut before any code step");
		},
	};
	const first = await w.call(["resume", id, ...from, "--json"], {
		hosts: [host],
	});
	expect(json(first)).toMatchObject({
		id,
		status: "failed",
		reason: expect.stringContaining("cut before any code step"),
	});
}

async function rejectLostReview(w: ReviewWorld, id: string, instance: string) {
	const ruled = await w.call([
		"approval",
		id,
		"reject",
		HEADER_REASON,
		"--json",
	]);
	expect(ruled.code).toBe(0);
	expect(json(ruled)).toMatchObject({
		instance,
		outcome: "rejected",
		live: false,
	});
}

async function cutDuringRender(w: ReviewWorld, id: string, trace: string) {
	expect((await w.call(["resume", id, "--detach"])).code).toBe(0);
	await until(async () =>
		(await Bun.file(trace).text()).endsWith("render 1\nrender 1\n"),
	);
	expect((await w.call(["kill", id])).code).toBe(0);
	await rm(`${trace}.pause-1`);
}

async function showsUnruledReview(w: ReviewWorld, instance: string) {
	const listed = await w.call(["approval", "--json"]);
	expect(json(listed)).toMatchObject([{ instance }]);
}

async function cutReview(
	w: ReviewWorld,
	id: string,
	trace: string,
	cut: string,
) {
	const instance = "rounds[1]/review";
	if (cut === "stored ruling" || cut === "--from")
		await rejectLostReview(w, id, instance);
	if (cut === "render") await cutDuringRender(w, id, trace);
	else await cutBeforeReview(w, id, instance, cut);
	if (cut === "unruled request") await showsUnruledReview(w, instance);
}

test.each(["stored ruling", "render", "--from", "unruled request"])(
	"a second resume keeps round one after a cut at %s",
	async (cut) => {
		const w = await world();
		const trace = join(w.root, "trace");
		const pause = `${trace}.pause-1`;
		if (cut === "render") await Bun.write(pause, "");
		const { child, id } = await startReview(w, trace);
		try {
			await reviewAt(w, id, 0, "first draft");
			expect(
				(await w.call(["approval", id, "reject", "draft again"])).code,
			).toBe(0);
			if (cut === "render") {
				await until(async () =>
					(await Bun.file(trace).text()).endsWith("render 1\n"),
				);
			} else await reviewAt(w, id, 1, "draft again");
			child.kill("SIGKILL");
			await child.exited;

			await cutReview(w, id, trace, cut);
			expect((await w.call(["resume", id, "--detach"])).code).toBe(0);
			if (cut === "stored ruling") await reviewAt(w, id, 2, HEADER_REASON);
			else await reviewAt(w, id, 1, "draft again");
			const firstRound = (await Bun.file(trace).text())
				.split("\n")
				.filter((line) => line.endsWith(" 0"));
			expect(firstRound).toEqual(["revise 0", "render 0"]);
		} finally {
			child.kill("SIGKILL");
			await child.exited;
			await w.call(["kill", id]);
		}
	},
	15_000,
);

const DETACHED_ID = "01a208a7-a190-7521-992d-4549fe729973";
const WARNING_BYTES = Buffer.from([
	119, 97, 114, 110, 105, 110, 103, 58, 32, 0xc3, 0xa9, 0xff, 10, 10,
]);
const REFUSAL_ERR = Buffer.from([
	101, 114, 114, 111, 114, 58, 32, 0xff, 10, 10, 10,
]);
const REFUSAL_OUT = Buffer.from([111, 117, 116, 58, 32, 0xfe, 10, 10]);

async function detachedWriter() {
	const file = join(await scratch(), "maestro.ts");
	await Bun.write(
		file,
		`import { writeSync } from "node:fs";
import { main } from "${CLI}";
const args = process.argv.slice(2);
if (args.includes("--detach")) {
	const merged = args.includes("--merged");
	const errFd = merged ? 1 : 2;
	const code = await main(args.filter((arg) => arg !== "--merged"), {
		hosts: [], cwd: process.cwd(), env: process.env,
		selfCommand: [process.execPath, import.meta.path],
		stdout: (line) => writeSync(1, line + "\\n"),
		stdoutBytes: (bytes) => writeSync(1, bytes),
		stderr: (line) => writeSync(errFd, line + "\\n"),
		stderrBytes: (bytes) => writeSync(errFd, bytes),
	});
	process.exit(code);
} else if (args.includes("refuse-text")) {
	writeSync(2, "error: no such file: nope.ts\\n  Check the path\\n\\n");
	process.exit(2);
} else if (args.includes("refuse")) {
	writeSync(1, Buffer.from(${JSON.stringify([...REFUSAL_OUT])}));
	writeSync(2, Buffer.from(${JSON.stringify([...REFUSAL_ERR])}));
	process.exit(7);
} else if (args.includes("unterminated")) {
	writeSync(2, process.env.MAESTRO_DETACH_NONCE + " concert ${DETACHED_ID}");
	process.exit(7);
} else if (args.includes("split")) {
	writeSync(2, process.env.MAESTRO_DETACH_NONCE + " concert ${DETACHED_ID.slice(0, 4)}");
	await Bun.sleep(500);
	writeSync(2, "${DETACHED_ID.slice(4)}\\n");
} else {
	if (args.includes("warn-text")) writeSync(2, "warning: pack demo is out of date\\n");
	if (args.includes("warn")) writeSync(2, Buffer.from(${JSON.stringify([...WARNING_BYTES])}));
	writeSync(2, process.env.MAESTRO_DETACH_NONCE + " concert ${DETACHED_ID}\\n");
}
`,
	);
	return file;
}

async function detachedOutput(
	w: Awaited<ReturnType<typeof world>>,
	script: string,
	args: string[],
) {
	const child = w.spawn(args, script);
	const [out, err, code] = await Promise.all([
		new Response(child.stdout).arrayBuffer(),
		new Response(child.stderr).arrayBuffer(),
		child.exited,
	]);
	return { out: Buffer.from(out), err: Buffer.from(err), code };
}

describe("a concert in another process", () => {
	test("a detached start passes the bytes before its announcement to stderr before the id", async () => {
		const w = await world();
		const script = await detachedWriter();
		const args = ["perform", "warn", "--detach"];
		const result = await detachedOutput(w, script, args);
		expect(result.code).toBe(0);
		expect(result.err).toEqual(WARNING_BYTES);
		expect(result.out).toEqual(Buffer.from(`${DETACHED_ID}\n`));
		const merged = await detachedOutput(w, script, [...args, "--merged"]);
		expect(merged.code).toBe(0);
		expect(merged.err).toEqual(Buffer.alloc(0));
		expect(merged.out).toEqual(
			Buffer.concat([WARNING_BYTES, Buffer.from(`${DETACHED_ID}\n`)]),
		);
	});

	test("a detached start without preceding stderr prints only the id on stdout", async () => {
		const w = await world();
		const result = await detachedOutput(w, await detachedWriter(), [
			"perform",
			"quiet",
			"--detach",
		]);
		expect(result.code).toBe(0);
		expect(result.err).toEqual(Buffer.alloc(0));
		expect(result.out).toEqual(Buffer.from(`${DETACHED_ID}\n`));
	});

	test("a detached start waits for a split announcement and prints the whole id", async () => {
		const w = await world();
		const result = await detachedOutput(w, await detachedWriter(), [
			"perform",
			"split",
			"--detach",
		]);
		expect(result.code).toBe(0);
		expect(result.out).toEqual(Buffer.from(`${DETACHED_ID}\n`));
	});

	test("a detached start prints the real id and passes a pre-flight warning holding a concert fake line through whole on stderr", async () => {
		const w = await world();
		const selfCommand = [process.execPath, await warningDetach()];
		const started = await w.call(["perform", ...GREET, "--detach"], {
			selfCommand,
		});
		expect(started.code).toBe(0);
		expect(started.out).toMatch(/^[0-9a-f-]{36}$/);
		expect(started.out).not.toBe("fake");
		expect(started.err).toContain("before\nconcert fake\nafter");
	});

	test("a detached run ending with an unterminated announcement starts no concert", async () => {
		const w = await world();
		const result = await detachedOutput(w, await detachedWriter(), [
			"perform",
			"unterminated",
			"--detach",
		]);
		expect(result.code).toBe(7);
		expect(result.out).toEqual(Buffer.alloc(0));
		expect(result.err.toString()).toMatch(
			new RegExp(` concert ${DETACHED_ID}$`),
		);
	});

	test("a detached refusal passes stdout and stderr byte for byte and exits with the run's code", async () => {
		const w = await world();
		const script = await detachedWriter();
		const result = await detachedOutput(w, script, [
			"perform",
			"refuse",
			"--detach",
		]);
		expect(result.code).toBe(7);
		expect(result.err).toEqual(REFUSAL_ERR);
		expect(result.out).toEqual(REFUSAL_OUT);
		const called = await w.callRaw(["perform", "refuse", "--detach"], {
			selfCommand: [process.execPath, script],
		});
		expect(called.code).toBe(7);
		expect(called.errBytes).toEqual(REFUSAL_ERR);
	});

	test.each([
		[
			"drops a --detach before the composition",
			["--detach", "quiet"],
			["quiet"],
		],
		[
			"keeps a word after -- as typed",
			["quiet", "--detach", "--", "--detach"],
			["quiet", "--no-detach", "--", "--detach"],
		],
		[
			"turns off a --detach behind a -- that is a flag's value",
			["quiet", "--title", "--", "--detach"],
			["quiet", "--title", "--", "--no-detach"],
		],
	])("the background run %s", async (_, args, passed) => {
		const w = await world();
		const script = join(await scratch(), "echo.ts");
		await Bun.write(
			script,
			"console.log(JSON.stringify(process.argv.slice(2)));",
		);
		const run = await w.call(["perform", ...args], {
			selfCommand: [process.execPath, script],
		});
		expect(json(run)).toEqual(["perform", ...passed]);
	});

	test("a detached start shows its warning before the id, as the transcript holds", async () => {
		const w = await world();
		const script = await detachedWriter();
		const terminal = {
			terminal: () => ({ columns: 80, rows: 24 }),
			stderrTerminal: () => ({ columns: 80 }),
			selfCommand: [process.execPath, script],
		};
		const shown = async (...args: string[]) => {
			const run = await w.callRaw([...args, "--detach", "--color"], terminal);
			return { code: run.code, text: run.shown };
		};
		const started = await shown("perform", "warn-text");
		const refused = await shown("perform", "refuse-text");
		expect(started.code).toBe(0);
		expect(refused.code).toBe(2);
		await transcript(new URL("./transcripts/detach.txt", import.meta.url), [
			{
				name: "maestro perform --detach, after a warning",
				columns: 80,
				shown: started.text,
			},
			{
				name: "maestro perform --detach, refused",
				columns: 80,
				shown: refused.text,
			},
		]);
	});
	test("a detached perform refusal stays compact on a terminal before any concert is announced", async () => {
		const w = await world();
		const refused = await w.call(
			["perform", "missing.ts", "--detach", "--json"],
			{ terminal: () => ({ columns: 80, rows: 24 }) },
		);
		expect(refused.code).not.toBe(0);
		expect(refused.err).toBe("");
		const document = json(refused);
		expect(document.ok).toBe(false);
		expect(refused.out).toBe(JSON.stringify(document));
	});

	test("--detach prints the id of a concert it leaves running in its own session, or its document under --json, for perform and resume, and passes a refusal through", async () => {
		const w = await world();
		const selfCommand = [process.execPath, await hanging()];
		const started = await w.call(["perform", ...GREET, "--detach"], {
			selfCommand,
		});
		expect(started.code).toBe(0);
		const id = started.out;
		expect(json(await w.call(["ls", id, "--json"])).status).toBe("running");
		// ls --json carries no pid, so the record gives it.
		const db = new Database(join(w.env.XDG_DATA_HOME, "maestro/record.db"));
		const { pid } = db
			.query<{ pid: number }, [string]>("SELECT pid FROM concerts WHERE id = ?")
			.get(id) ?? { pid: 0 };
		db.close();
		expect(sessionOf(pid)).toBe(pid);
		expect((await w.call(["kill", id])).code).toBe(0);
		const resumed = await w.call(["resume", id, "--detach", "--json"], {
			selfCommand,
		});
		expect([resumed.code, json(resumed)]).toEqual([
			0,
			{ id, status: "running" },
		]);
		expect((await w.call(["kill", id])).code).toBe(0);
		expect(
			await w.call(["perform", "nope.ts", "--detach"], { selfCommand }),
		).toEqual({
			code: 2,
			out: "",
			err: "error: no such file: nope.ts\n  Check the path",
		});
	});

	test("--detach hints the short id on a terminal, and nothing piped or under --json", async () => {
		const w = await world();
		const selfCommand = [process.execPath, await hanging()];
		const stderrTerminal = () => ({ columns: 80 });
		const shown = await w.call(["perform", ...GREET, "--detach"], {
			selfCommand,
			stderrTerminal,
		});
		const id = shown.out;
		expect(shown.err).toContain(`Follow it: maestro watch ${shortOf(id)}`);
		expect(id).toHaveLength(id.trim().length);
		const piped = await w.call(["perform", ...GREET, "--detach"], {
			selfCommand,
		});
		const doc = await w.call(["perform", ...GREET, "--detach", "--json"], {
			selfCommand,
			stderrTerminal,
		});
		expect(piped.err).not.toContain("Follow it");
		expect(doc.err).not.toContain("Follow it");
		for (const out of [id, piped.out, json(doc).id])
			expect((await w.call(["kill", out])).code).toBe(0);
	});

	test("ls <concert> --json gives a running step its run time so far and no settledAt", async () => {
		const w = await world();
		const selfCommand = [process.execPath, await hanging()];
		const id = (
			await w.call(["perform", ...GREET, "--detach"], { selfCommand })
		).out;
		type Row = { node: string; startedAt: number; elapsedMs: number };
		const running = async () =>
			(json(await w.call(["ls", id, "--json"])).instances as Row[]).find(
				(i) => i.node === "echo/echo",
			);
		await until(async () => (await running()) !== undefined, WAIT_LIMIT_MS);
		const before = Date.now();
		const row = await running();
		const after = Date.now();
		expect(row).toMatchObject({ status: "running" });
		expect(row).not.toHaveProperty("settledAt");
		expect(row?.elapsedMs).toBeGreaterThanOrEqual(
			before - (row?.startedAt ?? 0),
		);
		expect(row?.elapsedMs).toBeLessThanOrEqual(after - (row?.startedAt ?? 0));
		expect((await w.call(["kill", id])).code).toBe(0);
	});

	test("is waited on, refused a resume and a prune while running, killed, then resumed from the changed pack without redoing settled nodes", async () => {
		const w = await world();
		const child = w.spawn(["perform", ...GREET], await hanging());
		const reader = child.stderr.getReader();
		const id =
			/^concert (\S+)$/m.exec(
				new TextDecoder().decode((await reader.read()).value),
			)?.[1] ?? "";
		const reached = async () =>
			json(await w.call(["ls", id, "--json"])).instances.some(
				(i: { node: string }) => i.node === "echo/echo",
			);
		await until(reached, WAIT_LIMIT_MS);

		const waited = await w.call(["wait", id, "--timeout", "1s"]);
		expect(waited.code).toBe(124);
		expect(waited.err).toContain(`concert ${id} is still running after 1s`);
		expect(
			json(await w.call(["wait", id, "--timeout", "1s", "--json"])),
		).toEqual({
			id,
			status: "running",
			metrics: {},
			tokens: 0,
			artifacts: join(w.env.XDG_DATA_HOME, "maestro/concerts", id, "artifacts"),
			approvals: [],
		});
		expect(await w.call(["resume", id])).toEqual({
			code: 1,
			out: "",
			err: `error: concert ${id} is still running in process ${child.pid}\n  Wait for it with 'maestro wait ${id}', or stop it with 'maestro kill ${id}'`,
		});
		const pruned = await w.call(["prune", id, "--yes"]);
		expect(pruned.code).toBe(1);
		expect(pruned.err).toMatch(
			new RegExp(
				`^error: concert ${id} is still running.*\n {2}Wait for it with 'maestro wait ${id}', or stop it with 'maestro kill ${id}'$`,
			),
		);

		expect(json(await w.call(["k", id, "--json"]))).toEqual({
			id,
			status: "failed",
			reason: "the concert was cancelled",
			kept: { partials: [] },
		});
		expect(await child.exited).toBe(143);
		expect(await w.call(["wait", id])).toMatchObject({
			code: 1,
			out: "",
			err: expect.stringMatching(
				closingOf(id, "failed", ["reason", "the concert was cancelled"]),
			),
		});
		expect((await w.call(["kill", id])).code).toBe(0);

		await packOf(
			join(await demoSource((t) => t.replace('"v1"', '"v2"')), "index.ts"),
			w.pack,
		);
		const started: string[] = [];
		const host = fakeHost({
			steps: {
				first: () => {
					started.push("first");
					return FIRST;
				},
				"echo/echo": () => {
					started.push("echo/echo");
					return ECHO;
				},
			},
		});
		const resumed = await w.call(["resume", id], {
			hosts: [host],
		});
		expect(resumed).toMatchObject({
			code: 0,
			out: "text       done",
			err: expect.stringMatching(
				new RegExp(
					`^warning: .*${id}\n.*kept.*shape\n.*--from.*\nconcert ${id}${closingOf(id, "ok").source}`,
				),
			),
		});
		expect(started).toEqual(["echo/echo"]);
		const shape = json(await w.call(["ls", id, "--json"])).instances.filter(
			(i: { node: string; stale: boolean }) => i.node === "shape" && !i.stale,
		);
		expect(shape.map((i: { name: string }) => i.name)).toEqual(["shape"]);
		expect(json(await w.call(["ls", id, "shape", "--json"])).outputs).toEqual({
			text: "hi v1",
		});

		await rm(w.pack, { recursive: true });
		const finished = await w.call(["resume", id]);
		expect(finished).toMatchObject({ code: 1, out: "" });
		for (const named of [`maestro encore ${id}`, "maestro perform"])
			expect(finished.err).toContain(named);
	}, 30_000);
});

const REDIRECTS = {
	stdout: '>"$CAPTURE"',
	stderr: '2>"$CAPTURE"',
	both: '>"$CAPTURE" 2>&1',
	// Stderr goes to a reader that is gone once the question is in the file.
	gone: '2> >(dd bs=4096 count=1 status=none of="$CAPTURE.part"; exec <&-; mv "$CAPTURE.part" "$CAPTURE")',
};
const ON_SCREEN: readonly string[] = ["neither", "stdout"];
const QUESTION_COLUMNS = 100;

async function answerQuestion(
	w: Awaited<ReturnType<typeof world>>,
	args: string[],
	answer: string,
	redirect: keyof typeof REDIRECTS | "neither" = "neither",
) {
	const file = join(await scratch(), "redirected");
	await Bun.write(file, "");
	const maestro = [
		process.execPath,
		join(import.meta.dir, "maestro.ts"),
		...args,
	];
	const command =
		redirect === "neither"
			? maestro
			: ["bash", "-c", `exec "$@" ${REDIRECTS[redirect]}`, "bash", ...maestro];
	const decoder = new TextDecoder();
	let screen = "";
	const child = Bun.spawn(command, {
		cwd: w.cwd,
		env: { ...process.env, ...GIT_ENV, ...w.env, CAPTURE: file },
		terminal: {
			cols: QUESTION_COLUMNS,
			data: (_, chunk) => {
				screen += decoder.decode(chunk, { stream: true });
			},
		},
	});
	const shown = () =>
		ON_SCREEN.includes(redirect) ? screen : Bun.file(file).text();
	const prompt = "[y/N] ";
	try {
		await until(async () => (await shown()).includes(prompt), WAIT_LIMIT_MS);
		child.terminal?.write(answer);
		await until(
			() => child.exitCode !== null || child.signalCode !== null,
			WAIT_LIMIT_MS,
		);
		const code = await child.exited;
		const after = stripVTControlCharacters(
			(await shown()).split(prompt)[1] ?? "",
		);
		const lines = after.split(/\r?\n/).slice(1);
		const out = await Bun.file(file).text();
		return { code, lines, out, screen: stripVTControlCharacters(screen) };
	} finally {
		child.kill("SIGKILL");
		await child.exited;
		child.terminal?.close();
	}
}

async function stageDraft(repo: string) {
	await Bun.write(join(repo, "draft.txt"), "staged draft\n");
	gitIn(repo, "add", "draft.txt");
}

// The question names the checkout, so its directory is fixed. Runs that overlap share it: a rename puts it there whole,
// and it is never removed.
async function sharedCheckout(repo: string) {
	const whole = `${repo}.${crypto.randomUUID()}`;
	try {
		await mkdir(whole);
		gitIn(whole, "init", "-q", "-b", "main");
		gitIn(whole, "commit", "-q", "--allow-empty", "-m", "one");
		await stageDraft(whole);
		await rename(whole, repo);
	} catch (error) {
		const { code } = error as NodeJS.ErrnoException;
		if (code !== "ENOTEMPTY" && code !== "EEXIST") throw error;
	} finally {
		await rm(whole, { recursive: true, force: true });
	}
	// A run whose `drop` wrongly reset the checkout must not fail every later run.
	if (!existsSync(join(repo, "draft.txt"))) await stageDraft(repo);
	return repo;
}

const END_QUESTION = [
	{ key: "Ctrl+C", input: "\x03", code: 130 },
	{ key: "Ctrl+D", input: "\x04", code: 0 },
];

describe("the real maestro.ts", () => {
	test.each(END_QUESTION)(
		"prune treats $key as no without deleting the concert",
		async ({ input, code }) => {
			const w = await world();
			const id = idOf(
				await w.call(["perform", ...GREET], { hosts: [hostOf()] }),
			);
			const args = ["prune", "--all"];
			const no = await answerQuestion(w, args, "n\n");
			expect(no.code).toBe(0);
			const stopped = await answerQuestion(w, args, input);
			const redirected = await answerQuestion(w, args, input, "stderr");
			const gone = await answerQuestion(w, args, input, "gone");
			expect([stopped.code, redirected.code, gone.code]).toEqual([
				code,
				code,
				code,
			]);
			expect(json(await w.call(["ls", "--json"]))).toMatchObject([{ id }]);
		},
		15_000,
	);

	test.each(END_QUESTION)(
		"changeset drop treats $key as no without resetting the checkout",
		async ({ input, code }) => {
			const w = await repoWorld();
			const file = join(w.target, "draft.txt");
			await Bun.write(file, "staged draft\n");
			gitIn(w.target, "add", "draft.txt");
			const args = ["changeset", "drop"];
			const no = await answerQuestion(w, args, "n\n");
			expect(no.code).toBe(0);
			const stopped = await answerQuestion(w, args, input);
			expect(stopped.code).toBe(code);
			expect(await Bun.file(file).text()).toBe("staged draft\n");
			expect(gitIn(w.target, "diff", "--cached", "--name-only")).toBe(
				"draft.txt",
			);
		},
		15_000,
	);

	test.each(END_QUESTION)(
		"prune --json prints the document for no after $key",
		async ({ input, code }) => {
			const w = await world();
			await w.call(["perform", ...GREET], { hosts: [hostOf()] });
			const args = ["prune", "--all", "--json"];
			const no = await answerQuestion(w, args, "n\n", "stdout");
			expect(no.code).toBe(0);
			const stopped = await answerQuestion(w, args, input, "stdout");
			expect(stopped.code).toBe(code);
			expect(JSON.parse(stopped.out)).toEqual(JSON.parse(no.out));
			const redirected = await answerQuestion(w, args, input, "stderr");
			expect(redirected.screen.split(/\r?\n/)).toContain("{");
			const captured = await answerQuestion(w, args, input, "both");
			expect(captured.lines[0]).toBe(no.out.trim());
		},
		15_000,
	);

	test("a question ended by a key prints as transcripts/question-ended.txt shows", async () => {
		const w = await world();
		await w.call(["perform", ...GREET], { hosts: [hostOf()] });
		const repo = await sharedCheckout("/tmp/maestro-question-ended");
		const sections = [];
		for (const args of [
			["prune", "--all"],
			["prune", "--all", "--json"],
			["changeset", "drop", "-C", repo],
		])
			for (const { key, input } of END_QUESTION) {
				const { screen } = await answerQuestion(w, args, input);
				sections.push({
					name: `maestro ${args.join(" ")}, ${key} at its question`,
					columns: QUESTION_COLUMNS,
					shown: screen.replaceAll("\r\n", "\n").trimEnd(),
				});
			}
		await transcript(
			new URL("./transcripts/question-ended.txt", import.meta.url),
			sections,
		);
	}, 15_000);

	test("delivers a whole output through a slow non-blocking stdout", async () => {
		const w = await world();
		const text = "aé🦜z".repeat(200_000);
		const performed = await w.call(["perform", ...GREET], {
			hosts: [hostOf({ outcome: "ok", outputs: { text } })],
		});
		expect(performed.code).toBe(0);
		const child = w.spawn(["wait", idOf(performed)], NONBLOCKING);
		await Bun.sleep(SLOW_READER_MS);
		const output = await new Response(child.stdout).text();
		expect(output.length).toBe(`text       ${text}\n`.length);
		expect(output).toBe(`text       ${text}\n`);
		expect(await child.exited).toBe(0);
	}, 30_000);

	test("delivers a whole JSON document through a slow non-blocking stdout", async () => {
		const w = await world();
		const titles: string[] = [];
		for (const title of ["aé🦜".repeat(200_000), "z🦜é".repeat(200_000)]) {
			titles.push(title);
			const performed = await w.call(["perform", ...GREET, "--title", title], {
				hosts: [hostOf()],
			});
			expect(performed.code).toBe(0);
		}
		const expected = `${(await w.call(["ls", "--json"])).out}\n`;
		const child = w.spawn(["ls", "--json"], NONBLOCKING);
		await Bun.sleep(SLOW_READER_MS);
		const output = await new Response(child.stdout).text();
		expect(Buffer.byteLength(output)).toBe(Buffer.byteLength(expected));
		expect(output).toBe(expected);
		expect(
			JSON.parse(output)
				.map((row: { title: string }) => row.title)
				.sort(),
		).toEqual(titles.sort());
		expect(await child.exited).toBe(0);
	}, 30_000);

	test("delivers every byte of stdout through a slow pipe", async () => {
		const w = await world();
		for (const letter of "abcdefghij")
			await w.call(["perform", ...GREET, "--title", letter.repeat(1_000_000)], {
				hosts: [hostOf()],
			});
		const expected = (await w.call(["ls", "--json"])).out.length + 1;
		const child = w.spawn(["ls", "--json"]);
		await Bun.sleep(SLOW_READER_MS);
		expect((await new Response(child.stdout).text()).length).toBe(expected);
	});

	test("stops quietly, exiting 0, when the reader of stderr is gone", async () => {
		const w = await world();
		const child = w.spawn(["not-a-command"]);
		await child.stderr.cancel();
		expect(await child.exited).toBe(0);
		expect(await new Response(child.stdout).text()).toBe("");
	});

	test("stops quietly, exiting 0, when the reader of stdout is gone", async () => {
		const w = await world();
		const id = idOf(await w.call(["perform", ...GREET], { hosts: [hostOf()] }));
		const child = w.spawn(["watch", id, "--events"]);
		await child.stdout.cancel();
		expect(await child.exited).toBe(0);
		expect(await new Response(child.stderr).text()).toBe("");
	});
});

// `demo.params` fails while `stop` exists, then returns the params it was built with.
async function paramsWorld() {
	const w = await world();
	const stop = join(w.root, "stop");
	const source = join(await scratch(), "index.ts");
	await Bun.write(
		source,
		`import { existsSync } from "node:fs";
import { code, composition, Int, Json, List, Struct, Text } from "@maestro/sdk";
export function show(inputs) {
	if (existsSync(${JSON.stringify(stop)})) throw new Error("stopped");
	return { text: JSON.stringify(inputs.given) };
}
export const params = composition("params", {
	pack: "demo", examples: [{}],
	params: { n: Int({ default: 0 }), tags: List(Text(), { default: [] }), pair: Struct({ a: Text(), b: Text() }, { default: { a: "-", b: "-" } }), map: Json({ default: {} }) },
}, (given) => code(show, { in: { given }, out: { text: Text() } }));
`,
	);
	await packOf(source, w.pack);
	await Bun.write(stop, "");
	const bare = { hosts: [] };
	const flags = ["--n", "1", "--tags", "x", "--pair", '{"a":"1","b":"2"}'];
	flags.push("--map", '{"<<":1,"key":2}');
	const id = idOf(await w.call(["perform", "demo.params", ...flags], bare));
	const givenBy = async (args: string[]) =>
		JSON.parse(
			json(await w.call([...args, "--json"], bare)).outputs?.text ?? "null",
		);
	return { ...w, source, id, stop, bare, givenBy };
}

describe("resume", () => {
	test("a resume's -c stays with the concert, and an encore keeps its presets and -c with its own -c above them, in its snapshot and resume", async () => {
		const w = await world();
		const host: Host = {
			...fakeHost({
				steps: {
					first: [FIRST],
					"echo/echo": (_instance, _inputs, { setup }) => ({
						outcome: "rejected",
						reason: "again",
						outputs: { text: JSON.stringify(setup.config.mode) },
					}),
				},
			}),
			config: { mode: { type: "object" } },
		};
		const presets = join(w.cwd, ".maestro/presets");
		await Bun.write(join(presets, "a.yaml"), "mode: { source: a, keep: a }\n");
		await Bun.write(join(presets, "b.yaml"), "mode: { keep: b, from: b }\n");
		const performed = await w.call(
			[
				"perform",
				...GREET,
				...["--preset", "a", "--preset", "b", "-c", "mode.keep=perform"],
				"--json",
			],
			{ hosts: [host] },
		);
		expect(performed.code).toBe(3);
		const id = json(performed).id;
		await rm(presets, { recursive: true });
		await Bun.write(join(w.cwd, ".maestro/config.yaml"), "[broken YAML");
		await Bun.write(
			join(w.env.XDG_CONFIG_HOME, "maestro/config.yaml"),
			"[broken YAML",
		);
		const moved = join(await scratch(), "data");
		await cp(w.env.XDG_DATA_HOME, moved, {
			recursive: true,
			verbatimSymlinks: true,
		});
		const outside = {
			cwd: await scratch(),
			hosts: [host],
			env: { XDG_DATA_HOME: moved },
		};
		const modeOf = async (args: string[]) => {
			const ran = await w.call([...args, "--json"], outside);
			expect(ran.code).toBe(3);
			return { id: json(ran).id, mode: JSON.parse(json(ran).outputs.text) };
		};
		const tweaked = await w.call(
			["resume", id, "-c", "mode.keep=attempt", "--json"],
			outside,
		);
		expect(tweaked.code).toBe(3);
		expect(JSON.parse(json(tweaked).outputs.text)).toEqual({
			source: "a",
			keep: "attempt",
			from: "b",
		});
		expect(json(tweaked).artifacts).toBe(
			join(moved, "maestro/concerts", id, "artifacts"),
		);
		expect((await modeOf(["resume", id])).mode).toEqual({
			source: "a",
			keep: "attempt",
			from: "b",
		});
		const encore = await modeOf([
			...["encore", id, "Improve it", "--name", "y"],
			...["-c", "mode.keep=encore", "-c", "mode.added=true"],
		]);
		expect(encore.mode).toEqual({
			source: "a",
			keep: "encore",
			from: "b",
			added: true,
		});
		const kept = await modeOf([
			"encore",
			id,
			"Improve it",
			"-c",
			"mode.from=again",
		]);
		expect(kept.mode).toEqual({ source: "a", keep: "attempt", from: "again" });
		const configured = (concert: string) =>
			w.call(["config", concert, "--json"], outside);
		expect(
			json(await w.call(["ls", encore.id, "--json"], outside)),
		).toMatchObject({ encoreOf: id });
		expect(json(await configured(encore.id))).toMatchObject({
			presets: ["a", "b"],
			flags: [
				"mode.keep=perform",
				"mode.keep=attempt",
				"mode.keep=encore",
				"mode.added=true",
			],
		});
		expect(configValues(await configured(encore.id))).toMatchObject({
			"demo.greet.name": "y",
			"mode.source": "a",
			"mode.keep": "encore",
			"mode.from": "b",
			"mode.added": true,
		});
		expect(json(await configured(kept.id))).toMatchObject({
			presets: ["a", "b"],
			flags: ["mode.keep=perform", "mode.keep=attempt", "mode.from=again"],
		});
		expect((await modeOf(["resume", encore.id])).mode).toEqual({
			source: "a",
			keep: "encore",
			from: "b",
			added: true,
		});
	});

	const failing = (node: string) =>
		fakeHost({ steps: { [node]: [{ outcome: "failed", reason: "flaky" }] } });

	test("a bare file's concert resumes from its current source, warning of the edit, which reaches a kept node only by --from", async () => {
		const w = await world();
		const file = join(await scratch(), "work.ts");
		const source = `import { code, composition, Text } from "@maestro/sdk";
import { hostNode } from "@maestro/sdk/host";
export function mark(inputs: { text: string }) {
	return { text: \`\${inputs.text} v1\` };
}
export const work = composition("work", { examples: [{}] }, () => {
	const before = hostNode("fake.task", { label: "before", out: { text: Text() } });
	const marked = code(mark, { in: { text: before.out.text }, out: { text: Text() } });
	return hostNode("fake.task", { label: "after", in: { text: marked.out.text } });
});
`;
		await Bun.write(file, source);
		const failAfter = fakeHost({
			steps: {
				before: [{ outcome: "ok", outputs: { text: "hi" } }],
				after: [{ outcome: "failed", reason: "flaky" }],
			},
		});
		const id = idOf(await w.call(["perform", file], { hosts: [failAfter] }));
		expect(json(await w.call(["config", id, "--json"]))).toMatchObject({
			moduleDir: dirname(file),
			file: "work.ts",
		});

		await Bun.write(file, source.replace("v1", "v2"));
		const markOf = async () =>
			json(await w.call(["ls", id, "mark", "--json"])).outputs.text;
		const kept = await w.call(["resume", id], { hosts: [failAfter] });
		expect(kept.err).toMatch(/^warning: .*\n.*kept.*mark\n/);
		expect(kept.err).toContain(`To go further back: maestro resume `);
		expect(await markOf()).toBe("hi v1");
		const unknown = await w.call(["resume", id, "--from", "marked"]);
		expect(unknown).toMatchObject({
			code: 2,
			err: expect.stringContaining("mark"),
		});
		const started: string[] = [];
		const note = (node: string, outputs: Record<string, unknown>) => () => {
			started.push(node);
			return { outcome: "ok", outputs } as const;
		};
		const resumed = await w.call(["resume", id, "--from", "mark"], {
			hosts: [
				fakeHost({
					steps: {
						before: note("before", { text: "hi" }),
						after: note("after", {}),
					},
				}),
			],
		});
		expect(resumed).toMatchObject({
			code: 0,
			err: expect.not.stringContaining("warning:"),
		});
		expect(started).toEqual(["after"]);
		expect(await markOf()).toBe("hi v2");

		const again = idOf(await w.call(["perform", file], { hosts: [failAfter] }));
		expect(
			(await w.call(["resume", again], { hosts: [failAfter] })).err,
		).not.toContain("warning:");
		await Bun.write(file, source.replace("v1", "v3"));
		expect(
			(
				await w.call(["resume", again, "--json"], {
					hosts: [failAfter],
				})
			).err,
		).not.toContain("warning:");
		await Bun.write(file, source.replace('"before"', '"start"'));
		expect(await w.call(["resume", again, "--from", "before"])).toMatchObject({
			code: 2,
			err: expect.stringContaining(
				"the composition no longer has step 'before'",
			),
		});
		expect(
			(await w.call(["resume", again], { hosts: [hostOf()] })).err,
		).toMatch(
			/^warning: composition changed since concert \S+\n {2}runs again: mark\nconcert /,
		);
		await Bun.write(
			file,
			source.replace(
				"{ examples: [{}] }",
				'{ params: { extra: Text() }, examples: [{ extra: "x" }] }',
			),
		);
		expect((await w.call(["resume", again])).err).toContain(
			"Give it a default, or perform the composition as a new concert",
		);
		await Bun.write(file, source);
		const lost = idOf(await w.call(["perform", file], { hosts: [failAfter] }));
		await rm(file);
		const refused = (await w.call(["resume", lost])).err;
		expect(refused).toContain(lost);
		expect(refused).toContain(file);
		expect(refused).toMatch(/\n {2}\S/);
	});

	const PERFORMED = {
		n: 1,
		tags: ["x"],
		pair: { a: "1", b: "2" },
		map: { "<<": 1, key: 2 },
	};

	test.each([
		{ set: "demo.params.n=3", given: { n: 3 } },
		{ set: "demo.params.tags=!append [y]", given: { tags: ["x", "y"] } },
		{ set: "demo.params.pair.a=z", given: { pair: { a: "z", b: "2" } } },
		{ set: "demo.params.n=!delete", given: { n: 0 } },
		{
			set: "demo=!replace {params: {n: 3}}",
			given: { n: 3, tags: [], pair: { a: "-", b: "-" }, map: {} },
		},
		{
			set: "demo.params=!delete",
			given: { n: 0, tags: [], pair: { a: "-", b: "-" }, map: {} },
		},
		{ set: "demo.params.map.key=3", given: { map: { "<<": 1, key: 3 } } },
	])(
		"-c $set sets a param given as a flag, for this resume and the next",
		async ({ set, given }) => {
			const w = await paramsWorld();
			expect((await w.call(["resume", w.id, "-c", set], w.bare)).code).toBe(1);
			await rm(w.stop);
			expect(await w.givenBy(["resume", w.id])).toEqual({
				...PERFORMED,
				...given,
			});
		},
	);

	test("config shows a param a resume's -c set with that -c as its source, and a refused resume changes nothing", async () => {
		const w = await paramsWorld();
		await w.call(["resume", w.id, "-c", "demo.params.n=2"], w.bare);
		const shown = async () => json(await w.call(["config", w.id, "--json"]));
		const before = await shown();
		expect(before.params).toEqual({
			tags: ["x"],
			pair: { a: "1", b: "2" },
			map: { "<<": 1, key: 2 },
		});
		expect(before.values).toContainEqual(
			expect.objectContaining({
				key: "demo.params.n",
				value: 2,
				flag: "-c demo.params.n=2",
			}),
		);
		const refused = await w.call(
			["resume", w.id, "-c", "demo.params.n=many"],
			w.bare,
		);
		expect(refused.code).toBe(2);
		expect(await shown()).toEqual(before);
	});

	test("a composition file's recorded params are beyond any -c", async () => {
		const w = await paramsWorld();
		const id = idOf(await w.call(["perform", w.source, "--n", "1"], w.bare));
		const set = ["resume", id, "-c", "index=!delete"];
		expect((await w.call(set, w.bare)).code).toBe(2);
	});

	test("reapplies the concert's recorded presets in order and -c, the resume's own -c on top", async () => {
		const w = await world();
		await Bun.write(
			join(w.cwd, ".maestro/presets/stub.yaml"),
			"mode:\n  from: stub\n  keep: stub\n  only: stub\n",
		);
		await Bun.write(
			join(w.cwd, ".maestro/presets/risky.yaml"),
			"mode:\n  from: risky\n  risky: true\n",
		);
		const seen: unknown[] = [];
		const host: Host = {
			...fakeHost({
				steps: {
					first: (_instance, _inputs, { setup }) => {
						seen.push(setup.config.mode);
						return { outcome: "failed", reason: "flaky" };
					},
				},
			}),
			config: { mode: { type: "object" } },
		};
		const id = idOf(
			await w.call(
				[
					"perform",
					...GREET,
					"--preset",
					"stub",
					"--preset",
					"risky",
					"-c",
					"mode.keep=perform",
				],
				{ hosts: [host] },
			),
		);
		expect(json(await w.call(["config", id, "--json"]))).toMatchObject({
			presets: ["stub", "risky"],
			flags: ["mode.keep=perform"],
		});
		await w.call(["resume", id], { hosts: [host] });
		await w.call(["resume", id, "-c", "mode.keep=resume"], {
			hosts: [host],
		});
		expect(seen).toEqual([
			{ from: "risky", keep: "perform", only: "stub", risky: true },
			{ from: "risky", keep: "perform", only: "stub", risky: true },
			{ from: "risky", keep: "resume", only: "stub", risky: true },
		]);
	});

	test("limits a -c sets reach the concert and its record, and a resume reads them as the config stands", async () => {
		const w = await world();
		const spent = { tokens_in: 1, tokens_out: 2 };
		const host = hostOf(ECHO, {
			steps: { first: [{ ...FIRST, metrics: spent }], "echo/echo": [ECHO] },
		});
		const limits = ["-c", "limits.tokens=10", "-c", "limits.timeout=2h"];
		const performed = await w.call(["perform", ...GREET, ...limits], {
			hosts: [host],
		});
		const id = idOf(performed);
		expect(performed.code).toBe(1);
		expect(performed.err).toContain("passed limits.tokens (10): 11 tokens");
		expect(json(await w.call(["config", id, "--json"]))).toMatchObject({
			limits: { timeout: 7_200_000, tokens: 10 },
		});
		const resumed = ["resume", id, "-c", "limits.tokens=20"];
		expect(await w.call(resumed, { hosts: [host] })).toMatchObject({
			code: 0,
		});
		expect(json(await w.call(["config", id, "--json"]))).toMatchObject({
			limits: { timeout: 7_200_000, tokens: 20 },
		});
	});

	test("a recorded key the running maestro no longer claims refuses resume and encore, naming the concert and repair, which needs no preset file", async () => {
		const w = await world();
		const presets = join(w.cwd, ".maestro/presets");
		await Bun.write(join(presets, "stub.yaml"), "mode:\n  from: stub\n");
		await Bun.write(
			join(w.cwd, ".maestro/config.yaml"),
			`packs: [${w.pack}]\nextra: { x: 1 }\n`,
		);
		const claiming = (namespaces: string[], over: object = {}): Host => ({
			...fakeHost(over),
			config: Object.fromEntries(namespaces.map((ns) => [ns, {}])),
		});
		const failFirst = claiming(["mode", "extra"], {
			steps: { first: [{ outcome: "failed", reason: "flaky" }] },
		});
		const perform = async (...flags: string[]) =>
			idOf(
				await w.call(["perform", ...GREET, "--preset", "stub", ...flags], {
					hosts: [failFirst],
				}),
			);
		const id = await perform("-c", "extra.y=2");
		await Bun.write(
			join(w.cwd, ".maestro/config.yaml"),
			`packs: [${w.pack}]\n`,
		);
		const current = {
			hosts: [
				claiming(["mode"], { steps: { first: [FIRST], "echo/echo": [ECHO] } }),
			],
		};
		const named = (text: string) => {
			const words = text.split(/[\s'"`,:;.()]+/);
			expect(
				words.filter((word) => word === id || word === shortOf(id)),
			).not.toEqual([]);
			expect(words).toEqual(
				expect.arrayContaining(["-c", "resume", "perform"]),
			);
		};
		const refused = await w.call(["resume", id], current);
		expect(refused.code).toBe(1);
		named(refused.err);
		for (const args of [
			["resume", id],
			["encore", id, "Improve it", "-c", "concurrency=2"],
		]) {
			const document = await w.call([...args, "--json"], current);
			expect(document.code).not.toBe(0);
			const diagnostics: { message: string; hint?: string }[] =
				json(document).diagnostics;
			named(diagnostics.map((d) => `${d.message}\n${d.hint}`).join("\n"));
		}
		const repaired = await w.call(
			["resume", id, "-c", "extra=!delete", "--json"],
			current,
		);
		expect(repaired.code).toBe(0);
		expect(json(repaired).outputs).toEqual({ text: "done" });

		const again = await perform();
		await rm(join(presets, "stub.yaml"));
		expect(await w.call(["resume", again], current)).toMatchObject({
			code: 0,
		});

		const plain = idOf(
			await w.call(["perform", ...GREET], { hosts: [hostOf()] }),
		);
		const db = new Database(join(w.env.XDG_DATA_HOME, "maestro/record.db"));
		expect(
			db.query("SELECT presets, config FROM concerts WHERE id = ?").get(plain),
		).toEqual({ presets: null, config: null });
		db.close();
	});

	test("an IR file's concert resumes its recorded graph, whatever became of the file", async () => {
		const w = await world();
		const out = join(w.root, "greet.json");
		await w.call(["compose", ...GREET, "--out", out]);
		const id = idOf(
			await w.call(["perform", out], { hosts: [failing("echo/echo")] }),
		);
		await rm(out);
		const set = ["resume", id, "-c", "concurrency=2"];
		await w.call(set, { hosts: [failing("echo/echo")] });
		expect(await w.call(["resume", id], { hosts: [hostOf()] })).toMatchObject({
			code: 0,
			err: expect.not.stringContaining("warning:"),
		});
	});

	test("a pack's concert whose modules directory is gone is refused, naming it", async () => {
		const w = await world();
		const id = idOf(
			await w.call(["perform", ...GREET], { hosts: [failing("first")] }),
		);
		await rm(w.pack, { recursive: true });
		const refused = await w.call(["resume", id]);
		expect(refused.code).toBe(1);
		expect(refused.err).toContain(id);
		expect(refused.err).toContain(w.pack);
		expect(refused.err).toMatch(/\n {2}\S/);
	});

	test("a resumed concert runs its code nodes from the module bytes read at resume start even if the pack is rebuilt mid-run", async () => {
		const w = await world();
		const performed = await w.call(["perform", ...GREET], {
			hosts: [failing("first")],
		});
		expect(performed.code).toBe(1);
		const id = idOf(performed);

		await packOf(
			join(await demoSource((t) => t.replace('"v1"', '"v2"')), "index.ts"),
			w.pack,
		);

		const resumed = await w.call(["resume", id, "--json"], {
			hosts: [
				fakeHost({
					steps: {
						first: async () => {
							await packOf(
								join(
									await demoSource((t) => t.replace('"v1"', '"v3"')),
									"index.ts",
								),
								w.pack,
							);
							return FIRST;
						},
						"echo/echo": (_instance, inputs) => ({
							outcome: "ok",
							outputs: { text: String(inputs.text) },
						}),
					},
				}),
			],
		});
		expect(resumed.code).toBe(0);
		expect(json(resumed)).toMatchObject({
			status: "ok",
			outputs: { text: "hi v2" },
		});
	});
});

describe("encore", () => {
	test("measures again the disk of the concert it encores, whose sessions it continues", async () => {
		const w = await world();
		let grown = 0;
		let first = "";
		const host = hostOf(ECHO, {
			usage: (id: string) => (id === first ? grown : 0),
		});
		first = idOf(await w.call(["perform", ...GREET], { hosts: [host] }));
		const diskOf = async () =>
			json(await w.call(["ls", "--json"], { hosts: [host] })).find(
				(r: { id: string }) => r.id === first,
			).diskUse;
		const settled = await diskOf();
		expect(settled).toBeGreaterThanOrEqual(0);
		grown = 500;
		expect(await diskOf()).toBe(settled);
		await w.call(["encore", first, "Improve it", "--name", "y"], {
			hosts: [host],
		});
		expect(await diskOf()).toBe(settled + 500);
	});

	test("performs a concert's composition again, linked to it, its params kept unless a flag overrides one, refusing a word behind its guidance", async () => {
		const w = await world();
		const encore = (...args: string[]) =>
			w.call(["encore", ...args], { hosts: [hostOf()] });
		const first = idOf(
			await w.call(["perform", ...GREET], { hosts: [hostOf()] }),
		);
		expect(await encore(first, "Improve", "it")).toMatchObject({
			code: 2,
			err: expect.stringContaining("'it'"),
		});
		expect(json(await w.call(["ls", "--json"]))).toHaveLength(1);
		const renamed = idOf(await encore(first, "Improve it", "--name", "y"));
		const chained = idOf(
			await encore("-c", "concurrency=2", renamed, "Improve it"),
		);
		const stacked = idOf(
			await encore(chained, "Improve it", "-c", "concurrency=3"),
		);
		const recorded = async (id: string) => {
			const { encoreOf } = json(await w.call(["ls", id, "--json"]));
			const configured = await w.call(["config", id, "--json"]);
			const { flags } = json(configured);
			const name = configValues(configured)["demo.greet.name"];
			return { encoreOf, name, flags };
		};
		expect(await recorded(first)).toEqual({
			encoreOf: undefined,
			name: "x",
			flags: [],
		});
		expect(await recorded(renamed)).toEqual({
			encoreOf: first,
			name: "y",
			flags: [],
		});
		expect(await recorded(chained)).toEqual({
			encoreOf: renamed,
			name: "y",
			flags: ["concurrency=2"],
		});
		expect(await recorded(stacked)).toMatchObject({
			encoreOf: chained,
			flags: ["concurrency=2", "concurrency=3"],
		});
	});

	test("sets a param given as a flag by -c, under a flag of its own, and keeps each for a later encore", async () => {
		const w = await paramsWorld();
		await rm(w.stop);
		await w.call(["resume", w.id], w.bare);
		const encore = async (...args: string[]) => {
			const ran = await w.call(["encore", ...args, "--json"], w.bare);
			return { id: json(ran).id, given: JSON.parse(json(ran).outputs.text) };
		};
		const first = await encore(
			...[w.id, "Improve it", "-c", "demo.params.n=3"],
			...["-c", "demo.params.tags=[y]", "--tags", "z"],
		);
		expect(first.given).toMatchObject({ n: 3, tags: ["z"] });
		expect((await encore(first.id, "Again")).given).toMatchObject({
			n: 3,
			tags: ["z"],
		});
	});

	test.each([
		{ from: "its own -c", resumed: [], own: ["-c", "demo.params.map.new=3"] },
		{
			from: "an earlier -c",
			resumed: ["-c", "demo.params.map.new=3"],
			own: [],
		},
	])(
		"performs with a mapping flag's value alone over $from, and keeps it",
		async ({ resumed, own }) => {
			const w = await paramsWorld();
			await rm(w.stop);
			await w.call(["resume", w.id, ...resumed], w.bare);
			const ran = await w.call(
				[
					...["encore", w.id, "Improve it", ...own],
					...["--map", '{"flag":4}', "--json"],
				],
				w.bare,
			);
			expect(JSON.parse(json(ran).outputs.text).map).toEqual({ flag: 4 });
			const again = await w.givenBy(["encore", json(ran).id, "Again"]);
			expect(again.map).toEqual({ flag: 4 });
		},
	);

	test("merges a mapping flag over a config value that no -c of its own has met", async () => {
		const w = await paramsWorld();
		await rm(w.stop);
		const set = ["-c", 'demo.params.map={"set":1}', "--map", '{"old":2}'];
		const id = idOf(await w.call(["perform", "demo.params", ...set], w.bare));
		const flag = ["--map", '{"flag":4}'];
		expect(
			(await w.givenBy(["encore", id, "Improve it", ...flag])).map,
		).toEqual({ set: 1, flag: 4 });
	});
});

describe("kill", () => {
	test("never signals a live process that is not maestro, and settles its concert failed", async () => {
		const w = await world();
		const id = idOf(await w.call(["perform", ...GREET], { hosts: [hostOf()] }));
		const other = Bun.spawn(["sh", "-c", "sleep 30; true", "maestro.md"]);
		try {
			const db = new Database(join(w.env.XDG_DATA_HOME, "maestro/record.db"));
			db.exec(
				"UPDATE concerts SET status = 'running', settled_at = NULL, pid = ? WHERE id = ?",
				[other.pid, id],
			);
			db.close();
			expect(json(await w.call(["ls", "--json"]))[0].status).toBe("running");
			const killed = await w.call(["kill", id]);
			expect(killed.code).toBe(0);
			expect(json(await w.call(["ls", "--json"]))[0].status).toBe("failed");
			expect(() => process.kill(other.pid, 0)).not.toThrow();
			expect(await w.call(["wait", id])).toMatchObject({
				code: 1,
				out: "",
				err: expect.stringMatching(
					closingOf(
						id,
						"failed",
						["at", "echo/echo"],
						["reason", "process exited"],
					),
				),
			});
			expect(await w.call(["resume", id], { hosts: [hostOf()] })).toMatchObject(
				{ code: 0 },
			);
			expect((await w.call(["prune", id, "--yes"])).code).toBe(0);
		} finally {
			other.kill();
		}
	});

	test("a process running this program's own executable is maestro, any other is not", async () => {
		const cat = realpathSync(Bun.which("cat") ?? "cat");
		const other = Bun.spawn([cat], { stdin: "pipe" });
		try {
			// A spawn can return before the child runs its own executable; an echo says that it does.
			other.stdin.write("ready");
			other.stdin.flush();
			await other.stdout.getReader().read();
			expect(isMaestro(other.pid, cat)).toBe(true);
			expect(isMaestro(other.pid, process.execPath)).toBe(false);
			expect(isMaestro(process.pid, process.execPath)).toBe(false);
		} finally {
			other.kill();
		}
	});
});

describe("a file param", () => {
	test("a recorded file param keeps its value and base across folders, in an encore too", async () => {
		const w = await world();
		const source = await demoSource(
			(
				text,
			) => `${text.replace('import { code, composition, Int, Json, Text, use } from "@maestro/sdk";', 'import { type ArtifactRef, type CodeContext, code, composition, Int, Json, Markdown, Text, use } from "@maestro/sdk";\nimport { readFileSync } from "node:fs";')}
export function readDoc(inputs: { doc: ArtifactRef }, ctx: CodeContext) {
	return { text: readFileSync(ctx.path(inputs.doc), "utf8") };
}
export const doc = composition("doc", { pack: "demo", examples: [{}], params: { doc: Markdown(), round: Int({ default: 0 }) } }, ({ doc }) =>
	code(readDoc, { in: { doc }, out: { text: Text() } }),
);
`,
		);
		await packOf(join(source, "index.ts"), w.pack);
		const user = join(w.env.XDG_CONFIG_HOME, "maestro");
		await Bun.write(join(user, "note.md"), "first");
		await Bun.write(
			join(user, "config.yaml"),
			"demo:\n  doc:\n    doc: note.md\n",
		);
		const performed = await w.call(["perform", "demo.doc", "--json"], {
			hosts: [],
		});
		expect(performed.code).toBe(0);
		expect(json(performed).outputs).toEqual({ text: "first" });
		const id = json(performed).id;
		const moved = join(await scratch(), "config");
		await Bun.write(join(moved, "maestro/note.md"), "other");
		const elsewhere = {
			cwd: await scratch(),
			hosts: [],
			env: { XDG_CONFIG_HOME: moved },
		};
		expect(
			configValues(await w.call(["config", id, "--json"], elsewhere))[
				"demo.doc.doc"
			],
		).toBe("note.md");
		const encore = await w.call(
			["encore", id, "Improve it", "--round", "1", "--json"],
			elsewhere,
		);
		expect(encore.code).toBe(0);
		expect(json(encore).outputs).toEqual({ text: "first" });
	});

	test.each([
		{
			shape: "a list appended across layers",
			schema: "List(Markdown())",
			user: "[first.md]",
			workspace: "!append [second.md]",
			files: "inputs.docs",
			expected: "user first|workspace second",
		},
		{
			shape: "a Struct split across layers",
			schema: "Struct({ first: Markdown(), second: Markdown() })",
			user: "{ first: first.md }",
			workspace: "{ second: second.md }",
			files: "[inputs.docs.first, inputs.docs.second]",
			expected: "user first|workspace second",
		},
		{
			shape: "a scalar merged into a list",
			schema: "List(Markdown())",
			user: "first.md",
			workspace: "!append [second.md]",
			files: "inputs.docs",
			expected: "user first|workspace second",
		},
	])(
		"perform and encore resolve each file against its recorded layer for $shape",
		async (scenario) => {
			const w = await world();
			const source = join(await scratch(), "index.ts");
			await Bun.write(
				source,
				`import { readFileSync } from "node:fs";
import { code, composition, Int, List, Markdown, Struct, Text } from "@maestro/sdk";
export function readDocs(inputs, ctx) {
	return { text: ${scenario.files}.map((ref) => readFileSync(ctx.path(ref), "utf8")).join("|") };
}
export const docs = composition("docs", {
	pack: "demo", examples: [{}],
	params: { docs: ${scenario.schema}, round: Int({ default: 0 }) },
}, ({ docs }) => code(readDocs, { in: { docs }, out: { text: Text() } }));
`,
			);
			await packOf(source, w.pack);
			const user = join(w.env.XDG_CONFIG_HOME, "maestro");
			await Bun.write(
				join(user, "config.yaml"),
				`demo:\n  docs:\n    docs: ${scenario.user}\n`,
			);
			await Bun.write(
				join(w.cwd, ".maestro/config.yaml"),
				`packs: [${w.pack}]\ndemo:\n  docs:\n    docs: ${scenario.workspace}\n`,
			);
			await Bun.write(join(user, "first.md"), "user first");
			await Bun.write(join(user, "second.md"), "user second");
			await Bun.write(join(w.cwd, "first.md"), "workspace first");
			await Bun.write(join(w.cwd, "second.md"), "workspace second");
			const performed = await w.call(["perform", "demo.docs", "--json"], {
				hosts: [],
			});
			expect(performed.code).toBe(0);
			expect(json(performed).outputs).toEqual({ text: scenario.expected });
			await Bun.write(join(user, "first.md"), "user first anew");
			await Bun.write(join(w.cwd, "second.md"), "workspace second anew");
			await rm(join(user, "config.yaml"));
			await rm(join(w.cwd, ".maestro/config.yaml"));
			const outside = await scratch();
			await Bun.write(join(outside, "first.md"), "outside first");
			await Bun.write(join(outside, "second.md"), "outside second");
			const encore = await w.call(
				["encore", json(performed).id, "Improve it", "--round", "1", "--json"],
				{ cwd: outside, hosts: [] },
			);
			expect(encore.code).toBe(0);
			expect(json(encore).outputs).toEqual({
				text: "user first anew|workspace second anew",
			});
		},
	);

	test("reaches a node as its staged copy, which a resume and an encore read anew, a resume using the copy of one that is gone", async () => {
		const w = await world();
		const spec = join(w.cwd, "spec.md");
		const stop = join(w.root, "stop");
		await Bun.write(spec, "v1");
		await Bun.write(stop, "");
		const id = idOf(
			await w.call(["perform", SPEC, "--spec", "spec.md", "--stop", stop]),
		);
		const hex = new Bun.CryptoHasher("sha256").update("v1").digest("hex");
		const area = join(w.env.XDG_DATA_HOME, "maestro/concerts", id, "artifacts");
		expect(await Bun.file(join(area, hex, "spec.md")).text()).toBe("v1");
		expect(json(await w.call(["ls", id, "read", "--json"]))).toMatchObject({
			status: "ok",
			outputs: { text: "v1" },
		});

		const elsewhere = { cwd: w.root };
		await rm(spec);
		const gone = await w.call(["resume", id], elsewhere);
		expect(gone.err).toStartWith(
			`warning: '${spec}' is gone, so the resume uses the concert's copy of it\nconcert `,
		);
		expect(gone.err).toContain("stopped");

		await Bun.write(spec, "v2");
		await rm(stop);
		const resumed = await w.call(["resume", id], elsewhere);
		expect(resumed).toMatchObject({
			out: "text       v1|v2",
			err: expect.stringContaining("\n  kept from before the edit: read\n"),
		});
		const encore = await w.call(
			["encore", id, "Improve it", "--json"],
			elsewhere,
		);
		expect(json(encore)).toMatchObject({ outputs: { text: "v2|v2" } });
	});

	test("whose file is gone is refused on a resume when another param's file has its name", async () => {
		const w = await world();
		const [spec, items] = ["a/x.json", "b/x.json"].map((f) => join(w.cwd, f));
		const stop = join(w.root, "stop");
		await Bun.write(spec ?? "", "[]");
		await Bun.write(items ?? "", "[]");
		await Bun.write(stop, "");
		const id = idOf(
			await w.call([
				...["perform", SPEC, "--spec", spec ?? "", "--items", items ?? ""],
				...["--stop", stop],
			]),
		);
		await rm(items ?? "");
		const refused = await w.call(["resume", id]);
		expect(refused.code).toBe(2);
		for (const named of ["b/x.json", "readable", "perform"])
			expect(refused.err).toContain(named);
	});

	test.each([
		{ from: "the user config", user: "v1/doc.md", used: true },
		{ from: "the workspace config", workspace: "v1/doc.md", used: true },
		{
			from: "the config, under a -c that names another missing file",
			workspace: "v1/doc.md",
			flags: ["-c", "demo.docs.doc=v2/doc.md"],
			used: false,
		},
		{
			from: "a -c, over a config value of the same name",
			workspace: "v0/doc.md",
			performed: ["-c", "demo.docs.doc=v1/doc.md"],
			used: true,
		},
	])(
		"whose file is gone, from $from, resumes on the copy: $used",
		async ({ user, workspace, performed = [], flags = [], used }) => {
			const w = await world();
			const stop = join(w.root, "stop");
			const source = join(await scratch(), "index.ts");
			await Bun.write(
				source,
				`import { existsSync, readFileSync } from "node:fs";
import { code, composition, Markdown, Text } from "@maestro/sdk";
export function readDoc({ doc }, ctx) {
	if (existsSync(${JSON.stringify(stop)})) throw new Error("stopped");
	return { text: readFileSync(ctx.path(doc), "utf8") };
}
export const docs = composition("docs", { pack: "demo", examples: [{}], params: { doc: Markdown() } }, ({ doc }) =>
	code(readDoc, { in: { doc }, out: { text: Text() } }),
);
`,
			);
			await packOf(source, w.pack);
			const [userDir, workDir] = [
				join(w.env.XDG_CONFIG_HOME, "maestro"),
				w.cwd,
			];
			const section = (doc?: string) =>
				doc ? `demo:\n  docs:\n    doc: ${doc}\n` : "";
			await Bun.write(join(userDir, "config.yaml"), section(user));
			await Bun.write(
				join(workDir, ".maestro/config.yaml"),
				`packs: [${w.pack}]\n${section(workspace)}`,
			);
			const doc = join(user ? userDir : workDir, "v1/doc.md");
			await Bun.write(doc, "v1");
			await Bun.write(stop, "");
			const bare = { hosts: [] };
			const id = idOf(
				await w.call(["perform", "demo.docs", ...performed], bare),
			);
			await rm(doc);
			await rm(stop);
			const resumed = await w.call(["resume", id, ...flags], bare);
			expect(resumed).toMatchObject(
				used
					? { code: 0, out: expect.stringContaining("v1") }
					: { code: 2, err: expect.stringContaining("v2/doc.md'") },
			);
		},
	);

	test("held by a saved IR refuses to perform, sending the caller to the composition file", async () => {
		const w = await world();
		await Bun.write(join(w.cwd, "spec.md"), "v1");
		const out = join(w.root, "spec.json");
		await w.call(["compose", SPEC, "--spec", "spec.md", "--out", out]);
		expect(await w.call(["perform", out])).toMatchObject({
			code: 2,
			err: expect.stringContaining(
				`${out} feeds input 'spec' of node 'read' the file param 'spec.md', which an IR file cannot stage\n  Perform the composition file instead, passing the file to its param`,
			),
		});
	});

	test("held by a group's items in a saved IR refuses to perform, as the transcript holds", async () => {
		const w = await world();
		await Bun.write(join(w.cwd, "a.md"), "v1");
		const out = join(w.cwd, "fan.json");
		await w.call(["compose", FILES, "--docs", "a.md", "--out", out]);
		const refused = await w.callRaw(["perform", "fan.json", "--color"], {
			stderrTerminal: () => ({ columns: 80 }),
		});
		expect(refused.code).toBe(2);
		await transcript(new URL("./transcripts/saved-ir.txt", import.meta.url), [
			{
				name: "maestro perform, a saved IR whose group items hold a param's file",
				columns: 80,
				shown: refused.shown,
			},
		]);
	});

	test("of JsonFile refuses a file that is not JSON at compose", async () => {
		const w = await world();
		await Bun.write(join(w.cwd, "items.json"), "[oops");
		const composed = await w.call([
			"compose",
			SPEC,
			"--spec",
			"items.json",
			"--items",
			"items.json",
		]);
		expect(composed.code).toBe(2);
		expect(composed.err).toContain("--items");
		expect(composed.err).toContain(join(w.cwd, "items.json"));
	});
});
