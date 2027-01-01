import {
	lstatSync,
	mkdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { sha256Hex } from "@maestro/core";
import type {
	HostContext,
	HostInstance,
	HostNodeResult,
	HostSetup,
	NodeKind,
} from "@maestro/core/host";
import type { Inputs } from "@maestro/core/node";
import { yamlOf } from "@maestro/host-repo-sdk/yaml";
import {
	CORE_TYPES,
	canonicalJson,
	compact,
	durationText,
	type HostEvent,
	type HostNode,
	MAESTRO_TYPE,
	messageOf,
	type Ports,
	tokensOf,
	validator,
	violations,
} from "@maestro/ir";
import pkg from "../../package.json";
import {
	type AgentEnvironment,
	type ContextPolicy,
	environmentChecks,
	type Harness,
	type HarnessEvent,
	type HarnessRequest,
	type HarnessResult,
	METRIC,
	type Metrics,
	type ObservedEnvironment,
	OUTBOX,
	type Output,
	type Runtime,
	SESSION_DIR,
} from "../harness/index";
import type { Lane, Version } from "../lane/index";
import {
	attachmentPath,
	mountedName,
	PROFILES,
	type Profile,
	type ProfileFields,
	resolveProfile,
	seatBinding,
	type Unsettled,
} from "../profile/index";
import type { Bind } from "../sandbox/index";
import { type AgentChecks, stageChecks } from "./agent-checks";
import { writeChangeset } from "./apply";
import {
	AGENT_CONFIG,
	AGENT_KIND,
	type AgentCheck,
	type AgentConfig,
	agentCheck,
	agentConfig,
	isLegacyAgent,
	LANE_PORT,
	listed,
	type RepoSetup,
	repoSetup,
	requireTarget,
	SESSION_PORT,
	SESSION_TYPE,
	setupIn,
} from "./config";
import { counterpartSession, heardIn, keysOf } from "./encore";
import {
	CUT_OFF,
	correction,
	type Envelope,
	envelopeOf,
	fileCorrection,
	frame,
	HANDOFF_NOTE,
	HANDOFF_TURN,
	handoffMessage,
	LAST_TURN,
	offersSightings,
	REPORT,
	type ReplyKind,
	type Run,
	reply,
	replyKind,
} from "./frame";
import { artifactInput, textInput } from "./inputs";
import {
	changeList,
	lanePorts,
	readOnlyBinds,
	versionAt,
	withLane,
} from "./lane-input";
import { type Live, liveInstances } from "./live";
import {
	keepLatest,
	mintSession,
	openSession,
	openTarget,
	replacePartial,
	type Session,
} from "./store";
import {
	type Asked,
	type Attached,
	askedOf,
	type Relayed,
	taskOf,
} from "./task";
import type { RanOn } from "./text";
import { chatTurn, continuation, digests, keepTurn, type Turn } from "./turn";
import { contextIn, keepWindow } from "./windows";

// Between an instance id and a session's index in the id of a session a handoff starts, as in `<instance>#2`.
const SESSION_INDEX = "#";

const MAX_CORRECTIONS = 2;

const MAX_RETRIES = 2;
const RETRY_WAIT_MS = 30_000;

const LAST_TURN_MS = 300_000;
// The last turn's share of the token limit, as a divisor.
const LAST_TURN_SHARE = 10;
// Output tokens the floor of the last turn's allowance leaves for writing its files and its reply.
const LAST_TURN_REPLY = 2_000;

const TEXT = { type: "string" };
const SESSION = { type: "string", [MAESTRO_TYPE]: SESSION_TYPE };

type AgentLimits = ProfileFields["limits"];

// Compose asks for ports before it runs `validate`. An agent built before profiles keeps its own, as an error here would
// hide the refusal by name that `validate` gives.
function agentPorts(node: HostNode): { in: Ports; out: Ports } {
	if (isLegacyAgent(node.config))
		return { in: node.in ?? {}, out: node.out ?? {} };
	const config = agentConfig(node.config);
	const lane = lanePorts(config.lane);
	const declared = Object.entries(config.out ?? {}).map(([port, o]) => [
		port,
		o.format === "json"
			? {
					...(typeof o.schema === "object" && o.schema),
					[MAESTRO_TYPE]: CORE_TYPES.jsonFile,
				}
			: { [MAESTRO_TYPE]: CORE_TYPES.markdown },
	]);
	const fields = Object.entries(config.reply ?? {});
	const attachments = Object.entries(config.attachments ?? {}).map(
		([name, attachment]) => [
			name,
			{ [MAESTRO_TYPE]: attachment.type ?? CORE_TYPES.file },
		],
	);
	return {
		in: {
			prompt: TEXT,
			...Object.fromEntries(
				(config.relay ?? []).map(({ name, schema }) => [name, schema]),
			),
			...Object.fromEntries(attachments),
			...lane.in,
			...(node.in?.[SESSION_PORT] && { [SESSION_PORT]: SESSION }),
		},
		out: {
			report: REPORT,
			staged: { [MAESTRO_TYPE]: CORE_TYPES.dir },
			[SESSION_PORT]: SESSION,
			...lane.out,
			...Object.fromEntries(fields),
			...Object.fromEntries(declared),
		},
	};
}

// Only a regular file directly in the outbox is read, so a link cannot reach outside it.
function outputProblem(outbox: string, o: Output): string | undefined {
	const shown = `${OUTBOX}/${o.file}`;
	const stats = lstatSync(join(outbox, o.file), { throwIfNoEntry: false });
	if (!stats) return `the agent wrote no ${shown}`;
	if (!stats.isFile()) return `${shown} is not a regular file`;
	if (o.format === "markdown") return undefined;
	let value: unknown;
	try {
		value = JSON.parse(readFileSync(join(outbox, o.file), "utf8"));
	} catch (e) {
		return `${shown} is not JSON: ${messageOf(e)}`;
	}
	const found = violations(validator(), o.schema, value, (at) =>
		[shown, ...at].join(" at "),
	);
	return found.length ? found.join("; ") : undefined;
}

function readOutbox(
	outbox: string,
	out: Record<string, Output>,
): { outputs: Record<string, string> } | { problem: string } {
	const outputs: Record<string, string> = {};
	for (const [port, o] of Object.entries(out)) {
		const problem = outputProblem(outbox, o);
		if (problem) return { problem: `output '${port}': ${problem}` };
		outputs[port] = join(outbox, o.file);
	}
	return { outputs };
}

function continued(
	root: string,
	id: string,
	harness: string,
	node: string,
	profile: string,
): Session {
	const session = openSession(root, id);
	if (session.harness !== harness)
		throw new Error(
			`'${node}' runs profile ${profile} on harness '${harness}' and continues session ${id}, of harness '${session.harness}'. Give '${node}' a profile on harness '${session.harness}', or drop its session`,
		);
	return session;
}

// What a cut-off agent gave in its last turn, checked: its envelope and its declared files by port.
type HandedIn = { envelope: Envelope; files: Record<string, string> };

type End = { envelope: Envelope } | { failure: string; handedIn?: HandedIn };

type Turns = { metrics: Metrics; session: Session } & End;

export function addMetrics(sum: Metrics, add: Metrics) {
	for (const [k, v] of Object.entries(add)) sum[k] = (sum[k] ?? 0) + v;
}

type Limiter = {
	usage: (metrics: Metrics) => void;
	trip: (reason: string) => void;
	/** Sets the token limit of a limiter given none. A limit once set stays. */
	bound: (tokens: number) => void;
	/** Whether the timeout or the token limit stopped the agent, rather than a `trip` from outside. */
	passed: () => boolean;
	end: () => void;
};

function limiter(limits: AgentLimits, live: Live): Limiter {
	const spent: Metrics = {};
	let passed = false;
	const trip = (reason: string) => {
		if (live.limit !== undefined) return;
		live.limit = reason;
		void live.stop?.();
	};
	const pass = (reason: string) => {
		passed ||= live.limit === undefined;
		trip(reason);
	};
	const { timeout } = limits;
	let { tokens } = limits;
	const check = () => {
		const total = tokensOf(spent);
		if (tokens !== undefined && total > tokens)
			pass(
				`passed its token limit of ${compact(tokens)} (${compact(total)} spent)`,
			);
	};
	const timer =
		timeout === undefined
			? undefined
			: setTimeout(
					() => pass(`passed its timeout of ${durationText(timeout)}`),
					timeout,
				);
	return {
		usage(metrics) {
			addMetrics(spent, metrics);
			check();
		},
		trip,
		bound(limit) {
			tokens ??= limit;
			check();
		},
		passed: () => passed,
		end: () => clearTimeout(timer),
	};
}

export const sessionsOf = (max: number) => max + 1;

type Handoff = {
	/** In tokens. */
	at: number;
	max: number;
	/** The policy's config key, `profiles.<name>.context`. */
	key: string;
	/** The task as first given, which every fresh session is given again. */
	task: string;
	/** Starts the instance's session of 1-based `index`, handed off from session `from`. */
	mint: (index: number, from: Session) => Session;
};

type Talk = {
	harness: Harness;
	live: Live;
	emit: HostContext["emit"];
	staged: string;
	kind: ReplyKind;
	outbox: string;
	out: Record<string, Output>;
	guard: Limiter;
	handoff?: Handoff;
	compacted: () => void;
	sized?: (context: number) => void;
	window: (tokens: number) => void;
	environment: (observed: ObservedEnvironment) => void;
	/** Takes the model each answer names, undefined for one that names none. */
	answered: (model: string | undefined) => void;
};

function observe(talk: Talk, e: HarnessEvent, at: number | undefined) {
	if (e.kind === "usage") talk.guard.usage(e.metrics);
	if (e.kind === "compaction") talk.compacted();
	if (e.kind === "context") talk.sized?.(e.used);
	if (e.kind === "window") talk.window(e.tokens);
	if (e.kind === "answer") talk.answered(e.model);
	if (e.kind === "environment") {
		const { kind: _, ...observed } = e;
		talk.environment(observed);
	}
	return e.kind === "context" && at !== undefined && e.used >= at;
}

type Usage = Extract<HarnessEvent, { kind: "usage" }>;

function paired(
	held: Usage | undefined,
	e: HarnessEvent,
): [out: HostEvent[], held: Usage | undefined] {
	if (e.kind === "answer") return [[], held];
	if (e.kind === "context" && held !== undefined)
		return [[{ ...e, metrics: held.metrics }], undefined];
	const out = held === undefined ? [] : [held];
	return e.kind === "usage" ? [out, e] : [[...out, e], undefined];
}

// Once a context event reaches `at`, the turn is cancelled, and reported `full` unless it settled with its result first.
async function turn(talk: Talk, req: HarnessRequest, at?: number) {
	const run = talk.harness.run(req);
	talk.live.stop = () => run.cancel();
	let full = false;
	let held: Usage | undefined;
	for await (const e of run.events) {
		if (e.kind === "raw") continue;
		const [out, next] = paired(held, e);
		held = next;
		for (const event of out) talk.emit(event);
		if (observe(talk, e, at) && !full) {
			full = true;
			void run.cancel();
		}
	}
	if (held !== undefined) talk.emit(held);
	const result = await run.result;
	return { result, full: full && result.outcome === "failed" };
}

function pause(ms: number, live: Live): Promise<void> {
	return new Promise((resolve) => {
		const timer = setTimeout(resolve, ms);
		live.stop = async () => {
			clearTimeout(timer);
			resolve();
		};
	});
}

type Next = { envelope: Envelope } | { failure: string } | { prompt: string };

function next(reply: string, spent: boolean, kind: ReplyKind): Next {
	const envelope = envelopeOf(reply, kind);
	if (typeof envelope !== "string") return { envelope };
	return spent
		? {
				failure: `the final reply is not the JSON object asked for after ${MAX_CORRECTIONS} corrections: ${envelope}. Check the profile's model follows the reply contract in staged/instructions.md`,
			}
		: { prompt: correction(envelope, kind) };
}

async function recover(
	result: HarnessResult,
	retries: number,
	live: Live,
	emit: HostContext["emit"],
): Promise<string | undefined> {
	if (live.limit) return live.limit;
	const reason = result.reason ?? "the harness failed";
	if (!result.transient) return reason;
	if (live.cancelled) return "cancelled";
	if (retries === MAX_RETRIES)
		return `${reason} (after ${retries + 1} attempts)`;
	emit({
		kind: "fault",
		reason: `${reason}. Retry ${retries + 1} of ${MAX_RETRIES} in ${RETRY_WAIT_MS / 1000}s`,
		transient: true,
	});
	await pause(RETRY_WAIT_MS, live);
	return undefined;
}

async function within<T>(
	limits: AgentLimits,
	live: Live,
	body: (guard: Limiter) => Promise<T>,
): Promise<T> {
	const guard = limiter(limits, live);
	try {
		return await body(guard);
	} finally {
		guard.end();
	}
}

const halted = (live: Live) =>
	live.limit ?? (live.cancelled ? "cancelled" : undefined);

type Talking = {
	req: HarnessRequest;
	session: Session;
	index: number;
	corrections: number;
	retries: number;
	metrics: Metrics;
};

async function follow(
	talk: Talk,
	state: Talking,
	result: HarnessResult,
): Promise<End | undefined> {
	if (result.outcome === "failed") {
		const failure = await recover(result, state.retries, talk.live, talk.emit);
		if (failure !== undefined) return { failure };
		state.retries++;
		state.req = { ...state.req, prompt: CUT_OFF };
		return undefined;
	}
	if (talk.live.limit !== undefined) return { failure: talk.live.limit };
	const spent = state.corrections === MAX_CORRECTIONS;
	const step = next(result.reply, spent, talk.kind);
	const prompt = "envelope" in step ? filed(talk, step.envelope, spent) : step;
	if (!("prompt" in prompt)) return prompt;
	state.corrections++;
	state.req = { ...state.req, prompt: prompt.prompt };
	writeFileSync(
		join(talk.staged, `correction-${state.corrections}.md`),
		prompt.prompt,
	);
	return undefined;
}

// Once `spent`, an envelope with a bad declared output is returned anyway, and `settle` fails it with that problem.
function filed(talk: Talk, envelope: Envelope, spent: boolean): Next {
	if (envelope.blocked !== undefined || (envelope.outcome ?? "ok") !== "ok")
		return { envelope };
	const read = readOutbox(talk.outbox, talk.out);
	if (!("problem" in read)) return { envelope };
	return spent
		? { envelope }
		: { prompt: fileCorrection(read.problem, talk.kind) };
}

// A regular file only, so a link cannot reach outside.
function noteAt(path: string): string | undefined {
	if (!lstatSync(path, { throwIfNoEntry: false })?.isFile()) return undefined;
	return readFileSync(path, "utf8").trim() || undefined;
}

async function handOff(
	talk: Talk,
	handoff: Handoff,
	state: Talking,
): Promise<End | undefined> {
	const halt = halted(talk.live);
	if (halt) return { failure: halt };
	if (state.index > handoff.max)
		return {
			failure: `context: session ${state.index} filled, past ${handoff.key}.max of ${handoff.max} handoffs. Raise ${handoff.key}.max, or split the task`,
		};
	const note = join(state.session.dir, HANDOFF_NOTE);
	rmSync(note, { force: true });
	const { result } = await turn(talk, { ...state.req, prompt: HANDOFF_TURN });
	addMetrics(state.metrics, result.metrics);
	const stopped = halted(talk.live);
	if (stopped) return { failure: stopped };
	if (result.outcome === "failed")
		return {
			failure: `context: handoff turn failed: ${result.reason ?? "the harness failed"}`,
		};
	const text = noteAt(note);
	if (text === undefined)
		return {
			failure: `context: no handoff note from session ${state.index}. Check the profile's model writes ${SESSION_DIR}/${HANDOFF_NOTE} when asked`,
		};
	talk.emit(sessionEvent(state, "handoff"));
	state.index++;
	state.session = handoff.mint(state.index, state.session);
	const prompt = handoffMessage(
		state.index,
		sessionsOf(handoff.max),
		text,
		handoff.task,
	);
	writeFileSync(join(talk.staged, `session-${state.index}.md`), prompt);
	state.req = {
		...state.req,
		prompt,
		session: { dir: state.session.dir, id: state.session.harnessId },
	};
	return undefined;
}

const owesLastTurn = (
	{ guard, live }: Talk,
	end: End,
): end is Extract<End, { failure: string }> =>
	"failure" in end && guard.passed() && !live.cancelled;

// The larger of the share of `limit` and the cost of two reads of `context`, the first uncached, and a short reply.
function allowance(limit: number, context: number): number {
	const floor = tokensOf({
		[METRIC.tokensCacheWrite]: context,
		[METRIC.tokensCacheRead]: context,
		[METRIC.tokensOut]: LAST_TURN_REPLY,
	});
	return Math.max(limit / LAST_TURN_SHARE, floor);
}

// A last turn runs on its own `Live`, as the agent's holds the limit that stopped it. Its token limit is set by the
// first context size it reports, so until then only its timeout bounds it.
async function handIn(
	talk: Talk,
	state: Talking,
	{ tokens }: AgentLimits,
): Promise<HandedIn | undefined> {
	const last: Live = { cancelled: false };
	talk.live.stop = async () => last.stop?.();
	const bounds = { timeout: LAST_TURN_MS, tokens: undefined };
	const { result } = await within(bounds, last, (guard) => {
		const sized = (context: number) => {
			if (tokens !== undefined && context > 0)
				guard.bound(allowance(tokens, context));
		};
		const req = { ...state.req, prompt: LAST_TURN };
		return turn({ ...talk, live: last, guard, sized }, req);
	});
	addMetrics(state.metrics, result.metrics);
	if (last.limit !== undefined || result.outcome === "failed") return undefined;
	const envelope = envelopeOf(result.reply, talk.kind);
	if (typeof envelope === "string" || envelope.blocked !== undefined)
		return undefined;
	const read = readOutbox(talk.outbox, talk.out);
	return "problem" in read ? undefined : { envelope, files: read.outputs };
}

type Ended = "handoff" | "settled" | "failed";

const sessionEvent = (state: Talking, ended: Ended, reason?: string) => ({
	kind: "session",
	id: state.session.id,
	index: state.index,
	ended,
	...(reason !== undefined && { reason }),
});

async function converse(
	talk: Talk,
	req: HarnessRequest,
	session: Session,
	limits: AgentLimits,
): Promise<Turns> {
	const state: Talking = {
		req,
		session,
		index: 1,
		corrections: 0,
		retries: 0,
		metrics: {},
	};
	let end: End | undefined;
	while (end === undefined) {
		const halt = halted(talk.live);
		if (halt) {
			end = { failure: halt };
			break;
		}
		const { result, full } = await turn(talk, state.req, talk.handoff?.at);
		addMetrics(state.metrics, result.metrics);
		end =
			full && talk.handoff
				? await handOff(talk, talk.handoff, state)
				: await follow(talk, state, result);
	}
	if (owesLastTurn(talk, end))
		end = { ...end, handedIn: await handIn(talk, state, limits) };
	if (talk.handoff)
		talk.emit(
			"failure" in end
				? sessionEvent(state, "failed", end.failure)
				: sessionEvent(state, "settled"),
		);
	return { metrics: state.metrics, session: state.session, ...end };
}

function systemPrompt(instructions: string[] | undefined, run: Run): string {
	const own = (instructions ?? []).map(
		(file) => `${readFileSync(file, "utf8").trimEnd()}\n\n`,
	);
	return `${own.join("")}${frame(run)}`;
}

export function stage(
	dir: string,
	prompt: string,
	instructions: string[] | undefined,
	run: Run,
) {
	writeFileSync(join(dir, "prompt.md"), prompt);
	const path = join(dir, "instructions.md");
	writeFileSync(path, `${systemPrompt(instructions, run)}\n`);
	return path;
}

type Seated = {
	session: Session;
	continues: boolean;
	/** Digest of the job its counterpart last answered, in an encore. */
	job?: string;
	fallback?: string;
};

type Staging = Seated & {
	profile: Profile;
	config: AgentConfig;
	staged: string;
	outbox: string;
};

/** The kind of the event that says who runs an instance, and under which limits. */
export const AGENT_EVENT = "agent";

const runtimeOf = ({ harness, model, thinking }: Runtime) => ({
	harness,
	model,
	thinking,
});

type Sealed = { version?: string } | { refused: string };

async function sealWithin(lane: Lane, writes: string[] = []): Promise<Sealed> {
	const globs = writes.map((pattern) => new Bun.Glob(pattern));
	const outside = globs.length
		? (await lane.changes()).filter((path) => !globs.some((g) => g.match(path)))
		: [];
	if (!outside.length) return { version: await lane.seal() };
	return {
		refused: `changed paths outside its write scope ${writes.join(", ")}: ${changeList(outside)}. Widen the seat's or the call's \`writes\`, or tell the agent to leave those paths alone`,
	};
}

const ranOf = ({ profile, fallback }: Staging, session: Session) => ({
	session: session.id,
	sessionDir: session.dir,
	...runtimeOf(profile.fields.runtime),
	profile,
	...(fallback !== undefined && { encoreFresh: fallback }),
});

function outputsOf(
	{ staged }: Staging,
	session: Session,
	{ report, fields }: Envelope,
	files: Record<string, string>,
) {
	if (Object.keys(fields).length > 0)
		writeFileSync(join(staged, "outputs.yaml"), yamlOf(fields));
	return { report, staged, [SESSION_PORT]: session.id, ...files, ...fields };
}

// Only a read-only agent's outputs pass on: another's unfinished work never does (ADR 0012).
function cutOff(
	staging: Staging,
	{ metrics, session, failure, handedIn }: Extract<Turns, { failure: string }>,
): HostNodeResult {
	const ran = ranOf(staging, session);
	const failed = { outcome: "failed", reason: failure, metrics } as const;
	if (!handedIn) return { ...failed, enrichment: ran };
	const { envelope, files } = handedIn;
	const enrichment = { ...ran, report: envelope.report };
	return staging.config.lane.mode === "read"
		? {
				...failed,
				outputs: outputsOf(staging, session, envelope, files),
				enrichment,
			}
		: { ...failed, enrichment };
}

async function settle(
	staging: Staging,
	turns: Turns,
	seal: () => Promise<Sealed>,
): Promise<HostNodeResult> {
	if ("failure" in turns) return cutOff(staging, turns);
	const { metrics, session } = turns;
	const ran = ranOf(staging, session);
	const { blocked, outcome = "ok", report } = turns.envelope;
	// A rejected verdict's reason is its ruling, the report's summary (ADR 0012).
	const reason = report.summary;
	// The report rides the enrichment too, since a blocked or failed agent has no outputs.
	const enrichment = { ...ran, report };
	if (blocked !== undefined)
		return {
			outcome: "failed",
			reason: `blocked: ${blocked}`,
			metrics,
			enrichment,
		};
	const read = readOutbox(staging.outbox, staging.config.out ?? {});
	if ("problem" in read)
		return outcome === "ok"
			? { outcome: "failed", reason: read.problem, metrics, enrichment }
			: { outcome, reason, metrics, enrichment };
	const sealed = await seal();
	if ("refused" in sealed)
		return { outcome: "failed", reason: sealed.refused, metrics, enrichment };
	const { version } = sealed;
	const outputs = {
		...outputsOf(staging, session, turns.envelope, read.outputs),
		...(version && { [LANE_PORT]: version }),
	};
	return outcome === "ok"
		? { outcome, outputs, metrics, enrichment }
		: { outcome, reason, outputs, metrics, enrichment };
}

// What the harness reported over an agent's run, each the latest.
type Reported = { environment?: ObservedEnvironment; model?: string };

function withReported(
	result: HostNodeResult,
	declared: AgentEnvironment | undefined,
	{ environment, model }: Reported,
): HostNodeResult {
	const ranOn: RanOn = {
		model,
		harnessVersion: environment?.version,
		maestroVersion: pkg.version,
	};
	return {
		...result,
		enrichment: {
			...result.enrichment,
			ranOn,
			...(declared &&
				environment && {
					environment: environmentChecks(declared, environment),
				}),
		},
	};
}

// The partial is no lane version, so nothing takes it as input.
async function keepPartial(
	result: HostNodeResult,
	lane: Lane,
	root: string,
	version: Version,
): Promise<HostNodeResult> {
	if (result.outcome !== "failed" || !(await lane.changes()).length)
		return result;
	const changeset = await lane.changeset();
	const partial = replacePartial(root, version, (dir) =>
		writeChangeset(dir, changeset, undefined),
	);
	return { ...result, enrichment: { ...result.enrichment, partial } };
}

type Extras = AgentChecks & {
	sources: Record<string, string>;
	/** The names in `sources` its profile gives, not the graph. */
	own: ReadonlySet<string>;
	attached: Attached[];
};

const relayedOf = (
	config: AgentConfig,
	inputs: Inputs,
	context: HostContext,
): Relayed[] =>
	(config.relay ?? []).map(({ name: title, schema }) => {
		const value = inputs[title];
		const markdown =
			typeof schema === "object" &&
			schema[MAESTRO_TYPE] === CORE_TYPES.markdown;
		const text = markdown
			? readFileSync(artifactInput(inputs, context, title), "utf8")
			: typeof value === "string"
				? value
				: yamlOf(value);
		return { title, text };
	});

const FORMATS: Record<string, string> = {
	[CORE_TYPES.markdown]: "markdown",
	[CORE_TYPES.jsonFile]: "json",
};

const agentChecks = (config: AgentConfig, setup: RepoSetup) =>
	(config.checks ?? []).map((name): [string, AgentCheck] => [
		name,
		agentCheck(requireTarget(setup), name),
	]);

function extrasOf(
	{ config, profile }: Staging,
	named: [string, AgentCheck][],
	inputs: Inputs,
	context: HostContext,
	base: string,
	path: string,
): Extras {
	const graph = Object.entries(config.attachments ?? {});
	const own = Object.entries(profile.fields.attachments);
	const checks = stageChecks(context.scratch, named, base, path);
	const fromGraph = Object.fromEntries(
		graph.map(([name]) => [name, artifactInput(inputs, context, name)]),
	);
	const mounted = (given: [string, string][]) =>
		Object.fromEntries(
			given.map(([name, src]) => [mountedName(name, src), src]),
		);
	const ownSources = mounted(own.map(([name, a]) => [name, a.path]));
	const sources = { ...mounted(Object.entries(fromGraph)), ...ownSources };
	const mounts: Bind[] = Object.entries(sources).map(([name, src]) => ({
		src,
		dst: attachmentPath(name),
	}));
	const attached: Attached[] = [
		...graph.map(([name, { hint, type }]) => ({
			name,
			hint,
			format: type && FORMATS[type],
			source: fromGraph[name] as string,
		})),
		...own.map(([name, { hint, path }]) => ({ name, hint, source: path })),
	];
	return {
		...checks,
		sources,
		own: new Set(Object.keys(ownSources)),
		attached,
		readOnly: [...mounts, ...checks.readOnly],
	};
}

const encoreMatches = (instance: HostInstance, config: AgentConfig) =>
	config.encore !== false && !instance.node.in?.[SESSION_PORT];

function sessionOf(
	root: string,
	inputs: Inputs,
	instance: HostInstance,
	staging: Pick<Staging, "profile" | "config">,
	{ concert, encore }: HostContext,
): Seated {
	const { profile, config } = staging;
	const { harness } = profile.fields.runtime;
	const given = inputs[SESSION_PORT];
	if (typeof given === "string")
		return {
			session: continued(root, given, harness, instance.node.id, profile.name),
			continues: true,
		};
	const matched =
		encore === undefined || !encoreMatches(instance, config)
			? undefined
			: counterpartSession(root, encore.of, instance, {
					harness,
					profile: profile.name,
				});
	if (matched && "session" in matched) return { ...matched, continues: true };
	return {
		session: mintSession(
			root,
			harness,
			concert,
			instance.id,
			profile.fields.harnessExtras,
		),
		continues: false,
		...(matched && { fallback: matched.fresh }),
	};
}

function toldOf(
	config: AgentConfig,
	profile: Unsettled,
	named: [string, AgentCheck][],
	sightings: boolean,
): Run {
	const { context } = profile.fields;
	return {
		lane: config.lane.mode === "read" ? "read" : "write",
		checks: named.map(([name, spec]) => [name, spec.hint]),
		writes: config.writes,
		out: Object.values(config.out ?? {}),
		kind: replyKind(config.verdict, config.reply, sightings),
		sessions:
			context?.strategy === "handoff" ? sessionsOf(context.max) : undefined,
	};
}

export const agentPrompt = (
	config: AgentConfig,
	profile: Unsettled,
	setup: HostSetup,
	out: Record<string, unknown> | undefined,
) =>
	systemPrompt(
		profile.fields.instructions,
		toldOf(
			config,
			profile,
			agentChecks(config, repoSetup(setup)),
			offersSightings(out),
		),
	);

type Job = {
	prompt: string;
	relayed: Relayed[];
	attached: Attached[];
	/** The graph's attachments, by name and digest. */
	given: [string, string][];
};

// `kept` is `sent` without the file tree, `whole` what a handoff's fresh session gets. `chat` is the guidance alone, for
// an encore of the job the agent last answered, in a session that has not `heard` it.
function tasksOf(
	{ prompt, relayed, attached, given }: Job,
	encore: Asked | undefined,
	earlier: {
		job?: string;
		verdict?: boolean;
		heard: boolean;
		handed: boolean;
	},
) {
	const bare = taskOf(prompt, relayed, []);
	const job = sha256Hex(canonicalJson({ task: bare, given }));
	const task = taskOf(prompt, relayed, attached);
	if (!encore) return { job, sent: task, kept: bare, whole: task };
	const whole = `${task}\n\n${askedOf(encore)}`;
	if (earlier.heard && earlier.handed)
		return { job, sent: task, kept: bare, whole };
	const newest = { ...encore, guidance: encore.guidance.slice(-1) };
	const told = askedOf(earlier.job === undefined ? encore : newest);
	return {
		job,
		sent: `${task}\n\n${told}`,
		kept: `${bare}\n\n${told}`,
		whole,
		...(earlier.job === job &&
			!earlier.verdict &&
			!earlier.heard && { chat: newest }),
	};
}

function policyOf(
	profile: Profile,
	context: ContextPolicy | undefined,
	task: string,
	mint: Handoff["mint"],
	emit: HostContext["emit"],
	guard: Limiter,
): Pick<Talk, "handoff" | "compacted"> {
	const key = `${PROFILES}.${profile.name}.context`;
	if (context?.strategy === "handoff")
		return {
			handoff: { at: context.at, max: context.max, key, task, mint },
			compacted: () =>
				emit({
					kind: "fault",
					reason: `context: the harness compacted the session before its handoff. Lower ${key}.at below its compaction point`,
				}),
		};
	let count = 0;
	return {
		compacted() {
			count++;
			const max = context?.max;
			if (max !== undefined && count > max)
				guard.trip(
					`context: compacted ${count} times, past ${key}.max of ${max}. Raise ${key}.max, or split the task`,
				);
		},
	};
}

function keepSettled(
	live: Live,
	session: Session,
	turn: Turn,
	sources: Record<string, string>,
) {
	if (live.cancelled || live.limit !== undefined) return;
	keepTurn(session, turn, sources);
}

async function execute(
	harnesses: readonly Harness[],
	instance: HostInstance,
	inputs: Inputs,
	context: HostContext,
	live: Live,
): Promise<HostNodeResult> {
	const setup = setupIn(context);
	const asked = context.encore?.guidance.length ? context.encore : undefined;
	const config = agentConfig(instance.node.config);
	const owner = {
		pack: instance.rootPack,
		composition: instance.innermostComposition,
	};
	const { profile: name } = seatBinding(context.setup, owner, config);
	const profile = await resolveProfile(name, context.setup);
	const { runtime } = profile.fields;
	const harness = harnesses.find((h) => h.name === runtime.harness);
	if (!harness)
		throw new Error(
			`harness '${runtime.harness}' is not loaded. Set '${PROFILES}.${profile.name}.runtime.harness' to one of: ${listed(harnesses.map((h) => h.name))}`,
		);
	const policy = contextIn(profile, setup.store);
	if ("message" in policy) throw new Error(`${policy.message}. ${policy.fix}`);
	const target = requireTarget(setup);
	const store = openTarget(setup.store, target.repo, target.sparse);
	const seated = sessionOf(
		store.root,
		inputs,
		instance,
		{ profile, config },
		context,
	);
	const { session, continues } = seated;
	const keptLatest = (latest: Session, job?: string) =>
		keepLatest(store.root, context.concert, instance.id, {
			node: instance.node.id,
			keys: keysOf(instance),
			session: latest.id,
			job,
		});
	keptLatest(session);
	const run = { concert: context.concert, instance, live, emit: context.emit };
	return withLane(
		store,
		setup,
		config.lane,
		inputs[LANE_PORT],
		run,
		async (open) => {
			const { lane, read } = open;
			const staging: Staging = {
				...seated,
				profile,
				config,
				staged: join(context.scratch, "staged"),
				outbox: join(context.scratch, "out"),
			};
			mkdirSync(staging.staged);
			mkdirSync(staging.outbox);
			const { timeout: timeoutMs, tokens } = profile.fields.limits;
			context.emit({
				kind: AGENT_EVENT,
				...runtimeOf(runtime),
				limits: { timeoutMs, tokens },
			});
			const named = agentChecks(config, setup);
			const extras = extrasOf(
				staging,
				named,
				inputs,
				context,
				lane.base,
				setup.path,
			);
			const told = toldOf(
				config,
				profile,
				named,
				offersSightings(instance.node.out),
			);
			const { kind, out: outputs } = told;
			const attachments = digests(extras.sources);
			const given = Object.entries(attachments).filter(
				([name]) => !extras.own.has(name),
			);
			const tasks = tasksOf(
				{
					prompt: textInput(inputs, "prompt"),
					relayed: relayedOf(config, inputs, context),
					attached: extras.attached,
					given,
				},
				asked,
				{
					job: seated.job,
					verdict: config.verdict,
					heard:
						asked !== undefined &&
						heardIn(store.root, context.concert, session.id, instance),
					handed: typeof inputs[SESSION_PORT] === "string",
				},
			);
			const replyHash = sha256Hex(reply(told).join("\n\n"));
			const now: Turn = {
				task: tasks.kept,
				attachments,
				commit: lane.head(),
				reply: replyHash,
			};
			const opened = () =>
				tasks.chat
					? chatTurn(session, now, {
							asked: tasks.chat,
							lane,
							reads: read,
							start: setup.start,
							own: extras.own,
						})
					: continuation(session, now, tasks.sent, {
							lane,
							declaresOutputs: outputs.length > 0,
						});
			const opening = continues
				? await opened()
				: { message: tasks.sent, readOnly: [] };
			const req: HarnessRequest = {
				runtime,
				prompt: opening.message,
				lane: lane.dir,
				readOnly: [
					...readOnlyBinds(lane, setup.readOnly, profile.fields.readOnly),
					...extras.readOnly,
					...opening.readOnly,
				],
				writable: [...lane.writable, ...extras.writable],
				env: { PATH: setup.path, ...extras.env },
				instructions: stage(
					staging.staged,
					opening.message,
					profile.fields.instructions,
					told,
				),
				outbox: staging.outbox,
				outputs,
				reply: config.reply,
				session: { dir: session.dir, id: session.harnessId },
				verdict: config.verdict,
				instance: instance.id,
				context: policy.context,
				window: policy.window,
				extras: session.extras,
			};
			// A handoff keeps the run's request, so its session keeps the extras that request carries.
			const mint = (index: number, from: Session) =>
				mintSession(
					store.root,
					runtime.harness,
					context.concert,
					`${instance.id}${SESSION_INDEX}${index}`,
					from.extras,
				);
			const reported: Reported = {};
			const turns = await within(profile.fields.limits, live, (guard) =>
				converse(
					{
						harness,
						live,
						emit: context.emit,
						staged: staging.staged,
						kind,
						outbox: staging.outbox,
						out: config.out ?? {},
						guard,
						...policyOf(
							profile,
							policy.context,
							tasks.whole,
							mint,
							context.emit,
							guard,
						),
						window: (tokens) => keepWindow(setup.store, runtime, tokens),
						environment: (o) => {
							reported.environment = o;
						},
						answered: (model) => {
							reported.model = model;
						},
					},
					req,
					session,
					profile.fields.limits,
				),
			);
			keptLatest(turns.session);
			const settled = withReported(
				await settle(staging, turns, async () =>
					read ? {} : sealWithin(lane, config.writes),
				),
				harness.environment,
				reported,
			);
			if (settled.outcome !== "failed") keptLatest(turns.session, tasks.job);
			keepSettled(
				live,
				turns.session,
				{ ...now, commit: lane.head() },
				extras.sources,
			);
			if (read) return settled;
			return keepPartial(
				settled,
				lane,
				store.root,
				versionAt(context.concert, instance),
			);
		},
	);
}

/**
 * `cancel` returns only once the instance has settled, so its kept partial reaches the record before the engine
 * abandons the call.
 */
export function agentKind(harnesses: readonly Harness[]): NodeKind {
	const live = liveInstances();
	const settling = new Map<string, Promise<unknown>>();
	return {
		name: AGENT_KIND,
		config: AGENT_CONFIG,
		ports: agentPorts,
		resultBy: {
			basis: "claimed",
			checkedOutputs: [LANE_PORT, SESSION_PORT],
		},
		execute: (instance, inputs, context) => {
			const run = live.execute(instance, (state) =>
				execute(harnesses, instance, inputs, context, state),
			);
			settling.set(
				instance.id,
				run
					.then(
						() => {},
						() => {},
					)
					.finally(() => settling.delete(instance.id)),
			);
			return run;
		},
		cancel: async (instance) => {
			await live.cancel(instance);
			await settling.get(instance.id);
		},
	};
}
