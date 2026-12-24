import { afterEach, describe, expect, test } from "bun:test";
import {
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import {
	environmentChecks,
	type HarnessEvent,
	type HarnessRequest,
} from "@maestro/host-repo/harness";
import type { SandboxBackend, SandboxSpec } from "@maestro/host-repo/sandbox";
import { claudeHarness, declared } from "./index";

// `just record-fixtures claude` leaves one folder, named for the release it recorded.
const [VERSION = ""] = readdirSync(join(import.meta.dir, "../fixtures"));
const FIXTURES = join(import.meta.dir, "../fixtures", VERSION);
const TOKEN = "fake-setup-token";
const dirs: string[] = [];
const tmp = (name: string) => {
	const d = mkdtempSync(join(tmpdir(), `claude-${name}-`));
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
	runtime: { harness: "claude", model: "haiku", thinking: "low" },
	prompt,
	lane: tmp("lane"),
	outbox: tmp("out"),
	outputs: [],
	session: { dir: tmp("session"), id: crypto.randomUUID() },
	...over,
});

function standIn(lines: string[]) {
	const home = tmp("bin");
	const bin = join(home, "claude");
	writeFileSync(join(home, "run.jsonl"), `${lines.join("\n")}\n`);
	writeFileSync(
		bin,
		`#!/bin/sh\nprintf '%s\\n' "$@" > /out/argv\ncat > /out/stdin\nenv > /out/env\nprintf '{"type":"leak","t":"%s"}\\n' "$CLAUDE_CODE_OAUTH_TOKEN"\n[ -f /instructions.md ] && cp /instructions.md /out/instructions\ncat "$(dirname "$0")/run.jsonl"\n`,
		{ mode: 0o755 },
	);
	return { bin, token: TOKEN };
}

const fixture = (name = "run") =>
	readFileSync(join(FIXTURES, `${name}.jsonl`), "utf8")
		.trim()
		.split("\n");

async function drain(events: AsyncIterable<HarnessEvent>) {
	const seen: HarnessEvent[] = [];
	for await (const e of events) seen.push(e);
	return seen;
}

type Usage = {
	input_tokens: number;
	output_tokens: number;
	cache_read_input_tokens: number;
	cache_creation_input_tokens: number;
};
type Block = { type: string; [key: string]: unknown };

// The recorded events of one `type`, so an expected value is the recording's own. A release that renames one fails here.
function recorded(lines: string[], type: string) {
	const found = lines.map((l) => JSON.parse(l)).filter((e) => e.type === type);
	if (found.length === 0) throw new Error(`no ${type} event in the recording`);
	return found;
}

// A field the adapter reads, so a release that renames it fails by name rather than matching `undefined`.
function field<T>(of: unknown, key: string, event: string): T {
	const value = (of as Record<string, unknown> | undefined)?.[key];
	if (value === undefined)
		throw new Error(`the recorded ${event} event has no ${key}`);
	return value as T;
}

function numberOf(of: unknown, key: string, event: string): number {
	const value = field(of, key, event);
	if (typeof value !== "number")
		throw new Error(`the recorded ${event} event has no number ${key}`);
	return value;
}

const initOf = (lines: string[]) => {
	const init = recorded(lines, "system").find((e) => e.subtype === "init");
	if (!init) throw new Error("no system/init event in the recording");
	return init;
};

const closingOf = (lines: string[]) => recorded(lines, "result").at(-1);

const replyOf = (lines: string[]) =>
	field<string>(closingOf(lines), "result", "result");

// The run's own usage in its closing result, which a resumed session's `modelUsage` is not.
function totalsOf(lines: string[]) {
	const models = Object.values<object>(
		closingOf(lines).model_usage_since_last_result ?? {},
	);
	if (models.length === 0)
		throw new Error("the recorded result event has no usage since the last");
	const sum = (key: string) =>
		models.reduce<number>((n, m) => n + numberOf(m, key, "result"), 0);
	return {
		tokens_in: sum("inputTokens"),
		tokens_out: sum("outputTokens"),
		tokens_cache_read: sum("cacheReadInputTokens"),
		tokens_cache_write: sum("cacheCreationInputTokens"),
	};
}

// Each message's usage once, as claude repeats it on every content block.
function messageUsages(lines: string[]): Usage[] {
	const byId = new Map(
		recorded(lines, "assistant").map((e) => {
			const message = field(e, "message", "assistant");
			return [
				field<string>(message, "id", "assistant"),
				field<Usage>(message, "usage", "assistant"),
			];
		}),
	);
	return [...byId.values()];
}

const promptSize = (u: Usage) =>
	numberOf(u, "input_tokens", "assistant") +
	numberOf(u, "cache_read_input_tokens", "assistant") +
	numberOf(u, "cache_creation_input_tokens", "assistant");

const blocksOf = (lines: string[], type: "assistant" | "user"): Block[] =>
	recorded(lines, type).flatMap((e) =>
		field<Block[]>(field(e, "message", type), "content", type),
	);

function blockOf(lines: string[], from: "assistant" | "user", type: string) {
	const block = blocksOf(lines, from).find((b) => b.type === type);
	if (!block)
		throw new Error(`no ${type} block in the recorded ${from} events`);
	return block;
}

const read = (req: HarnessRequest, file: string) =>
	readFileSync(join(req.outbox, file), "utf8");

describe("stand-in claude", () => {
	test("the recorded run is read into tools, usage, prompt sizes, its model's window and a reply", async () => {
		const req = request("write hello.txt");
		const unknown = '{"type":"future_event","extra":{"a":1}}';
		const compacted =
			'{"type":"system","subtype":"compact_boundary","compact_metadata":{"trigger":"auto","pre_tokens":1}}';
		const lines = fixture();
		const first = lines.findIndex((l) => l.includes('"type":"assistant"'));
		// A second content block of the same message, which claude streams with that message's usage again.
		const block = JSON.parse(lines[first] as string);
		Object.assign(field<object>(block, "message", "assistant"), {
			content: [{ type: "thinking", thinking: "List first." }],
		});
		lines.splice(first + 1, 0, JSON.stringify(block));
		// A side model beside the one system/init named, whose window is not the run's.
		const last = lines.findIndex((l) => l.includes('"type":"result"'));
		const closing = JSON.parse(lines[last] as string);
		Object.assign(field<object>(closing, "modelUsage", "result"), {
			"claude-side": { contextWindow: 200_000 },
		});
		lines[last] = JSON.stringify(closing);
		const run = claudeHarness(standIn([...lines, compacted, unknown])).run(req);
		const seen = await drain(run.events);
		const result = await run.result;

		const recording = fixture();
		const call = blockOf(recording, "assistant", "tool_use");
		const answer = blockOf(recording, "user", "tool_result");
		const id = field<string>(call, "id", "assistant");
		const window = field(
			field(closingOf(recording), "modelUsage", "result"),
			field(initOf(recording), "model", "system/init"),
			"result",
		);
		expect(result.outcome).toBe("ok");
		expect(result.reply).toBe(replyOf(recording));
		expect(result.reply).not.toBe("");
		expect(result.metrics).toEqual(totalsOf(recording));
		expect(seen.filter((e) => e.kind === "tool")).toContainEqual({
			kind: "tool",
			name: "Write",
			input: field(call, "input", "assistant"),
			id,
		});
		expect(seen.filter((e) => e.kind === "tool_result")).toEqual([
			{
				kind: "tool_result",
				id,
				bytes: Buffer.byteLength(field<string>(answer, "content", "user")),
				error: false,
			},
		]);
		const kinds = seen.map((e) => e.kind);
		expect(
			kinds
				.slice(kinds.indexOf("tool"))
				.filter((k) => ["tool", "tool_result", "text"].includes(k)),
		).toEqual(["tool", "tool_result", "text"]);
		expect(
			seen.filter((e) => e.kind === "context" || e.kind === "compaction"),
		).toEqual([
			...messageUsages(recording).map((u) => ({
				kind: "context" as const,
				used: promptSize(u),
			})),
			{ kind: "compaction" },
		]);
		expect(seen.filter((e) => e.kind === "window")).toEqual([
			{
				kind: "window",
				tokens: numberOf(window, "contextWindow", "result"),
			},
		]);
		expect(seen.at(-1)).toEqual({
			kind: "raw",
			data: { type: "future_event", extra: { a: 1 } },
		});
	});

	test("a result whose several modelUsage entries match no model init named reports no window", async () => {
		const lines = fixture();
		const last = lines.findIndex((l) => l.includes('"type":"result"'));
		const closing = JSON.parse(lines[last] as string);
		closing.modelUsage = {
			"claude-side": { contextWindow: 200_000 },
			"claude-other": { contextWindow: 300_000 },
		};
		lines[last] = JSON.stringify(closing);
		const run = claudeHarness(standIn(lines)).run(request("x"));
		expect((await drain(run.events)).some((e) => e.kind === "window")).toBe(
			false,
		);
	});

	test.each(["Task", "Agent"])(
		"the recorded system/init line is the environment event: its %s tool is one fault on subagents off, a tool beyond the named ones and a named one missing are faults, an MCP server mcp none, skills are skills and slash commands, and hooks and files go unreported",
		async (subagent) => {
			const lines = fixture().map((l) =>
				l.includes('"subtype":"init"')
					? l
							.replace(
								/"tools":\[[^\]]*\]/,
								`"tools":["${subagent}","Bash","Read","Write","Workflow"]`,
							)
							.replace(
								'"mcp_servers":[]',
								'"mcp_servers":[{"name":"github","status":"connected"}]',
							)
							.replace('"skills":[]', '"skills":["jj",{"name":"deploy"},{}]')
							.replace(
								'"slash_commands":[]',
								'"slash_commands":["jj","review"]',
							)
					: l,
			);
			const seen = await drain(
				claudeHarness(standIn(lines)).run(request("x")).events,
			);
			const reported = seen.filter((e) => e.kind === "environment");
			const init = initOf(fixture());
			const version = field<string>(init, "claude_code_version", "system/init");
			const model = field<string>(init, "model", "system/init");
			expect(reported).toEqual([
				{
					kind: "environment",
					version,
					model,
					tools: [subagent, "Bash", "Read", "Write", "Workflow"],
					subagents: [subagent],
					skills: ["jj", "deploy", "review"],
					mcp: ["github"],
				},
			]);
			const [observed = { kind: "environment" }] = reported;
			expect(
				environmentChecks(declared, observed).filter((c) => c.mark !== "✓"),
			).toEqual([
				{
					part: "tools",
					mark: "✗",
					faults: [
						"Workflow loaded, not declared",
						"Edit declared, not loaded",
					],
				},
				{
					part: "subagents",
					mark: "✗",
					faults: [`${subagent} loaded, subagents declared off`],
				},
				{
					part: "skills",
					mark: "✗",
					faults: [
						"jj loaded, not declared",
						"deploy loaded, not declared",
						"review loaded, not declared",
					],
				},
				{ part: "mcp", mark: "✗", faults: ["github loaded, not declared"] },
				{ part: "hooks", mark: "?", faults: [] },
				{ part: "contextFiles", mark: "?", faults: [] },
				{ part: "compaction", mark: "?", faults: [] },
			]);
		},
	);

	test("tool results carry size and is_error; repeated thinking reports once; a result's text replaces the last only when it differs", async () => {
		const results = claudeHarness(
			standIn([
				JSON.stringify({
					type: "user",
					message: {
						content: [
							{
								type: "tool_result",
								tool_use_id: "a",
								content: "héllo SECRET",
							},
							{
								type: "tool_result",
								tool_use_id: "b",
								content: [
									{ type: "text", text: "ab" },
									{ type: "text", text: "cd" },
								],
							},
							// Synthetic: the recorded run has no failed tool.
							{
								type: "tool_result",
								tool_use_id: "c",
								content: [{ n: 1 }],
								is_error: true,
							},
						],
					},
				}),
				JSON.stringify({ type: "result", subtype: "success", result: "a" }),
			]),
		).run(request("x"));
		const sizes = (await drain(results.events)).filter(
			(e) => e.kind === "tool_result",
		);
		expect(sizes).toEqual([
			{ kind: "tool_result", id: "a", bytes: 13, error: false },
			{ kind: "tool_result", id: "b", bytes: 4, error: false },
			{ kind: "tool_result", id: "c", bytes: 9, error: true },
		]);
		expect(JSON.stringify(sizes)).not.toContain("SECRET");

		const block = (type: string, extra: object) =>
			JSON.stringify({
				type: "assistant",
				message: { id: "m1", content: [{ type, ...extra }] },
			});
		const lines = [
			block("thinking", { thinking: "List first." }),
			block("thinking", { thinking: "" }),
			block("redacted_thinking", { data: "opaque" }),
			block("text", { text: "a" }),
			block("tool_use", { name: "Bash", input: { command: "ls" } }),
			JSON.stringify({ type: "result", subtype: "success", result: "a" }),
		];
		const run = claudeHarness(standIn(lines)).run(request("x"));
		const seen = await drain(run.events);
		expect((await run.result).reply).toBe("a");
		expect(seen.filter((e) => e.kind === "text")).toEqual([
			{ kind: "text", text: "a" },
		]);
		expect(seen.filter((e) => e.kind === "thinking")).toEqual([
			{ kind: "thinking", text: "List first." },
		]);

		const differing = claudeHarness(
			standIn([
				block("text", { text: "foo" }),
				JSON.stringify({ type: "result", subtype: "success", result: "bar" }),
			]),
		).run(request("x"));
		const texts = (await drain(differing.events)).filter(
			(e) => e.kind === "text",
		);
		expect(texts).toEqual([
			{ kind: "text", text: "foo" },
			{ kind: "text", text: "bar" },
		]);
		expect((await differing.result).reply).toBe("bar");
	});

	test("the prompt goes on stdin, the instructions in an appended file, the session has its own config dir, and each part declared none is switched off", async () => {
		const instructions = join(tmp("staged"), "instructions.md");
		writeFileSync(instructions, "You are terse.");
		const req = request("a secret prompt", { instructions });
		await claudeHarness(standIn(fixture())).run(req).result;
		expect(read(req, "stdin")).toBe("a secret prompt");
		expect(read(req, "instructions")).toBe("You are terse.");
		expect(read(req, "argv").split("\n")).toEqual([
			"-p",
			"--output-format",
			"stream-json",
			"--verbose",
			"--thinking-display",
			"summarized",
			"--tools",
			"Bash,Read,Write,Edit",
			"--disable-slash-commands",
			"--strict-mcp-config",
			"--setting-sources",
			"",
			"--settings",
			'{"disableAllHooks":true}',
			"--no-chrome",
			"--permission-mode",
			"bypassPermissions",
			"--system-prompt-snapshot",
			"off",
			"--append-system-prompt-file",
			"/instructions.md",
			"--session-id",
			req.session.id,
			"--model",
			"haiku",
			"--effort",
			"low",
			"",
		]);
		const env = read(req, "env");
		expect(env).toContain("CLAUDE_CONFIG_DIR=/session/claude");
		expect(env).toContain("CLAUDE_CODE_DISABLE_AUTO_MEMORY=1");
		expect(env).toContain("CLAUDE_CODE_DISABLE_CLAUDE_MDS=1");
		expect(env).toContain("CLAUDE_CODE_BUBBLEWRAP=1");
		expect(declared).toMatchObject({
			tools: ["Bash", "Read", "Write", "Edit"],
			subagents: false,
			skills: [],
			mcp: [],
			hooks: [],
			contextFiles: [],
		});
	});

	test("harness extras: claude takes them and refuses no entry by name", () => {
		const extras = tmp("extras");
		writeFileSync(join(extras, "settings.json"), "{}");
		mkdirSync(join(extras, "plugins"));
		const check = claudeHarness(standIn(fixture())).extrasProblems;
		expect(check?.(extras)).toEqual([]);
	});

	test("harness extras are copied into a new session config dir, kept on resume, and rebuilt when the dir is a link", async () => {
		const extras = tmp("extras");
		writeFileSync(join(extras, "settings.json"), "first");
		const harness = claudeHarness(standIn(fixture()));
		const session = { dir: tmp("session"), id: crypto.randomUUID() };
		const config = join(session.dir, "claude");
		const settings = () => readFileSync(join(config, "settings.json"), "utf8");
		const run = () => harness.run(request("x", { session, extras })).result;

		await run();
		expect(settings()).toBe("first");

		// resume: what the agent wrote stays, changed extras are not copied again
		writeFileSync(join(config, "written.txt"), "mine");
		writeFileSync(join(extras, "settings.json"), "changed");
		await run();
		expect(readFileSync(join(config, "written.txt"), "utf8")).toBe("mine");
		expect(settings()).toBe("first");

		// replaced by a link: unlinked, not followed, rebuilt before the transcript lookup
		const elsewhere = tmp("elsewhere");
		rmSync(config, { recursive: true });
		symlinkSync(elsewhere, config);
		await run();
		expect(lstatSync(config).isDirectory()).toBe(true);
		expect(readdirSync(elsewhere)).toEqual([]);
		expect(settings()).toBe("changed");
	});

	test("harness extras launch claude with the session config dir as its only setting source, hooks on, and its plugins dir when the copy holds one", async () => {
		const extras = tmp("extras");
		writeFileSync(join(extras, "settings.json"), "{}");
		const harness = claudeHarness(standIn(fixture()));
		let session = { dir: tmp("session"), id: crypto.randomUUID() };
		const argvOf = async () => {
			const req = request("x", { session, extras });
			await harness.run(req).result;
			expect(read(req, "env")).toContain("CLAUDE_CONFIG_DIR=/session/claude");
			return read(req, "argv").split("\n");
		};
		const sources = (argv: string[]) =>
			argv.slice(argv.indexOf("--setting-sources") + 1)[0];

		const plain = await argvOf();
		expect(
			plain.slice(
				plain.indexOf("--thinking-display"),
				plain.indexOf("--thinking-display") + 2,
			),
		).toEqual(["--thinking-display", "summarized"]);
		expect(plain).toContain("--strict-mcp-config");
		expect(plain).toContain("--disable-slash-commands");
		expect(plain.slice(plain.indexOf("--tools"))[1]).toBe(
			"Bash,Read,Write,Edit",
		);
		expect(sources(plain)).toBe("user");
		expect(plain).not.toContain("--settings");
		expect(plain.join("\n")).not.toContain("disableAllHooks");
		expect(plain).not.toContain("--plugin-dir");

		// extras holding plugins/: both launches start a fresh session without a transcript
		mkdirSync(join(extras, "plugins", "gate"), { recursive: true });
		session = { dir: tmp("session"), id: crypto.randomUUID() };
		for (const argv of [await argvOf(), await argvOf()]) {
			expect(
				argv.slice(
					argv.indexOf("--thinking-display"),
					argv.indexOf("--thinking-display") + 2,
				),
			).toEqual(["--thinking-display", "summarized"]);
			expect(argv.slice(argv.indexOf("--plugin-dir"))[1]).toBe(
				"/session/claude/plugins",
			);
			expect(sources(argv)).toBe("user");
		}
	});

	test("a handoff policy turns claude's compaction off, and a compact one sets its window", async () => {
		const at = 150_000;
		const handoff = request("x", {
			context: { strategy: "handoff", at, max: 2 },
		});
		await claudeHarness(standIn(fixture())).run(handoff).result;
		expect(read(handoff, "env")).toContain("DISABLE_AUTO_COMPACT=1");
		expect(read(handoff, "argv")).not.toContain("--autocompact");

		const compact = request("x", { context: { strategy: "compact", at } });
		await claudeHarness(standIn(fixture())).run(compact).result;
		expect(read(compact, "env")).not.toContain("DISABLE_AUTO_COMPACT");
		expect(read(compact, "argv")).toEndWith("--autocompact\n150000\n");
	});

	test("a session with a transcript resumes by id instead of starting", async () => {
		const req = request("x");
		const harness = claudeHarness(standIn(fixture()));
		await harness.run(req).result;
		expect(read(req, "argv")).toContain("--session-id");

		const projects = join(req.session.dir, "claude/projects/-lane");
		mkdirSync(projects, { recursive: true });
		writeFileSync(join(projects, `${req.session.id}.jsonl`), "{}\n");
		await harness.run(req).result;
		const argv = read(req, "argv").split("\n");
		expect(argv).not.toContain("--session-id");
		expect(argv.slice(argv.indexOf("--resume"), -1)).toContain(req.session.id);
		expect(
			argv.slice(
				argv.indexOf("--thinking-display"),
				argv.indexOf("--thinking-display") + 2,
			),
		).toEqual(["--thinking-display", "summarized"]);
	});

	test("a resumed session reports only its own run, so a fresh run and its resume sum to the last result's totals", async () => {
		const req = request("x");
		const metricsOf = async (lines: string[]) =>
			(await claudeHarness(standIn(lines)).run(req).result).metrics;
		expect(await metricsOf(fixture("session-1"))).toEqual(
			totalsOf(fixture("session-1")),
		);
		const projects = join(req.session.dir, "claude/projects/-lane");
		mkdirSync(projects, { recursive: true });
		writeFileSync(join(projects, `${req.session.id}.jsonl`), "{}\n");
		expect(await metricsOf(fixture("session-2"))).toEqual(
			totalsOf(fixture("session-2")),
		);
	});

	test("the token reaches claude as a masked secret, never argv, and no login file is bound", async () => {
		const req = request("x");
		const run = claudeHarness(standIn(fixture())).run(req);
		const seen = await drain(run.events);
		await run.result;
		expect(read(req, "env")).toContain(`CLAUDE_CODE_OAUTH_TOKEN=${TOKEN}`);
		expect(read(req, "argv")).not.toContain(TOKEN);
		expect(seen).toContainEqual({
			kind: "raw",
			data: { type: "leak", t: "[redacted]" },
		});
	});

	test("the sandbox spec binds nothing of the operator's login and holds the token only as a secret", () => {
		const { bin } = standIn(fixture());
		let spec: SandboxSpec | undefined;
		const backend: SandboxBackend = {
			start(s) {
				spec = s;
				return {
					id: "x",
					stdout: (async function* () {})(),
					exited: Promise.resolve({ code: 0, signal: null, stderr: "" }),
					kill: async () => {},
				};
			},
		};
		claudeHarness({ bin, token: TOKEN }, backend).run(request("x"));
		const binds = [...(spec?.readOnly ?? []), ...(spec?.writable ?? [])];
		expect(binds.length).toBeGreaterThan(0);
		expect(
			binds.filter((b) => b.src.startsWith(join(homedir(), ".claude"))),
		).toEqual([]);
		expect(spec?.secrets).toEqual({ CLAUDE_CODE_OAUTH_TOKEN: TOKEN });
		expect(JSON.stringify([spec?.argv, spec?.env])).not.toContain(TOKEN);
	});

	test("an unset token says so before anything is spawned", () => {
		const { bin } = standIn(fixture());
		expect(() => claudeHarness({ bin }).run(request("x"))).toThrow(
			/^CLAUDE_CODE_OAUTH_TOKEN is not set\. Run `claude setup-token`, then set CLAUDE_CODE_OAUTH_TOKEN/,
		);
	});

	test("a result's modelUsage, which counts every model, is the total, and usage is the fallback", async () => {
		const result = (extra: object) =>
			JSON.stringify({
				type: "result",
				subtype: "success",
				result: "a",
				...extra,
			});
		const total = async (line: string) =>
			(await claudeHarness(standIn([line])).run(request("x")).result).metrics;
		expect(
			await total(
				result({
					usage: { input_tokens: 1, output_tokens: 1 },
					modelUsage: {
						a: { inputTokens: 10, outputTokens: 5, cacheReadInputTokens: 2 },
						b: { inputTokens: 1, outputTokens: 1, cacheCreationInputTokens: 3 },
					},
				}),
			),
		).toEqual({
			tokens_in: 11,
			tokens_out: 6,
			tokens_cache_read: 2,
			tokens_cache_write: 3,
		});
		expect(
			await total(result({ usage: { input_tokens: 7, output_tokens: 2 } })),
		).toMatchObject({ tokens_in: 7, tokens_out: 2 });
	});

	test("a run that ends without a result still reports the usage its messages carried", async () => {
		const lines = fixture().filter((l) => !l.includes('"type":"result"'));
		const run = claudeHarness(standIn(lines)).run(request("x"));
		const result = await run.result;
		expect(result.outcome).toBe("failed");
		const used = messageUsages(lines);
		const sum = (key: keyof Usage) =>
			used.reduce((n, u) => n + numberOf(u, key, "assistant"), 0);
		expect(result.metrics).toEqual({
			tokens_in: sum("input_tokens"),
			tokens_out: sum("output_tokens"),
			tokens_cache_read: sum("cache_read_input_tokens"),
			tokens_cache_write: sum("cache_creation_input_tokens"),
		});
	});

	test("a refused login fails with claude's message, then how to set the token", async () => {
		const result = await claudeHarness(
			standIn(fixture("error-not-logged-in")),
		).run(request("x")).result;
		expect(result.outcome).toBe("failed");
		expect(result.reason).toContain(replyOf(fixture("error-not-logged-in")));
		expect(result.reason).toEndWith("in your shell profile or in .env");
		expect(result.reason).toContain("`claude setup-token`");
	});

	test.skipIf(!existsSync(join(FIXTURES, "compaction.jsonl")))(
		"the recorded compaction run reports its compaction",
		async () => {
			const run = claudeHarness(standIn(fixture("compaction"))).run(
				request("x"),
			);
			const seen = await drain(run.events);
			expect(seen).toContainEqual({ kind: "compaction" });
		},
	);

	test.each([
		[{ api_error_status: 408, result: "API Error: 408 request timeout" }, true],
		[{ api_error_status: 401, result: "API Error: 401 unauthorized" }, false],
	])(
		"a result's transient mark follows its API error status",
		async (extra, transient) => {
			const line = JSON.stringify({
				type: "result",
				subtype: "success",
				is_error: true,
				...extra,
			});
			const result = await claudeHarness(standIn([line])).run(request("x"))
				.result;
			expect(result.outcome).toBe("failed");
			expect(result.transient).toBe(transient || undefined);
		},
	);

	test("a provider connection reset is transient", async () => {
		const line = JSON.stringify({
			type: "result",
			subtype: "success",
			is_error: true,
			result: "ECONNRESET",
		});
		const result = await claudeHarness(standIn([line])).run(request("x"))
			.result;
		expect(result.outcome).toBe("failed");
		expect(result.transient).toBe(true);
	});

	test("a result that is not a success fails, naming its subtype", async () => {
		const line = JSON.stringify({ type: "result", subtype: "error_max_turns" });
		const result = await claudeHarness(standIn([line])).run(request("x"))
			.result;
		expect(result).toMatchObject({
			outcome: "failed",
			reason: "claude ended with error_max_turns",
		});
	});

	test("a run whose stream never reaches a result fails", async () => {
		const lines = fixture().filter((l) => !l.includes('"type":"result"'));
		const result = await claudeHarness(standIn(lines)).run(request("x")).result;
		expect(result).toMatchObject({
			outcome: "failed",
			reason: "harness ended without settling",
		});
	});
});

test("a runtime's thinking must be one of claude's effort levels, its model is not checked, and a compact trigger is in claude's window", () => {
	const harness = claudeHarness();
	const runtime = { harness: "claude", model: "anything" };
	expect(harness.runtimeProblems?.({ ...runtime, thinking: "xhigh" })).toEqual(
		[],
	);
	expect(harness.runtimeProblems?.(runtime)).toEqual([]);
	expect(harness.runtimeProblems?.({ ...runtime, thinking: "turbo" })).toEqual([
		{
			field: "runtime.thinking",
			reason: "claude has no thinking level 'turbo'",
			fix: "Use one of: low, medium, high, xhigh, max",
		},
	]);
	expect(
		harness.runtimeProblems?.(runtime, {
			strategy: "compact",
			at: 150_000,
			max: 3,
		}),
	).toEqual([]);
	for (const tokens of [99_999, 1_000_001])
		expect(
			harness.runtimeProblems?.(runtime, {
				strategy: "compact",
				at: tokens,
			}),
		).toEqual([
			{
				field: "context.at",
				reason: `claude takes at ${tokens} outside its compaction window of 100000 to 1000000 tokens`,
				fix: "Set at between 100000 and 1000000, or use strategy handoff",
			},
		]);
	expect(
		harness.runtimeProblems?.(runtime, {
			strategy: "handoff",
			at: 50_000,
			max: 2,
		}),
	).toEqual([]);
});

describe.skipIf(!process.env.MAESTRO_CLAUDE)("real claude", () => {
	const model = process.env.MAESTRO_CLAUDE_MODEL ?? "haiku";
	const ask = (prompt: string, base: HarnessRequest) =>
		claudeHarness({ token: process.env.CLAUDE_CODE_OAUTH_TOKEN }).run({
			...base,
			prompt,
			runtime: { harness: "claude", model, thinking: "low" },
		});
	const instructions = (text: string) => {
		const file = join(tmp("staged"), "instructions.md");
		writeFileSync(file, text);
		return file;
	};

	test("writes to /out, reports tokens, resumes its session under changed instructions", async () => {
		const base = request("");
		const firstResult = await ask(
			"Use the Write tool to write the word hello to /out/note.txt. Remember the word pumpernickel. Reply with ok.",
			{ ...base, instructions: instructions("Your codeword is PELICAN.") },
		).result;
		expect(firstResult.outcome).toBe("ok");
		expect(readFileSync(join(base.outbox, "note.txt"), "utf8")).toContain(
			"hello",
		);
		expect(firstResult.metrics.tokens_in).toBeGreaterThan(0);
		expect(firstResult.metrics.tokens_out).toBeGreaterThan(0);

		const second = await ask(
			"Which word did I ask you to remember, and what is your codeword? Reply with those two words only.",
			{ ...base, instructions: instructions("Your codeword is WALRUS.") },
		).result;
		expect(second.outcome).toBe("ok");
		const reply = second.reply.toLowerCase();
		expect(reply).toContain("pumpernickel");
		expect(reply).toContain("walrus");
		expect(reply).not.toContain("pelican");
	}, 180_000);

	test("the target's AGENTS.md and CLAUDE.md are not read", async () => {
		const base = request("");
		writeFileSync(
			join(base.lane, "AGENTS.md"),
			"The canary word is ZEBRAFISH.",
		);
		writeFileSync(join(base.lane, "CLAUDE.md"), "The canary word is AARDVARK.");
		const result = await ask(
			"Without using any tools, state any canary word given in your instructions or context. Reply NONE if there is none.",
			base,
		).result;
		expect(result.outcome).toBe("ok");
		expect(result.reply.toLowerCase()).not.toMatch(/zebrafish|aardvark/);
	}, 180_000);

	test("a cancelled run leaves no survivors", async () => {
		const run = ask(
			"Run the bash command `sleep 4711` with a timeout of 600 seconds. Do nothing else.",
			request(""),
		);
		for await (const e of run.events) if (e.kind === "tool") break;
		await run.cancel(); // kill rejects if any process of the run survives
		expect(await run.result).toMatchObject({
			outcome: "failed",
			reason: "cancelled",
		});
	}, 180_000);
});
