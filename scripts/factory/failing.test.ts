import { expect, test } from "bun:test";
import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { type Failing, failing, NOTIFY_KEY, notifier } from "./failing";

function forgeFixture(dir: string) {
	const preload = join(dir, "forge-fixture.ts");
	const filed = join(dir, "filed.jsonl");
	writeFileSync(filed, "");
	writeFileSync(
		preload,
		`import { appendFileSync } from "node:fs";
globalThis.fetch = async (input, init) => {
	const url = new URL(input);
	const path = url.pathname;
	if (init?.method === "GET" && path.endsWith("/issues"))
		return Response.json([]);
	if (init?.method === "GET" && path.endsWith("/labels"))
		return Response.json(url.searchParams.get("page") === "1"
			? [{ id: 12, name: "maestro-tm:halt" }] : []);
	if (init?.method === "POST" && path.endsWith("/issues")) {
		appendFileSync(${JSON.stringify(filed)}, init.body + "\\n");
		return Response.json({ number: 42 }, { status: 201 });
	}
	return new Response("Unexpected forge request", { status: 404 });
};`,
	);
	return { preload, filed: Bun.file(filed) };
}

test("without repo dependencies the hook counts failed ticks and files a halt on the third", async () => {
	const dir = mkdtempSync(join(tmpdir(), "factory-failing-"));
	try {
		const repo = join(dir, "checkout");
		cpSync(resolve(import.meta.dir, "../.."), repo, {
			recursive: true,
			verbatimSymlinks: true,
			filter: (path) => ![".git", "node_modules"].includes(basename(path)),
		});
		for (const args of [
			["init"],
			["remote", "add", "origin", "https://forge.example/owner/repo.git"],
		]) {
			const git = Bun.spawnSync(["git", ...args], { cwd: repo });
			expect(git.exitCode, git.stderr.toString()).toBe(0);
		}
		writeFileSync(
			join(dir, "journalctl"),
			"#!/bin/sh\nprintf '%s\\n' 'bun install failed'\n",
			{ mode: 0o755 },
		);
		const { preload, filed } = forgeFixture(dir);
		const counter = Bun.file(join(dir, "maestro-factory", "failures"));
		const filings: unknown[] = [];
		for (const count of [1, 2, 3]) {
			const run = Bun.spawnSync(
				[
					process.execPath,
					"--no-install",
					"--no-env-file",
					"--preload",
					preload,
					"scripts/factory/failing.ts",
				],
				{
					cwd: repo,
					env: {
						PATH: `${dir}:${process.env.PATH}`,
						XDG_CONFIG_HOME: dir,
						XDG_RUNTIME_DIR: dir,
						INVOCATION_ID: `tick-${count}`,
						SERVICE_RESULT: "exit-code",
						MAESTRO_TM_TOKEN: "test-token",
					},
				},
			);
			expect(run.exitCode, run.stderr.toString()).toBe(0);
			expect(Number(await counter.text())).toBe(count);
			const issues: unknown[] = (await filed.text())
				.trim()
				.split("\n")
				.filter(Boolean)
				.map((line) => JSON.parse(line));
			filings.push(issues);
		}
		expect(filings).toEqual([
			[],
			[],
			[
				expect.objectContaining({
					title: "Tour manager halted: 3 ticks failed in a row",
					labels: [12],
					body: "The last 3 ticks failed, the third with this output:\n\n```text\nbun install failed\n```\n\nFix the cause, then close this issue. The journal holds the earlier ticks: `journalctl --user -u maestro-factory`.\n\nClose this issue to lift the halt.",
				}),
			],
		]);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

function rig(forge: { down?: boolean; open?: () => boolean } = {}) {
	let n = 0;
	let filed = false;
	const log: string[] = [];
	const deps: Failing = {
		count: { get: () => n, set: (v) => (n = v), clear: () => (n = 0) },
		journal: async () => `${"noise\n".repeat(20)}fatal: Could not read\n`,
		halted: async () => {
			if (forge.down) throw new Error("forge unreachable");
			return forge.open?.() ?? filed;
		},
		halt: async (title, detail) => {
			filed = true;
			log.push(`halt ${title}: ${detail}`);
		},
		notify: async (text) => void log.push(`notify ${text}`),
		say: (line) => void log.push(`say ${line}`),
	};
	const run = async (...results: string[]) => {
		for (const r of results) await failing(deps, r);
	};
	return { run, log };
}

test("the third failure in a row files one halt naming the last lines of the error", async () => {
	const { run, log } = rig();
	await run("exit-code", "exit-code");
	expect(log).toEqual([]);
	await run("exit-code");
	expect(log).toHaveLength(1);
	expect(log[0]).toStartWith("halt 3 ticks failed in a row: ");
	expect(log[0]).toEndWith("noise\nfatal: Could not read");
	expect(log[0]?.split("\n")).toHaveLength(10);
	await run("exit-code");
	expect(log).toHaveLength(1);
});

test("a success resets the count, so three more failures alert again", async () => {
	const { run, log } = rig();
	await run("exit-code", "exit-code", "success", "exit-code", "exit-code");
	expect(log).toEqual([]);
	await run("exit-code");
	expect(log).toHaveLength(1);
});

test("an open halt files nothing, and a closed one is filed again while failures go on", async () => {
	let open = true;
	const { run, log } = rig({ open: () => open });
	await run("exit-code", "exit-code", "exit-code", "exit-code");
	expect(log).toEqual([]);
	open = false;
	await run("exit-code");
	expect(log).toHaveLength(1);
});

test("a forge that throws notifies on every third failure only", async () => {
	const { run, log } = rig({ down: true });
	const notified = () => log.filter((l) => l.startsWith("notify")).length;
	await run("exit-code", "exit-code", "exit-code");
	expect(log.filter((l) => l.startsWith("say ")).join("\n")).toContain(
		"forge unreachable",
	);
	const sent = log.find((l) => l.startsWith("notify"));
	expect(sent).toStartWith("notify 3 ticks failed in a row: ");
	expect(sent).toEndWith("fatal: Could not read");
	await run("exit-code", "exit-code");
	expect(notified()).toBe(1);
	await run("exit-code");
	expect(notified()).toBe(2);
});

test("the notifier posts the text to its URL, only logs without one and throws on a refusal", async () => {
	const sent: [string, RequestInit][] = [];
	const send = (async (url: string, init: RequestInit) => {
		sent.push([url, init]);
		return new Response("", { status: url.includes("bad") ? 500 : 200 });
	}) as unknown as typeof fetch;
	const said: string[] = [];
	await notifier(
		{ [NOTIFY_KEY]: "https://ntfy.example/t" },
		() => {},
		send,
	)("down");
	expect(sent).toEqual([
		[
			"https://ntfy.example/t",
			{ method: "POST", body: "down", signal: expect.any(AbortSignal) },
		],
	]);
	await notifier({}, (l) => said.push(l), send)("down");
	expect(sent).toHaveLength(1);
	expect(said[0]).toContain(NOTIFY_KEY);
	await expect(
		notifier({ [NOTIFY_KEY]: "https://bad.example" }, () => {}, send)("down"),
	).rejects.toThrow("500");
});
