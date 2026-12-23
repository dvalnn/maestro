import { existsSync, realpathSync } from "node:fs";
import { isAbsolute, join, resolve, sep } from "node:path";
import { closest } from "@maestro/core";
import {
	type Composed,
	ConfigError,
	configDiagnostic,
	type KeyPath,
	sourceOf,
} from "@maestro/core/config";
import type { HostSetup } from "@maestro/core/host";
import {
	callProblems,
	RESERVED_ATTACHMENTS,
} from "@maestro/host-repo-sdk/call";
import {
	boundOf,
	type Diagnostic,
	type GraphIndex,
	type HostNode,
	type IrNode,
	isGroup,
	isPlainObject,
	MAESTRO_TYPE,
	type PortRef,
} from "@maestro/ir";
import {
	type Harness,
	PROFILE_TOKEN,
	type RuntimeProblem,
} from "../harness/index";
import {
	PROFILES,
	type Profile,
	resolveProfile,
	SEATS,
	seatBinding,
	seatKey,
	untunable,
} from "../profile/index";
import {
	AGENT_KIND,
	type AgentConfig,
	APPLY_KIND,
	type ApplyConfig,
	agentConfig,
	andList,
	applyConfig,
	CHECK_KIND,
	type CheckConfig,
	type CheckSpec,
	COMMITS_KIND,
	type CommitsConfig,
	checkConfig,
	commitsConfig,
	isLegacyAgent,
	LANE_PORT,
	LEGACY_ROLE,
	listed,
	noHint,
	type RepoSetup,
	ROLES,
	repoSetup,
	SESSION_PORT,
	SESSION_TYPE,
	useOneOf,
	WORKING_COPY,
} from "./config";
import { contextIn } from "./windows";

// A directory, or in a linked worktree a file.
const GIT_ENTRY = ".git";

type Finding = Omit<Diagnostic, "severity">;

type At = Pick<Finding, "node" | "layer" | "concert">;

function layerAt(config: Pick<Composed, "sources">, path: KeyPath): At {
	const { layer, concert } = sourceOf(config, path) ?? {};
	return {
		...(layer && { layer }),
		...(concert !== undefined && { concert }),
	};
}

type AgentNode = { node: HostNode; kind: "agent"; config: AgentConfig };

type RepoNode =
	| AgentNode
	| { node: HostNode; kind: "check"; config: CheckConfig }
	| { node: HostNode; kind: "apply"; config: ApplyConfig }
	| { node: HostNode; kind: "commits"; config: CommitsConfig };

type InputSource = { node: string; port: string } | { literal: unknown };

const error = (f: Finding): Diagnostic => ({ ...f, severity: "error" });

const isHostNode = (n: IrNode): n is HostNode => n.kind.includes(".");

function repoNodes(graph: GraphIndex): RepoNode[] {
	return [...graph.nodes.values()]
		.filter(isHostNode)
		.flatMap((node): RepoNode[] => {
			if (node.kind === AGENT_KIND)
				return [{ node, kind: "agent", config: agentConfig(node.config) }];
			if (node.kind === CHECK_KIND)
				return [{ node, kind: "check", config: checkConfig(node.config) }];
			if (node.kind === APPLY_KIND)
				return [{ node, kind: "apply", config: applyConfig(node.config) }];
			if (node.kind === COMMITS_KIND)
				return [{ node, kind: "commits", config: commitsConfig(node.config) }];
			return [];
		});
}

function inputSource(
	graph: GraphIndex,
	node: IrNode,
	port: string,
): InputSource | undefined {
	if (node.literals && Object.hasOwn(node.literals, port))
		return { literal: node.literals[port] };
	const edge = graph
		.edgesInto(node.id)
		.find((e) => e.kind === "data" && e.to.port === port);
	return edge?.kind === "data" ? edge.from : undefined;
}

const laneSource = (graph: GraphIndex, node: HostNode) =>
	inputSource(graph, node, LANE_PORT);

type SeatedOf = (node: HostNode) => Profile | undefined;

function unextendable(
	graph: GraphIndex,
	node: HostNode,
	source: InputSource,
): Finding | undefined {
	const id = node.id;
	if ("literal" in source)
		return {
			code: "HOST.lane",
			node: id,
			message: `'${id}' extends a lane ref of another concert, which only a fork or a read can take`,
			hint: `Fork or read the lane ref in '${id}', or extend a version of this concert`,
		};
	if (graph.nodes.get(source.node)?.kind !== COMMITS_KIND) return undefined;
	return {
		code: "HOST.lane",
		node: id,
		message: `'${id}' extends '${source.node}.${source.port}', a version of target commits, which only a fork or a read can take`,
		hint: `Fork it in '${id}'`,
	};
}

type Extender = { id: string; source: PortRef };

const versionOf = ({ node, port }: PortRef) => `${node}.${port}`;

// A loop's state port is read inside its body and its output outside it, and the two never run together.
const readSide = (graph: GraphIndex, id: string, source: PortRef) =>
	graph.groupsOf(id).includes(source.node) ? "inner" : "out";

function sharedVersions(graph: GraphIndex, extenders: Extender[]): Finding[] {
	const sides = Map.groupBy(
		extenders,
		({ id, source }) => `${versionOf(source)}:${readSide(graph, id, source)}`,
	);
	return [...sides.values()]
		.filter((sharing) => sharing.length > 1)
		.map((sharing) => {
			const { id, source } = sharing.at(-1) as Extender;
			const from = versionOf(source);
			const names = andList(sharing.map((e) => `'${e.id}'`));
			return {
				code: "HOST.lane",
				node: id,
				message: `${names} extend '${from}'; a version is extended at most once`,
				hint: `Fork '${from}' in all but one of ${names}`,
			};
		});
}

function repeatedExtension(
	graph: GraphIndex,
	{ id, source }: Extender,
): Finding[] {
	const repeated = enclosing(graph, id, source.node).find((g) =>
		repeats(graph, g),
	);
	if (!repeated) return [];
	const from = versionOf(source);
	return [
		{
			code: "HOST.lane",
			node: id,
			message: `'${id}' extends '${from}' once per iteration of group '${repeated}'; a version is extended at most once`,
			hint: `Fork '${from}' in '${id}', or extend it outside '${repeated}'`,
		},
	];
}

function doubleExtends(
	graph: GraphIndex,
	chained: [RepoNode, InputSource][],
): Finding[] {
	const refused: Finding[] = [];
	const extenders: Extender[] = [];
	for (const [{ node }, source] of chained) {
		const finding = unextendable(graph, node, source);
		if (finding) refused.push(finding);
		else if ("node" in source) extenders.push({ id: node.id, source });
	}
	return [
		...sharedVersions(graph, extenders),
		...refused,
		...extenders.flatMap((e) => repeatedExtension(graph, e)),
	];
}

const enclosing = (graph: GraphIndex, id: string, source: string) =>
	graph
		.groupsOf(id)
		.filter((g) => !(source === g || source.startsWith(`${g}/`)));

function repeats(graph: GraphIndex, id: string): boolean {
	const group = graph.nodes.get(id);
	return isGroup(group) && boundOf(group.cardinality) > 1;
}

const PARALLEL = ["parMap", "parFind"];

const isSession = (schema: unknown) =>
	isPlainObject(schema) && schema[MAESTRO_TYPE] === SESSION_TYPE;

const inside = (id: string, group: string) => id.startsWith(`${group}/`);

function sessionInputsCarriedBy(node: IrNode, output: string): string[] {
	if (!isSession(node.out?.[output])) return [];
	const inputs = Object.keys(node.in ?? {}).filter((p) =>
		isSession(node.in?.[p]),
	);
	return inputs.includes(output) ? [output] : inputs;
}

function sessionProducers(
	graph: GraphIndex,
	id: string,
	port: string,
	seen = new Set<string>(),
): HostNode[] {
	const key = `${id}.${port}`;
	const node = graph.nodes.get(id);
	if (!node || seen.has(key)) return [];
	seen.add(key);
	if (node.kind === AGENT_KIND && isHostNode(node)) return [node];
	const fromInput = (p: string) => {
		const source = inputSource(graph, node, p);
		return source && "node" in source
			? sessionProducers(graph, source.node, source.port, seen)
			: [];
	};
	if (isGroup(node))
		return [
			...fromInput(port),
			...Object.values(node.members).flatMap((m) =>
				sessionProducers(graph, m, port, seen),
			),
		];
	if (isHostNode(node)) return [];
	return sessionInputsCarriedBy(node, port).flatMap(fromInput);
}

const nextOf = (graph: GraphIndex, n: string) => [
	...graph.groupsOf(n),
	...graph
		.edgesFrom(n)
		.map((e) => e.to.node)
		.filter((to) => !inside(to, n)),
];

function runsAfter(graph: GraphIndex, a: string, b: string): boolean {
	const seen = new Set<string>();
	const queue = [a];
	for (let n = queue.pop(); n !== undefined; n = queue.pop()) {
		if (n === b || (inside(b, n) && !inside(a, n))) return true;
		if (!seen.has(n)) queue.push(...nextOf(graph, n));
		seen.add(n);
	}
	return false;
}

const sessionFinding = (r: AgentNode, message: string, hint: string) => ({
	code: "HOST.session",
	node: r.node.id,
	message,
	hint,
});

function harnessClashes(
	seatedOf: SeatedOf,
	r: AgentNode,
	producers: HostNode[],
): Finding[] {
	const own = seatedOf(r.node);
	const id = r.node.id;
	return producers.flatMap((maker) => {
		const theirs = seatedOf(maker);
		if (!own || !theirs) return [];
		const mine = own.fields.runtime.harness;
		const other = theirs.fields.runtime.harness;
		if (mine === other) return [];
		return [
			sessionFinding(
				r,
				`'${id}' runs profile ${own.name} on harness '${mine}' and continues the session of '${maker.id}', profile ${theirs.name} on harness '${other}'; a session runs on one harness`,
				`Give '${id}' a profile on harness '${other}', or drop its session`,
			),
		];
	});
}

function rivals(
	graph: GraphIndex,
	r: AgentNode,
	producers: HostNode[],
	consumers: Map<string, string[]>,
): Finding[] {
	const id = r.node.id;
	const found = new Map<string, string>();
	for (const maker of producers) {
		const earlier = consumers.get(maker.id) ?? [];
		for (const other of earlier)
			if (!runsAfter(graph, other, id) && !runsAfter(graph, id, other))
				found.set(other, maker.id);
		consumers.set(maker.id, [...earlier, id]);
	}
	return [...found].map(([other, maker]) =>
		sessionFinding(
			r,
			`'${id}' continues the session of '${maker}', which '${other}' continues too, neither after the other; a session has one runner at a time`,
			`Continue it in one of '${other}' and '${id}', or chain them through '${other}.session'`,
		),
	);
}

function parallelTakes(
	graph: GraphIndex,
	r: AgentNode,
	producers: HostNode[],
): Finding[] {
	const id = r.node.id;
	for (const maker of producers) {
		const parallel = enclosing(graph, id, maker.id).find((g) =>
			PARALLEL.includes(graph.nodes.get(g)?.kind ?? ""),
		);
		if (parallel !== undefined)
			return [
				sessionFinding(
					r,
					`'${id}' continues the session of '${maker.id}' from outside group '${parallel}', whose iterations run side by side; a session has one runner at a time`,
					`Start the session inside '${parallel}', or continue it after '${parallel}'`,
				),
			];
	}
	return [];
}

function sessionRules(
	graph: GraphIndex,
	seatedOf: SeatedOf,
	agents: AgentNode[],
): Finding[] {
	const consumers = new Map<string, string[]>();
	return agents.flatMap((r) => {
		const source = inputSource(graph, r.node, SESSION_PORT);
		if (!source || !("node" in source)) return [];
		const producers = sessionProducers(graph, source.node, source.port).filter(
			(p) => p.id !== r.node.id,
		);
		return [
			...rivals(graph, r, producers, consumers),
			...parallelTakes(graph, r, producers),
			...harnessClashes(seatedOf, r, producers),
		];
	});
}

function checkNames(setup: RepoSetup, id: string, named: string[]): Finding[] {
	const checks = Object.keys(setup.target?.checks ?? {});
	return named
		.filter((name) => !checks.includes(name))
		.map((name) => ({
			code: "HOST.check",
			node: id,
			message: `'${id}' runs check '${name}', which config 'target.checks' does not have`,
			hint: useOneOf(
				checks,
				"Add it under 'target.checks', or give the node an inline check",
			),
			unset: [[["target", "checks", name]]],
		}));
}

function checksNamed(r: RepoNode): string[] {
	if (r.kind === "agent") return r.config.checks ?? [];
	if (r.kind === "check")
		return typeof r.config.check === "string" ? [r.config.check] : [];
	return [];
}

function namedBy(agents: readonly AgentNode[]): Map<string, Set<string>> {
	const by = new Map<string, Set<string>>();
	for (const { node, config } of agents)
		for (const name of config.checks ?? [])
			by.set(name, (by.get(name) ?? new Set()).add(node.id));
	return by;
}

function agentChecks(
	setup: RepoSetup,
	agents: readonly AgentNode[],
): Finding[] {
	const checks = setup.target?.checks ?? {};
	return [...namedBy(agents)].flatMap(([name, found]): Finding[] => {
		const ids = [...found];
		const [node] = ids;
		if (!Object.hasOwn(checks, name))
			return [
				{
					code: "HOST.check",
					node,
					message: `${andList(ids.map((id) => `'${id}'`))} may run check '${name}', which config 'target.checks' does not have`,
					hint: "Add it under 'target.checks'",
					unset: [[["target", "checks", name]]],
				},
			];
		if (checks[name]?.hint) return [];
		const { message, hint } = noHint(name);
		return [
			{
				code: "HOST.check",
				node,
				message: `${andList(ids)}: ${message}`,
				hint,
			},
		];
	});
}

// The SDK refuses these at build; a hand-written graph can still break them.
function callClashes({ node, config }: AgentNode): Finding[] {
	return callProblems(config).map((p) => ({
		code: `HOST.${p.field}`,
		node: node.id,
		message: `'${node.id}': ${p.message}`,
		hint: p.hint,
	}));
}

function names(setup: RepoSetup, r: RepoNode): Finding[] {
	return r.kind === "check" ? checkNames(setup, r.node.id, checksNamed(r)) : [];
}

export function needsRepo(graph: GraphIndex): KeyPath[] {
	if (legacyAgents(graph).length) return [];
	return repoNodes(graph).flatMap((r) =>
		checksNamed(r).map((name) => ["target", "checks", name]),
	);
}

const within = (inner: string, outer: string) =>
	inner === outer || inner.startsWith(outer + sep);

const realOrResolved = (path: string) =>
	existsSync(path) ? realpathSync(path) : resolve(path);

// A writable bind may not contain or lie inside the lanes or the target repository, or an agent could write them.
function reach(
	setup: RepoSetup,
	real: string,
	writable: boolean,
): string | undefined {
	const store = realOrResolved(setup.store);
	if (within(real, store)) return "is inside a lane";
	if (!writable) return undefined;
	const repo = setup.target && realOrResolved(setup.target.repo);
	if (within(store, real)) return "contains the lanes";
	if (repo === undefined) return undefined;
	if (within(repo, real)) return "contains the target repository";
	return within(real, repo) ? "is inside the target repository" : undefined;
}

function bindProblems(
	setup: RepoSetup,
	paths: string[],
	what: string,
	at: At,
	writable = false,
): Finding[] {
	return paths.flatMap((path) => {
		const found = (message: string, hint: string): Finding[] => [
			{
				code: "HOST.bind",
				...at,
				message: `${what} '${path}' ${message}`,
				hint,
			},
		];
		if (!isAbsolute(path))
			return found("is not an absolute path", "Give an absolute path");
		if (!existsSync(path))
			return found("does not exist", "Create it, or drop the bind");
		const how = reach(setup, realpathSync(path), writable);
		return how
			? found(
					how,
					writable
						? "Bind a path outside the lanes and the target repository"
						: "Bind a path outside the lanes",
				)
			: [];
	});
}

const checkBinds = (
	setup: RepoSetup,
	label: string,
	spec: CheckSpec,
	at: At,
) => [
	...bindProblems(setup, spec.readOnly, `${label} read-only bind`, at),
	...bindProblems(setup, spec.writable, `${label} writable bind`, at, true),
];

function nodeBinds(setup: RepoSetup, r: RepoNode): Finding[] {
	return r.kind === "check" && typeof r.config.check === "object"
		? checkBinds(setup, "inline check", r.config.check, { node: r.node.id })
		: [];
}

function targetProblems(setup: RepoSetup, host: HostSetup): Finding[] {
	const repo = setup.target?.repo;
	if (repo === undefined)
		return [
			{
				code: "HOST.target",
				message:
					"config 'target.repo' is not set, and the graph has repo nodes",
				hint: "Set 'target.repo' to the repository lanes are cut from",
			},
		];
	if (!existsSync(repo))
		return [
			{
				code: "HOST.target",
				message: `target repository '${repo}' does not exist`,
				hint: "Set 'target.repo' relative to the file's workspace root, or the user config's directory",
				...layerAt(host, ["target", "repo"]),
			},
		];
	if (!existsSync(join(repo, GIT_ENTRY)))
		return [
			{
				code: "HOST.target",
				message: `target repository '${repo}' is not a git repository`,
				hint: "Point 'target.repo' at a git repository",
				...layerAt(host, ["target", "repo"]),
			},
		];
	return [];
}

function seedProblems(setup: RepoSetup, host: HostSetup): Finding[] {
	const { base, seed } = setup.target ?? {};
	if (base === undefined || seed !== WORKING_COPY) return [];
	return [
		{
			code: "HOST.target",
			message: `config sets 'target.base' together with 'target.seed: ${WORKING_COPY}', which stands on the checkout's HEAD`,
			hint: "Drop one of them, such as with '-c target.base=!delete'",
			...layerAt(host, ["target", "seed"]),
		},
	];
}

function sparseProblems(setup: RepoSetup, host: HostSetup): Finding[] {
	const sparse = setup.target?.sparse;
	return (Array.isArray(sparse) ? sparse : []).flatMap((entry) => {
		const how = isAbsolute(entry)
			? "is absolute"
			: entry.split("/").includes("..")
				? "has a '..' segment"
				: undefined;
		return how
			? [
					{
						code: "HOST.target",
						message: `target.sparse entry '${entry}' ${how}`,
						hint: "List directories relative to the repo root",
						...layerAt(host, ["target", "sparse"]),
					},
				]
			: [];
	});
}

function legacyAgents(graph: GraphIndex): Finding[] {
	return [...graph.nodes.values()].flatMap((n) =>
		n.kind === AGENT_KIND && isLegacyAgent(n.config)
			? [
					{
						code: "HOST.legacy",
						node: n.id,
						message: `agent node '${n.id}' names a ${LEGACY_ROLE}: it was built before profiles replaced roles`,
						hint: "Perform its composition anew with this maestro",
					},
				]
			: [],
	);
}

function rolesProblems(setup: HostSetup): Diagnostic[] {
	const { roles } = setup.config;
	const unset =
		roles === undefined || (isPlainObject(roles) && !Object.keys(roles).length);
	if (unset) return [];
	return [
		configDiagnostic(
			"HOST.roles",
			sourceOf(setup, [ROLES]),
			`config '${ROLES}' is no longer read: profiles replace roles`,
			`Move each role's fields under '${PROFILES}.<profile>.runtime', and drop '${ROLES}'`,
		),
	];
}

async function resolveAll(
	names: readonly string[],
	setup: HostSetup,
): Promise<{ profiles: Map<string, Profile>; errors: Diagnostic[] }> {
	const profiles = new Map<string, Profile>();
	const errors: Diagnostic[] = [];
	for (const name of new Set(names))
		try {
			profiles.set(name, await resolveProfile(name, setup));
		} catch (e) {
			if (!(e instanceof ConfigError)) throw e;
			errors.push(...e.diagnostics);
		}
	return { profiles, errors };
}

const runtimeDiagnostic = (profile: Profile, problem: RuntimeProblem) =>
	configDiagnostic(
		"HOST.runtime",
		sourceOf(profile, problem.field.split(".")),
		`${PROFILES}.${profile.name}.${problem.field}: ${problem.reason}`,
		problem.fix.replaceAll(PROFILE_TOKEN, profile.name),
	);

function harnessExtrasProblems(
	profile: Profile,
	harness: Harness,
	setup: RepoSetup,
): Diagnostic[] {
	const { name, fields } = profile;
	const extras = fields.harnessExtras;
	if (extras === undefined) return [];
	const problems: RuntimeProblem[] = harness.extrasProblems?.(extras) ?? [
		{
			field: "harnessExtras",
			reason: `${harness.name} takes no harness extras`,
			fix: `Drop harnessExtras from profile ${PROFILE_TOKEN}, or run it on a harness that takes them`,
		},
	];
	return [
		...problems.map((p) => runtimeDiagnostic(profile, p)),
		...bindProblems(
			setup,
			[extras],
			`${PROFILES}.${name}.harnessExtras`,
			layerAt(profile, ["harnessExtras"]),
		).map(error),
	];
}

/** None when the profile's harness is not loaded, which pre-flight refuses on its own. */
export function extrasFindings(
	profile: Profile,
	harnesses: readonly Harness[],
	setup: HostSetup,
): Diagnostic[] {
	const harness = harnesses.find(
		(h) => h.name === profile.fields.runtime.harness,
	);
	return harness
		? harnessExtrasProblems(profile, harness, repoSetup(setup))
		: [];
}

// A percentage `at` with no window kept is refused alone.
function harnessProblems(
	profile: Profile,
	harness: Harness,
	store: string,
): Diagnostic[] {
	const at = (field: string) => sourceOf(profile, field.split("."));
	const policy = contextIn(profile, store);
	if ("message" in policy) {
		return [
			configDiagnostic(
				"HOST.runtime",
				at("context.at"),
				policy.message,
				policy.fix,
			),
		];
	}
	const { runtime } = profile.fields;
	const problems =
		harness.runtimeProblems?.(runtime, policy.context, policy.window) ?? [];
	return problems.map((p) => runtimeDiagnostic(profile, p));
}

function profileProblems(
	profile: Profile,
	harnesses: readonly Harness[],
	setup: RepoSetup,
): Diagnostic[] {
	const { name, fields } = profile;
	const { runtime } = fields;
	const harness = harnesses.find((h) => h.name === runtime.harness);
	if (!harness)
		return [
			configDiagnostic(
				"HOST.harness",
				sourceOf(profile, ["runtime", "harness"]),
				`profile ${name} runs on harness '${runtime.harness}', which is not loaded`,
				`Set '${PROFILES}.${name}.runtime.harness' to one of: ${listed(harnesses.map((h) => h.name))}`,
			),
		];
	return [
		...harnessProblems(profile, harness, setup.store),
		...harnessExtrasProblems(profile, harness, setup),
		...bindProblems(
			setup,
			fields.readOnly,
			`profile ${name} read-only bind`,
			layerAt(profile, ["readOnly"]),
		).map(error),
		...Object.entries(fields.attachments).flatMap(([key, a]) =>
			bindProblems(
				setup,
				[a.path],
				`${PROFILES}.${name}.attachments.${key}.path`,
				layerAt(profile, ["attachments", key, "path"]),
			).map(error),
		),
	];
}

function attachmentClashes(r: AgentNode, profile: Profile): Finding[] {
	const id = r.node.id;
	const graph = Object.keys(r.config.attachments ?? {});
	return Object.keys(profile.fields.attachments).flatMap((name) => {
		const own = RESERVED_ATTACHMENTS.includes(name);
		if (!own && !graph.includes(name)) return [];
		return [
			{
				code: "HOST.attachment",
				node: id,
				message: `profile ${profile.name} attaches '${name}', which '${id}' ${own ? "reserves" : "takes from the graph"}`,
				hint: `Rename attachment '${name}' in profile ${profile.name}${own ? "" : ", or the graph's"}`,
			},
		];
	});
}

function seatClashes(
	graph: GraphIndex,
	agents: readonly AgentNode[],
	bound: ReadonlyMap<string, string>,
): Finding[] {
	const first = new Map<string, AgentNode>();
	return agents.flatMap(({ node, config }) => {
		const key = seatKey(ownerOf(graph, node.id), config.seat);
		const other = first.get(key);
		if (!other) first.set(key, { node, kind: "agent", config });
		const same =
			!other ||
			(bound.get(other.node.id) === bound.get(node.id) &&
				Boolean(other.config.verdict) === Boolean(config.verdict));
		return same
			? []
			: [
					{
						code: "HOST.seat",
						node: node.id,
						message: `'${other.node.id}' and '${node.id}' sit in two seats '${key}'`,
						hint: "Give one of the two seats another name",
					},
				];
	});
}

const ownerOf = (graph: GraphIndex, id: string) => ({
	pack: graph.pack,
	composition: graph.compositionOf(id),
});

function unseatedFix(
	path: string,
	composition: string,
	near: string | undefined,
	names: readonly string[],
	keys: readonly string[],
	root: string,
): string {
	if (near !== undefined)
		return `Did you mean '${SEATS}.${composition}/${near}'? Rename '${path}' to '${SEATS}.${composition}/${near}'`;
	const remove = `Remove '${path}' from the config`;
	const plan = (held: string) =>
		`list its seat keys with 'maestro compose ${held.replace("/", ".")} --plan'`;
	if (names.length)
		return `${remove}, or name a seat of '${composition}': ${listed(names.map((n) => `${composition}/${n}`))}; ${plan(composition)}`;
	return keys.length
		? `${remove}, or name a seat here: ${listed(keys)}; ${plan(root)}`
		: `${remove}: this concert seats no agent`;
}

function unseated(
	graph: GraphIndex,
	agents: readonly AgentNode[],
	setup: HostSetup,
): Diagnostic[] {
	const compositions = new Set([
		graph.compositionOf(""), // the root's: no id sits in a scope
		...[...graph.scopes.values()].map((s) => s.composition),
	]);
	const held = Map.groupBy(agents, (a) => graph.compositionOf(a.node.id));
	const keys = [
		...new Set(
			agents.map((a) => seatKey(ownerOf(graph, a.node.id), a.config.seat)),
		),
	];
	const seats = setup.config[SEATS];
	return Object.keys(isPlainObject(seats) ? seats : {}).flatMap((key) => {
		const [pack = "", id = "", seat = ""] = key.split("/");
		const names = [...new Set(held.get(id)?.map((a) => a.config.seat))];
		if (pack !== graph.pack || !compositions.has(id) || names.includes(seat))
			return [];
		const composition = `${pack}/${id}`;
		const path = `${SEATS}.${key}`;
		const fix = unseatedFix(
			path,
			composition,
			closest(seat, names),
			names,
			keys,
			`${graph.pack}/${graph.compositionOf("")}`,
		);
		return [
			configDiagnostic(
				"HOST.seat",
				sourceOf(setup, [SEATS, key]),
				`config key '${path}' is claimed by no seat of composition '${composition}'`,
				fix,
			),
		];
	});
}

async function profileFindings(
	graph: GraphIndex,
	agents: AgentNode[],
	setup: HostSetup,
	harnesses: readonly Harness[],
): Promise<{ diagnostics: Diagnostic[]; seatedOf: SeatedOf }> {
	const repo = repoSetup(setup);
	const bound = new Map(
		agents.map((a) => [
			a.node.id,
			seatBinding(setup, ownerOf(graph, a.node.id), a.config).profile,
		]),
	);
	const { profiles, errors } = await resolveAll([...bound.values()], setup);
	const seatedOf: SeatedOf = (node) => profiles.get(bound.get(node.id) ?? "");
	const clashes = agents.flatMap((a) => {
		const profile = seatedOf(a.node);
		return profile ? attachmentClashes(a, profile) : [];
	});
	return {
		diagnostics: [
			...errors,
			...(await untunable(setup)),
			...unseated(graph, agents, setup),
			...[...profiles.values()].flatMap((p) =>
				profileProblems(p, harnesses, repo),
			),
			...[...clashes, ...seatClashes(graph, agents, bound)].map(error),
		],
		seatedOf,
	};
}

/** A graph without repo nodes breaks only `seats`. */
export async function validateRepo(
	graph: GraphIndex,
	hostSetup: HostSetup,
	harnesses: readonly Harness[],
): Promise<Diagnostic[]> {
	const legacy = legacyAgents(graph);
	if (legacy.length) return legacy.map(error);
	const nodes = repoNodes(graph);
	if (!nodes.length) return unseated(graph, [], hostSetup);
	const setup = repoSetup(hostSetup);
	const agents = nodes.filter((r): r is AgentNode => r.kind === "agent");
	const profiled = await profileFindings(graph, agents, hostSetup, harnesses);
	const chained = nodes.flatMap((r): [RepoNode, InputSource][] => {
		const source = laneSource(graph, r.node);
		const extending = r.kind !== "commits" && r.config.lane.mode === "extend";
		return extending && source ? [[r, source]] : [];
	});
	return [
		...rolesProblems(hostSetup),
		...profiled.diagnostics,
		...[
			...targetProblems(setup, hostSetup),
			...seedProblems(setup, hostSetup),
			...sparseProblems(setup, hostSetup),
			...bindProblems(
				setup,
				setup.sandbox.readOnly,
				"read-only bind",
				layerAt(hostSetup, ["sandbox", "readOnly"]),
			),
			...bindProblems(
				setup,
				setup.sandbox.path,
				"sandbox.path directory",
				layerAt(hostSetup, ["sandbox", "path"]),
			),
			...Object.entries(setup.target?.checks ?? {}).flatMap(([name, spec]) =>
				checkBinds(
					setup,
					`check '${name}'`,
					spec,
					layerAt(hostSetup, ["target", "checks", name]),
				),
			),
			...(setup.target?.prepare
				? checkBinds(
						setup,
						"target.prepare",
						setup.target.prepare,
						layerAt(hostSetup, ["target", "prepare"]),
					)
				: []),
			...nodes.flatMap((r) => [...names(setup, r), ...nodeBinds(setup, r)]),
			...agentChecks(setup, agents),
			...agents.flatMap(callClashes),
			...doubleExtends(graph, chained),
			...sessionRules(graph, profiled.seatedOf, agents),
		].map(error),
	];
}
