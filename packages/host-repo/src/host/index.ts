import { type Composed, ConfigError } from "@maestro/core/config";
import {
	type Bounds,
	type Host,
	type HostSetup,
	hostSetup,
	type Roots,
} from "@maestro/core/host";
import {
	type HostEvent,
	type Ir,
	indexGraph,
	isPlainObject,
} from "@maestro/ir";
import type { Harness, Runtime } from "../harness/index";
import { revisionOf, type Seed } from "../lane/index";
import {
	type Binding,
	profilesDigest,
	resolveUnsettled,
	seatBinding,
	seatKey,
	type Unsettled,
} from "../profile/index";
import { AGENT_EVENT, addMetrics, agentKind, agentPrompt } from "./agent";
import { applyKind, changesetKind, commitsKind } from "./apply";
import { checkKind } from "./check";
import {
	AGENT_KIND,
	agentConfig,
	HOST_CONFIG,
	HOST_DEFERRED,
	HOST_NAME,
	HOST_PATHS,
	isLegacyAgent,
	LANE_TYPE,
	repoSetup,
	SESSION_TYPE,
	type Target,
} from "./config";
import { baseOf, seedOf } from "./lane-input";
import {
	changedLane,
	concertUsage,
	dropWork,
	openTarget,
	releaseConcert,
	releaseExtensions,
} from "./store";
import { repoText } from "./text";
import { needsRepo, validateRepo } from "./validate";

export {
	type Binding,
	findProfile,
	heldNames,
	type Inspection,
	inspectProfile,
	isSettled,
	type Profile,
	type ProfileRoot,
	profileRoot,
	readablePath,
	resolveProfile,
	resolveUnsettled,
	sourceWords,
	type Unsettled,
	unsetKeys,
	unsetOf,
	type ValueSource,
} from "../profile/index";
export {
	type ProbeReport,
	probeSections,
	profileSections,
	type Section,
	type SectionFoot,
	type SectionRow,
	type SectionsView,
} from "../profile/sections";
export { SandboxUnavailable } from "../sandbox/index";
export { BASE_FILE, MESSAGE_FILE, patchFiles } from "./apply";
export {
	AGENT_KIND,
	CHANGESET_PORT,
	CHECK_KIND,
	ENCORE,
	type EncoreSetup,
	HOST_NAME,
	LANE_PORT,
} from "./config";
export { carriedStart, cutsFresh, outdatedLanes, targetCommit } from "./encore";
export { REPORT } from "./frame";
export { changeList } from "./lane-input";
export { type Probed, probe, probeRequest } from "./probe";
export {
	findPartial,
	holdingGitDir,
	targetGitDir,
} from "./store";
export { extrasFindings } from "./validate";
export { keepWindow, windowOf } from "./windows";

const TOOL_EVENT = "tool";
const SPENDING: ReadonlySet<unknown> = new Set(["usage", "context"]);

const LANE_REF = /^[^.]+\.[^\s]+$/;

export type RepoHostOptions = {
	harnesses: readonly Harness[];
};

export type AgentRuntime = {
	node: string;
	/** `<pack>/<composition id>/<seat>`. */
	seat: string;
	profile: string;
} & Partial<Runtime>;

export type SeatedAgent = {
	node: string;
	key: string;
	binding: Binding;
	prompt: (profile: Unsettled) => string;
};

export function seatedAgents(ir: Ir, setup: HostSetup): SeatedAgent[] {
	const graph = indexGraph(ir);
	return ir.nodes.flatMap((n): SeatedAgent[] => {
		if (n.kind !== AGENT_KIND || isLegacyAgent(n.config)) return [];
		const config = agentConfig(n.config);
		const owner = { pack: graph.pack, composition: graph.compositionOf(n.id) };
		return [
			{
				node: n.id,
				key: seatKey(owner, config.seat),
				binding: seatBinding(setup, owner, config),
				prompt: (profile) => agentPrompt(config, profile, setup, n.out),
			},
		];
	});
}

export function agentTable(agents: readonly AgentRuntime[]): string[][] {
	return [
		["node", "seat", "profile", "harness", "model", "thinking"],
		...agents.map((a) => [
			a.node,
			a.seat,
			a.profile,
			a.harness ?? "-",
			a.model ?? "-",
			a.thinking ?? "-",
		]),
	];
}

// A profile config refuses has no runtime here: its diagnostics say why.
export async function agentRuntimes(
	ir: Ir,
	config: Composed,
	host: Host,
	roots: Roots,
): Promise<AgentRuntime[]> {
	const setup = hostSetup(host, config, roots);
	return Promise.all(
		seatedAgents(ir, setup).map(async ({ node, key, binding }) => {
			const row = { node, seat: key, profile: binding.profile };
			try {
				return {
					...row,
					...(await resolveUnsettled(binding.profile, setup)).fields.runtime,
				};
			} catch (error) {
				if (error instanceof ConfigError) return row;
				throw error;
			}
		}),
	);
}

// `null` when it cannot be taken: the node that needs it fails with the reason.
async function seedFact({ store }: HostSetup, { repo }: Target, seed: Seed) {
	try {
		return await openTarget(store, repo).lanes.seed(seed);
	} catch {
		return null;
	}
}

const numberOf = (value: unknown) =>
	typeof value === "number" ? value : undefined;

const metricsOf = ({ metrics }: HostEvent) =>
	Object.fromEntries(
		Object.entries(metrics ?? {}).map(([name, count]) => [
			name,
			numberOf(count) ?? 0,
		]),
	);

function spentIn(events: readonly HostEvent[]) {
	const spent = {};
	// A `context` event carries the metrics of the `usage` event it was paired with.
	for (const event of events.filter((e) => SPENDING.has(e.kind)))
		addMetrics(spent, metricsOf(event));
	return spent;
}

const limitsOf = ({ limits }: HostEvent) =>
	isPlainObject(limits)
		? { timeoutMs: numberOf(limits.timeoutMs), tokens: numberOf(limits.tokens) }
		: {};

function repeatsOf(events: readonly HostEvent[]) {
	const calls = events.filter((e) => e.kind === TOOL_EVENT);
	const latest = calls.at(-1);
	const text = latest && repoText.progress?.(latest)?.detail;
	const other = calls.findLastIndex(
		(c) => c.name !== latest?.name || !Bun.deepEquals(c.input, latest?.input),
	);
	const count = calls.length - 1 - other;
	return text !== undefined && count > 1 ? { count, text } : undefined;
}

type LaneChange = NonNullable<Awaited<ReturnType<typeof changedLane>>>;

const UNREADABLE = "unreadable" as const;

// An agent can leave a pipe where git reads a file, such as `.gitignore`, and git then waits for a writer.
const LANE_READ_MS = 10_000;

const changeText = (lane: LaneChange | typeof UNREADABLE) => {
	if (lane === UNREADABLE) return "lane  could not be read";
	const { files, added, removed } = lane;
	return `lane  ${files} ${files === 1 ? "file" : "files"}  +${added} \u2212${removed}`;
};

const running: NonNullable<Host["running"]> = async (
	{ concert, id, events },
	{ store },
	signal,
) => {
	const progress = events.flatMap((e) =>
		e.type === "progress" ? [e.event] : [],
	);
	const agent = progress.findLast((e) => e.kind === AGENT_EVENT) ?? {};
	const lane = await changedLane(
		store,
		`${concert}.${id}`,
		events[0].at,
		AbortSignal.any([signal, AbortSignal.timeout(LANE_READ_MS)]),
	).catch(() => UNREADABLE);
	return {
		usage: spentIn(progress),
		limits: limitsOf(agent),
		repeats: repeatsOf(progress),
		fields: {
			...repoText.actorFields?.(agent),
			lane: lane === UNREADABLE ? null : (lane ?? null),
		},
		text: lane && changeText(lane),
	};
};

/** The repo host (see `packages/host-repo/README.md`): agent and check nodes in lanes cut from a target repository. */
export function repoHost({ harnesses }: RepoHostOptions): Host {
	return {
		name: HOST_NAME,
		kinds: [
			agentKind(harnesses),
			checkKind(),
			changesetKind(),
			commitsKind(),
			applyKind(),
		],
		types: [LANE_TYPE, SESSION_TYPE],
		config: HOST_CONFIG,
		paths: HOST_PATHS,
		deferred: HOST_DEFERRED,
		validate: (graph, setup) => validateRepo(graph, setup, harnesses),
		needs: needsRepo,
		bounds: (node): Bounds =>
			node.kind === AGENT_KIND ? { [AGENT_KIND]: 1 } : {},
		async environment(setup) {
			const repo = repoSetup(setup);
			const { target } = repo;
			const seed = seedOf(repo);
			return target
				? {
						target: target.repo,
						base: target.base ?? null,
						sparse: target.sparse ?? null,
						revision: await revisionOf(target.repo, baseOf(repo)),
						profiles: await profilesDigest(setup.roots, setup.layers),
						...(seed && { seed: await seedFact(setup, target, seed) }),
					}
				: {};
		},
		param(type, text) {
			if (type === LANE_TYPE && LANE_REF.test(text)) return { value: text };
			return {
				diagnostics: [
					{
						code: "HOST.param",
						severity: "error",
						message: `'${text}' is not a ${type}`,
						hint: "Write a lane ref as <id>.<name>, both as 'maestro ls <concert> --json' gives them",
					},
				],
			};
		},
		text: repoText,
		running,
		// A resume reruns what stale instances extended; a reused extender keeps its own sealed version.
		resume: (concert, setup) => releaseExtensions(setup.store, concert),
		resources: {
			release: (concert, setup) => releaseConcert(setup.store, concert),
			dropWork: (concert, setup) => dropWork(setup.store, concert),
			usage: (concert, setup) => concertUsage(setup.store, concert),
		},
	};
}
