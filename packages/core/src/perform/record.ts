import { Database } from "bun:sqlite";
import {
	type AnswerType,
	type ArtifactRef,
	type ConcertEvent,
	type Enrichment,
	type EventBody,
	type Facts,
	type Ir,
	indexGraph,
	MS_PER_UNIT,
	type NodeInstance,
	type Outcome,
} from "@maestro/ir";
import type { ConcertLimits, KeyPath, LayerName, ParsedLayer } from "../config";
import type { Encore, HostNodeResult, Metrics } from "../host";
import type { Inputs, Outputs } from "../node";
import { instanceKey, isRecord } from "../shared";
import type { DiskUse } from "./artifacts";
import { attemptPhases, gapPhases, type Phase, phaseTotals } from "./clock";
import { mayLive, ownIdentity, presenceOf, processExists } from "./process";
import {
	type Attempt,
	keptOf,
	memo,
	type OrderedEvent,
	openHoldsOf,
	type Step,
} from "./resume";

// The `user_version` of a file SQLite just created.
const NEW_STORE_VERSION = 0;
const OLDEST_UPGRADABLE_VERSION = 4;
const APPROVALS_TABLE = `CREATE TABLE approvals (
	concert TEXT NOT NULL,
	node TEXT NOT NULL,
	expansion TEXT NOT NULL,
	key TEXT NOT NULL,
	prompt TEXT NOT NULL,
	inputs TEXT NOT NULL,
	ruling TEXT CHECK (ruling IN ('ok', 'rejected')),
	reason TEXT,
	asked_at INTEGER NOT NULL,
	ruled_at INTEGER,
	PRIMARY KEY (concert, node, expansion),
	CHECK ((ruling IS 'rejected') = (reason IS NOT NULL) AND (ruling IS NULL) = (ruled_at IS NULL))
) STRICT`;
const ANSWER_COLUMNS = `ALTER TABLE approvals ADD COLUMN answer_type TEXT;
ALTER TABLE approvals ADD COLUMN answer TEXT`;
// Cut from the text, as a log event's body can be long and SQLite parses no JSON nested over 1000 deep.
const EVENT_TYPE = `substr(body, 10, instr(substr(body, 10, 20), '"') - 1)`;
// SQLite reads `events_by_change` only for a query with this same text.
const IS_CHANGE = `${EVENT_TYPE} IN ('running', 'awaiting', 'settled', 'reused')`;
const SPLIT_COLUMNS = `ALTER TABLE concerts ADD COLUMN held_ms INTEGER DEFAULT 0;
ALTER TABLE concerts ADD COLUMN stopped_ms INTEGER DEFAULT 0;
ALTER TABLE concerts ADD COLUMN resumed_at INTEGER;
ALTER TABLE concerts ADD COLUMN resumed_after INTEGER NOT NULL DEFAULT 0;
CREATE INDEX events_by_change ON events (concert, seq) WHERE ${IS_CHANGE}`;
const PROCESS_COLUMN = "ALTER TABLE concerts ADD COLUMN process TEXT";
const KEEP_COLUMN =
	"ALTER TABLE concerts ADD COLUMN keep INTEGER NOT NULL DEFAULT 0";
const ENCORES_TABLE = `CREATE TABLE encores (
	concert TEXT PRIMARY KEY,
	guidance TEXT NOT NULL,
	rejected TEXT,
	start TEXT
) STRICT`;
// A resume before this step saved no split. It shows in a step left stale, reused or performed again.
const FORGET_RESUMED_SPLITS = `UPDATE concerts SET held_ms = NULL, stopped_ms = NULL WHERE id IN (
	SELECT concert FROM instances WHERE stale = 1
	UNION SELECT concert FROM events INDEXED BY events_by_change WHERE ${IS_CHANGE}
	GROUP BY concert, node, expansion, ${EVENT_TYPE} HAVING ${EVENT_TYPE} = 'reused' OR count(*) > 1
)`;
const adding = (sql: string) => (db: Database) => {
	db.exec(sql);
};
// `UPGRADE_STEPS[i]` upgrades a record store from version `OLDEST_UPGRADABLE_VERSION + i` to the next.
const UPGRADE_STEPS: readonly ((db: Database) => void)[] = [
	adding("ALTER TABLE instances ADD COLUMN inputs TEXT"),
	adding(`ALTER TABLE concerts ADD COLUMN params TEXT; ALTER TABLE concerts ADD COLUMN encore_of TEXT;
	ALTER TABLE concerts ADD COLUMN fingerprint TEXT`),
	adding("ALTER TABLE concerts ADD COLUMN limits TEXT"),
	adding("ALTER TABLE concerts ADD COLUMN disk_use INTEGER"),
	adding("ALTER TABLE concerts ADD COLUMN snapshot TEXT"),
	adding("ALTER TABLE concerts ADD COLUMN facts TEXT"),
	adding(APPROVALS_TABLE),
	compactStore,
	adding(ANSWER_COLUMNS),
	adding(`${SPLIT_COLUMNS}; ${FORGET_RESUMED_SPLITS}`),
	adding(PROCESS_COLUMN),
	adding(KEEP_COLUMN),
	storeEncores,
];
// A listing reads these columns alone, and without an index reads every row to reach them. An index changes no row, so
// it takes no version step: an older maestro still opens the store.
const LISTING_INDEXES = `
CREATE INDEX IF NOT EXISTS concerts_by_start ON concerts (started_at, id);
CREATE INDEX IF NOT EXISTS concerts_by_status ON concerts (status);
`;
const SCHEMA_VERSION = OLDEST_UPGRADABLE_VERSION + UPGRADE_STEPS.length;
const BUSY_TIMEOUT_MS = 5000;
// How long opening retries switching a new file to WAL mode while another connection holds it.
const WAL_RETRY_MS = 5000;
const WAL_RETRY_PAUSE_MS = 10;
// SQLite's `LIMIT` for no limit.
const NO_LIMIT = -1;
const CONCERT_TABLES = [
	"instances",
	"metrics",
	"earlier_metrics",
	"artifacts",
	"events",
	"approvals",
	"encores",
];
const WAIT_POLL_MS = 50;
/** The reason a concert, and its running instances, settle with when its process is gone or a kill cannot signal it. */
export const PROCESS_EXITED = "process exited";
export const CONCERT_FINISHED = "the concert finished before it settled";

// Timestamps are epoch milliseconds, and `expansion` is '' outside groups. `ir_zstd` holds the IR as JSON, compressed
// with zstd. `outputs`, `inputs`, `enrichment`, `body` and a concert's `presets` and `config` hold JSON. `inputs` is a
// leaf instance's wired input ports: each port the node does not hold in `literals`, with its resolved value (a fan-out
// item, a loop round's carried value, a collected input), an artifact as its reference and never its content. A leaf
// with no wired ports keeps `{}`; NULL means not recorded: an instance recorded before the upgrade, and every group,
// loop and scope row. A resume that reuses an instance keeps its row. Literals stay readable through the IR and `art`.
// `workspace` is '' outside any workspace, and `module_dir` is '' when the concert has none. `reason` is set on every
// non-ok outcome. `result_node` is NULL while a concert is running, and after one that failed before any node ran.
// `pruner` is the process that claimed the concert to prune it, which counts for nothing once that process is gone.
// `stale` marks an instance row left by an earlier attempt, which a resume performs again. `earlier_metrics` holds the
// metrics of the attempts a resume replaced, which still count as spend. A concert's `presets` holds the names of the
// presets it was performed with, `params` its root params as given (JSON), `encore_of` the concert it is an encore of,
// and `limits` the ceiling of its latest attempt (JSON), NULL when it had none. `disk_use` is the bytes the concert
// holds on disk, measured when it settles, NULL until then and when a part could not be measured. `notes` counts the
// notes its instances left, by heading (JSON), NULL until it settles, where its process died or its host's text threw,
// and in a row from before it was kept. A `settled` event leaves its enrichment out, as the instance's row holds it; one
// from before the upgrade may hold its own.
// `snapshot` is its config snapshot (JSON): each layer's text and how it was read, NULL in a row written before
// snapshots were kept (ADR 0019). `facts` is each host's facts (JSON, by host name) of its latest attempt, NULL in a
// row written before they were kept.
// `approvals` holds an approval instance's request (ADR 0021): the resume key, prompt and every input value, literals
// included, it was made under, and its ruling once one lands, NULL until then, with the reason of a `rejected` one. The
// row outlives the process (ADR 0028): a resume deletes it as it starts, or keeps it until the approval has its new
// resume key. `answer_type` is what `ok` must answer (JSON), NULL where it takes
// none. It holds the options written out, and a list of them from another node is not also in `inputs`. `answer` is what
// the operator gave.
// `held_ms` and `stopped_ms` are a concert's split up to its latest resume, both NULL where the record cannot tell it.
// `resumed_at` is the time of that resume, NULL without one, and `resumed_after` the last event before it. The two name
// the attempt that has the concert, which each of its writes matches.
// `process` identifies the process beyond its `pid`, as `boot=<id> pidns=<number> pid=<number> start=<clock ticks>`. It
// is NULL in a row from before it was kept, or where the process could not read its own identity.
// `keep` is 1 on a concert the operator marked to keep, else 0.
// `encores` holds what an encore is asked, whole, so a prune of an earlier concert loses none of it. `guidance` (JSON)
// is the words of its chain, oldest first, and `start` (JSON) is the host's own. An encore has no row where the record
// holds no request for it.
const SCHEMA = `
CREATE TABLE concerts (
	id TEXT PRIMARY KEY,
	composition TEXT NOT NULL,
	pack TEXT NOT NULL,
	pid INTEGER NOT NULL,
	status TEXT NOT NULL CHECK (status IN ('running', 'ok', 'rejected', 'failed')),
	started_at INTEGER NOT NULL,
	settled_at INTEGER,
	result_node TEXT,
	result_expansion TEXT,
	reason TEXT,
	workspace TEXT NOT NULL,
	tour TEXT,
	title TEXT,
	module_dir TEXT NOT NULL,
	file TEXT,
	presets TEXT,
	config TEXT,
	params TEXT,
	encore_of TEXT,
	limits TEXT,
	disk_use INTEGER,
	snapshot TEXT,
	facts TEXT,
	ir_zstd BLOB NOT NULL DEFAULT x'',
	notes TEXT,
	pruner INTEGER
) STRICT;
CREATE TABLE instances (
	concert TEXT NOT NULL,
	node TEXT NOT NULL,
	expansion TEXT NOT NULL,
	status TEXT NOT NULL CHECK (status IN ('running', 'ok', 'skipped', 'rejected', 'failed')),
	reason TEXT,
	outputs TEXT,
	enrichment TEXT,
	started_at INTEGER,
	settled_at INTEGER,
	stale INTEGER NOT NULL DEFAULT 0,
	inputs TEXT,
	PRIMARY KEY (concert, node, expansion)
) STRICT;
CREATE TABLE metrics (
	concert TEXT NOT NULL,
	node TEXT NOT NULL,
	expansion TEXT NOT NULL,
	name TEXT NOT NULL,
	value REAL NOT NULL,
	PRIMARY KEY (concert, node, expansion, name)
) STRICT;
CREATE TABLE earlier_metrics (
	concert TEXT NOT NULL,
	name TEXT NOT NULL,
	value REAL NOT NULL
) STRICT;
CREATE TABLE artifacts (
	concert TEXT NOT NULL,
	path TEXT NOT NULL,
	content_hash TEXT NOT NULL,
	node TEXT NOT NULL,
	expansion TEXT NOT NULL,
	PRIMARY KEY (concert, path)
) STRICT;
CREATE TABLE events (
	seq INTEGER PRIMARY KEY AUTOINCREMENT,
	concert TEXT NOT NULL,
	node TEXT NOT NULL,
	expansion TEXT NOT NULL,
	at INTEGER NOT NULL,
	body TEXT NOT NULL
) STRICT;
CREATE INDEX events_by_concert ON events (concert, seq);
${APPROVALS_TABLE};
${ANSWER_COLUMNS};
${SPLIT_COLUMNS};
${PROCESS_COLUMN};
${KEEP_COLUMN};
${ENCORES_TABLE};
`;

export const TOUR_SEGMENT = "[a-z0-9]+(?:-[a-z0-9]+)*";
export const TOUR_MAX_LENGTH = 64;
const TOUR = new RegExp(`^${TOUR_SEGMENT}(?:\\.${TOUR_SEGMENT})*$`);

export function isTourSlug(text: string): boolean {
	return TOUR.test(text) && text.length <= TOUR_MAX_LENGTH;
}

export type ConcertStatus = "running" | Exclude<Outcome, "skipped">;

/**
 * What a concert row keeps beside its IR: `moduleDir` holds its worker modules, `file` the composition file a bare-file
 * IR was built from, `presets` and `config` what it was performed with, in order, and `params` its root params by name.
 */
export type ConcertOrigin = {
	workspace: string;
	moduleDir: string;
	file?: string;
	tour?: string;
	title?: string;
	presets?: readonly string[];
	config?: readonly string[];
	params?: Readonly<Record<string, unknown>>;
};

/** Timestamps are milliseconds since the Unix epoch. `pid` is the process performing the concert. */
export type ConcertRecord = ConcertOrigin & {
	id: string;
	encoreOf?: string;
	/** Of its latest attempt. */
	limits?: ConcertLimits;
	composition: string;
	pack: string;
	ir: Ir;
	pid: number;
	status: ConcertStatus;
	/** Whether it is marked to keep, so that only a prune that names it deletes it. */
	keep: boolean;
	startedAt: number;
	settledAt?: number;
	/** In bytes, as last measured. */
	diskUse?: number;
	/** How many notes its instances left, by heading; left out where the process performing it did not count them as it settled. */
	notes?: Record<string, number>;
	/** Why it settled other than ok, left out until it settles and when it settled ok. */
	reason?: string;
	/** Left out where the concert has no result node. */
	resultNode?: string;
	/**
	 * The config it was performed under, left out in a row recorded before snapshots were kept, and `unreadable` where
	 * the row holds one this version cannot read.
	 */
	snapshot?: ConfigSnapshot | "unreadable";
	/** Each host's facts, by host name, its latest attempt was performed under; left out before they were kept. */
	facts?: Record<string, Facts>;
};

/** Layers lowest first (ADR 0019). */
export type ConfigSnapshot = {
	workspace?: string;
	layers: readonly ParsedLayer[];
};

/**
 * `limit` is a positive integer. `tour` matches that tour and every tour under it on a dot boundary: `epic` matches
 * `epic` and `epic.story`, not `epic-x`.
 */
export type ConcertFilter = {
	status?: ConcertStatus;
	pack?: string;
	composition?: string;
	tour?: string;
	workspace?: string;
	limit?: number;
};

export type Alive = (pid: number) => boolean;

/** A concert that failed before any node ran, was cancelled, or whose process exited has no node. A rejected result carries its root cause's rejection outputs, when it has any. */
export type ConcertResult =
	| (NodeInstance & { outcome: "ok"; outputs: Outputs })
	| (Partial<NodeInstance> & {
			outcome: "rejected" | "failed";
			reason: string;
			outputs?: Outputs;
	  });

/** An instance without `startedAt` never started. `stale` marks a record left by an earlier attempt, which the current one has neither kept nor replaced. */
export type InstanceRecord = NodeInstance & {
	status: "running" | Outcome;
	reason?: string;
	outputs?: Outputs;
	inputs?: Inputs;
	enrichment?: Enrichment;
	stale: boolean;
	startedAt?: number;
	settledAt?: number;
	metrics: Metrics;
	artifacts: ArtifactRef[];
};

export type Settling = (
	| HostNodeResult
	| (Omit<HostNodeResult, "outcome" | "reason"> & {
			outcome: "skipped";
			reason: string;
	  })
) & {
	artifacts?: readonly ArtifactRef[];
};

export type EnrichedInstance = {
	concert: string;
	node: string;
	enrichment: Enrichment;
};

/** `rejected` carries a non-empty reason, and `ok` an answer exactly when the request has an answer type (ADR 0021). */
export type Ruling =
	{ outcome: "ok"; answer?: string } | { outcome: "rejected"; reason: string };

/** `askedAt` is epoch milliseconds. */
export type ApprovalRequest = NodeInstance & {
	concert: string;
	key: string;
	/** As the operator reads it, its input values filled in. */
	prompt: string;
	inputs: Inputs;
	answerType?: AnswerType;
	askedAt: number;
};

/** `elapsedMs` ends at the latest settlement. What `split` leaves of it is working time; no `split` means unknown. */
export type Times = {
	elapsedMs: number;
	split?: { heldMs: number; stoppedMs: number };
};

/** `signal`: `pid` is the concert's own process. `unseen`: the process may still live. `none`: there is no process. */
export type Stopping =
	| { as: "signal"; pid: number }
	| { as: "unseen"; pid: number }
	| { as: "none" };

type Asking = Pick<ApprovalRequest, "key" | "prompt" | "inputs" | "answerType">;

export interface Records {
	find(concert: string): ConcertRecord | undefined;
	/** The id of every concert in the record, oldest first. */
	ids(): string[];
	/** Concerts matching every field of `filter`, newest first. */
	concerts(filter?: ConcertFilter): ConcertRecord[];
	/** What the encore `concert` is asked, left out where the record holds no request for it. */
	encore(concert: string): Encore | undefined;
	setTour(concert: string, tour: string | undefined): void;
	/**
	 * Marks every one of `concerts` to keep, or clears their marks, in one write.
	 * @throws Unkeepable when a prune has one to mark. No mark changes then.
	 */
	setKeep(concerts: readonly string[], keep: boolean): void;
	/** Clears the recorded size when `use` is not whole. */
	setDiskUse(concert: string, use: DiskUse): void;
	/**
	 * Calls `body` with a settled concert that no process can resume or prune until it ends. Other writes go on.
	 * @returns `undefined` when there is no such concert.
	 * @throws Unprunable when it is running, or another prune has it.
	 */
	pruning<T>(
		concert: string,
		body: (concert: ConcertRecord) => Promise<T>,
	): Promise<T | undefined>;
	/**
	 * Whether a retention rule must leave the concert whole: it is running, marked to keep, settled less than a day ago,
	 * or has an open hold. True also when its holds cannot be read, which `unreadable` hears.
	 */
	spares(concert: string, unreadable?: (error: unknown) => void): boolean;
	/**
	 * As `pruning`, with the claim and the check in one write. `spared` is a concert `spares` holds for or that has an
	 * encore. `taken` is one another prune has or removed. `renewed` is one whose tour is newer than `tourTime`.
	 */
	expiring<T>(
		concert: string,
		body: (concert: ConcertRecord) => Promise<T>,
		tourTime: number,
	): Promise<"spared" | "taken" | "renewed" | { result: T }>;
	/** @throws Error when the concert is running. */
	remove(concert: string): void;
	/** A concert's node instances, in the order they started or settled without starting, read as one snapshot. */
	instances(concert: string): InstanceRecord[];
	enrichments(concerts: readonly string[]): EnrichedInstance[];
	result(concert: string): ConcertResult | undefined;
	/** Oldest first. */
	events(concert: string, after?: number): ConcertEvent[];
	/** The concert's metrics, each name summed over its instances and over the attempts a resume replaced (CORE-19). */
	metrics(concert: string): Metrics;
	/** The concert's times, all read at one instant. With `unreadable`, an unreadable graph leaves out the split. */
	times(concert: string, unreadable?: Unreadable): Times;
	/** What a resume of the concert goes on from, read as one snapshot. */
	attempt(concert: string): Attempt;
	/** The concert with its attempt and result, read as one snapshot, so a settle or a resume cannot fall between them. */
	snapshot(concert: string): {
		concert: ConcertRecord;
		attempt: Attempt;
		result: ConcertResult | undefined;
	};
	/**
	 * The open approval requests of every concert, or of `concert` alone, oldest first. Those of a settled concert have
	 * no process (ADR 0028). `unreadable` hears of each concert whose graph cannot be read, which then shows none.
	 */
	openApprovals(concert?: string, unreadable?: Unreadable): ApprovalRequest[];
	/** The ruling stored for the approval request of `instance`, if it has one. */
	ruling(concert: string, instance: NodeInstance): Ruling | undefined;
	/**
	 * Rules on the open `request` of its resume key.
	 * @returns whether a process reads the ruling, not a later resume.
	 * @throws Unrulable when no such request is open.
	 * @throws RefusedAnswer when an answer does not fit. The request stays open.
	 */
	rule(
		request: Pick<ApprovalRequest, "concert" | "node" | "expansion" | "key">,
		ruling: Ruling,
	): boolean;
	/**
	 * The concert once it settles, or `undefined` when `timeoutMs` passes first. With `atHold`, also the open requests
	 * (never empty) once the running concert holds. Another process may be performing it.
	 */
	wait(
		concert: string,
		timeoutMs?: number,
		options?: { atHold?: boolean },
	): Promise<ConcertRecord | ApprovalRequest[] | undefined>;
	/**
	 * How a kill ends the concert: only `signal` leaves it running, any other settles it. `isPerformer` decides where the
	 * record does not identify its process.
	 */
	stopping(concert: string, isPerformer: Alive): Stopping;
	/** The refusal for the first concert in the encore chain of `id` that is running with its process alive. */
	chainRunning(id: string): Unencorable | undefined;
	close(): void;
}

/**
 * Every write throws on an unknown concert id, and once the concert has settled or a later attempt has it. A writer's
 * attempt is the `begin` or `resume` it made, else the first.
 */
export interface RecordWriter {
	/**
	 * Records a new concert as `running`, performed by this process.
	 * @throws Unencorable when the chain is running, or a prune has `encore.of` or an earlier concert in its chain.
	 * @throws Error for an unknown `encore.of`.
	 */
	begin(
		concert: { id: string; ir: Ir; startedAt: number } & Partial<
			ConcertOrigin & {
				encore: Encore;
				limits: ConcertLimits;
				snapshot: ConfigSnapshot;
				facts: Record<string, Facts>;
			}
		>,
	): void;
	/**
	 * Restarts a concert in this process. What `keptOf` does not keep goes stale and loses its approval request. Clears
	 * its facts until `setFacts`.
	 * @returns the concert, the records kept and the encore's request.
	 * @throws Unresumable when running or `ok`.
	 */
	resume(
		concert: {
			id: string;
			ir: Ir;
			limits?: ConcertLimits;
			from?: Step;
			snapshot?: ConfigSnapshot;
			/** Deletes where the encore starts for good. */
			dropStart?: boolean;
		} & Partial<Pick<ConcertOrigin, "moduleDir" | "config" | "params">>,
	): {
		concert: ConcertRecord;
		kept: InstanceRecord[];
		encore?: Encore;
	};
	/**
	 * Records that `instance` started, with its `running` event. A record from before a resume is replaced, its events
	 * kept.
	 * @throws Error when the concert has settled or the instance has a record.
	 */
	start(
		concert: string,
		instance: NodeInstance,
		at: number,
		inputs?: Inputs,
	): void;
	/**
	 * Keeps `instance`'s record from before a resume, with a `reused` event.
	 * @throws Error when the concert or the instance does not allow it: the concert settled, or the instance did not.
	 */
	reuse(concert: string, instance: NodeInstance, at: number): void;
	/**
	 * Records how `instance` settled, with its `settled` event. A record from before a resume is replaced, its events
	 * kept.
	 * @throws Error when the concert or the instance has settled.
	 */
	settle(
		concert: string,
		instance: NodeInstance,
		settling: Settling,
		at: number,
	): void;
	/**
	 * Records an approval request, with its `awaiting` event, in place of an earlier one. `inputs` include literals.
	 * @returns the ruling stored under the same `key`, asking nothing (ADR 0028).
	 * @throws Error when the instance is not running.
	 */
	ask(
		concert: string,
		instance: NodeInstance,
		request: Asking,
		at: number,
	): Ruling | undefined;
	ruling(concert: string, instance: NodeInstance): Ruling | undefined;
	/** @throws Error when the instance is not running. */
	note(
		concert: string,
		instance: NodeInstance,
		body: Extract<EventBody, { type: "progress" | "log" }>,
		at: number,
	): void;
	/** An instance still running settles `failed` with `CONCERT_FINISHED`. Its approval request stays open. */
	finish(concert: string, result: ConcertResult, at: number): void;
	/** Whether this writer's attempt still has the running concert. */
	performs(concert: string): boolean;
	/** Clears the recorded size when `use` is not whole. Any concert this writer never had takes it too, as one encored. */
	setDiskUse(concert: string, use: DiskUse): void;
	setFacts(concert: string, facts: Record<string, Facts>): void;
	/** Keeps how many notes the concert's instances left, by heading, as `count` gives them. */
	setNotes(
		concert: string,
		count: (instances: EnrichedInstance[]) => Record<string, number>,
	): void;
	metrics(concert: string): Metrics;
	/** How many concerts are running with their process alive. */
	runningConcerts(): number;
	close(): void;
}

type ConcertRow = {
	id: string;
	composition: string;
	pack: string;
	ir_zstd: Uint8Array<ArrayBuffer>;
	pid: number;
	process: string | null;
	pruner: number | null;
	status: ConcertStatus;
	started_at: number;
	settled_at: number | null;
	result_node: string | null;
	result_expansion: string | null;
	reason: string | null;
	workspace: string;
	tour: string | null;
	title: string | null;
	module_dir: string;
	file: string | null;
	presets: string | null;
	config: string | null;
	params: string | null;
	encore_of: string | null;
	limits: string | null;
	disk_use: number | null;
	snapshot: string | null;
	facts: string | null;
	notes: string | null;
	held_ms: number | null;
	stopped_ms: number | null;
	resumed_at: number | null;
	resumed_after: number;
	keep: number;
};

type InstanceStatus = InstanceRecord["status"];

type InstanceRow = {
	node: string;
	expansion: string;
	status: InstanceStatus;
	reason: string | null;
	outputs: string | null;
	inputs: string | null;
	enrichment: string | null;
	started_at: number | null;
	settled_at: number | null;
	stale: number;
};

type ApprovalRow = NodeInstance & {
	concert: string;
	status: ConcertStatus;
	key: string;
	prompt: string;
	asked_at: number;
	inputs: string;
	answer_type: string | null;
};

type Requested = Pick<
	ApprovalRequest,
	"concert" | "node" | "expansion" | "key"
>;

type Held = {
	key: string;
	ruling: Ruling["outcome"] | null;
	answer_type: string | null;
	open: boolean;
};

type EventRow = {
	seq: number;
	node: string;
	expansion: string;
	at: number;
	body: string;
	enrichment: string | null;
};

const json = (value: unknown) =>
	value === undefined ? null : JSON.stringify(value);

// The record is maestro's own data, under the schema version checked on open.
const parsed = <T>(text: string | null): T | undefined =>
	text === null ? undefined : JSON.parse(text);

const unknownConcert = (id: string) =>
	new Error(`no concert '${id}' in the record. Check the concert id`);

const packed = (json: string) => Bun.zstdCompressSync(json);

function irOf({ id, ir_zstd }: ConcertRow): Ir {
	try {
		return JSON.parse(Bun.zstdDecompressSync(ir_zstd).toString());
	} catch (error) {
		throw new UnreadableConcert(id, "graph", error);
	}
}

/**
 * What `read` returns. For a concert whose graph cannot be read it is `undefined`, as `unreadable` hears why.
 * @throws UnreadableConcert without `unreadable`.
 */
export function readable<T>(
	read: () => T,
	unreadable?: Unreadable,
): T | undefined {
	try {
		return read();
	} catch (error) {
		if (!(unreadable && error instanceof UnreadableConcert)) throw error;
		unreadable(error);
		return undefined;
	}
}

type Options = { alive?: Alive };

function openDatabase(path: string): Database {
	const db = new Database(path, { create: true, strict: true });
	try {
		db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
		walMode(db);
		migrate(db, path);
	} catch (error) {
		db.close();
		throw error;
	}
	return db;
}

/**
 * WAL mode lets several concerts, in this process or others, share the file (D-26). `alive` replaces the
 * check that a concert's own process lives.
 * @throws RefusedRecord when the file holds a schema version this maestro neither reads nor upgrades.
 */
export function openRecord(path: string, { alive }: Options = {}): Records {
	const db = openDatabase(path);
	return readerOf(db, lookupOf(db, alive));
}

/** @throws RefusedRecord when the file holds a schema version this maestro neither reads nor upgrades. */
export function openWriter(path: string): RecordWriter {
	const db = openDatabase(path);
	return writerOf(db, lookupOf(db));
}

// Switches to WAL mode, retrying while another connection holds the file, which `busy_timeout` does not cover.
function walMode(db: Database): void {
	const deadline = Date.now() + WAL_RETRY_MS;
	for (;;) {
		try {
			db.exec("PRAGMA journal_mode = WAL");
			return;
		} catch (error) {
			const busy = isRecord(error) && error.code === "SQLITE_BUSY";
			if (!busy || Date.now() >= deadline) throw error;
			Bun.sleepSync(WAL_RETRY_PAUSE_MS);
		}
	}
}

// Wraps `fn` in a transaction that takes the write lock at its start, where `busy_timeout` waits for another writer.
// A deferred one that reads before it writes fails at once when another writer commits between the two.
const writing = <A extends unknown[], T>(
	db: Database,
	fn: (...args: A) => T,
): ((...args: A) => T) => db.transaction(fn).immediate;

// @throws RefusedRecord when `version` is newer than `SCHEMA_VERSION`, or older than the first step.
function upgradeFrom(version: number, path: string): typeof UPGRADE_STEPS {
	if (version === NEW_STORE_VERSION) return [adding(SCHEMA)];
	const found = `record store '${path}' has schema version ${version}`;
	const read = `this maestro reads version ${SCHEMA_VERSION}`;
	if (version > SCHEMA_VERSION)
		throw new RefusedRecord(
			`${found}, which a newer maestro wrote, and ${read}\nUpgrade maestro`,
		);
	if (version < OLDEST_UPGRADABLE_VERSION)
		throw new RefusedRecord(
			`${found}, and ${read}\nUse a record store this maestro made, or move '${path}' aside`,
		);
	return UPGRADE_STEPS.slice(version - OLDEST_UPGRADABLE_VERSION);
}

// The step to version 12. An event keeps its enrichment where a resume may still replace the row that also holds it. The
// match is on text, as SQLite parses no JSON nested over 1000 deep.
function compactStore(db: Database): void {
	db.exec(`ALTER TABLE concerts ADD COLUMN ir_zstd BLOB NOT NULL DEFAULT x'';
	ALTER TABLE concerts ADD COLUMN notes TEXT;
	ALTER TABLE concerts ADD COLUMN pruner INTEGER;
	ALTER TABLE concerts RENAME COLUMN profile TO presets;
	UPDATE concerts SET presets = json_array(presets)
		WHERE CASE WHEN json_valid(presets) THEN json_type(presets) <> 'array' ELSE presets IS NOT NULL END;
	UPDATE concerts SET pruner = -pid, pid = -pid WHERE pid < 0;
	UPDATE events SET body = replace(body, ',"enrichment":' || i.enrichment || '}', '}') FROM instances i
		WHERE body LIKE '{"type":"settled",%' AND i.enrichment IS NOT NULL AND i.concert = events.concert
		AND i.node = events.node AND i.expansion = events.expansion AND i.settled_at = events.at
		AND i.concert IN (SELECT id FROM concerts WHERE status = 'ok')`);
	const rows = db.query<{ id: string; ir: string }, []>(
		"SELECT id, ir FROM concerts",
	);
	for (const { id, ir } of rows.all())
		db.exec("UPDATE concerts SET ir_zstd = ? WHERE id = ?", [packed(ir), id]);
	rows.finalize();
	db.exec(`ALTER TABLE concerts DROP COLUMN ir;
	ALTER TABLE concerts DROP COLUMN fingerprint;
	ALTER TABLE instances DROP COLUMN key`);
}

// What `maestro encore` and `maestro resume` named themselves in the config layer that held an encore's request before
// version 17. A `-c` carries its own text there.
const REQUEST_WRITERS: readonly unknown[] = [
	"maestro encore",
	"maestro resume",
];
const REQUEST_TAG = "encore: !replace ";

const isRequestLayer = ({ from }: ParsedLayer) =>
	"flag" in from && REQUEST_WRITERS.includes(from.flag);

// @throws Error when `text` is not one that maestro wrote.
function requestIn({ text }: ParsedLayer): Omit<Encore, "of"> {
	const request: unknown = JSON.parse(text.replace(REQUEST_TAG, ""));
	if (!isRecord(request)) throw new Error("no request");
	const { guidance = [], rejected, start } = request;
	if (!isStrings(guidance) || !isOptionalString(rejected))
		throw new Error("no request");
	return { guidance, rejected, start };
}

// The request in `column`, and the snapshot without it, or `undefined` when it holds none that can be read.
function splitRequest(column: string) {
	const snapshot = snapshotOf(column);
	if (snapshot === "unreadable") return undefined;
	const last = snapshot.layers.findLast(isRequestLayer);
	if (!last) return undefined;
	const layers = snapshot.layers.filter((layer) => !isRequestLayer(layer));
	try {
		return { request: requestIn(last), snapshot: { ...snapshot, layers } };
	} catch {
		// A concert whose request cannot be read stays as it is, so it never blocks the store.
		return undefined;
	}
}

// The step to version 17.
function storeEncores(db: Database): void {
	db.exec(ENCORES_TABLE);
	const rows = db.query<{ id: string; snapshot: string }, []>(
		"SELECT id, snapshot FROM concerts WHERE encore_of IS NOT NULL AND snapshot IS NOT NULL",
	);
	for (const { id, snapshot } of rows.all()) {
		const split = splitRequest(snapshot);
		if (!split) continue;
		insertEncore(db, id, split.request);
		db.exec("UPDATE concerts SET snapshot = ? WHERE id = ?", [
			JSON.stringify(split.snapshot),
			id,
		]);
	}
	rows.finalize();
}

function insertEncore(
	db: Database,
	concert: string,
	{ guidance, rejected, start }: Omit<Encore, "of">,
) {
	db.exec(
		"INSERT INTO encores (concert, guidance, rejected, start) VALUES (?, ?, ?, ?)",
		[concert, JSON.stringify(guidance), rejected ?? null, json(start)],
	);
}

function encoreIn(
	db: Database,
	{ id, encore_of: of }: Pick<ConcertRow, "id" | "encore_of">,
): Encore | undefined {
	if (of === null) return undefined;
	const row = db
		.query<
			{ guidance: string; rejected: string | null; start: string | null },
			[string]
		>("SELECT guidance, rejected, start FROM encores WHERE concert = ?")
		.get(id);
	if (!row) return undefined;
	return {
		of,
		guidance: JSON.parse(row.guidance),
		...(row.rejected !== null && { rejected: row.rejected }),
		...(row.start !== null && { start: JSON.parse(row.start) }),
	};
}

function markStale(
	db: Database,
	concert: string,
	kept: readonly InstanceRecord[],
) {
	db.exec("UPDATE instances SET stale = 1 WHERE concert = ?", [concert]);
	for (const { node, expansion } of kept)
		db.exec(
			"UPDATE instances SET stale = 0 WHERE concert = ? AND node = ? AND expansion = ?",
			[concert, node, expansion],
		);
}

// Brings the store to `SCHEMA_VERSION`, with its listing indexes, in one transaction, so a failing step leaves it at
// its version.
function migrate(db: Database, path: string): void {
	writing(db, () => {
		const version =
			db.query<{ user_version: number }, []>("PRAGMA user_version").get()
				?.user_version ?? NEW_STORE_VERSION;
		if (version !== SCHEMA_VERSION) {
			for (const step of upgradeFrom(version, path)) step(db);
			db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
		}
		db.exec(LISTING_INDEXES);
	})();
}

function insertEvent(
	db: Database,
	concert: string,
	{ node, expansion }: NodeInstance,
	body: EventBody,
	at: number,
) {
	db.exec(
		"INSERT INTO events (concert, node, expansion, at, body) VALUES (?, ?, ?, ?, ?)",
		[concert, node, expansion, at, JSON.stringify(body)],
	);
}

function settleRow(
	db: Database,
	id: string,
	instance: NodeInstance,
	s: Settling,
	at: number,
) {
	db.exec(
		`INSERT INTO instances (concert, node, expansion, status, reason, outputs, enrichment, settled_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT (concert, node, expansion) DO UPDATE SET status = excluded.status, reason = excluded.reason,
		outputs = excluded.outputs, enrichment = excluded.enrichment, settled_at = excluded.settled_at`,
		[
			id,
			instance.node,
			instance.expansion,
			s.outcome,
			s.outcome === "ok" ? null : s.reason,
			json(s.outputs),
			json(s.enrichment),
			at,
		],
	);
	const reason = s.outcome === "ok" ? undefined : s.reason;
	const { outcome } = s;
	insertEvent(db, id, instance, { type: "settled", outcome, reason }, at);
}

// @throws Error when the record holds no concert `id`.
function setDiskUse(db: Database, id: string, { bytes, failures }: DiskUse) {
	const updated = db
		.query<{ id: string }, [number | null, string]>(
			"UPDATE concerts SET disk_use = ? WHERE id = ? RETURNING id",
		)
		.get(failures.length === 0 ? bytes : null, id);
	if (!updated) throw unknownConcert(id);
}

function settleRunning(db: Database, id: string, reason: string, at: number) {
	const running = db
		.query<NodeInstance, [string]>(
			"SELECT node, expansion FROM instances WHERE concert = ? AND status = 'running'",
		)
		.all(id);
	for (const instance of running)
		settleRow(db, id, instance, { outcome: "failed", reason }, at);
}

// Finds a concert's row, settling a `running` one whose process is gone.
type Lookup = {
	/** The row as it stands, with no write, so a transaction that only reads can call it. */
	storedRow(id: string): ConcertRow | undefined;
	rowIf(id: string): ConcertRow | undefined;
	rowOf(id: string): ConcertRow;
	/** Whether `row` was `running` with its process gone: it is now settled, or a resume has taken it over since `row` was read. */
	reaped(row: ConcertRow): boolean;
	/** The live process pruning the concert of `row`. */
	prunerOf(row: ConcertRow): number | undefined;
	/** Settles the attempt `row` was read of, unless it has settled or a resume has taken the concert over since. */
	reap(row: ConcertRow): void;
	chainRunning: Records["chainRunning"];
	/** The refusal for the first of `id` and the earlier concerts in its chain that a live prune has. */
	chainPruning(id: string): Unencorable | undefined;
};

// `up` is the concert `?1` and every earlier one in its encore chain, nearest first.
const UP_CHAIN = `WITH RECURSIVE up(id, parent) AS (
	SELECT id, encore_of FROM concerts WHERE id = ?1
	UNION ALL SELECT c.id, c.encore_of FROM concerts c JOIN up ON c.id = up.parent
)`;

function lookupOf(db: Database, alive?: Alive): Lookup {
	const lives = (row: ConcertRow) => (alive ? alive(row.pid) : mayLive(row));

	const reap = writing(db, (row: ConcertRow) => {
		const at = Date.now();
		const { changes } = db.exec(
			`UPDATE concerts SET status = 'failed', settled_at = ?, reason = ? WHERE id = ? AND status = 'running'
			AND pid = ? AND process IS ? AND resumed_at IS ? AND resumed_after = ?`,
			[
				at,
				PROCESS_EXITED,
				row.id,
				row.pid,
				row.process,
				row.resumed_at,
				row.resumed_after,
			],
		);
		if (changes > 0) settleRunning(db, row.id, PROCESS_EXITED, at);
	});

	const reaped = (row: ConcertRow) => {
		if (row.status !== "running" || lives(row)) return false;
		reap(row);
		return true;
	};

	const storedRow = (id: string) =>
		db
			.query<ConcertRow, [string]>("SELECT * FROM concerts WHERE id = ?")
			.get(id) ?? undefined;

	const rowIf = (id: string): ConcertRow | undefined => {
		const row = storedRow(id);
		return row && reaped(row) ? (storedRow(id) ?? row) : row;
	};

	const rowOf = (id: string): ConcertRow => {
		const row = rowIf(id);
		if (!row) throw unknownConcert(id);
		return row;
	};

	const prunerOf = ({ pruner }: ConcertRow) =>
		pruner !== null && (alive ?? processExists)(pruner) ? pruner : undefined;

	const chainRunning = (id: string): Unencorable | undefined => {
		const running = db
			.query<ConcertRow, [string]>(
				`${UP_CHAIN}, chain(id) AS (
					SELECT id FROM up WHERE parent IS NULL OR parent NOT IN (SELECT id FROM concerts)
					UNION SELECT c.id FROM concerts c JOIN chain ON c.encore_of = chain.id
				) SELECT * FROM concerts WHERE id IN (SELECT id FROM chain) AND status = 'running' ORDER BY started_at`,
			)
			.all(id)
			.find((row) => !reaped(row));
		return (
			running &&
			new Unencorable({ id: running.id, pid: running.pid, act: "running" }, id)
		);
	};

	const chainPruning = (id: string): Unencorable | undefined => {
		const rows = db
			.query<ConcertRow, [string]>(
				`${UP_CHAIN} SELECT concerts.* FROM concerts JOIN up USING (id)`,
			)
			.all(id);
		for (const row of rows) {
			const pid = prunerOf(row);
			if (pid !== undefined)
				return new Unencorable({ id: row.id, pid, act: "pruning" }, id);
		}
		return undefined;
	};

	return {
		storedRow,
		rowIf,
		rowOf,
		reaped,
		reap,
		prunerOf,
		chainRunning,
		chainPruning,
	};
}

function rulingIn(
	db: Database,
	concert: string,
	{ node, expansion }: NodeInstance,
): Ruling | undefined {
	const row = db
		.query<
			{
				ruling: Ruling["outcome"] | null;
				reason: string | null;
				answer: string | null;
			},
			[string, string, string]
		>(
			"SELECT ruling, reason, answer FROM approvals WHERE concert = ? AND node = ? AND expansion = ?",
		)
		.get(concert, node, expansion);
	if (!row?.ruling) return undefined;
	return row.ruling === "ok"
		? { outcome: "ok", ...(row.answer !== null && { answer: row.answer }) }
		: { outcome: "rejected", reason: row.reason ?? "" };
}

function readerOf(db: Database, look: Lookup): Records {
	const { storedRow, rowIf, rowOf, reaped, reap, prunerOf, chainRunning } =
		look;
	const concert = (id: string) => concertOf(rowOf(id));
	// Settles each `running` concert whose process is gone, so no query reads it as live.
	const reapAll = () => {
		for (const row of db
			.query<ConcertRow, []>("SELECT * FROM concerts WHERE status = 'running'")
			.all())
			reaped(row);
	};

	const snapshotIn = db.transaction((id: string) => {
		const row = storedRow(id);
		if (!row) throw unknownConcert(id);
		return {
			concert: concertOf(row),
			attempt: attemptOf(db, row),
			result: resultOf(db, row),
		};
	});

	const setPruner = (id: string, pruner: number | null) =>
		db.exec("UPDATE concerts SET pruner = ? WHERE id = ?", [pruner, id]);

	const claim = writing(db, (id: string) => {
		const row = rowIf(id);
		if (!row) return undefined;
		const { status } = row;
		const pid = status === "running" ? row.pid : prunerOf(row);
		if (pid !== undefined) throw new Unprunable({ id, status, pid });
		setPruner(id, process.pid);
		return row;
	});

	const claimExpired = writing(db, (id: string, tourTime: number) => {
		const row = rowIf(id);
		if (!row || prunerOf(row) !== undefined) return "taken";
		if (isSpared(db, row) || hasEncore(db, id)) return "spared";
		if (tourTimeIn(db, row) > tourTime) return "renewed";
		setPruner(id, process.pid);
		return row;
	});

	// Calls `body` on a claimed row, then gives up the claim.
	const claimed = async <T>(
		row: ConcertRow,
		body: (concert: ConcertRecord) => Promise<T>,
	) => {
		try {
			return await body(concertOf(row));
		} finally {
			setPruner(row.id, null);
		}
	};

	const openRequests = db.transaction(
		(
			id: string | undefined,
			which: "live" | "all",
			unreadable?: Unreadable,
		): ApprovalRequest[] => {
			const holds = holdingIn(db);
			return db
				.query<ApprovalRow, [string | null, number]>(
					`SELECT a.concert, a.node, a.expansion, a.key, a.prompt, a.inputs, a.answer_type, a.asked_at, c.status
					FROM approvals a JOIN concerts c ON c.id = a.concert
					WHERE a.ruling IS NULL AND c.status <> 'ok' AND (?1 IS NULL OR a.concert = ?1) AND (?2 OR c.status = 'running')
					ORDER BY a.asked_at, a.concert, a.node, a.expansion`,
				)
				.all(id ?? null, which === "all" ? 1 : 0)
				.filter((row) => {
					const concert = { id: row.concert, status: row.status };
					return readable(() => holds(concert, row), unreadable);
				})
				.map(({ asked_at, inputs, answer_type, status: _, ...row }) => ({
					...row,
					inputs: JSON.parse(inputs),
					...answerTypeOf(answer_type),
					askedAt: asked_at,
				}));
		},
	);
	const openApprovals = (id?: string, unreadable?: Unreadable) => {
		reapAll();
		return openRequests(id, "all", unreadable);
	};

	return {
		chainRunning,
		stopping: writing(db, (id: string, isPerformer: Alive): Stopping => {
			const row = rowOf(id);
			if (row.status !== "running") return { as: "none" };
			const { pid } = row;
			const presence = presenceOf(row);
			const signals =
				presence === "unidentified"
					? isPerformer(pid)
					: presence === "confirmed";
			if (signals) return { as: "signal", pid };
			reap(row);
			return presence === "unseen" ? { as: "unseen", pid } : { as: "none" };
		}),
		find: (id) => {
			const row = rowIf(id);
			return row && concertOf(row);
		},
		ids: () =>
			db
				.query<{ id: string }, []>(
					"SELECT id FROM concerts ORDER BY started_at, id",
				)
				.all()
				.map((row) => row.id),
		concerts(filter = {}) {
			reapAll();
			return db
				.query<ConcertRow, (string | number | null)[]>(
					`SELECT * FROM concerts WHERE (?1 IS NULL OR status = ?1) AND (?2 IS NULL OR composition = ?2)
					AND (?3 IS NULL OR tour = ?3 OR substr(tour, 1, length(?3) + 1) = ?3 || '.') AND (?4 IS NULL OR workspace = ?4) AND (?5 IS NULL OR pack = ?5)
					ORDER BY started_at DESC, id DESC LIMIT ?6`,
				)
				.all(
					filter.status ?? null,
					filter.composition ?? null,
					filter.tour ?? null,
					filter.workspace ?? null,
					filter.pack ?? null,
					filter.limit ?? NO_LIMIT,
				)
				.map(concertOf);
		},
		encore: (id) => encoreIn(db, rowOf(id)),
		setTour(id, tour) {
			rowOf(id);
			db.exec("UPDATE concerts SET tour = ? WHERE id = ?", [tour ?? null, id]);
		},
		setKeep: writing(db, (ids: readonly string[], keep: boolean) => {
			for (const id of ids) {
				const pruner = prunerOf(rowOf(id));
				if (keep && pruner !== undefined) throw new Unkeepable(id, pruner);
				db.exec("UPDATE concerts SET keep = ? WHERE id = ?", [
					keep ? 1 : 0,
					id,
				]);
			}
		}),
		setDiskUse: (id, use) => setDiskUse(db, id, use),
		async pruning(id, body) {
			const row = claim(id);
			return row && claimed(row, body);
		},
		spares(id, unreadable) {
			const row = rowIf(id);
			return row !== undefined && isSpared(db, row, unreadable);
		},
		async expiring(id, body, tourTime) {
			const row = claimExpired(id, tourTime);
			return typeof row === "string"
				? row
				: { result: await claimed(row, body) };
		},
		remove: writing(db, (id: string) => {
			const row = rowOf(id);
			if (row.status === "running")
				throw new Error(
					`concert '${id}' is still running in process ${row.pid}, so it cannot be removed. Wait for it to settle, or kill it, then remove it`,
				);
			for (const table of CONCERT_TABLES)
				db.exec(`DELETE FROM ${table} WHERE concert = ?`, [id]);
			db.exec("DELETE FROM concerts WHERE id = ?", [id]);
		}),
		instances(id) {
			rowOf(id);
			return db.transaction(() => instancesOf(db, id))();
		},
		enrichments: (ids) => enrichmentsOf(db, ids),
		result: (id) => resultOf(db, rowOf(id)),
		events(id, after = 0) {
			rowOf(id);
			return db
				.query<EventRow, [string, number]>(
					`SELECT e.seq, e.node, e.expansion, e.at, e.body, i.enrichment FROM events e
					LEFT JOIN instances i ON i.concert = e.concert AND i.node = e.node AND i.expansion = e.expansion
					AND i.settled_at = e.at WHERE e.concert = ? AND e.seq > ? ORDER BY e.seq`,
				)
				.all(id, after)
				.map(eventOf);
		},
		metrics(id) {
			rowOf(id);
			return metricsOf(db, id);
		},
		times(id, unreadable) {
			const row = rowOf(id);
			const end = row.settled_at ?? Date.now();
			const read = db.transaction(() => splitOf(db, row, end));
			const split = readable(read, unreadable);
			return { elapsedMs: end - row.started_at, ...(split && { split }) };
		},
		attempt(id) {
			const row = rowOf(id);
			return db.transaction(() => attemptOf(db, row))();
		},
		snapshot(id) {
			// Settles a lost concert before the transaction, which could not take the write lock after its first read.
			rowOf(id);
			return snapshotIn(id);
		},
		openApprovals,
		ruling: (id, instance) => rulingIn(db, id, instance),
		rule: writing(db, (request: Requested, ruling: Ruling) => {
			if (ruling.outcome === "rejected" && ruling.reason.trim() === "")
				throw new Error(
					"a rejected ruling needs a reason. Say why the request is rejected",
				);
			const { concert, node, expansion } = request;
			const row = rowOf(concert);
			const held = heldBy(db, row, request);
			const refused =
				pruneRefusal(row, prunerOf(row)) ??
				requestRefusal(row, request, held) ??
				answerRefusal(row, request, held, ruling);
			if (refused) throw refused;
			const at = Date.now();
			const shown = db
				.query<
					Pick<ApprovalRow, "prompt" | "inputs" | "answer_type">,
					(string | number | null)[]
				>(
					`UPDATE approvals SET ruling = ?, answer = ?, reason = ?, ruled_at = ? WHERE concert = ? AND node = ? AND expansion = ?
					RETURNING prompt, inputs, answer_type`,
				)
				.get(ruling.outcome, ...givenIn(ruling), at, concert, node, expansion);
			if (shown)
				insertEvent(
					db,
					concert,
					request,
					{
						type: "ruled",
						prompt: shown.prompt,
						inputs: JSON.parse(shown.inputs),
						...answerTypeOf(shown.answer_type),
						...ruling,
					},
					at,
				);
			return row.status === "running";
		}),
		async wait(
			id,
			timeoutMs = Number.POSITIVE_INFINITY,
			{ atHold = false } = {},
		) {
			const deadline = Date.now() + timeoutMs;
			const holds = () => (atHold ? openRequests(id, "live") : []);
			let found = concert(id);
			let held = holds();
			while (
				found.status === "running" &&
				held.length === 0 &&
				Date.now() < deadline
			) {
				await Bun.sleep(Math.min(WAIT_POLL_MS, deadline - Date.now()));
				found = concert(id);
				held = holds();
			}
			if (found.status !== "running") return found;
			return held.length > 0 ? held : undefined;
		},
		close: () => db.close(),
	};
}

type AttemptName = Pick<ConcertRow, "resumed_at" | "resumed_after">;

const FIRST_ATTEMPT: AttemptName = { resumed_at: null, resumed_after: 0 };

function writerOf(db: Database, look: Lookup): RecordWriter {
	// The attempt this writer made of each concert.
	const attempts = new Map<string, AttemptName>();

	const refusalOf = (id: string): Error | undefined => {
		const row = db
			.query<AttemptName & Pick<ConcertRow, "status">, [string]>(
				"SELECT status, resumed_at, resumed_after FROM concerts WHERE id = ?",
			)
			.get(id);
		if (!row) return unknownConcert(id);
		if (row.status !== "running")
			return new Error(
				`concert '${id}' has settled, so it takes no more writes`,
			);
		const own = attempts.get(id) ?? FIRST_ATTEMPT;
		const has =
			own.resumed_at === row.resumed_at &&
			own.resumed_after === row.resumed_after;
		if (!has)
			return new Error(
				`another attempt has concert '${id}', so it takes no write from this one`,
			);
	};

	// Wraps a write in a transaction that refuses it unless this writer's attempt has the concert.
	const owning = <A extends unknown[], T>(
		fn: (id: string, ...args: A) => T,
	): ((id: string, ...args: A) => T) =>
		writing(db, (id: string, ...args: A) => {
			const refused = refusalOf(id);
			if (refused) throw refused;
			return fn(id, ...args);
		});

	// Refuses a write unless `instance`'s status is one of `allowed`, `null` for no record.
	const writable = (
		id: string,
		{ node, expansion }: NodeInstance,
		allowed: readonly (InstanceStatus | null)[],
	) => {
		const status =
			db
				.query<{ status: InstanceStatus }, [string, string, string]>(
					"SELECT status FROM instances WHERE concert = ? AND node = ? AND expansion = ?",
				)
				.get(id, node, expansion)?.status ?? null;
		if (!allowed.includes(status))
			throw new Error(
				`'${node}${expansion}' of concert '${id}' is ${status ?? "not recorded"}, so it takes no such write`,
			);
	};

	// The ruling a resume brought to `instance`: one on a request with this `key`.
	const storedRuling = (id: string, instance: NodeInstance, key: string) => {
		const { node, expansion } = instance;
		const earlier = db
			.query<{ key: string }, [string, string, string]>(
				"SELECT key FROM approvals WHERE concert = ? AND node = ? AND expansion = ?",
			)
			.get(id, node, expansion);
		return earlier?.key === key ? rulingIn(db, id, instance) : undefined;
	};

	// Drops what a resume left of `instance` from before, so the write that follows replaces it. Its approval request
	// stays until the instance asks.
	const replaceStale = (id: string, { node, expansion }: NodeInstance) => {
		const where = "WHERE concert = ? AND node = ? AND expansion = ?";
		const { changes } = db.exec(
			`DELETE FROM instances ${where} AND stale = 1`,
			[id, node, expansion],
		);
		if (changes === 0) return;
		db.exec(
			`INSERT INTO earlier_metrics (concert, name, value) SELECT concert, name, value FROM metrics ${where}`,
			[id, node, expansion],
		);
		db.exec(`DELETE FROM metrics ${where}`, [id, node, expansion]);
		db.exec(`DELETE FROM artifacts ${where}`, [id, node, expansion]);
	};

	const resume: RecordWriter["resume"] = ({
		id,
		ir,
		limits,
		from,
		snapshot,
		dropStart,
		moduleDir,
		config,
		params,
	}) => {
		const row = look.rowOf(id);
		const refused = unresumable(concertOf(row));
		if (refused) throw refused;
		const pruner = look.prunerOf(row);
		if (pruner !== undefined)
			throw new Error(
				`concert '${id}' is being pruned by process ${pruner}\nWait for the prune to end, then resume the concert if it is still listed`,
			);
		const now = resumeTime(db, row);
		const split = splitOf(db, row, now);
		const kept = keptOf(ir, attemptOf(db, row), from);
		db.exec(
			`UPDATE concerts SET ir_zstd = ?, pid = ?, process = ?, status = 'running', settled_at = NULL, result_node = NULL,
			result_expansion = NULL, reason = NULL, disk_use = NULL, notes = NULL, pruner = NULL, facts = NULL, limits = ?,
			snapshot = coalesce(?, snapshot), module_dir = coalesce(?, module_dir), config = coalesce(?, config),
			params = coalesce(?, params),
			held_ms = ?, stopped_ms = ?, resumed_at = ?,
			resumed_after = (SELECT coalesce(max(seq), 0) FROM events WHERE concert = concerts.id)
			WHERE id = ?`,
			[
				packed(JSON.stringify(ir)),
				process.pid,
				ownIdentity(),
				limitsColumn(limits),
				json(snapshot),
				moduleDir ?? null,
				listColumn(config),
				json(params),
				split?.heldMs ?? null,
				split?.stoppedMs ?? null,
				now,
				id,
			],
		);
		if (dropStart)
			db.exec("UPDATE encores SET start = NULL WHERE concert = ?", [id]);
		markStale(db, id, kept.instances);
		dropRequests(db, id, [...kept.instances, ...kept.holds]);
		const resumed = look.rowOf(id);
		attempts.set(id, resumed);
		return {
			concert: concertOf(resumed),
			kept: kept.instances,
			encore: encoreIn(db, resumed),
		};
	};

	const setNotes = owning((id, notes: string) => {
		db.exec("UPDATE concerts SET notes = ? WHERE id = ?", [notes, id]);
	});
	const setOwnDiskUse = owning((id, use: DiskUse) => setDiskUse(db, id, use));

	const begin: RecordWriter["begin"] = (concert) => {
		const { id, encore } = concert;
		if (encore) {
			look.rowOf(encore.of);
			const refused =
				look.chainRunning(encore.of) ?? look.chainPruning(encore.of);
			if (refused) throw refused;
			insertEncore(db, id, encore);
		}
		db.exec(
			`INSERT INTO concerts (id, composition, pack, ir_zstd, pid, status, started_at, workspace, tour, title, module_dir,
			file, presets, config, params, encore_of, limits, snapshot, facts, process)
			VALUES (?, ?, ?, ?, ?, 'running', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			beginRow(concert),
		);
		attempts.set(id, FIRST_ATTEMPT);
	};

	return {
		begin: writing(db, begin),
		resume: writing(db, resume),
		performs: (id) => refusalOf(id) === undefined,
		setFacts: owning((id, facts: Record<string, Facts>) => {
			db.exec("UPDATE concerts SET facts = ? WHERE id = ?", [
				JSON.stringify(facts),
				id,
			]);
		}),
		// Counted before the write, as a host gives the text for it.
		setNotes: (id, count) =>
			setNotes(id, JSON.stringify(count(enrichmentsOf(db, [id])))),
		metrics: (id) => metricsOf(db, id),
		runningConcerts: () =>
			db
				.query<Pick<ConcertRow, "pid" | "process">, []>(
					"SELECT pid, process FROM concerts WHERE status = 'running'",
				)
				.all()
				.filter(mayLive).length,
		start: owning(
			(id: string, instance: NodeInstance, at: number, inputs?: Inputs) => {
				replaceStale(id, instance);
				writable(id, instance, [null]);
				db.exec(
					"INSERT INTO instances (concert, node, expansion, status, inputs, started_at) VALUES (?, ?, ?, 'running', ?, ?)",
					[id, instance.node, instance.expansion, json(inputs), at],
				);
				insertEvent(db, id, instance, { type: "running" }, at);
			},
		),
		reuse: owning((id: string, instance: NodeInstance, at: number) => {
			writable(id, instance, ["ok", "rejected", "failed"]);
			insertEvent(db, id, instance, { type: "reused" }, at);
		}),
		settle: owning(
			(id: string, instance: NodeInstance, s: Settling, at: number) => {
				replaceStale(id, instance);
				writable(id, instance, [null, "running"]);
				settleRow(db, id, instance, s, at);
				for (const [name, value] of Object.entries(s.metrics ?? {}))
					db.exec(
						"INSERT INTO metrics (concert, node, expansion, name, value) VALUES (?, ?, ?, ?, ?)",
						[id, instance.node, instance.expansion, name, value],
					);
				for (const ref of s.artifacts ?? [])
					db.exec(
						"INSERT INTO artifacts (concert, path, content_hash, node, expansion) VALUES (?, ?, ?, ?, ?)",
						[id, ref.path, ref.contentHash, instance.node, instance.expansion],
					);
			},
		),
		ask: owning(
			(
				id: string,
				instance: NodeInstance,
				{ key, prompt, inputs, answerType }: Asking,
				at: number,
			) => {
				writable(id, instance, ["running"]);
				const stored = storedRuling(id, instance, key);
				if (stored) return stored;
				db.exec(
					"INSERT OR REPLACE INTO approvals (concert, node, expansion, key, prompt, inputs, answer_type, asked_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
					[
						id,
						instance.node,
						instance.expansion,
						key,
						prompt,
						JSON.stringify(inputs),
						answerType ? JSON.stringify(answerType) : null,
						at,
					],
				);
				insertEvent(db, id, instance, { type: "awaiting" }, at);
			},
		),
		ruling: (id, instance) => rulingIn(db, id, instance),
		note: owning(
			(id: string, instance: NodeInstance, body: EventBody, at: number) => {
				writable(id, instance, ["running"]);
				insertEvent(db, id, instance, body, at);
			},
		),
		finish: owning((id: string, result: ConcertResult, at: number) => {
			settleRunning(db, id, CONCERT_FINISHED, at);
			db.exec(
				"UPDATE concerts SET status = ?, settled_at = ?, result_node = ?, result_expansion = ?, reason = ? WHERE id = ?",
				[
					result.outcome,
					at,
					result.node ?? null,
					result.expansion ?? null,
					result.outcome === "ok" ? null : result.reason,
					id,
				],
			);
		}),
		setDiskUse: (id, use) =>
			attempts.has(id) ? setOwnDiskUse(id, use) : setDiskUse(db, id, use),
		close: () => db.close(),
	};
}

/** A stored value of a concert, such as its graph, cannot be read. */
export class UnreadableConcert extends Error {
	override readonly name = "UnreadableConcert";
	readonly concert: string;
	readonly reason: string;

	constructor(concert: string, value: "graph" | RefusedColumn, cause: unknown) {
		const reason = cause instanceof Error ? cause.message : String(cause);
		super(
			`the ${value} of concert '${concert}' cannot be read: ${reason}\nDelete the concert with 'maestro prune ${concert}'`,
		);
		this.concert = concert;
		this.reason = reason;
	}
}

export type Unreadable = (error: UnreadableConcert) => void;

/** The refusal of a record store whose schema version this maestro neither reads nor upgrades. */
export class RefusedRecord extends Error {
	override readonly name = "RefusedRecord";
}

/** The refusal to resume a concert that is still running, or that settled `ok` and so has nothing to resume. */
export class Unresumable extends Error {
	override readonly name = "Unresumable";
	readonly concert: { id: string; status: "running" | "ok"; pid: number };

	constructor(concert: Unresumable["concert"]) {
		const { id, status, pid } = concert;
		super(
			status === "running"
				? `concert '${id}' is still running in process ${pid}\nWait for it to settle, or kill it, then resume it`
				: `concert '${id}' finished ok, so it has nothing to resume\nPerform its composition as a new concert`,
		);
		this.concert = concert;
	}
}

/** The refusal to prune a concert that is still running, or that the live process `pid` is pruning. */
export class Unprunable extends Error {
	override readonly name = "Unprunable";
	readonly concert: { id: string; status: ConcertStatus; pid: number };

	constructor(concert: Unprunable["concert"]) {
		const { id, status, pid } = concert;
		super(
			`concert '${id}' is ${status === "running" ? "still running in" : "being pruned by"} process ${pid}`,
		);
		this.concert = concert;
	}
}

/** The refusal to mark a concert to keep while the live process `pruner` is pruning it. */
export class Unkeepable extends Error {
	override readonly name = "Unkeepable";

	constructor(id: string, pruner: number) {
		super(
			`concert '${id}' is being pruned by process ${pruner}, so it cannot be marked to keep\nWait for the prune to end, then mark it if it is still listed`,
		);
	}
}

/** The refusal of a ruling, naming the concert's status (ADR 0021). */
export class Unrulable extends Error {
	override readonly name = "Unrulable";
	readonly concert: { id: string; status: ConcertStatus };

	constructor(concert: Unrulable["concert"], message: string) {
		super(message);
		this.concert = concert;
	}
}

export function unrulable({
	id,
	status,
}: Pick<ConcertRecord, "id" | "status">): Unrulable | undefined {
	return status === "ok"
		? new Unrulable(
				{ id, status },
				`concert '${id}' settled ok, so it takes no ruling\nPerform its composition as a new concert to ask again`,
			)
		: undefined;
}

const pruneRefusal = (
	{ id, status }: ConcertRow,
	pruner: number | undefined,
): Unrulable | undefined =>
	pruner === undefined
		? undefined
		: new Unrulable(
				{ id, status },
				`concert '${id}' is being pruned, so it takes no ruling\nWait for the prune to end, then rule on it if it is still listed`,
			);

// The `answer` and `reason` columns of a ruling.
const givenIn = (ruling: Ruling) =>
	ruling.outcome === "ok"
		? [ruling.answer ?? null, null]
		: [null, ruling.reason];

/** The refusal of an `ok` for its answer (ADR 0021): the request stays open, and `answerType` is what it asks. */
export class RefusedAnswer extends Error {
	override readonly name = "RefusedAnswer";

	constructor(
		readonly answerType: AnswerType | undefined,
		message: string,
	) {
		super(message);
	}
}

const answerTypeOf = (stored: string | null): { answerType?: AnswerType } =>
	stored === null ? {} : { answerType: JSON.parse(stored) };

function answerRefusal(
	row: ConcertRow,
	request: Requested,
	held: Held | undefined,
	ruling: Ruling,
): RefusedAnswer | undefined {
	if (ruling.outcome !== "ok") return undefined;
	const { answer } = ruling;
	const { answerType } = answerTypeOf(held?.answer_type ?? null);
	if (accepts(answerType, answer)) return undefined;
	const given = answer === undefined ? "no answer" : `'${answer}'`;
	return new RefusedAnswer(
		answerType,
		`${namesOf(row, request).approval} takes ${wantedAnswer(answerType)}, got ${given}`,
	);
}

function accepts(type: AnswerType | undefined, answer: string | undefined) {
	if (type === undefined || answer === undefined)
		return type === undefined && answer === undefined;
	return type.kind === "text"
		? answer.trim() !== ""
		: type.options.includes(answer);
}

function wantedAnswer(type: AnswerType | undefined): string {
	if (type === undefined) return "a plain ok";
	return type.kind === "text"
		? "a text that is not blank as its answer"
		: `one of these answers: ${type.options.map((o) => `'${o}'`).join(", ")}`;
}

function namesOf(row: ConcertRow, request: Requested) {
	const name = indexGraph(irOf(row)).instanceName(request);
	return { name, approval: `approval '${name}' of concert '${row.id}'` };
}

function requestRefusal(
	row: ConcertRow,
	request: Requested,
	held: Held | undefined,
): Unrulable | undefined {
	const settled = unrulable(row);
	if (settled) return settled;
	const { id, status } = row;
	const { name, approval } = namesOf(row, request);
	const refuse = (message: string) => new Unrulable({ id, status }, message);
	if (!held)
		return refuse(
			`concert '${id}' holds at no approval '${name}'\nList its open approvals and rule on one of them`,
		);
	if (held.key !== request.key)
		return refuse(
			`${approval} asks again on other inputs\nList its open approvals and rule on the current request`,
		);
	if (held.ruling !== null)
		return refuse(
			`${approval} was already ruled ${held.ruling}\nThe first ruling stands`,
		);
	if (!held.open)
		return refuse(
			`${approval} is no longer held, so it takes no ruling\nList its open approvals and rule on the current request`,
		);
}

function heldBy(
	db: Database,
	row: ConcertRow,
	request: Requested,
): Held | undefined {
	const held = db
		.query<Omit<Held, "open">, [string, string, string]>(
			"SELECT key, ruling, answer_type FROM approvals WHERE concert = ? AND node = ? AND expansion = ?",
		)
		.get(request.concert, request.node, request.expansion);
	return held ? { ...held, open: holdingIn(db)(row, request) } : undefined;
}

// Whether an approval instance with a request holds: it asked in this attempt of a running concert, or the end of a
// settled one left it on its request (ADR 0028). Each settled concert is read once.
function holdingIn(db: Database) {
	const left = new Map<string, ReadonlySet<string>>();
	const leftIn = (id: string) => {
		const known = left.get(id);
		if (known) return known;
		const row = db
			.query<ConcertRow, [string]>("SELECT * FROM concerts WHERE id = ?")
			.get(id);
		if (!row) throw unknownConcert(id);
		const holds = openHoldsOf(attemptOf(db, row));
		const found = new Set(holds.map(instanceKey));
		left.set(id, found);
		return found;
	};
	return (
		{ id, status }: Pick<ConcertRow, "id" | "status">,
		instance: NodeInstance,
	): boolean =>
		status === "running"
			? isAsking(db, id, instance)
			: leftIn(id).has(instanceKey(instance));
}

// Whether the request of a running instance is its own: from its start until it asks, the row is from before a resume.
function isAsking(
	db: Database,
	concert: string,
	{ node, expansion }: NodeInstance,
): boolean {
	const running = db
		.query<{ last: string | null }, [string, string, string]>(
			`SELECT (SELECT body FROM events e WHERE e.concert = i.concert AND e.node = i.node AND e.expansion = i.expansion
				ORDER BY seq DESC LIMIT 1) AS last
			FROM instances i WHERE concert = ? AND node = ? AND expansion = ? AND status = 'running'`,
		)
		.get(concert, node, expansion);
	if (!running) return false;
	const event: EventBody | undefined = parsed(running.last);
	return event?.type !== "running";
}

// Deletes the approval requests of `concert` but those of the instances in `kept`.
function dropRequests(
	db: Database,
	concert: string,
	kept: readonly NodeInstance[],
) {
	const keys = new Set(kept.map((i) => instanceKey(i)));
	for (const request of requestedIn(db, concert))
		if (!keys.has(instanceKey(request)))
			db.exec(
				"DELETE FROM approvals WHERE concert = ? AND node = ? AND expansion = ?",
				[concert, request.node, request.expansion],
			);
}

const requestedIn = (db: Database, concert: string) =>
	db
		.query<NodeInstance, [string]>(
			"SELECT node, expansion FROM approvals WHERE concert = ?",
		)
		.all(concert);

const ENCORE_WAIT = {
	running: "Wait for it to settle, or kill it, then perform its encore",
	pruning:
		"Wait for the prune to end, then perform the encore if its concert is still listed",
} as const;

const ENCORE_ACT = {
	running: "still running in",
	pruning: "being pruned by",
} as const;

/**
 * The refusal of an encore of `of`: a concert in its encore chain, or `of` itself, is `running` in process `pid`, or
 * that process is `pruning` `of` or an earlier one.
 */
export class Unencorable extends Error {
	override readonly name = "Unencorable";
	readonly concert: { id: string; pid: number; act: "running" | "pruning" };

	constructor(concert: Unencorable["concert"], of: string) {
		const { id, pid, act } = concert;
		const chain = of === id ? "" : ` in the encore chain of '${of}'`;
		super(
			`concert '${id}'${chain} is ${ENCORE_ACT[act]} process ${pid}\n${ENCORE_WAIT[act]}`,
		);
		this.concert = concert;
	}
}

// The time of a resume of `row`. With no event since the latest resume it waits out that one's millisecond, as the two
// would name one attempt.
function resumeTime(db: Database, row: ConcertRow): number {
	const last = db
		.query<{ seq: number }, [string]>(
			"SELECT coalesce(max(seq), 0) AS seq FROM events WHERE concert = ?",
		)
		.get(row.id)?.seq;
	let now = Date.now();
	while (last === row.resumed_after && now === row.resumed_at) {
		Bun.sleepSync(1);
		now = Date.now();
	}
	return now;
}

// The `concerts` row `begin` inserts, in its column order.
function beginRow(concert: Parameters<RecordWriter["begin"]>[0]) {
	const { id, ir } = concert;
	return [
		id,
		ir.composition.id,
		ir.composition.pack,
		packed(JSON.stringify(ir)),
		process.pid,
		concert.startedAt,
		concert.workspace ?? "",
		concert.tour ?? null,
		concert.title ?? null,
		concert.moduleDir ?? "",
		concert.file ?? null,
		listColumn(concert.presets),
		listColumn(concert.config),
		json(concert.params),
		concert.encore?.of ?? null,
		limitsColumn(concert.limits),
		json(concert.snapshot),
		json(concert.facts),
		ownIdentity(),
	];
}

const listColumn = (list: readonly string[] | undefined) =>
	list?.length ? JSON.stringify(list) : null;

const limitsColumn = (limits: ConcertLimits | undefined) =>
	limits && Object.keys(limits).length > 0 ? JSON.stringify(limits) : null;

export function unresumable({
	id,
	status,
	pid,
}: ConcertRecord): Unresumable | undefined {
	return status === "running" || status === "ok"
		? new Unresumable({ id, status, pid })
		: undefined;
}

type RefusedColumn = "params" | "config" | "presets" | "limits";

// @throws Error when `text` is not JSON of the shape `isShape` tells.
function shaped<T>(text: string, isShape: (value: unknown) => value is T): T {
	const value: unknown = JSON.parse(text);
	if (!isShape(value)) throw new Error("its JSON has an unknown shape");
	return value;
}

const isCounts = (value: unknown): value is Record<string, number> =>
	isRecord(value) && Object.values(value).every((n) => typeof n === "number");

// Damaged counts read as none, since a reader counts the notes of a concert that stored none.
function noteCountsIn(text: string): Record<string, number> | undefined {
	try {
		return shaped(text, isCounts);
	} catch {
		return undefined;
	}
}

// Adds the value of `column` where the row holds one. It is read on first use, so that a listing neither parses what it
// does not show nor stops at damage in it.
function addColumn<K extends RefusedColumn | "notes" | "snapshot">(
	concert: ConcertRecord,
	row: ConcertRow,
	column: K,
	read: (text: string) => ConcertRecord[K],
): void {
	const text = row[column];
	if (text === null) return;
	const value = memo(read);
	Object.defineProperty(concert, column, {
		enumerable: true,
		get: () => value(text),
	});
}

function concertOf(row: ConcertRow): ConcertRecord {
	const ir = memo(irOf);
	const concert: ConcertRecord = {
		id: row.id,
		composition: row.composition,
		pack: row.pack,
		get ir() {
			return ir(row);
		},
		pid: row.pid,
		status: row.status,
		keep: row.keep === 1,
		startedAt: row.started_at,
		workspace: row.workspace,
		moduleDir: row.module_dir,
		...(row.file !== null && { file: row.file }),
		...(row.settled_at !== null && { settledAt: row.settled_at }),
		...(row.tour !== null && { tour: row.tour }),
		...(row.title !== null && { title: row.title }),
		...laterColumns(row),
	};
	const addRefused = <K extends RefusedColumn>(
		column: K,
		isShape: (value: unknown) => value is NonNullable<ConcertRecord[K]>,
	) =>
		addColumn(concert, row, column, (text) => {
			try {
				return shaped(text, isShape);
			} catch (error) {
				throw new UnreadableConcert(row.id, column, error);
			}
		});
	addRefused("presets", isStrings);
	addRefused("config", isStrings);
	addRefused("params", isRecord);
	addRefused("limits", isCounts);
	addColumn(concert, row, "notes", noteCountsIn);
	addColumn(concert, row, "snapshot", snapshotOf);
	return concert;
}

// The columns of `row` that upgrade steps added, each left out where it is NULL.
function laterColumns(row: ConcertRow): Partial<ConcertRecord> {
	return {
		...(row.encore_of !== null && { encoreOf: row.encore_of }),
		...(row.disk_use !== null && { diskUse: row.disk_use }),
		...(row.reason !== null && { reason: row.reason }),
		...(row.result_node !== null && { resultNode: row.result_node }),
		...(row.facts !== null && factsOf(row.facts)),
	};
}

const isString = (value: unknown) => typeof value === "string";

// The `facts` field a column holds, or none when it is not JSON of an object of objects, as a later version may write.
function factsOf(column: string): Pick<ConcertRecord, "facts"> {
	try {
		const facts: unknown = JSON.parse(column);
		if (isRecord(facts) && Object.values(facts).every(isRecord))
			return { facts: facts as Record<string, Facts> };
	} catch {}
	return {};
}

const isKeyPaths = (paths: unknown): paths is KeyPath[] =>
	Array.isArray(paths) &&
	paths.every((path) => Array.isArray(path) && path.every(isString));

const isStrings = (value: unknown): value is string[] =>
	Array.isArray(value) && value.every(isString);

const isOptionalString = (value: unknown): value is string | undefined =>
	value === undefined || isString(value);

// Every layer name, so that a name `LayerName` gains and this lacks fails the type check.
const LAYER_NAMES: Record<LayerName, true> = {
	default: true,
	example: true,
	directory: true,
	user: true,
	workspace: true,
	preset: true,
	flag: true,
};

const isLayerName = (name: unknown) =>
	typeof name === "string" && Object.hasOwn(LAYER_NAMES, name);

const isLayerOrigin = (from: Record<string, unknown>) =>
	isString(from.file)
		? isOptionalString(from.base)
		: isString(from.flag) && isString(from.key) && isString(from.base);

const isLayerText = (from: unknown) =>
	isRecord(from) &&
	isLayerName(from.layer) &&
	(from.paths === undefined || isKeyPaths(from.paths)) &&
	isOptionalString(from.concert) &&
	isLayerOrigin(from);

const isParsedLayer = (layer: unknown): layer is ParsedLayer =>
	isRecord(layer) && isString(layer.text) && isLayerText(layer.from);

// A snapshot written before the pair `Fix` holds its `fix` as a string.
const withoutFix = (layer: unknown): unknown => {
	if (!isRecord(layer) || !isRecord(layer.from)) return layer;
	const { fix: _, ...from } = layer.from;
	return { ...layer, from };
};

// The snapshot `column` holds, or `unreadable` when it is not JSON of one, as a later version may write.
function snapshotOf(column: string): ConfigSnapshot | "unreadable" {
	try {
		const { workspace, layers } = JSON.parse(column);
		const read = Array.isArray(layers) ? layers.map(withoutFix) : undefined;
		if (
			(workspace === undefined || isString(workspace)) &&
			read?.every(isParsedLayer)
		)
			return { ...(workspace !== undefined && { workspace }), layers: read };
	} catch {
		// Malformed JSON reads as unreadable, as an unknown shape does.
	}
	return "unreadable";
}

function resultOf(db: Database, row: ConcertRow): ConcertResult | undefined {
	if (row.status === "running") return undefined;
	const instance = {
		node: row.result_node ?? "",
		expansion: row.result_expansion ?? "",
	};
	const stored = db
		.query<{ outputs: string | null }, [string, string, string]>(
			"SELECT outputs FROM instances WHERE concert = ? AND node = ? AND expansion = ?",
		)
		.get(row.id, instance.node, instance.expansion)?.outputs;
	const outputs = parsed<Outputs>(stored ?? null);
	if (row.status === "ok")
		return { ...instance, outcome: "ok", outputs: outputs ?? {} };
	return failure(row, row.status, outputs);
}

function failure(
	row: ConcertRow,
	outcome: "rejected" | "failed",
	outputs: Outputs | undefined,
): ConcertResult {
	const node = row.result_node;
	const reason = row.reason ?? "";
	if (node === null) return { outcome, reason };
	const expansion = row.result_expansion ?? "";
	const carried = outcome === "rejected" && outputs !== undefined;
	return { node, expansion, outcome, reason, ...(carried && { outputs }) };
}

function enrichmentsOf(
	db: Database,
	concerts: readonly string[],
): EnrichedInstance[] {
	return db
		.query<{ concert: string; node: string; enrichment: string }, [string]>(
			`SELECT concert, node, enrichment FROM instances
			WHERE stale = 0 AND enrichment IS NOT NULL AND concert IN (SELECT value FROM json_each(?))`,
		)
		.all(JSON.stringify(concerts))
		.map((row) => ({ ...row, enrichment: JSON.parse(row.enrichment) }));
}

// The `settled` event of the attempt an instance's row holds takes its enrichment from the row.
function eventOf({ body, enrichment, ...row }: EventRow): ConcertEvent {
	const said: EventBody = JSON.parse(body);
	const settled = said.type === "settled" && enrichment !== null;
	return {
		...row,
		...said,
		...(settled && { enrichment: JSON.parse(enrichment) }),
	};
}

function metricsOf(db: Database, concert: string): Metrics {
	const rows = db
		.query<{ name: string; total: number }, [string]>(
			`SELECT name, SUM(value) AS total FROM (
				SELECT name, value FROM metrics WHERE concert = ?1
				UNION ALL SELECT name, value FROM earlier_metrics WHERE concert = ?1
			) GROUP BY name ORDER BY name`,
		)
		.all(concert);
	return Object.fromEntries(rows.map((r) => [r.name, r.total]));
}

const attemptOf = (db: Database, row: ConcertRow, ir = irOf(row)): Attempt => ({
	ir,
	instances: instancesOf(db, row.id),
	requests: new Set(requestedIn(db, row.id).map(instanceKey)),
	events: orderedEventsOf(db, row.id),
	resumedAfter: row.resumed_after,
});

// How long after its settle a retention rule leaves a concert whole.
const SPARED_MS = MS_PER_UNIT.d;

// Reads the graph first, as a concert whose graph cannot be read is spared whatever its status.
function hasOpenHold(db: Database, row: ConcertRow) {
	const ir = irOf(row);
	return (
		row.status !== "ok" &&
		requestedIn(db, row.id).length > 0 &&
		openHoldsOf(attemptOf(db, row, ir)).length > 0
	);
}

function mayHold(
	db: Database,
	row: ConcertRow,
	unreadable?: (error: unknown) => void,
) {
	try {
		return hasOpenHold(db, row);
	} catch (error) {
		unreadable?.(error);
		return true;
	}
}

const isSpared = (
	db: Database,
	row: ConcertRow,
	unreadable?: (error: unknown) => void,
) =>
	row.settled_at === null ||
	row.keep === 1 ||
	row.settled_at > Date.now() - SPARED_MS ||
	mayHold(db, row, unreadable);

// The newest settle on the tour of `row`, later than any time while one is running.
const tourTimeIn = (db: Database, row: ConcertRow) =>
	db
		.query<Pick<ConcertRow, "settled_at">, [string | null]>(
			"SELECT settled_at FROM concerts WHERE tour = ?",
		)
		.all(row.tour)
		.reduce(
			(newest, c) => Math.max(newest, c.settled_at ?? Number.POSITIVE_INFINITY),
			row.settled_at ?? Number.POSITIVE_INFINITY,
		);

const hasEncore = (db: Database, id: string) =>
	db.query("SELECT 1 FROM concerts WHERE encore_of = ? LIMIT 1").get(id) !==
	null;

const orderedEventsOf = (db: Database, concert: string, after = 0) =>
	db
		.query<OrderedEvent & { at: number }, [string, number]>(
			`SELECT seq, node, expansion, at, ${EVENT_TYPE} AS type FROM events INDEXED BY events_by_change
			WHERE concert = ? AND seq > ? AND ${IS_CHANGE} ORDER BY seq`,
		)
		.all(concert, after);

// The split of `row` from its first start to `end`, or `undefined` where the record cannot tell it.
function splitOf(db: Database, row: ConcertRow, end: number): Times["split"] {
	if (row.held_ms === null || row.stopped_ms === null) return undefined;
	const start: Phase = { at: attemptStart(row), as: "working" };
	const { held, stopped } = phaseTotals(
		[start, ...phasesOf(db, row, end)],
		end,
	);
	// A clock set back across a resume could leave less elapsed time than the parts add up to.
	const elapsed = Math.max(0, end - row.started_at);
	const heldMs = Math.min(row.held_ms + held, elapsed);
	const stoppedMs = Math.min(row.stopped_ms + stopped, elapsed - heldMs);
	return { heldMs, stoppedMs };
}

const attemptStart = (row: ConcertRow) => row.resumed_at ?? row.started_at;

// The phases of the latest attempt of `row`, then of the gap after it when that starts before `end`.
function phasesOf(db: Database, row: ConcertRow, end: number): Phase[] {
	const last = lastOf(db, row);
	const gap = last !== undefined && last.at < end;
	const requests = db
		.query<NodeInstance & { ruled_at: number | null }, [string]>(
			"SELECT node, expansion, ruled_at FROM approvals WHERE concert = ?",
		)
		.all(row.id);
	// Only a request needs the graph, which is slow to read.
	if (requests.length === 0) return gap ? gapPhases(last.at, []) : [];
	const ir = irOf(row);
	const events = orderedEventsOf(db, row.id, row.resumed_after).filter(
		(e) => last === undefined || e.seq <= last.seq,
	);
	const phases = attemptPhases(events, new Map(ir.nodes.map((n) => [n.id, n])));
	if (!gap) return phases;
	const holds = new Set(openHoldsOf(attemptOf(db, row, ir)).map(instanceKey));
	const open = requests.filter((r) => holds.has(instanceKey(r)));
	return [
		...phases,
		...gapPhases(
			last.at,
			open.map((r) => r.ruled_at),
		),
	];
}

// Where the latest attempt of a settled `row` ended: at its settlement, or for a lost process at the last event it
// recorded itself, not one that an operator's ruling or the reader that settled the concert wrote.
function lastOf(
	db: Database,
	row: ConcertRow,
): { seq: number; at: number } | undefined {
	if (row.settled_at === null) return undefined;
	const lost = row.reason === PROCESS_EXITED && row.result_node === null;
	if (!lost) return { seq: Number.POSITIVE_INFINITY, at: row.settled_at };
	const settled = {
		type: "settled",
		outcome: "failed",
		reason: PROCESS_EXITED,
	};
	const own = db
		.query<{ seq: number; at: number }, [string, number, number, string]>(
			`SELECT seq, at FROM events WHERE concert = ? AND seq > ? AND ${EVENT_TYPE} <> 'ruled' AND NOT (at = ? AND body = ?)
			ORDER BY seq DESC LIMIT 1`,
		)
		.get(row.id, row.resumed_after, row.settled_at, JSON.stringify(settled));
	return own ?? { seq: row.resumed_after, at: attemptStart(row) };
}

function instancesOf(db: Database, concert: string): InstanceRecord[] {
	const metrics = new Map<string, Record<string, number>>();
	for (const m of db
		.query<
			{ node: string; expansion: string; name: string; value: number },
			[string]
		>("SELECT node, expansion, name, value FROM metrics WHERE concert = ?")
		.all(concert)) {
		const key = instanceKey(m);
		metrics.set(key, { ...metrics.get(key), [m.name]: m.value });
	}
	const artifacts = Map.groupBy(
		db
			.query<
				{ node: string; expansion: string; path: string; content_hash: string },
				[string]
			>(
				"SELECT node, expansion, path, content_hash FROM artifacts WHERE concert = ? ORDER BY rowid",
			)
			.all(concert),
		instanceKey,
	);
	return db
		.query<InstanceRow, [string]>(
			"SELECT * FROM instances WHERE concert = ? ORDER BY rowid",
		)
		.all(concert)
		.map((row) => {
			const key = instanceKey(row);
			return {
				...instanceOf(row),
				metrics: metrics.get(key) ?? {},
				artifacts: (artifacts.get(key) ?? []).map((a) => ({
					path: a.path,
					contentHash: a.content_hash,
					producer: { node: a.node, expansion: a.expansion },
				})),
			};
		});
}

function instanceOf(
	row: InstanceRow,
): Omit<InstanceRecord, "metrics" | "artifacts"> {
	const outputs = parsed<Outputs>(row.outputs);
	const inputs = parsed<Inputs>(row.inputs);
	const enrichment = parsed<Enrichment>(row.enrichment);
	return {
		node: row.node,
		expansion: row.expansion,
		status: row.status,
		...(row.reason !== null && { reason: row.reason }),
		...(outputs !== undefined && { outputs }),
		...(inputs !== undefined && { inputs }),
		...(enrichment !== undefined && { enrichment }),
		stale: row.stale === 1,
		...(row.started_at !== null && { startedAt: row.started_at }),
		...(row.settled_at !== null && { settledAt: row.settled_at }),
	};
}
