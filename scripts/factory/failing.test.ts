import { expect, test } from "bun:test";
import { type Failing, failing, NOTIFY_KEY, notifier } from "./failing";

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
