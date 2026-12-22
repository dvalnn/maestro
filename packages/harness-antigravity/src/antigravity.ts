import {
	existsSync,
	lstatSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import {
	baselineOf,
	type ContextSupport,
	contextProblems,
	finite,
	type Harness,
	type HarnessEvent,
	type HarnessRequest,
	isObject,
	type JsonObject,
	METRIC,
	type Metrics,
	mintOwnedDir,
	type Runtime,
	type RuntimeProblem,
	resolveBin,
	resultBytes,
	SESSION_DIR,
	type SubprocessAdapter,
	subprocessHarness,
} from "@maestro/host-repo/harness";
import type { SandboxBackend } from "@maestro/host-repo/sandbox";

const HARNESS = "antigravity";
const AGY_BIN = "agy";
const AGENT = "maestro";
// The login that writes agy's file token: without a D-Bus session agy keeps its token in a file, not the keyring.
const LOGIN = "DBUS_SESSION_BUS_ADDRESS=disabled: agy";
const GEMINI_DIR = ".gemini";
const TOKEN = join("antigravity-cli", "antigravity-oauth-token");
const AGENTS_DIR = "agents";
// The home maestro owns under the session dir, as `HOME`, since agy keeps all its state under `$HOME/.gemini`. It is
// kept across the session's runs, so `--conversation` finds what the run before left.
const SESSION_HOME = "agy-home";
const CONVERSATION_FILE = "agy-conversation";
// A conversation id as agy mints it; anything else in the kept file is ignored, so it never becomes a flag.
const CONVERSATION_ID = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

// The tools the agent file names; agy adds `manage_task` to them, to list and kill what `run_command` starts.
const AGENT_TOOLS = [
	"view_file",
	"run_command",
	"write_to_file",
	"replace_file_content",
];
const AGENT_ARGV = ["--agent", AGENT];

// `excludeDefaultComponents` in the agent file is what keeps every empty part below empty; `--agent` only selects that
// file.
const BASELINE = baselineOf({
	tools: { declared: [...AGENT_TOOLS, "manage_task"], argv: AGENT_ARGV },
	subagents: { declared: false, argv: AGENT_ARGV },
	skills: { declared: [], argv: AGENT_ARGV },
	mcp: { declared: [], argv: AGENT_ARGV },
	hooks: { declared: [], argv: AGENT_ARGV },
	contextFiles: { declared: [], argv: AGENT_ARGV },
});

export const declared = BASELINE.declared;

const CONTEXT_SUPPORT: ContextSupport = { compactions: false, compact: false };

export type AntigravityOptions = {
	/** The agy executable. Defaults to `agy` on PATH, looked through a mise shim. */
	bin?: string;
	/** The user's agy state dir, of which only the token file reaches agy. Defaults to `~/.gemini`. */
	geminiDir?: string;
};

// agy refuses a custom agent without `name` and `description`.
const agentFile = (instructions: string) =>
	`---\nname: ${AGENT}\ndescription: A maestro agent node\nexcludeDefaultComponents: true\ntools: [${AGENT_TOOLS.join(", ")}]\n---\n${instructions}`;

// `text` written to a fresh file at `path`, through no link left there.
function freshFile(path: string, text: string) {
	rmSync(path, { recursive: true, force: true });
	writeFileSync(path, text, { flag: "wx" });
}

// Mints the owned home and writes the agent file under it, with an empty mount point for the token file the sandbox
// binds over it, so a refresh agy writes in place reaches the user's file.
function ownedHome(home: string, instructions: string) {
	const gemini = join(home, GEMINI_DIR);
	for (const dir of [
		home,
		gemini,
		join(gemini, AGENTS_DIR),
		dirname(join(gemini, TOKEN)),
	])
		mintOwnedDir(dir, undefined);
	freshFile(join(gemini, AGENTS_DIR, `${AGENT}.md`), agentFile(instructions));
	freshFile(join(gemini, TOKEN), "");
}

const stringsOf = (value: unknown): string[] => {
	if (typeof value === "string") return value === "" ? [] : [value];
	if (Array.isArray(value)) return value.flatMap(stringsOf);
	return isObject(value) ? Object.values(value).flatMap(stringsOf) : [];
};

function credentials(token: string): string[] {
	let text: string;
	try {
		text = readFileSync(token, "utf8");
	} catch {
		return [];
	}
	try {
		const parsed: unknown = JSON.parse(text);
		if (isObject(parsed)) return stringsOf(parsed);
	} catch {}
	return text.trim() ? [text.trim()] : [];
}

function keptConversation(dir: string): string | undefined {
	const path = join(dir, CONVERSATION_FILE);
	try {
		if (!lstatSync(path).isFile()) return undefined;
	} catch {
		return undefined;
	}
	const id = readFileSync(path, "utf8").trim();
	return CONVERSATION_ID.test(id) ? id : undefined;
}

function keepConversation(dir: string, id: unknown) {
	if (typeof id !== "string" || !CONVERSATION_ID.test(id)) return;
	if (keptConversation(dir) !== undefined) return;
	freshFile(join(dir, CONVERSATION_FILE), id);
}

// The prompt travels on stdin as stream-json, which refuses a prompt in argv, so `-p` takes an empty value.
function agyArgv(bin: string, req: HarnessRequest): string[] {
	const conversation = keptConversation(req.session.dir);
	return [
		bin,
		"--input-format",
		"stream-json",
		"--output-format",
		"stream-json",
		"-p=",
		"--dangerously-skip-permissions",
		...BASELINE.argv,
		"--model",
		req.runtime.model,
		...(conversation ? ["--conversation", conversation] : []),
	];
}

const userLine = (prompt: string) =>
	`${JSON.stringify({ event: "user", message: { content: prompt } })}\n`;

// An agent response's usage, which covers that one model call; a `result`'s usage sums the whole conversation.
// agy counts thinking apart from output, so `tokens_out` adds it in and `tokens_reasoning` keeps it as the subset.
function usageEvents(usage: JsonObject): HarnessEvent[] {
	const thinking = finite(usage.thinking_tokens);
	const metrics: Metrics = {
		[METRIC.tokensIn]: finite(usage.input_tokens),
		[METRIC.tokensOut]: finite(usage.output_tokens) + thinking,
		[METRIC.tokensReasoning]: thinking,
		[METRIC.tokensCacheRead]: finite(usage.cache_read_tokens),
	};
	return [
		{ kind: "usage", metrics },
		{
			kind: "context",
			used: finite(usage.input_tokens) + finite(usage.cache_read_tokens),
		},
	];
}

function resultEvents(result: JsonObject, line: JsonObject): HarnessEvent[] {
	if (result.status === "SUCCESS") return [{ kind: "settled" }];
	if (result.status !== "ERROR") return [{ kind: "raw", data: line }];
	const reason =
		typeof result.error === "string"
			? result.error
			: JSON.stringify(result.error);
	return [
		{
			kind: "fault",
			reason: `agy failed: ${reason ?? "no error given"}`,
			...(result.isTransient === true && { transient: true }),
		},
	];
}

function toolResultBytes(info: JsonObject): number {
	if (info.output !== undefined) return resultBytes(info.output);
	const error = isObject(info.error) ? info.error : {};
	return resultBytes(typeof error.message === "string" ? error.message : "");
}

// agy names the tool in its own terms, such as `write_file` for `write_to_file`.
function toolEvents(
	step: JsonObject,
	id: string,
	line: JsonObject,
): HarnessEvent[] {
	const info = isObject(step.tool_info) ? step.tool_info : {};
	if (step.state === "ACTIVE")
		return [
			{
				kind: "tool",
				name: String(step.tool_name ?? info.name),
				input: info.parameters,
				id,
			},
		];
	if (step.state === "DONE" || step.state === "ERROR")
		return [
			{
				kind: "tool_result",
				id,
				bytes: toolResultBytes(info),
				error: step.state === "ERROR",
			},
		];
	return [{ kind: "raw", data: line }];
}

// Each step is under `<conversation>:<step_index>`. An agent response's text deltas, across its ACTIVE and DONE updates,
// are kept until it is done.
function stepper(conversation: string) {
	const texts = new Map<string, string>();
	const respond = (step: JsonObject, id: string): HarnessEvent[] => {
		const delta = typeof step.text_delta === "string" ? step.text_delta : "";
		const text = (texts.get(id) ?? "") + delta;
		if (step.state !== "DONE") {
			texts.set(id, text);
			return [];
		}
		texts.delete(id);
		const usage = isObject(step.usage) ? step.usage : {};
		return [...usageEvents(usage), { kind: "text", text }];
	};
	return (step: JsonObject, line: JsonObject): HarnessEvent[] => {
		const id = `${conversation}:${String(step.step_index)}`;
		if (step.step_type === "tool") return toolEvents(step, id, line);
		if (step.step_type === "agent_response") return respond(step, id);
		return [{ kind: "raw", data: line }];
	};
}

// An agy stream-json line: `{"event": <name>, <name>: <payload>}`.
const payloadOf = (line: JsonObject): JsonObject => {
	const payload = line[String(line.event)];
	return isObject(payload) ? payload : {};
};

function notInitEvents(line: JsonObject): HarnessEvent[] {
	const payload = payloadOf(line);
	if (line.event === "result" && payload.status === "ERROR")
		return resultEvents(payload, line);
	return [
		{
			kind: "fault",
			reason: `agy's first event is "${String(line.event)}", expected "init". Check the agy version`,
		},
	];
}

// The `init` payload's events: the model it names as the environment; its tool list is agy's whole registry.
const initEvents = (init: JsonObject): HarnessEvent[] =>
	typeof init.model === "string"
		? [{ kind: "environment", model: init.model }]
		: [];

// The first line must be `init`, whose conversation id is kept in the session dir of `req` for later runs to resume.
// Unknown events pass through as raw, never fail.
function parser(req: HarnessRequest): (line: JsonObject) => HarnessEvent[] {
	let step: ReturnType<typeof stepper> | undefined;
	return (line) => {
		const payload = payloadOf(line);
		if (step === undefined) {
			if (line.event !== "init") {
				step = stepper("");
				return notInitEvents(line);
			}
			step = stepper(String(line.conversation_id ?? ""));
			keepConversation(req.session.dir, line.conversation_id);
			return initEvents(payload);
		}
		if (line.event === "step_update") return step(payload, line);
		if (line.event === "result") return resultEvents(payload, line);
		return [{ kind: "raw", data: line }];
	};
}

// agy takes its effort as part of the model id, never as a separate level.
const thinkingProblems = ({ thinking }: Runtime): RuntimeProblem[] =>
	thinking === undefined
		? []
		: [
				{
					field: "runtime.thinking",
					reason: `${HARNESS} takes no thinking level; the effort is part of the model id`,
					fix: "Drop runtime.thinking and put the effort in runtime.model, as in gemini-4-neon-high; agy models lists them",
				},
			];

/** agy, run as a sandboxed subprocess (ADR 0001). */
export function antigravityHarness(
	options: AntigravityOptions = {},
	backend?: SandboxBackend,
): Harness {
	const token = join(options.geminiDir ?? join(homedir(), GEMINI_DIR), TOKEN);
	let bin: string | undefined;
	const adapter: SubprocessAdapter = {
		name: HARNESS,
		spec(req) {
			if (!existsSync(token))
				throw new Error(
					`agy token file does not exist: ${token}. Log in with: ${LOGIN}`,
				);
			bin ??= resolveBin(AGY_BIN, options.bin);
			ownedHome(
				join(req.session.dir, SESSION_HOME),
				req.instructions ? readFileSync(req.instructions, "utf8") : "",
			);
			const home = join(SESSION_DIR, SESSION_HOME);
			return {
				argv: agyArgv(bin, req),
				stdin: userLine(req.prompt),
				env: { HOME: home, AGY_CLI_DISABLE_AUTO_UPDATE: "1" },
				masked: credentials(token),
				readOnly: [{ src: dirname(bin) }],
				writable: [{ src: token, dst: join(home, GEMINI_DIR, TOKEN) }],
			};
		},
		parser,
	};
	return {
		...subprocessHarness(adapter, backend),
		environment: declared,
		runtimeProblems: (runtime, context) => [
			...thinkingProblems(runtime),
			...contextProblems(HARNESS, CONTEXT_SUPPORT, context),
		],
	};
}
