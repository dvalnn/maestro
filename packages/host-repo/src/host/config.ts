import { expandHome, type KeyPath } from "@maestro/core/config";
import type { HostContext, HostSetup } from "@maestro/core/host";
import {
	CORE_TYPES,
	DURATION_EXAMPLE,
	durationMs,
	irSchema,
	type JsonSchema,
	PATTERN_RULE,
	validator,
	violations,
} from "@maestro/ir";
import type { Output } from "../harness/index";
import type { ApplyStrategy, Carried, Sparse } from "../lane/index";
import {
	PROFILE_NAME,
	PROFILE_PATHS,
	PROFILES,
	PROFILES_CONFIG,
	SEATS,
	SEATS_CONFIG,
} from "../profile/index";

export const HOST_NAME = "repo";
export const AGENT_KIND = "repo.agent";
export const CHECK_KIND = "repo.check";
export const CHANGESET_KIND = "repo.changeset";
export const APPLY_KIND = "repo.apply";
export const COMMITS_KIND = "repo.commits";
export const LANE_TYPE = "repo.lane";
export const SESSION_TYPE = "repo.session";

export const LANE_PORT = "lane";
export const SESSION_PORT = "session";
export const CHANGESET_PORT = "changeset";
/** The key of an agent node config built before profiles, which `validate` refuses by name. */
export const LEGACY_ROLE = "role";
/** The config namespace profiles replace, which `validate` refuses by name. */
export const ROLES = "roles";

/** The config key an encore records its guidance and starting code under. Outside an encore the host ignores it. */
export const ENCORE = "encore";

/** The `target.seed` that takes the checkout's uncommitted work. */
export const WORKING_COPY = "working-copy";

const NAME = { type: "string", minLength: 1 } as const;
const PATHS = { type: "array", items: NAME } as const;
const LINES = {
	anyOf: [NAME, { type: "array", items: NAME, minItems: 1 }],
} as const;
const PORT_NAME = "^[A-Za-z_][A-Za-z0-9_]*$";
const ENV_NAME = "^[A-Za-z_][A-Za-z0-9_]*$";
const IDENTIFIER_RULE =
	"a name of letters, digits and `_` that does not start with a digit";
const ENV = {
	type: "object",
	propertyNames: { pattern: ENV_NAME },
	additionalProperties: { type: "string" },
} as const;
const INLINE_CHECK = {
	type: "object",
	required: ["run"],
	additionalProperties: false,
	properties: {
		run: LINES,
		hint: NAME,
		timeout: NAME,
		readOnly: PATHS,
		writable: PATHS,
		env: ENV,
	},
} as const;
const CHECK = { anyOf: [LINES, INLINE_CHECK] } as const;
const PREPARE = {
	anyOf: [
		LINES,
		{
			...INLINE_CHECK,
			properties: {
				...INLINE_CHECK.properties,
				cache: {
					type: "object",
					required: ["path", "at", "env"],
					additionalProperties: false,
					properties: {
						path: {
							type: "string",
							pattern: "^(/|~/)",
							[PATTERN_RULE]: "an absolute path or one under `~/`",
						},
						at: {
							type: "string",
							pattern: "^/(?!lane(/|$))[^\\n]+$",
							[PATTERN_RULE]:
								"an absolute path on one line that is not `/`, `/lane` or inside `/lane`",
						},
						env: {
							type: "string",
							pattern: ENV_NAME,
							[PATTERN_RULE]: IDENTIFIER_RULE,
						},
					},
				},
			},
		},
	],
} as const;

export const HOST_PATHS: readonly KeyPath[] = [
	["target", "repo"],
	["target", "seed", "patch"],
	["sandbox", "readOnly"],
	["sandbox", "path"],
	...["readOnly", "writable"].flatMap((bind) => [
		["target", "prepare", bind],
		["target", "checks", "*", bind],
	]),
	...PROFILE_PATHS.map((p) => [PROFILES, "*", ...p]),
];

/** The host's config key paths whose base a profile file gives at resolution. */
export const HOST_DEFERRED: readonly KeyPath[] = [[PROFILES, "*"]];

export const HOST_CONFIG = {
	target: {
		type: "object",
		required: ["repo"],
		additionalProperties: false,
		properties: {
			repo: NAME,
			base: NAME,
			seed: {
				anyOf: [
					{ const: WORKING_COPY },
					{
						type: "object",
						required: ["patch"],
						additionalProperties: false,
						properties: { patch: NAME },
					},
				],
			},
			checks: { type: "object", additionalProperties: CHECK },
			prepare: PREPARE,
			sparse: {
				anyOf: [
					{ type: "array", items: NAME, minItems: 1, uniqueItems: true },
					{
						type: "object",
						required: ["patterns"],
						additionalProperties: false,
						properties: {
							patterns: {
								type: "array",
								items: {
									type: "string",
									pattern: "^[^\\n]+$",
									[PATTERN_RULE]: "a non-empty pattern on one line",
								},
								minItems: 1,
							},
						},
					},
				],
			},
		},
	},
	// Claimed so that `validate` refuses it by name: profiles replace roles.
	[ROLES]: {},
	sandbox: {
		type: "object",
		additionalProperties: false,
		properties: { readOnly: PATHS, path: PATHS },
	},
	[ENCORE]: {
		type: "object",
		additionalProperties: false,
		properties: {
			guidance: { type: "array", items: NAME, minItems: 1 },
			rejected: NAME,
			start: {
				type: "object",
				required: ["commit", "base", "result", "was"],
				additionalProperties: false,
				properties: { commit: NAME, base: NAME, result: NAME, was: NAME },
			},
		},
	},
	[PROFILES]: PROFILES_CONFIG,
	[SEATS]: SEATS_CONFIG,
} as const satisfies Record<string, JsonSchema>;

const laneInput = (others: readonly string[]) =>
	({
		oneOf: [
			{
				type: "object",
				required: ["mode"],
				additionalProperties: false,
				properties: { mode: { const: "fresh" }, base: NAME },
			},
			{
				type: "object",
				required: ["mode"],
				additionalProperties: false,
				properties: { mode: { enum: others } },
			},
		],
	}) as const;
const LANE_INPUT = laneInput(["fork", "extend", "read"]);

const OUTBOX_FILE = {
	type: "string",
	pattern: "^[A-Za-z0-9_][A-Za-z0-9_.-]*$",
	[PATTERN_RULE]:
		"a file name of letters, digits, `_`, `.` and `-` that does not start with `.` or `-`",
};

// Bun's glob matches an empty, `.` or `..` segment against no changed path, and reads `\` as an escape. `[^/]` rather
// than `.` carries the segment rule across a line break.
const WRITE_PATTERN = {
	type: "string",
	pattern: "^(?!([^/]+/)*\\.\\.?(/|$))[^/\\\\]+(/[^/\\\\]+)*$",
	[PATTERN_RULE]:
		"a path pattern relative to the repository root, with no empty, `.` or `..` segment and no `\\`",
} as const;

const CURRENT_AGENT_CONFIG = {
	type: "object",
	required: ["profile", "seat", "lane"],
	additionalProperties: false,
	properties: {
		profile: {
			type: "string",
			pattern: PROFILE_NAME.source,
			[PATTERN_RULE]:
				"a profile name, as <name> or <owner>/<name>, each a lowercase letter then lowercase letters, digits, `_` or `-`",
		},
		seat: {
			type: "string",
			pattern: irSchema.$defs.name.pattern,
			[PATTERN_RULE]:
				"a lowercase letter then lowercase letters, digits, `_` or `-`",
		},
		lane: LANE_INPUT,
		verdict: { type: "boolean" },
		encore: { type: "boolean" },
		checks: { type: "array", items: NAME, uniqueItems: true },
		writes: { type: "array", items: WRITE_PATTERN, uniqueItems: true },
		attachments: {
			type: "object",
			propertyNames: { pattern: PORT_NAME },
			additionalProperties: {
				type: "object",
				required: ["hint"],
				additionalProperties: false,
				properties: {
					hint: NAME,
					type: { enum: Object.values(CORE_TYPES) },
				},
			},
		},
		relay: {
			type: "array",
			items: {
				type: "object",
				required: ["name", "schema"],
				additionalProperties: false,
				properties: {
					name: {
						type: "string",
						pattern: PORT_NAME,
						[PATTERN_RULE]: IDENTIFIER_RULE,
					},
					schema: { type: ["object", "boolean"] },
				},
			},
		},
		reply: {
			type: "object",
			propertyNames: { pattern: PORT_NAME },
			additionalProperties: { type: ["object", "boolean"] },
		},
		out: {
			type: "object",
			additionalProperties: {
				oneOf: [
					{
						type: "object",
						required: ["file", "format", "schema"],
						additionalProperties: false,
						properties: {
							file: OUTBOX_FILE,
							format: { const: "json" },
							schema: { type: ["object", "boolean"] },
						},
					},
					{
						type: "object",
						required: ["file", "format"],
						additionalProperties: false,
						properties: { file: OUTBOX_FILE, format: { const: "markdown" } },
					},
				],
			},
		},
	},
} as const;

/** An agent node's config; one built before profiles passes here so that `validate` can refuse it by name. */
export const AGENT_CONFIG = {
	if: { type: "object", required: [LEGACY_ROLE] },
	else: CURRENT_AGENT_CONFIG,
} as const;

export const CHECK_CONFIG = {
	type: "object",
	required: ["lane"],
	additionalProperties: false,
	properties: {
		lane: LANE_INPUT,
		check: { anyOf: [NAME, INLINE_CHECK] },
		stopOnFail: { type: "boolean" },
	},
} as const;

export const APPLY_CONFIG = {
	type: "object",
	required: ["lane"],
	additionalProperties: false,
	properties: {
		lane: laneInput(["fork", "extend"]),
		strategy: { enum: ["3way", "clean"] },
	},
} as const;

export const CHANGESET_CONFIG = {
	type: "object",
	additionalProperties: false,
} as const;

export const COMMITS_CONFIG = {
	type: "object",
	required: ["revs"],
	additionalProperties: false,
	properties: { revs: NAME },
} as const;

export type CommitsConfig = { revs: string };

export type LaneInput =
	{ mode: "fresh"; base?: string } | { mode: "fork" | "extend" | "read" };

/**
 * Shell lines run in order. `readOnly` and `writable` are absolute host paths bound at their own paths; `env` is set for
 * the check alone. An agent may run only a check that has a `hint`.
 */
export type CheckSpec = {
	lines: string[];
	hint?: string;
	timeout?: number;
	readOnly: string[];
	writable: string[];
	env: Record<string, string>;
};

type AttachmentType = (typeof CORE_TYPES)[keyof typeof CORE_TYPES];

/** A file or directory an agent reads at `/in/<name>` (a file with its source's extension added), and the hint that says when it should. */
export type Attachment = { hint: string; type?: AttachmentType };

export type AgentConfig = {
	/** The profile the agent runs, resolved at pre-flight and again as it runs. */
	profile: string;
	seat: string;
	lane: LaneInput;
	/** A verdict agent rules on work, `ok` or `rejected`; any other agent does the work. */
	verdict?: boolean;
	/** `false` starts the agent fresh in an encore, not continuing its counterpart's session. */
	encore?: boolean;
	checks?: string[];
	/** Glob patterns, relative to the repository root, of the paths the agent may change; any path when absent or empty. */
	writes?: string[];
	attachments?: Record<string, Attachment>;
	/** Values inlined in the task in this order, each at the input port of its name, with the schema of its type. */
	relay?: { name: string; schema: JsonSchema }[];
	/** Typed fields of the agent's reply, by name, each with the schema its value must match. */
	reply?: Record<string, JsonSchema>;
	out?: Record<string, Output>;
};

export type ApplyConfig = {
	lane: LaneInput;
	strategy?: ApplyStrategy;
};

type RawLongCheck = {
	run: string | string[];
	hint?: string;
	timeout?: string;
	readOnly?: string[];
	writable?: string[];
	env?: Record<string, string>;
};

type RawCheck = string | string[] | RawLongCheck;

type RawPrepare = RawCheck | (RawLongCheck & { cache?: PrepareCache });

export type CheckConfig = {
	lane: LaneInput;
	check?: string | CheckSpec;
	/** Skip the checks after the first one that ends failed or rejected. Unset runs every check. */
	stopOnFail?: boolean;
};

/** `patch` is an absolute path once its config layer is read. */
export type TargetSeed = typeof WORKING_COPY | { patch: string };

type RawSetup = {
	target?: {
		repo: string;
		base?: string;
		seed?: TargetSeed;
		checks?: Record<string, RawCheck>;
		prepare?: RawPrepare;
		sparse?: Sparse;
	};
	sandbox?: { readOnly?: string[]; path?: string[] };
};

/**
 * A host directory, absolute, overlaid at `at` for the target's prepare, whose lines are told `at` in `env`. Writes
 * to it die with the sandbox.
 */
export type PrepareCache = { path: string; at: string; env: string };

export type PrepareSpec = CheckSpec & { cache?: PrepareCache };

export type Target = {
	repo: string;
	base?: string;
	/** What a fresh lane that names no base starts from, over `base`. */
	seed?: TargetSeed;
	checks: Record<string, CheckSpec>;
	/** Run in every lane checked out from a commit, before its node's own work. */
	prepare?: PrepareSpec;
	sparse?: Sparse;
};

export type EncoreSetup = {
	/** Oldest first: those of the encores before this one, then its own. */
	guidance: string[];
	/** The reason the encored concert was rejected with. */
	rejected?: string;
	/** Where its fresh lanes start; the target's base or seed when absent. */
	start?: Carried;
};

export type RepoSetup = {
	store: string;
	target?: Target;
	encore?: EncoreSetup;
	/** The sandbox's read-only host paths: `sandbox.readOnly`, then the `sandbox.path` directories. */
	readOnly: string[];
	/** The PATH of every sandboxed process: the `sandbox.path` directories in order, then the system's. */
	path: string;
	/** The `sandbox` keys as configured, for validation. */
	sandbox: { readOnly: string[]; path: string[] };
};

const SYSTEM_PATH = "/usr/bin:/bin";

function parsed<T>(schema: JsonSchema, value: unknown, what: string): T {
	const found = violations(validator(), schema, value, (at) =>
		[what, ...at].join("."),
	);
	if (found.length) throw new Error(found.join("; "));
	return value as T;
}

const longForm = (raw: RawCheck): RawLongCheck =>
	typeof raw === "string" || Array.isArray(raw) ? { run: raw } : raw;

function checkSpec(raw: RawCheck, label = "check"): CheckSpec {
	const {
		run,
		hint,
		timeout,
		readOnly = [],
		writable = [],
		env = {},
	} = longForm(raw);
	const ms = timeout === undefined ? undefined : durationMs(timeout);
	if (timeout !== undefined && ms === undefined)
		throw new Error(
			`${label} timeout '${timeout}' is not a duration. Write it as ${DURATION_EXAMPLE}`,
		);
	return {
		lines: [run].flat(),
		...(hint !== undefined && { hint }),
		timeout: ms,
		readOnly,
		writable,
		env,
	};
}

// The prepare `raw` gives, a leading `~/` of its cache path expanded to the host user's home.
function prepareSpec(raw: RawPrepare): PrepareSpec {
	const spec = checkSpec(raw, "target.prepare");
	if (typeof raw !== "object" || Array.isArray(raw) || !("cache" in raw))
		return spec;
	const { cache } = raw;
	if (!cache) return spec;
	return { ...spec, cache: { ...cache, path: expandHome(cache.path) } };
}

function targetOf(raw: RawSetup["target"]): Target | undefined {
	if (!raw) return undefined;
	const { prepare, ...rest } = raw;
	const checks = Object.entries(raw.checks ?? {}).map(
		([name, c]) => [name, checkSpec(c)] as const,
	);
	return {
		...rest,
		checks: Object.fromEntries(checks),
		...(prepare !== undefined && {
			prepare: prepareSpec(prepare),
		}),
	};
}

const isEmptyObject = (value: unknown) =>
	typeof value === "object" && value !== null && !Object.keys(value).length;

export function repoSetup(setup: HostSetup): RepoSetup {
	const namespace = <T>(ns: keyof typeof HOST_CONFIG): T | undefined => {
		const value = setup.config[ns];
		const unset = value === undefined || isEmptyObject(value);
		return unset ? undefined : parsed<T>(HOST_CONFIG[ns], value, ns);
	};
	const { readOnly = [], path = [] } =
		namespace<RawSetup["sandbox"]>("sandbox") ?? {};
	return {
		store: setup.store,
		target: targetOf(namespace<RawSetup["target"]>("target")),
		encore: namespace<EncoreSetup>(ENCORE),
		readOnly: [...readOnly, ...path],
		path: [...path, SYSTEM_PATH].join(":"),
		sandbox: { readOnly, path },
	};
}

export const setupIn = ({ setup, encore }: HostContext): RepoSetup => {
	const read = repoSetup(setup);
	return encore === undefined ? { ...read, encore: undefined } : read;
};

export const isLegacyAgent = (config: unknown) =>
	typeof config === "object" &&
	config !== null &&
	Object.hasOwn(config, LEGACY_ROLE);

export const agentConfig = (config: unknown): AgentConfig =>
	parsed(CURRENT_AGENT_CONFIG, config ?? {}, "config");

export const applyConfig = (config: unknown): ApplyConfig =>
	parsed(APPLY_CONFIG, config ?? {}, "config");

export const commitsConfig = (config: unknown): CommitsConfig =>
	parsed(COMMITS_CONFIG, config ?? {}, "config");

export function requireTarget(setup: RepoSetup): Target {
	if (!setup.target)
		throw new Error(
			"config 'target.repo' is not set. Set it to the repository lanes are cut from",
		);
	return setup.target;
}

export function namedCheck(target: Target, name: string): CheckSpec {
	const spec = Object.hasOwn(target.checks, name)
		? target.checks[name]
		: undefined;
	if (!spec)
		throw new Error(
			`check '${name}' is not in config 'target.checks'. ${useOneOf(Object.keys(target.checks), "Add it under 'target.checks'")}`,
		);
	return spec;
}

export const noHint = (name: string) => ({
	message: `check '${name}' has no hint, and an agent cannot use a check without one`,
	hint: `Add target.checks.${name}.hint, in the inline form { run, hint }`,
});

export type AgentCheck = CheckSpec & { hint: string };

export function agentCheck(target: Target, name: string): AgentCheck {
	const { hint, ...spec } = namedCheck(target, name);
	if (hint === undefined) {
		const why = noHint(name);
		throw new Error(`${why.message}. ${why.hint}`);
	}
	return { ...spec, hint };
}

export function checkConfig(config: unknown): CheckConfig {
	const { lane, check, stopOnFail } = parsed<{
		lane: LaneInput;
		check?: RawCheck;
		stopOnFail?: boolean;
	}>(CHECK_CONFIG, config ?? {}, "config");
	return typeof check === "object"
		? { lane, check: checkSpec(check), stopOnFail }
		: { lane, check, stopOnFail };
}

export const useOneOf = (names: string[], add: string) =>
	names.length ? `Use one of: ${listed(names)}` : add;

export const andList = (items: readonly string[]) =>
	new Intl.ListFormat("en-GB", { type: "conjunction" }).format(items);

export const listed = (names: Iterable<string>) =>
	[...names].map((n) => `'${n}'`).join(", ") || "none";
