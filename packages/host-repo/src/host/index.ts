import { type Composed, ConfigError } from "@maestro/core/config";
import {
	type Bounds,
	type Host,
	type HostSetup,
	hostSetup,
	type Roots,
} from "@maestro/core/host";
import { type Ir, indexGraph } from "@maestro/ir";
import type { Harness, Runtime } from "../harness/index";
import { revisionOf } from "../lane/index";
import {
	type Binding,
	profilesDigest,
	resolveUnsettled,
	seatBinding,
	seatKey,
	type Unsettled,
} from "../profile/index";
import { agentKind, agentPrompt } from "./agent";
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
} from "./config";
import { baseOf } from "./lane-input";
import {
	concertUsage,
	dropWork,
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
	HOST_NAME,
} from "./config";
export { REPORT } from "./frame";
export { type Probed, probe, probeRequest } from "./probe";
export { extrasFindings } from "./validate";
export { keepWindow, windowOf } from "./windows";

/** `<concert id>.<node instance id>`: concert ids hold no `.`, and the instance part is not empty. */
const LANE_REF = /^[^.]+\.[^\s]+$/;

export type RepoHostOptions = {
	/** The harnesses a profile can name, by their `name`. */
	harnesses: readonly Harness[];
};

/** What an agent node runs: its profile, and the runtime the profile resolves to. */
export type AgentRuntime = {
	node: string;
	/** `<pack>/<composition id>/<seat>`. */
	seat: string;
	profile: string;
} & Partial<Runtime>;

/** An agent node seated in a composition: where it sits, the profile it is bound to, and the prompt a profile gives it. */
export type SeatedAgent = {
	node: string;
	/** `<pack>/<composition id>/<seat>`, the key `seats` rebinds the seat by. */
	key: string;
	binding: Binding;
	prompt: (profile: Unsettled) => string;
};

/** The agent nodes of `ir`, each with the profile its seat runs under `setup`. */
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

/** The `agents:` table of `agents`: a header and one row per agent, its node, seat, profile, harness, model and thinking. */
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

/**
 * The agent nodes of `ir`, each with the profile its seat runs under `config` and the runtime that resolves to. A
 * profile config refuses has no runtime here: its diagnostics say why.
 */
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
			return target
				? {
						target: target.repo,
						base: target.base ?? null,
						sparse: target.sparse ?? null,
						revision: await revisionOf(target.repo, baseOf(repo)),
						profiles: await profilesDigest(setup.roots, setup.layers),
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
						hint: "Write a lane ref as <concert id>.<node instance id>",
					},
				],
			};
		},
		text: repoText,
		// A resume reruns what stale instances extended; a reused extender keeps its own sealed version.
		resume: (concert, setup) => releaseExtensions(setup.store, concert),
		resources: {
			release: (concert, setup) => releaseConcert(setup.store, concert),
			dropWork: (concert, setup) => dropWork(setup.store, concert),
			usage: (concert, setup) => concertUsage(setup.store, concert),
		},
	};
}
