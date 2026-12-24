import {
	cpSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	realpathSync,
	rmSync,
} from "node:fs";
import type { JsonSchema } from "@maestro/ir";
import type { Bind } from "../sandbox/index";

/** What an agent runs on: its harness, and the model and thinking level in that harness's own terms. */
export type Runtime = { harness: string; model: string; thinking?: string };

export type AgentEnvironment = {
	/** The built-in tools the adapter names at launch, whatever the harness's defaults. */
	tools: string[];
	subagents: boolean;
	skills: string[];
	mcp: string[];
	hooks: string[];
	contextFiles: string[];
	compaction: "harness";
};

type Switched =
	"tools" | "subagents" | "skills" | "mcp" | "hooks" | "contextFiles";

/** Parts switched by one flag share one `argv` array, which launches once. */
export type Baseline = {
	[P in Switched]: {
		declared: AgentEnvironment[P];
		argv: readonly string[];
		env?: Readonly<Record<string, string>>;
	};
};

export function baselineOf(baseline: Baseline): {
	declared: AgentEnvironment;
	argv: string[];
	env: Record<string, string>;
} {
	const { tools, subagents, skills, mcp, hooks, contextFiles } = baseline;
	const switches = [tools, subagents, skills, mcp, hooks, contextFiles];
	return {
		declared: {
			tools: tools.declared,
			subagents: subagents.declared,
			skills: skills.declared,
			mcp: mcp.declared,
			hooks: hooks.declared,
			contextFiles: contextFiles.declared,
			compaction: "harness",
		},
		argv: [...new Set(switches.map((s) => s.argv))].flat(),
		env: Object.assign({}, ...switches.map((s) => s.env)),
	};
}

const REPORTED = [
	"tools",
	"subagents",
	"skills",
	"mcp",
	"hooks",
	"contextFiles",
] as const;

type Reported = (typeof REPORTED)[number];

export type ObservedEnvironment = {
	version?: string;
	model?: string;
} & Partial<Record<Reported, string[]>>;

const strings = (v: unknown): string[] | undefined =>
	Array.isArray(v) && v.every((s) => typeof s === "string") ? v : undefined;

/** `value`, an environment report as JSON, parsed: anything not a string or a list of names is left out. */
export function observedOf(value: unknown): ObservedEnvironment {
	const v = new Map(
		Object.entries(typeof value === "object" && value !== null ? value : {}),
	);
	const text = (key: string) => {
		const s = v.get(key);
		return typeof s === "string" ? { [key]: s } : {};
	};
	const lists = REPORTED.flatMap((part) => {
		const list = strings(v.get(part));
		return list ? [[part, list]] : [];
	});
	return { ...text("version"), ...text("model"), ...Object.fromEntries(lists) };
}

const MARKS = ["✓", "✗", "?"] as const;

/** A check's verdict: `✓` it holds, `✗` it fails, `?` there was nothing to check it against. */
export type Mark = (typeof MARKS)[number];

export const isMark = (value: unknown): value is Mark =>
	MARKS.some((mark) => mark === value);

export type EnvironmentCheck = {
	part: keyof AgentEnvironment;
	mark: Mark;
	faults: string[];
};

const listFaults = (
	declared: readonly string[],
	observed: readonly string[],
) => [
	...observed
		.filter((name) => !declared.includes(name))
		.map((name) => `${name} loaded, not declared`),
	...declared
		.filter((name) => !observed.includes(name))
		.map((name) => `${name} declared, not loaded`),
];

// A subagent tool is a fault of `subagents` only.
function faultsOf(
	part: Reported,
	declared: AgentEnvironment,
	observed: ObservedEnvironment,
) {
	const seen = observed[part] ?? [];
	if (part === "tools")
		return listFaults(
			declared.tools,
			seen.filter((name) => !observed.subagents?.includes(name)),
		);
	if (part === "subagents")
		return declared.subagents
			? []
			: seen.map((name) => `${name} loaded, subagents declared off`);
	return listFaults(declared[part], seen);
}

// Compaction is never reported, so it is never checked.
export function environmentChecks(
	declared: AgentEnvironment,
	observed: ObservedEnvironment,
): EnvironmentCheck[] {
	const checks = REPORTED.map((part): EnvironmentCheck => {
		if (observed[part] === undefined) return { part, mark: "?", faults: [] };
		const faults = faultsOf(part, declared, observed);
		return { part, mark: faults.length ? "✗" : "✓", faults };
	});
	return [...checks, { part: "compaction", mark: "?", faults: [] }];
}

export const faultCount = (checks: readonly EnvironmentCheck[]) =>
	checks.reduce((n, c) => n + c.faults.length, 0);

export type ContextAt = { tokens: number } | { percent: number };

/**
 * How an agent's run resets its context as it fills (GLOSSARY: Context policy), once a prompt reaches `at`, by default
 * in tokens. `max` caps the resets.
 */
export type ContextPolicy<At = number> =
	| { strategy: "handoff"; at: At; max: number }
	| { strategy: "compact"; at: At; max?: number };

export type RuntimeProblem = {
	field:
		| `runtime.${keyof Runtime}`
		| `context.${"strategy" | "at" | "max"}`
		| "harnessExtras";
	/** Leads with the harness's name, as in `claude has no thinking level 'turbo'`. */
	reason: string;
	/** `PROFILE_TOKEN` in it stands for the profile's name. */
	fix: string;
};

export const PROFILE_TOKEN = "<profile>";

/** Named, additive numbers (GLOSSARY: Metric), e.g. `tokens_in`. */
export type Metrics = Record<string, number>;

export const METRIC = {
	tokensIn: "tokens_in",
	tokensOut: "tokens_out",
	tokensCacheRead: "tokens_cache_read",
	tokensCacheWrite: "tokens_cache_write",
	tokensReasoning: "tokens_reasoning",
} as const;

export const OUTBOX = "/out";
export const SESSION_DIR = "/session";
export const INSTRUCTIONS = "/instructions.md";

export type Output =
	| { file: string; format: "json"; schema: JsonSchema }
	| { file: string; format: "markdown" };

export type HarnessRequest = {
	runtime: Runtime;
	/** Any size: adapters stage it through stdin or a lane file, never argv. */
	prompt: string;
	lane: string;
	/** Read-only binds from config, the profile, attachments and the checks the agent may run. Cannot widen write access. */
	readOnly?: Bind[];
	/** Read-write binds outside the lane, beside the outbox and session: those of the checks the agent may run. */
	writable?: Bind[];
	/** Environment of the agent process. The adapter's own variables win over these. */
	env?: Record<string, string>;
	/**
	 * Host path of a file bound read-only at `INSTRUCTIONS`, whose text the adapter appends to the harness's own system
	 * prompt, never replacing it. Without it the system prompt is unchanged.
	 */
	instructions?: string;
	/** Host directory bound read-write at `OUTBOX`, outside the lane. */
	outbox: string;
	outputs: Output[];
	/** The typed fields of the agent's final reply, by name, each with the JSON schema its value must match. Only the stub reads it. */
	reply?: Record<string, JsonSchema>;
	/**
	 * Host directory bound read-write at `SESSION_DIR`, and a UUID. The same dir and id continue the session; a new
	 * id starts one.
	 */
	session: { dir: string; id: string };
	/** Whether the agent is a verdict agent (GLOSSARY), whose envelope carries an outcome. Adapters need not read it. */
	verdict?: boolean;
	/** The agent's node instance id as `ls` prints it, such as `loop[0]/review`. Only the stub reads it. */
	instance?: string;
	/** The profile's context policy. Without one the harness compacts on its own terms. */
	context?: ContextPolicy;
	/** The model's context window in tokens as maestro last observed it, when it has. */
	window?: number;
	/**
	 * Host path of the session's harness extras directory (GLOSSARY: Harness extras), which the adapter copies into the
	 * config dir it owns for the session, where and when it picks. The host binds nothing for it.
	 */
	extras?: string;
};

export type HarnessEvent =
	| { kind: "text"; text: string }
	// The model answered, `model` as the harness names it with the answer, never at startup. A harness's own error is no
	// answer.
	| { kind: "answer"; model?: string }
	| { kind: "tool"; name: string; input: unknown; id?: string }
	// A tool result's size in bytes as the agent's context took it, and whether the tool reported an error, paired with
	// its call by `id`; never its text.
	| { kind: "tool_result"; id?: string; bytes: number; error: boolean }
	| { kind: "thinking"; text: string }
	// Usage reported by the harness. The run's metrics are the sum of these.
	| { kind: "usage"; metrics: Metrics }
	// The prompt size of a model call in tokens, input and cache read and write together.
	| { kind: "context"; used: number }
	| { kind: "window"; tokens: number }
	| { kind: "compaction" }
	// What the harness reports it loaded, once at its startup.
	| ({ kind: "environment" } & ObservedEnvironment)
	// The harness finished all its work and will not continue on its own. A run without one is `failed`.
	| { kind: "settled" }
	// The harness cannot be trusted to continue: the run is killed and fails with `reason`. `transient` says the
	// provider error behind it may pass, so the same session may try again.
	| { kind: "fault"; reason: string; transient?: boolean }
	| { kind: "raw"; data: unknown };

export type HarnessResult = {
	/** `failed` covers the run not completing, including cancel (reason `cancelled`). */
	outcome: "ok" | "failed";
	reason?: string;
	/** Whether the failure may pass on a retry in the same session: a transient fault, or a stream that ended early. */
	transient?: boolean;
	/** Text of the agent's last assistant message, `""` when there was none. */
	reply: string;
	metrics: Metrics;
};

export interface HarnessRun {
	/** Events as they happen. Buffered, so ignoring it never stalls the agent. */
	readonly events: AsyncIterable<HarnessEvent>;
	readonly result: Promise<HarnessResult>;
	/** Kills the agent's process tree, unless it reported `settled` first. `result` then resolves `failed`/`cancelled`. */
	cancel(): Promise<void>;
}

/** The seam to a coding-agent runtime (D-20). */
export interface Harness {
	readonly name: string;
	/** The agent environment it launches with, which its environment report is checked against. */
	readonly environment?: AgentEnvironment;
	run(req: HarnessRequest): HarnessRun;
	/**
	 * Each field of `runtime` and `context`, one naming this harness, it cannot honour, given the model's context
	 * `window` in tokens when one is known. A harness without it honours every field.
	 */
	runtimeProblems?(
		runtime: Runtime,
		context?: ContextPolicy,
		window?: number,
	): RuntimeProblem[];
	/**
	 * Each problem, one naming this harness, of the harness extras directory at host path `dir`, which its adapter reads
	 * in the harness's own layout. Its presence declares the harness takes extras; a harness without it refuses them.
	 */
	extrasProblems?(dir: string): RuntimeProblem[];
}

export const ownedEntryProblems = (
	harness: string,
	owned: readonly string[],
	dir: string,
): RuntimeProblem[] =>
	readdirSync(dir)
		.filter((entry) => owned.includes(entry))
		.toSorted()
		.map((entry) => ({
			field: "harnessExtras",
			reason: `extras entry ${entry} is a file ${harness} writes itself`,
			fix: `Rename or drop ${entry} in the extras directory`,
		}));

export function isRealDir(path: string): boolean {
	try {
		return lstatSync(path).isDirectory();
	} catch {
		return false;
	}
}

/**
 * Keeps a real directory at `owned` as the earlier run left it; anything else there, such as a link the sandboxed agent
 * planted, is unlinked, not followed. A failed copy removes the dir, so the next spawn copies whole.
 */
export function mintOwnedDir(owned: string, extras: string | undefined): void {
	if (isRealDir(owned)) return;
	rmSync(owned, { recursive: true, force: true });
	mkdirSync(owned);
	if (extras === undefined) return;
	try {
		cpSync(realpathSync(extras), owned, {
			recursive: true,
			verbatimSymlinks: true,
		});
	} catch (error) {
		rmSync(owned, { recursive: true, force: true });
		throw error;
	}
}

export const thinkingProblems = (
	harness: string,
	levels: readonly string[],
	{ thinking }: Runtime,
): RuntimeProblem[] =>
	thinking === undefined || levels.includes(thinking)
		? []
		: [
				{
					field: "runtime.thinking",
					reason: `${harness} has no thinking level '${thinking}'`,
					fix: `Use one of: ${levels.join(", ")}`,
				},
			];

export const windowEvents = (tokens: unknown): HarnessEvent[] =>
	Number.isSafeInteger(tokens) && Number(tokens) > 0
		? [{ kind: "window", tokens: Number(tokens) }]
		: [];

export type ContextSupport = {
	compactions: boolean;
	compact: boolean;
};

/**
 * The problems of `context` on harness `harness`, which supports `can`:
 * - `compact` on a harness whose compaction point maestro cannot set;
 * - a capped `compact` on one that emits no compaction event.
 */
export function contextProblems(
	harness: string,
	can: ContextSupport,
	context: ContextPolicy | undefined,
): RuntimeProblem[] {
	if (!context) return [];
	const compact = context.strategy === "compact";
	if (compact && !can.compact)
		return [
			{
				field: "context.strategy",
				reason: `${harness} takes no compaction point from maestro`,
				fix: "Use strategy handoff",
			},
		];
	if (compact && context.max !== undefined && !can.compactions)
		return [
			{
				field: "context.max",
				reason: `${harness} reports no compaction, so it cannot be capped`,
				fix: "Drop context.max, or use strategy handoff",
			},
		];
	return [];
}
