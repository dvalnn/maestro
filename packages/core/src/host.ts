import { join } from "node:path";
import type {
	ConcertEvent,
	Context,
	Diagnostic,
	Enrichment,
	Facts,
	GraphIndex,
	GroupNode,
	HostEvent,
	HostNode,
	JsonSchema,
	Ports,
} from "@maestro/ir";
import {
	type CommandLine,
	type Composed,
	commandLineOf,
	type KeyPath,
} from "./config";
import type { Inputs, NodeResult } from "./node";

type Awaitable<T> = T | Promise<T>;

export type HostInstance = {
	node: HostNode;
	/** The instance's expansion path, `''` outside groups. */
	expansion: string;
	/** The instance's id as `ls` shows it, such as `lens[risk]/skeptic`. */
	id: string;
	groups: readonly GroupNode["kind"][];
	innermostComposition: string;
	rootPack: string;
};

/** Named additive numbers an instance reports (CORE-19). Core sums each name per concert and gives it no meaning. */
export type Metrics = Readonly<Record<string, number>>;

/** Named counts that bound one instance (D-23). Core sums each name over the plan and caps it by name. */
export type Bounds = Readonly<Record<string, number>>;

export type HostNodeResult = NodeResult & {
	metrics?: Metrics;
	enrichment?: Enrichment;
};

const HOSTS_DIR = "hosts";

/** The directories, built by the caller, a host may look its own entries up under. Core reads none of them. */
export type Roots = {
	/** The workspace's `.maestro`, when there is a workspace. */
	readonly workspace?: string;
	/** `maestro` in the user's config directory. */
	readonly user: string;
	readonly packs: Readonly<Record<string, string>>;
};

export type HostSetup = {
	/** The values of the namespaces the host declares in `Host.config`, as compose checked them. An unset one is `{}`. */
	readonly config: Readonly<Record<string, unknown>>;
	/** Where each value of `config` came from, at its key path from the namespace down. */
	readonly sources: Composed["sources"];
	/** The layers `config` merged from, lowest first, each cut to the host's namespaces. */
	readonly layers: Composed["layers"];
	/** The part of `config` the preset and `-c` layers set, at its key paths. */
	readonly commandLine: CommandLine;
	/** `<data root>/hosts/<host name>`: the host's own directory. Core never creates it, so the host does on first write. */
	readonly store: string;
	readonly roots: Roots;
};

/** The directory of the host named `host` under `dataRoot`. */
export const hostStore = (dataRoot: string, host: string) =>
	join(dataRoot, HOSTS_DIR, host);

export function storeOf(host: Host, config: Composed): string {
	const { dataRoot } = config.values;
	if (typeof dataRoot !== "string")
		throw new Error("the composed config has no 'dataRoot'");
	return hostStore(dataRoot, host.name);
}

export function hostSetup(
	host: Host,
	config: Composed,
	roots: Roots,
): HostSetup {
	const namespaces = Object.keys(host.config).map((ns) => [
		ns,
		Object.hasOwn(config.values, ns) ? config.values[ns] : {},
	]);
	const { values, replaced } = commandLineOf(config);
	const ownedNs = (ns: string) => Object.hasOwn(host.config, ns);
	const owned = ([ns]: KeyPath) => ns !== undefined && ownedNs(ns);
	return {
		config: Object.fromEntries(namespaces),
		sources: config.sources.filter(({ path }) => owned(path)),
		layers: config.layers.map((layer) => ({
			...layer,
			entries: new Map([...layer.entries].filter(([ns]) => ownedNs(ns))),
		})),
		commandLine: {
			values: Object.fromEntries(
				Object.entries(values).filter(([ns]) => ownedNs(ns)),
			),
			replaced: replaced.filter(owned),
		},
		store: storeOf(host, config),
		roots,
	};
}

/** What an encore is asked. */
export type Encore = {
	/** The id of the concert it improves. */
	of: string;
	/** The words of the whole chain, oldest first, its own last. Empty where the record holds none. */
	guidance: readonly string[];
	/** The rejection it is to answer. */
	rejected?: string;
	/** Where its work starts, in the host's own form: core stores it and never reads it. */
	start?: unknown;
};

export type HostContext = Context & {
	/** Reports a progress event, such as an agent's tool call, which core stores opaquely as a `progress` event. */
	emit(event: HostEvent): void;
	readonly setup: HostSetup;
	/** What this concert is asked as an encore, whose counterparts the host may continue. Absent outside one. */
	readonly encore?: Encore;
	/** How many concerts of the data root are running with a live process, this one included. */
	runningConcerts(): number;
};

/** On whose word a kind's results stand (ADR 0029). */
export type ResultBy = {
	/** Whether a trace shows its steps only when they end `rejected` or `failed`, or when it starts at one. */
	readonly plumbing?: true;
} & (
	| { readonly basis: "checked" }
	| {
			readonly basis: "claimed";
			/** The output ports the host makes itself. */
			readonly checkedOutputs?: readonly string[];
	  }
);

export interface NodeKind {
	readonly name: string;
	readonly config: JsonSchema;
	/** May depend on `config`. Artifact ports carry a type marker, declaring that the outputs include artifacts. */
	ports(node: HostNode): { in: Ports; out: Ports };
	execute(
		instance: HostInstance,
		inputs: Inputs,
		context: HostContext,
	): Promise<HostNodeResult>;
	/** Stops a running instance and releases what it holds, such as killing its process tree. Its pending `execute` then settles promptly. */
	cancel(instance: HostInstance): Promise<void>;
	/** Absent, a trace shows each step of the kind, as claimed. */
	readonly resultBy?: ResultBy;
}

type RunningInstance = {
	concert: string;
	/** As `HostInstance.id`. */
	id: string;
	/** Those of its current attempt, the `running` event first. */
	events: readonly [ConcertEvent, ...ConcertEvent[]];
};

type RunningRead = {
	/** What the attempt has spent so far, under the names its settled `metrics` will have. */
	usage?: Metrics;
	/** Limits in force on the attempt; an unset one is left out. */
	limits?: { timeoutMs?: number; tokens?: number };
	/** The latest call, when it was made `count` times in a row, two or more, worded as `HostText.progress` does. */
	repeats?: { count: number; text: string };
	/** Fields of the host's own for the instance's row. A key the row already names is left out. */
	fields?: Readonly<Record<string, unknown>>;
	/** The host's own fields as one plain line. */
	text?: string;
};

/**
 * A plugin that gives core node kinds beyond its own (CORE-13). Core never inspects its types, and the contract is
 * `@maestro/core/host`, `@maestro/core/node` and `@maestro/ir`, nothing else.
 */
export interface Host {
	/**
	 * The namespace of the host's kind and type names: a host `h` names them `h.<kind>` and `h.<type>`, while its config
	 * namespaces are not prefixed. Also keys its facts in `CodeContext.env`. Core refuses two hosts that register one kind.
	 */
	readonly name: string;
	readonly kinds: readonly NodeKind[];
	/** The `x-maestro-type` names the host owns, qualified like its kinds (ADR 0007). Compose rejects a type name that neither core nor an installed host owns. */
	readonly types: readonly string[];
	/** By config namespace. */
	readonly config: Readonly<Record<string, JsonSchema>>;
	/**
	 * The keys of `config` that hold file paths, namespace first, `*` matching any one key. A relative value is relative
	 * to the directory its config file anchors to: the workspace root, or the user config directory.
	 */
	readonly paths?: readonly KeyPath[];
	/**
	 * The keys of `config` whose base the host gives later through `layeredOver`, namespace first, `*` matching any one
	 * key. At or below them, a merge tag that finds nothing beneath stays pending until then.
	 */
	readonly deferred?: readonly KeyPath[];
	validate(graph: GraphIndex, setup: HostSetup): Awaitable<Diagnostic[]>;
	/** The config entries the graph's host nodes read by name. */
	needs?(graph: GraphIndex): KeyPath[];
	/** Bounds one instance of `node`, a node of one of the host's kinds. There is no cost bound. */
	bounds(node: HostNode): Bounds;
	/** The host's facts, such as the current target, which reach code nodes through a typed context. */
	environment(setup: HostSetup): Awaitable<Facts>;
	/**
	 * Parses `text`, a param value given as a flag or in YAML, into a value of `type`, one of the host's `types`. It
	 * parses only: whether what the value names exists is `validate`'s to check.
	 */
	param?(
		type: string,
		text: string,
	): { value: unknown } | { diagnostics: Diagnostic[] };
	/**
	 * Called once when concert `concert` resumes, before any instance of the new attempt starts. Every instance of its
	 * earlier attempt is stale by then. A throw fails the concert with the error as its reason.
	 */
	resume?(concert: string, setup: HostSetup): Awaitable<void>;
	/**
	 * What `ls <concert>` shows of a running instance, of any kind, beyond the record. It only reads `store`, and a host
	 * catches its own failure. Once `signal` aborts, it ends its processes, removes its temporary files, then settles.
	 */
	running?(
		instance: RunningInstance,
		store: string,
		signal: AbortSignal,
	): Awaitable<RunningRead>;
	readonly resources?: HostResources;
	/** How the host's records read as text, for hosts that say more than the generic line. */
	readonly text?: HostText;
}

/** Plain text: the renderer styles and cuts it. */
export interface HostText {
	/**
	 * One of the host's progress events as a word and a one-line detail, such as `prepare` and `1/2: bun install`.
	 * Undefined leaves the event's kind as the word and its other fields as the detail.
	 */
	progress?(event: HostEvent): { word: string; detail: string } | undefined;
	/**
	 * Who ran an instance, such as `pi · claude-haiku-5.5 · medium`. Called on a settled instance's enrichment and on each
	 * of the host's progress events, and names an actor only for an event that announces one; undefined otherwise.
	 */
	actor?(enrichment: Enrichment): string | undefined;
	/**
	 * An instance's notes as headed lists of one-line entries, such as `{ Obstacles: [...] }`, each list non-empty.
	 * Called on a settled instance's enrichment; empty when it has none.
	 */
	notes?(enrichment: Enrichment): Record<string, string[]>;
	/**
	 * An instance's full report as one opaque JSON object, for `ls <concert> <instance> --json` and, a field at a time,
	 * `ls --report`. Called on a current settled instance's enrichment; undefined when it has none.
	 */
	report?(enrichment: Enrichment): Record<string, unknown> | undefined;
	/**
	 * Who ran an instance as one-line fields, such as `{ harness, model }`, for its `ls <concert> --json` row; undefined
	 * when no one ran it. A key the row or the detail already names is left out.
	 */
	actorFields?(enrichment: Enrichment): Record<string, string> | undefined;
	/**
	 * What `ls <concert> <instance> --json` adds of an instance beyond its row, report and values, such as its session. A
	 * key the row, the detail or an actor field already names is left out.
	 */
	details?(enrichment: Enrichment): Record<string, unknown>;
	/**
	 * What `ls <concert> <instance>` shows of an instance under its row, one-line values by label. Called on a current
	 * settled instance's enrichment; empty when it has none.
	 */
	detailLines?(enrichment: Enrichment): Record<string, string>;
	/** What each field of the objects `report` gives means, in one short line each, for `ls --help`; the fields `ls --report` takes. */
	readonly reportFields?: Readonly<Record<string, string>>;
	summary?(enrichment: Enrichment): string | undefined;
	/**
	 * The output ports of the host's nodes that carry its own bookkeeping rather than a typed value: what `report`
	 * already gives, or a handle a later node wires.
	 */
	readonly bookkeeping?: readonly string[];
}

// Reads the facts of every recorded concert anew, by host name; `undefined` for a concert that has none.
type RecordedFacts = () => readonly (
	| Readonly<Record<string, Facts>>
	| undefined
)[];

/** Each member gets `store`, the host's own directory as in `HostSetup.store`, and no config (ADR 0010). */
export interface HostResources {
	release(concert: string, store: string): Awaitable<void>;
	/**
	 * Frees what the host can make again for the settled concert `concert`, such as prepared working copies, and keeps
	 * what reading, forking or resuming it needs.
	 */
	dropWork?(concert: string, store: string): Awaitable<void>;
	/** The bytes the host holds on disk for `concert`. */
	usage(concert: string, store: string): Awaitable<number>;
	/**
	 * Frees what no recorded concert needs, once after a prune has deleted concerts. An aborted `signal` stops it before
	 * the next removal. Returns a warning for each part it could not free, with the fix as its `hint`.
	 */
	sweep?(
		store: string,
		recorded: RecordedFacts,
		signal?: AbortSignal,
	): Awaitable<readonly { message: string; hint?: string }[]>;
}
