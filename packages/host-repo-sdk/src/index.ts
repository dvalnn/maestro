import { type ArtifactRef, type JsonSchema, MAESTRO_TYPE } from "@maestro/ir";
import {
	BuildError,
	type CodeContext,
	type Common,
	Dir,
	File,
	Json,
	type JsonArtifact,
	JsonFile,
	literal,
	Markdown,
	type Ref,
	type Result,
	type Type,
	type Types,
} from "@maestro/sdk";
import { hostNode, isRef } from "@maestro/sdk/host";
import { callProblems } from "./call";

export { AGENT_IN_PORTS, AGENT_OUT_PORTS, ENVELOPE_KEYS } from "./call";

/** A lane version, `<concert id>.<node instance id>`. As a param, it is a lane ref to a version of an earlier concert. */
export const Lane: Type<string> = {
	schema: { type: "string", [MAESTRO_TYPE]: "repo.lane" },
};

/** An agent's harness session, which a later agent on the same harness may continue. */
export const Session: Type<string> = {
	schema: { type: "string", [MAESTRO_TYPE]: "repo.session" },
};

type LaneMode = "fresh" | "fork" | "extend" | "read";

/** Where a node's lane comes from, as `fresh`, `fork`, `extend` and `read` make it. */
export type LaneInput<M extends LaneMode = LaneMode> = {
	readonly mode: M;
	readonly base?: string;
	readonly version?: Ref<string>;
};

/** The lane output of a node whose lane mode is `M`: none when it may read. */
export type LaneOut<M extends LaneMode> = "read" extends M
	? Record<never, never>
	: { lane: Type<string> };

/** A lane version: a node's `lane` output, or a lane ref, typed as one. */
const versionOf = (v: Ref<string> | string) =>
	typeof v === "string" ? literal(v, Lane) : v;

/** A new lane cut from the target at `base`, or at `target.base` when absent. */
export const fresh = (base?: string): LaneInput<"fresh"> =>
	base === undefined ? { mode: "fresh" } : { mode: "fresh", base };

/** A copy of version `v`. Any number of nodes may fork one version. */
export const fork = (v: Ref<string> | string): LaneInput<"fork"> => ({
	mode: "fork",
	version: versionOf(v),
});

/**
 * The lane continued from version `v`, which at most one node extends. A lane ref is never extended.
 * @throws `TYPE.options` when given options, for a caller the types do not reach: an agent continues a session by its
 * seat call's `session`.
 */
export function extend(
	v: Ref<string>,
	...removed: never[]
): LaneInput<"extend"> {
	if (removed.length)
		throw new BuildError({
			code: "TYPE.options",
			message: "extend takes no options: resume was removed",
			hint: "Continue an agent's session with session: <agent>.out.session in the seat call",
		});
	return { mode: "extend", version: v };
}

/** Version `v` with its writes discarded: the node outputs no lane and spends no extension. */
export const read = (v: Ref<string> | string): LaneInput<"read"> => ({
	mode: "read",
	version: versionOf(v),
});

/** A node's lane config, its lane input port and its lane output port. */
function lanePorts({ mode, base, version }: LaneInput): {
	config: Record<string, string>;
	in: Record<string, Ref<string>>;
	out: Types;
} {
	return {
		config: defined({ mode, base }) as Record<string, string>,
		in: version === undefined ? {} : { lane: version },
		out: mode === "read" ? {} : { lane: Lane },
	};
}

/** A file an agent writes in its outbox, and the artifact type of the output it arrives on. */
export type Output<T extends ArtifactRef = ArtifactRef> = {
	readonly type: Type<T>;
	readonly config: Readonly<Record<string, unknown>>;
};

/** A JSON file `file` whose content `type` describes. */
export const JsonOut = <T>(
	file: string,
	type: Type<T>,
): Output<JsonArtifact<T>> => ({
	type: JsonFile(type),
	config: { file, format: "json", schema: type.schema },
});

/** A Markdown file `file`. */
export const MarkdownOut = (file: string): Output => ({
	type: Markdown(),
	config: { file, format: "markdown" },
});

type Outputs = Readonly<Record<string, Output>>;

/** An artifact mounted read-only at `/in/<name>` (a file with its source's extension added), and the hint that says when the agent should read it. */
export type Attachment = { artifact: Ref<ArtifactRef>; hint: string };

type Attachments = Readonly<Record<string, Attachment>>;

/** Values inlined in an agent's task, each under a section titled by its name: a typed value or a Markdown output. */
export type Relays = Readonly<Record<string, Ref<unknown> | undefined>>;

/** An agent's report: a one-line summary, then only what the record cannot show. A list is left out when empty. */
export type Report = {
	summary: string;
	gaps?: string[];
	obstacles?: string[];
	lessons?: string[];
	sightings?: Sighting[];
};

/** Something an agent saw outside its task's scope: where it is, what is wrong and what it breaches. */
export type Sighting = { path: string; text: string; cites: string };

const LINE = { type: "string", minLength: 1 } as const;
const LINES = { type: "array", items: LINE } as const;
const SIGHTING = {
	type: "object",
	required: ["path", "text", "cites"],
	additionalProperties: false,
	properties: { path: LINE, text: LINE, cites: LINE },
} as const;

/** The schema of an agent's report. Equal to the host's `REPORT`. */
export const REPORT = {
	type: "object",
	required: ["summary"],
	additionalProperties: false,
	properties: {
		summary: LINE,
		gaps: LINES,
		obstacles: LINES,
		lessons: LINES,
		sightings: { type: "array", items: SIGHTING },
	},
} as const;

/** The typed fields of an agent's reply, by name, each a type of JSON values. */
export type Replies = Readonly<Record<string, Type<unknown>>>;

/**
 * The outputs of an agent: its report, its staged prompt, its session, its lane unless it reads one, those `O` declares
 * and the typed reply fields `R` declares.
 */
export type AgentOut<
	O extends Outputs,
	M extends LaneMode = LaneMode,
	R extends Replies = Record<never, never>,
> = {
	report: Type<Report>;
	staged: Type<ArtifactRef>;
	session: Type<string>;
} & LaneOut<M> & { [K in keyof O]: O[K]["type"] } & R;

const mapValues = <V, W>(
	record: Readonly<Record<string, V>>,
	fn: (value: V, key: string) => W,
): Record<string, W> =>
	Object.fromEntries(Object.entries(record).map(([k, v]) => [k, fn(v, k)]));

/** `record` without its undefined entries, since a config holds only JSON. */
const defined = <T extends object>(record: T) =>
	Object.fromEntries(
		Object.entries(record).filter(([, v]) => v !== undefined),
	) as Partial<T>;

const nonEmpty = <V>(record: Readonly<Record<string, V>>) =>
	Object.keys(record).length ? record : undefined;

const PLAIN_HINT =
	"Read a file param in a code node with `ctx.path`; wrap any other value in `literal(value, type)`";

/**
 * Refuses a plain value where a seat input needs a Ref, since compose bundles without a type check.
 * @throws `TYPE.relay` or `TYPE.attachments` naming the input.
 */
function checkRef(
	value: unknown,
	field: "relay" | "attachments",
	name: string,
) {
	if (isRef(value)) return;
	throw new BuildError({
		code: `TYPE.${field}`,
		message: `${field} '${name}' needs a Ref from a node output, got a plain value`,
		hint: PLAIN_HINT,
	});
}

/** An attachment's config: its `hint` and its artifact type. */
function attachmentConfig({ artifact, hint }: Attachment, name: string) {
	checkRef(artifact, "attachments", name);
	const schema: JsonSchema = artifact.type.schema;
	const type = typeof schema === "object" ? schema[MAESTRO_TYPE] : undefined;
	return defined({ hint, type });
}

/**
 * What a seat holds: the profile its agents run, whether an encore continues them, and the outputs, verdict and checks
 * the graph expects of them.
 */
export type SeatOptions<
	S extends Outputs,
	P extends Replies = Record<never, never>,
> = {
	/** The profile's name, bare or `<pack id>/<name>`; the seat's own name by default. */
	profile?: string;
	/** Marks the seat's agents as verdict agents, which rule `ok` or `rejected` on work; any other agent does the work. */
	verdict?: boolean;
	/** `false` starts the seat's agents fresh in an encore, rather than continuing their counterparts' sessions. */
	encore?: boolean;
	out?: S;
	/** Typed reply fields every call of the seat declares, as a call's `reply` does. */
	reply?: P;
	/** Names of `target.checks` the agent may run. */
	checks?: string[];
	/** Glob patterns, relative to the repository root, of the paths the agent may change; any path when absent. */
	writes?: string[];
};

/**
 * What a call of a seat adds: the task and the lane, the session it continues, attachments, relays, outputs and typed
 * reply fields, checks and write patterns.
 */
export type SeatCall<
	C extends Outputs,
	M extends LaneMode,
	R extends Replies = Replies,
> = Common & {
	task: string | Ref<string>;
	lane: LaneInput<M>;
	/** An earlier agent's `out.session` on the same harness, continued in place; a fresh session when absent. */
	session?: Ref<string>;
	attachments?: Attachments;
	/** Values inlined in the task after its text, each under a `## <name>` section, in this order. */
	relay?: Relays;
	out?: C;
	/**
	 * Typed fields of the agent's reply, beside its report, each an output the host validates against its type. The
	 * agent gives each unless it is blocked, a rejection included.
	 */
	reply?: R;
	/** Names of `target.checks` the agent may run, beside the seat's. */
	checks?: string[];
	/** Glob patterns of the paths the agent may change, beside the seat's. */
	writes?: string[];
};

/** The names of `a` then those of `b` not in `a`, or nothing when there are none. */
function union(a: string[] = [], b: string[] = []): string[] | undefined {
	const all = [...new Set([...a, ...b])];
	return all.length ? all : undefined;
}

/**
 * Seat `name` (ADR 0013), as a function that emits a `repo.agent` node (see the host-repo README) per call: a coding
 * agent running the seat's profile on `task` in its lane. A call's outputs and reply fields add to the seat's, the call's winning on a
 * name, and its checks and write patterns add to the seat's.
 */
export function seat<
	S extends Outputs = Record<never, never>,
	P extends Replies = Record<never, never>,
>(name: string, standing: SeatOptions<S, P> = {}) {
	return <
		C extends Outputs = Record<never, never>,
		M extends LaneMode = LaneMode,
		R extends Replies = Record<never, never>,
	>(
		call: SeatCall<C, M, R>,
	): Result<AgentOut<Omit<S, keyof C> & C, M, Omit<P, keyof R> & R>> => {
		const {
			task,
			lane,
			session,
			attachments = {},
			relay = {},
			out: callOut,
			reply: callReply = {},
			checks,
			writes,
			...common
		} = call;
		const out: Outputs = { ...standing.out, ...callOut };
		const reply: Replies = { ...standing.reply, ...callReply };
		const ports = lanePorts(lane);
		const present = defined(relay) as Record<string, Ref<unknown>>;
		const relays = Object.entries(present).map(([name, r]) => {
			checkRef(r, "relay", name);
			return { name, schema: r.type.schema };
		});
		const attachmentConfigs = nonEmpty(
			mapValues(attachments, attachmentConfig),
		);
		const replySchemas = nonEmpty(mapValues(reply, (t) => t.schema));
		const outputConfigs = nonEmpty(mapValues(out, (o) => o.config));
		const config = {
			attachments: attachmentConfigs,
			relay: relays.length ? relays : undefined,
			reply: replySchemas,
			out: outputConfigs,
		};
		const [problem] = callProblems(config);
		if (problem)
			throw new BuildError({
				code: problem.rule === "name" ? "SCOPE.name" : `TYPE.${problem.field}`,
				message: problem.message,
				hint: problem.hint,
			});
		return hostNode("repo.agent", {
			...common,
			in: {
				prompt: task,
				...mapValues(attachments, (a) => a.artifact),
				...present,
				...ports.in,
				session,
			},
			out: {
				report: Json<Report>(REPORT),
				staged: Dir(),
				session: Session,
				...ports.out,
				...reply,
				...mapValues(out, (o) => o.type),
			},
			config: defined({
				profile: standing.profile ?? name,
				seat: name,
				lane: ports.config,
				verdict: standing.verdict,
				encore: standing.encore,
				checks: union(standing.checks, checks),
				writes: union(standing.writes, writes),
				...config,
			}),
		}) as Result<AgentOut<Omit<S, keyof C> & C, M, Omit<P, keyof R> & R>>;
	};
}

/** An inline check: shell lines run in order, with a duration such as `10m`, binds and environment. */
export type InlineCheck = {
	run: string | string[];
	timeout?: string;
	readOnly?: string[];
	writable?: string[];
	env?: Record<string, string>;
};

export type CheckOut<M extends LaneMode = LaneMode> = {
	logs: Type<ArtifactRef>;
	output: Type<ArtifactRef>;
} & LaneOut<M>;

/**
 * A `repo.check` node in `lane`. `which` picks what it runs:
 * - absent, every check of `target.checks`;
 * - a name, that check of `target.checks`;
 * - an inline check.
 *
 * With `stopOnFail`, the first check that fails or rejects stops the node, so a later check does not run.
 */
export function check<M extends LaneMode>(
	lane: LaneInput<M>,
	which?: string | InlineCheck,
	{ stopOnFail, ...common }: Common & { stopOnFail?: boolean } = {},
): Result<CheckOut<M>> {
	const ports = lanePorts(lane);
	return hostNode("repo.check", {
		...common,
		in: ports.in,
		out: { logs: File(), output: Dir(), ...ports.out },
		config: defined({
			lane: ports.config,
			check: typeof which === "object" ? defined(which) : which,
			stopOnFail,
		}),
	}) as Result<CheckOut<M>>;
}

/**
 * A `repo.changeset` node: the patch series of version `v` as a directory, with a commit `message` when given. Given
 * `since`, a version `v` extends, only the patches after it. It opens no lane and spends no extension.
 */
export function changeset(
	v: Ref<string> | string,
	{
		message,
		since,
		...common
	}: Common & {
		message?: string | Ref<string>;
		since?: Ref<string> | string;
	} = {},
): Result<{ changeset: Type<ArtifactRef> }> {
	return hostNode("repo.changeset", {
		...common,
		in: defined({
			lane: versionOf(v),
			message,
			since: since === undefined ? undefined : versionOf(since),
		}),
		out: { changeset: Dir() },
	});
}

/**
 * A `repo.commits` node: the target commits git revisions `revs` name (`A..B`, `C^!`, or a bare `B` from `target.base`),
 * resolved once, as a lane version whose base is their one merge base. It opens no lane, and its version is never
 * extended.
 */
export function commits(
	revs: string,
	common: Common = {},
): Result<{ lane: Type<string> }> {
	return hostNode("repo.commits", {
		...common,
		out: { lane: Lane },
		config: { revs },
	});
}

export type ApplyOptions = Common & {
	/** `3way` by default; `clean` refuses a changeset that does not apply cleanly. */
	strategy?: "3way" | "clean";
};

/**
 * A `repo.apply` node: `changeset` applied to `lane`. A conflict rejects it, with a version holding the markers for an
 * agent to extend.
 */
export function apply(
	lane: LaneInput<"fresh" | "fork" | "extend">,
	changeset: Ref<ArtifactRef>,
	{ strategy, ...common }: ApplyOptions = {},
): Result<{ lane: Type<string> }> {
	const ports = lanePorts(lane);
	return hostNode("repo.apply", {
		...common,
		in: { ...ports.in, changeset },
		out: { lane: Lane },
		config: defined({ lane: ports.config, strategy }),
	});
}

/**
 * What the repo host gives a code node as `env.repo` when it has a target. The worker freezes `ctx.env`, this with it,
 * before it calls the code: copy a list to sort it. Tell `sparse`'s forms apart with `sparseDirs`, since `Array.isArray`
 * narrows the frozen list to a mutable array.
 */
export type RepoEnv = Readonly<{
	/** The target repository's path. */
	target: string;
	base: string | null;
	/** Directories to check out, or sparse-checkout patterns; `null` when unset. */
	sparse: readonly string[] | Readonly<{ patterns: readonly string[] }> | null;
	/** The commit `base` names; `null` when unresolved. */
	revision: string | null;
	/** A digest over the files of every profile the roots hold. */
	profiles: string;
}>;

const isStrings = (v: unknown): v is string[] =>
	Array.isArray(v) && v.every((x) => typeof x === "string");

const isSparse = (v: unknown): v is NonNullable<RepoEnv["sparse"]> =>
	isStrings(v) ||
	(typeof v === "object" &&
		v !== null &&
		isStrings((v as { patterns?: unknown }).patterns));

const isTextOrNull = (v: unknown): v is string | null =>
	v === null || typeof v === "string";

/** The names of the fields of `repo` whose values are not of their documented type. */
function malformed(repo: Readonly<Record<string, unknown>>): string[] {
	const ok = {
		target: typeof repo.target === "string",
		base: isTextOrNull(repo.base),
		sparse: repo.sparse === null || isSparse(repo.sparse),
		revision: isTextOrNull(repo.revision),
		profiles: typeof repo.profiles === "string",
	};
	return Object.entries(ok)
		.filter(([, valid]) => !valid)
		.map(([name]) => name);
}

/**
 * The repo host's environment for a code node.
 * @throws Error when the host gave no target, or a field is not of its documented type.
 */
export function repoEnv(ctx: CodeContext): RepoEnv {
	const repo = ctx.env.repo;
	if (typeof repo?.target !== "string")
		throw new Error("the repo host gave no target\nSet target.repo");
	const bad = malformed(repo);
	if (bad.length)
		throw new Error(
			`the repo host gave a malformed ${bad.map((n) => `env.repo.${n}`).join(", ")}\nCheck the repo host's version`,
		);
	return repo as RepoEnv;
}

/** Whether `sparse` is a list of directories, rather than sparse-checkout patterns or `null`. */
export function sparseDirs(
	sparse: RepoEnv["sparse"],
): sparse is readonly string[] {
	return Array.isArray(sparse);
}
