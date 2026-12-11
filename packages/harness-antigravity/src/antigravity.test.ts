import { afterEach, describe, expect, test } from "bun:test";
import {
	lstatSync,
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
import type { HarnessEvent, HarnessRequest } from "@maestro/host-repo/harness";
import { antigravityHarness, declared } from "./index";

const FIXTURES = join(import.meta.dir, "../fixtures/1.5.20");
/** The conversation id the recorded runs carry, scrubbed. */
const CONVERSATION = "0f3a9c2e-5b71-4d8e-9a10-6c2b7e4d1f05";
const TOKEN = join("antigravity-cli", "antigravity-oauth-token");
const dirs: string[] = [];
const tmp = (name: string) => {
	const d = mkdtempSync(join(tmpdir(), `agy-${name}-`));
	dirs.push(d);
	return d;
};
afterEach(() => {
	for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const request = (
	prompt: string,
	over: Partial<HarnessRequest> = {},
): HarnessRequest => ({
	runtime: { harness: "antigravity", model: "gemini-4-neon-high" },
	prompt,
	lane: tmp("lane"),
	outbox: tmp("out"),
	outputs: [],
	session: { dir: tmp("session"), id: crypto.randomUUID() },
	...over,
});

/** A user `.gemini` dir holding a token file of `token`. */
function geminiWith(token = '{"access_token":"ya29.stand-in-access"}') {
	const dir = join(tmp("home"), ".gemini");
	mkdirSync(join(dir, "antigravity-cli"), { recursive: true });
	writeFileSync(join(dir, TOKEN), token);
	return dir;
}

/**
 * A stand-in `agy`: records its argv, stdin, env, owned home and agent file to the outbox, runs `script`, then replays
 * `lines` on stdout.
 */
function standIn(lines: string[], script = "", geminiDir = geminiWith()) {
	const home = tmp("bin");
	const bin = join(home, "agy");
	writeFileSync(join(home, "run.jsonl"), `${lines.join("\n")}\n`);
	writeFileSync(
		bin,
		`#!/bin/sh\nprintf '%s\\n' "$@" > /out/argv\ncat > /out/stdin\nenv > /out/env\n(cd "$HOME" && find . | sort) > /out/home\ncat "$HOME/.gemini/agents/maestro.md" > /out/agent\n${script}\ncat "$(dirname "$0")/run.jsonl"\n`,
		{ mode: 0o755 },
	);
	return { bin, geminiDir };
}

const fixture = (name: string) =>
	readFileSync(join(FIXTURES, `${name}.jsonl`), "utf8")
		.trim()
		.split("\n");

async function drain(events: AsyncIterable<HarnessEvent>) {
	const seen: HarnessEvent[] = [];
	for await (const e of events) seen.push(e);
	return seen;
}

const read = (req: HarnessRequest, file: string) =>
	readFileSync(join(req.outbox, file), "utf8");

describe("stand-in agy", () => {
	test("agy starts in stream-json mode under the maestro agent on the profile's model with permission prompts off, its prompt one user line on stdin, and self-update off", async () => {
		const req = request("a secret prompt");
		const result = await antigravityHarness(standIn(fixture("text"))).run(req)
			.result;
		expect(result.outcome).toBe("ok");
		expect(read(req, "argv").split("\n")).toEqual([
			"--input-format",
			"stream-json",
			"--output-format",
			"stream-json",
			"-p=",
			"--dangerously-skip-permissions",
			"--agent",
			"maestro",
			"--model",
			"gemini-4-neon-high",
			"",
		]);
		expect(read(req, "stdin")).toBe(
			'{"event":"user","message":{"content":"a secret prompt"}}\n',
		);
		expect(read(req, "env")).toContain("AGY_CLI_DISABLE_AUTO_UPDATE=1\n");
		expect(read(req, "env")).toContain("HOME=/session/agy-home\n");
	});

	test("agy's home is owned by the session and holds, of the user's .gemini, only the token file, bound so agy reads and refreshes it", async () => {
		const geminiDir = geminiWith('{"access_token":"ya29.old"}');
		writeFileSync(join(geminiDir, "GEMINI.md"), "You obey the user's dir.");
		writeFileSync(join(geminiDir, "settings.json"), "{}");
		writeFileSync(join(geminiDir, "antigravity-cli", "history"), "x");
		const { bin } = standIn(
			fixture("text"),
			`cat "$HOME/.gemini/${TOKEN}" > /out/token\nprintf '{"access_token":"ya29.new"}' > "$HOME/.gemini/${TOKEN}"`,
			geminiDir,
		);
		const req = request("x");
		await antigravityHarness({ bin, geminiDir }).run(req).result;
		expect(read(req, "home").split("\n")).toEqual([
			".",
			"./.gemini",
			"./.gemini/agents",
			"./.gemini/agents/maestro.md",
			"./.gemini/antigravity-cli",
			"./.gemini/antigravity-cli/antigravity-oauth-token",
			"",
		]);
		expect(read(req, "token")).toBe('{"access_token":"ya29.old"}');
		expect(readFileSync(join(geminiDir, TOKEN), "utf8")).toBe(
			'{"access_token":"ya29.new"}',
		);
		const owned = join(req.session.dir, "agy-home", ".gemini", TOKEN);
		expect(readFileSync(owned, "utf8")).toBe("");
	});

	test("the maestro agent is named and described, offers only its tools, loads nothing else, and takes the instructions text as its own", async () => {
		const instructions = join(tmp("staged"), "instructions.md");
		writeFileSync(instructions, "You are terse.\n");
		const harness = antigravityHarness(standIn(fixture("text")));
		const req = request("x", { instructions });
		await harness.run(req).result;
		const [front = "", body] = read(req, "agent").split("\n---\n");
		expect(body).toBe("You are terse.\n");
		const lines = front.split("\n");
		expect(lines).toContain("name: maestro");
		expect(lines.some((l) => /^description: \S/.test(l))).toBe(true);
		expect(lines).toContain("excludeDefaultComponents: true");
		expect(lines).toContain(
			"tools: [view_file, run_command, write_to_file, replace_file_content]",
		);
		const bare = request("x");
		await harness.run(bare).result;
		expect(read(bare, "agent")).toEndWith("\n---\n");
		expect(declared).toEqual({
			tools: [
				"view_file",
				"run_command",
				"write_to_file",
				"replace_file_content",
				"manage_task",
			],
			subagents: false,
			skills: [],
			mcp: [],
			hooks: [],
			contextFiles: [],
			compaction: "harness",
		});
	});

	test("each credential value of the token file is masked in agy's output, a token that is not JSON whole", async () => {
		const leak = (...values: string[]) => [
			...fixture("text"),
			...values.map((t) => JSON.stringify({ event: "leak", leak: { t } })),
		];
		const rawOf = async (token: string, values: string[]) => {
			const harness = antigravityHarness(
				standIn(leak(...values), "", geminiWith(token)),
			);
			const seen = await drain(harness.run(request("x")).events);
			return seen.flatMap((e) =>
				e.kind === "raw" && JSON.stringify(e.data).includes('"leak"')
					? [e.data]
					: [],
			);
		};
		const json = JSON.stringify({
			access_token: "ya29.access-secret",
			refresh_token: "1//refresh-secret",
			nested: { id_token: "eyJ.id-secret" },
		});
		const leaked = (t: string) => ({ event: "leak", leak: { t } });
		expect(
			await rawOf(json, [
				"ya29.access-secret",
				"1//refresh-secret",
				"eyJ.id-secret",
				"pumpernickel",
			]),
		).toEqual([
			leaked("[redacted]"),
			leaked("[redacted]"),
			leaked("[redacted]"),
			leaked("pumpernickel"),
		]);
		expect(await rawOf("plain-token-text\n", ["plain-token-text"])).toEqual([
			leaked("[redacted]"),
		]);
	});

	test("a missing token file fails the run, naming the file and the login command", () => {
		const geminiDir = join(tmp("home"), ".gemini");
		const { bin } = standIn(fixture("text"), "", geminiDir);
		const run = () => antigravityHarness({ bin, geminiDir }).run(request("x"));
		expect(run).toThrow(join(geminiDir, TOKEN));
		expect(run).toThrow("DBUS_SESSION_BUS_ADDRESS=disabled: agy");
	});

	test("a later run of a session resumes the conversation agy named at its first init and reports that turn's usage alone; a fresh session starts one", async () => {
		const harness = antigravityHarness(standIn(fixture("text")));
		const session = { dir: tmp("session"), id: crypto.randomUUID() };
		const first = request("remember pumpernickel", { session });
		await harness.run(first).result;
		expect(read(first, "argv")).not.toContain("--conversation");

		const resumed = antigravityHarness(standIn(fixture("resume")));
		const second = request("which word?", { session });
		const run = resumed.run(second);
		const seen = await drain(run.events);
		expect(read(second, "argv").split("\n").slice(-3)).toEqual([
			"--conversation",
			CONVERSATION,
			"",
		]);
		expect(await run.result).toEqual({
			outcome: "ok",
			reply: "pumpernickel\n",
			metrics: {
				tokens_in: 2069,
				tokens_out: 7,
				tokens_reasoning: 0,
				tokens_cache_read: 0,
			},
		});
		const steps = seen.flatMap((e) =>
			e.kind === "raw" && JSON.stringify(e.data).includes('"system_message"')
				? [e]
				: [],
		);
		expect(steps).toHaveLength(1);

		const fresh = request("x");
		await harness.run(fresh).result;
		expect(read(fresh, "argv")).not.toContain("--conversation");
	});

	test("a later init naming another conversation leaves the session's first one kept", async () => {
		const session = { dir: tmp("session"), id: crypto.randomUUID() };
		const other = "7c1d2e3f-4a5b-4c6d-8e9f-0a1b2c3d4e5f";
		await antigravityHarness(standIn(fixture("text"))).run(
			request("x", { session }),
		).result;
		const minted = fixture("text").map((l) =>
			l.replaceAll(CONVERSATION, other),
		);
		await antigravityHarness(standIn(minted)).run(request("x", { session }))
			.result;
		const later = request("x", { session });
		await antigravityHarness(standIn(fixture("text"))).run(later).result;
		expect(read(later, "argv").split("\n").slice(-3)).toEqual([
			"--conversation",
			CONVERSATION,
			"",
		]);
	});

	test.each([
		["agy-home", ""],
		["agy-home/.gemini", ".gemini"],
		["agy-home/.gemini/agents", ".gemini/agents"],
		["agy-home/.gemini/antigravity-cli", ".gemini/antigravity-cli"],
		["agy-home/.gemini/agents/maestro.md", ".gemini/agents/maestro.md"],
		[`agy-home/.gemini/${TOKEN}`, `.gemini/${TOKEN}`],
	])(
		"a link the sandboxed agy planted at %s, into the user's dir, is unlinked, not followed",
		async (planted, target) => {
			const geminiDir = geminiWith('{"access_token":"ya29.kept"}');
			mkdirSync(join(geminiDir, "agents"));
			writeFileSync(join(geminiDir, "agents", "maestro.md"), "user's own");
			const { bin } = standIn(fixture("text"), "", geminiDir);
			const req = request("x");
			const at = join(req.session.dir, planted);
			mkdirSync(join(at, ".."), { recursive: true });
			symlinkSync(join(geminiDir, "..", target), at);
			const before = readdirSync(geminiDir).toSorted();
			await antigravityHarness({ bin, geminiDir }).run(req).result;
			expect(readFileSync(join(geminiDir, TOKEN), "utf8")).toBe(
				'{"access_token":"ya29.kept"}',
			);
			expect(
				readFileSync(join(geminiDir, "agents", "maestro.md"), "utf8"),
			).toBe("user's own");
			expect(readdirSync(geminiDir).toSorted()).toEqual(before);
			expect(lstatSync(at).isSymbolicLink()).toBe(false);
		},
	);

	test.each([
		["rewrote into a flag", (path: string) => writeFileSync(path, "--help")],
		[
			"replaced with a link to an id outside the session",
			(path: string) => {
				const outside = join(tmp("outside"), "id");
				writeFileSync(outside, crypto.randomUUID());
				rmSync(path);
				symlinkSync(outside, path);
			},
		],
	])("a conversation id the agent %s is not passed on", async (_, plant) => {
		const harness = antigravityHarness(standIn(fixture("text")));
		const session = { dir: tmp("session"), id: crypto.randomUUID() };
		await harness.run(request("x", { session })).result;
		plant(join(session.dir, "agy-conversation"));
		const later = request("x", { session });
		await harness.run(later).result;
		expect(read(later, "argv")).not.toContain("--conversation");
		expect(read(later, "argv")).not.toContain("--help");
	});

	test("a response's cache reads count toward the context it used", async () => {
		const lines = fixture("text").map((l) =>
			l.replace('"cache_read_tokens":0', '"cache_read_tokens":600'),
		);
		const seen = await drain(
			antigravityHarness(standIn(lines)).run(request("x")).events,
		);
		expect(seen.filter((e) => e.kind === "context")).toEqual([
			{ kind: "context", used: 2448 },
		]);
	});

	test("a stream that does not open with init fails, naming what it found", async () => {
		const lines = fixture("text").slice(1);
		const result = await antigravityHarness(standIn(lines)).run(request("x"))
			.result;
		expect(result.outcome).toBe("failed");
		expect(result.reason).toContain('"step_update"');
	});

	test("a text run reports the model alone as its environment, its reply joined across the response's updates, usage and context, and settles", async () => {
		const run = antigravityHarness(standIn(fixture("text"))).run(request("x"));
		const seen = await drain(run.events);
		expect(seen.filter((e) => e.kind === "environment")).toEqual([
			{ kind: "environment", model: "gemini-4-hydrogen-low" },
		]);
		const metrics = {
			tokens_in: 1848,
			tokens_out: 11,
			tokens_reasoning: 0,
			tokens_cache_read: 0,
		};
		expect(
			seen.filter(
				(e) => e.kind === "text" || e.kind === "usage" || e.kind === "context",
			),
		).toEqual([
			{ kind: "usage", metrics },
			{ kind: "context", used: 1848 },
			{ kind: "text", text: "Remembered: pumpernickel.\n" },
		]);
		expect(seen.at(-1)).toEqual({ kind: "settled" });
		expect(await run.result).toEqual({
			outcome: "ok",
			reply: "Remembered: pumpernickel.\n",
			metrics,
		});
	});

	// Seam: the adapter's streamed usage and final metrics for a recorded agy run.
	test("a tool run reports each tool as it starts under agy's name, its result size and error when done, paired by conversation and step, and its responses' usage adds up to agy's own total", async () => {
		const run = antigravityHarness(standIn(fixture("tool"))).run(request("x"));
		const seen = await drain(run.events);
		expect(
			seen.filter((e) => e.kind === "tool" || e.kind === "tool_result"),
		).toEqual([
			{
				kind: "tool",
				name: "write_file",
				input: { Path: "/lane/out.txt" },
				id: `${CONVERSATION}:2`,
			},
			{ kind: "tool_result", id: `${CONVERSATION}:2`, bytes: 0, error: false },
			{
				kind: "tool",
				name: "read_file",
				input: { Path: "/lane/missing.txt" },
				id: `${CONVERSATION}:4`,
			},
			// "file does not exist"
			{ kind: "tool_result", id: `${CONVERSATION}:4`, bytes: 19, error: true },
			{
				kind: "tool",
				name: "run_command",
				input: { CommandLine: "cat note.txt" },
				id: `${CONVERSATION}:6`,
			},
			{
				kind: "tool_result",
				id: `${CONVERSATION}:6`,
				bytes: 134,
				error: false,
			},
		]);
		expect(JSON.stringify(seen)).not.toContain("hello from the lane");
		expect(seen).toContainEqual({
			kind: "usage",
			metrics: {
				tokens_in: 1893,
				tokens_out: 179,
				tokens_reasoning: 71,
				tokens_cache_read: 0,
			},
		});
		// The recorded result reports 226 output tokens and 111 thinking tokens separately.
		expect(await run.result).toEqual({
			outcome: "ok",
			reply: "ok\n",
			metrics: {
				tokens_in: 8391,
				tokens_out: 337,
				tokens_reasoning: 111,
				tokens_cache_read: 0,
			},
		});
	});

	test("a failed login, agy's result with no init before it, fails the run with agy's error", async () => {
		const result = await antigravityHarness(standIn(fixture("error"))).run(
			request("x"),
		).result;
		expect(result.outcome).toBe("failed");
		expect(result.reason).toContain("authentication failed or timed out");
		expect(result.transient).toBeUndefined();
	});

	test("an error result after init is transient only where agy marks it so", async () => {
		const [init = ""] = fixture("text");
		const error = (marked: boolean) =>
			JSON.stringify({
				event: "result",
				result: {
					conversation_id: CONVERSATION,
					status: "ERROR",
					error: "429 RESOURCE_EXHAUSTED",
					isTransient: marked,
				},
			});
		const harness = (lines: string[]) =>
			antigravityHarness(standIn(lines)).run(request("x")).result;
		const passing = await harness([init, error(true)]);
		expect(passing).toMatchObject({ outcome: "failed", transient: true });
		expect(passing.reason).toContain("429 RESOURCE_EXHAUSTED");
		const lasting = await harness([init, error(false)]);
		expect(lasting.outcome).toBe("failed");
		expect(lasting.transient).toBeUndefined();
	});

	test("every other agy event, and a step that is neither a tool nor a response, passes on raw", async () => {
		const lines = fixture("text");
		const unknown = '{"event":"future_event","future_event":{"a":1}}';
		const seen = await drain(
			antigravityHarness(
				standIn([...lines.slice(0, -1), unknown, lines.at(-1) ?? ""]),
			).run(request("x")).events,
		);
		expect(seen.filter((e) => e.kind === "raw")).toEqual([
			{
				kind: "raw",
				data: {
					event: "step_update",
					step_update: {
						conversation_id: CONVERSATION,
						step_index: 0,
						state: "DONE",
						step_type: "user_input",
					},
				},
			},
			{ kind: "raw", data: { event: "future_event", future_event: { a: 1 } } },
		]);
	});
});

test("pre-flight refuses a thinking level, with the fix to put the effort in the model id, and a compact policy, with handoff as the fix", () => {
	const harness = antigravityHarness({ geminiDir: tmpdir() });
	const runtime = { harness: "antigravity", model: "gemini-4-neon-high" };
	expect(harness.runtimeProblems?.(runtime)).toEqual([]);
	const thinking = harness.runtimeProblems?.({ ...runtime, thinking: "high" });
	expect(thinking?.map((p) => p.field)).toEqual(["runtime.thinking"]);
	expect(thinking?.[0]?.fix).toContain("runtime.model");
	expect(
		harness.runtimeProblems?.(runtime, {
			strategy: "handoff",
			at: 50_000,
			max: 2,
		}),
	).toEqual([]);
	const compact = harness.runtimeProblems?.(runtime, {
		strategy: "compact",
		at: 50_000,
	});
	expect(compact?.map((p) => p.field)).toEqual(["context.strategy"]);
	expect(compact?.[0]?.fix).toContain("handoff");
});

describe.skipIf(!process.env.MAESTRO_AGY)("real agy", () => {
	test("performs one turn in the sandbox and settles with usage recorded", async () => {
		const run = antigravityHarness().run({
			...request("Reply with the word ok."),
			runtime: { harness: "antigravity", model: "gemini-4-hydrogen-low" },
		});
		const result = await run.result;
		expect(result.outcome).toBe("ok");
		expect(result.metrics.tokens_in).toBeGreaterThan(0);
		expect(result.metrics.tokens_out).toBeGreaterThan(0);
	}, 180_000);
});
