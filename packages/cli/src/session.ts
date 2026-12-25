import { readFileSync, readlinkSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { basename, extname, join, resolve } from "node:path";
import { type Composed, ConfigError } from "@maestro/core/config";
import type { Host } from "@maestro/core/host";
import { hostSetup } from "@maestro/core/host";
import {
	type ConcertRecord,
	concertDirs,
	openRecord,
	type Records,
	RefusedRecord,
} from "@maestro/core/perform";
import { indexGraph } from "@maestro/ir";
import {
	inGraphOrder,
	seen,
	shortId,
	shortIds,
} from "@maestro/render-text/live";
import {
	type Deps,
	isSet,
	type Options,
	parse,
	textsOf,
	type Values,
} from "./command";
import {
	type LoadedConfig,
	loadConfig,
	type Overrides,
	placesOf,
	type Recorded,
	type RecordedConfig,
	recordedConfig,
	shownConfig,
	shownRoots,
} from "./config";
import { CliError, listedOf, usageError } from "./output";

// The name a process performing a concert shows in its command line.
const COMMAND = "maestro";
// The runtime that runs a script given as its first argument, so the script's name stands for the process.
const RUNTIME = "bun";

const stem = (path: string) => basename(path, extname(path));

// A compiled release binary can have any file name, so a process running the same executable as this one counts too.
export function isMaestro(pid: number, self = process.execPath): boolean {
	try {
		const [executable = "", script = ""] = readFileSync(
			`/proc/${pid}/cmdline`,
			"utf8",
		).split("\0");
		const named =
			stem(stem(executable) === RUNTIME ? script : executable) === COMMAND;
		return (
			named ||
			(stem(self) !== RUNTIME && readlinkSync(`/proc/${pid}/exe`) === self)
		);
	} catch {
		return false;
	}
}

export const selfCommandOf = (
	executable = process.execPath,
	script = process.argv[1],
): string[] =>
	stem(executable) === RUNTIME && script ? [executable, script] : [executable];

type DataPaths = {
	root: string;
	record: string;
	concerts: string;
};

export type Located = {
	deps: Deps;
	dataPaths: DataPaths;
};

export type Session = Located & { config: LoadedConfig };

export type RecordedSession = Located & RecordedConfig;

function locate(deps: Deps): Located {
	const root = placesOf(deps.env).dataRoot;
	return {
		deps,
		dataPaths: {
			root,
			record: join(root, "record.db"),
			concerts: join(root, "concerts"),
		},
	};
}

export const artifactsOf = (located: Located, id: string) =>
	concertDirs(resolve(located.dataPaths.concerts), id).artifacts;

export const overridesOf = (values: Values): Overrides => ({
	presets: textsOf(values, "preset"),
	config: textsOf(values, "config"),
});

export async function openSession(
	deps: Deps,
	overrides?: Overrides,
): Promise<Session> {
	const config = await loadConfig({
		cwd: deps.cwd,
		env: deps.env,
		hosts: deps.hosts,
		overrides,
	});
	return { ...locate(deps), config };
}

type Unread = {
	kind: "predates" | "unreadable";
	problem: string;
	fix: string;
};

export const unreadError = ({ problem, fix }: Unread) =>
	new CliError(`${problem}\n${fix}`);

export const composeProblem = (label: string, error: ConfigError) =>
	`concert ${label}'s config snapshot no longer composes: ${error.diagnostics.map((d) => d.message).join("; ")}`;

function recordedOf(store: Records, row: ConcertRecord): Recorded | Unread {
	const label = shortIds(store.ids()).label(row.id, false);
	const { snapshot } = row;
	if (snapshot === "unreadable")
		return {
			kind: "unreadable",
			problem: `concert ${label}'s config snapshot is not one this maestro reads`,
			fix: "Upgrade maestro, or perform its composition anew with 'maestro perform'",
		};
	if (!snapshot)
		return {
			kind: "predates",
			problem: `concert ${label} predates config snapshots, so its config is not known`,
			fix: "Perform its composition anew with 'maestro perform'",
		};
	return { snapshot, workspaceName: row.workspace, label };
}

export async function recordedSession(
	located: Located,
	store: Records,
	row: ConcertRecord,
	config: readonly string[] = [],
): Promise<RecordedSession> {
	const { deps } = located;
	const snapshot = recordedOf(store, row);
	if ("problem" in snapshot) throw unreadError(snapshot);
	const recorded = await recordedConfig({
		cwd: deps.cwd,
		env: deps.env,
		hosts: deps.hosts,
		recorded: snapshot,
		concert: row,
		config,
	});
	return { ...located, ...recorded };
}

// `composed` is the code defaults alone when the snapshot is not read or does not compose.
export type Opened = { composed: Composed } & (
	| (Unread & { workspace?: undefined })
	| { kind: "composes"; workspace: string | undefined }
	| {
			kind: "does-not-compose";
			workspace: string | undefined;
			error: ConfigError;
	  }
);

// As every reader of the record opens it (ADR 0019). Never throws for a row it cannot read or compose.
export function openRecorded(
	{ deps }: Located,
	store: Records,
	row: ConcertRecord,
): Opened {
	const recorded = recordedOf(store, row);
	const defaults = () => shownConfig(deps, row.workspace);
	if ("problem" in recorded) return { ...recorded, composed: defaults() };
	const { workspace } = recorded.snapshot;
	try {
		const composed = shownConfig(deps, row.workspace, recorded);
		return { kind: "composes", composed, workspace };
	} catch (error) {
		if (!(error instanceof ConfigError)) throw error;
		return { kind: "does-not-compose", composed: defaults(), workspace, error };
	}
}

// A short id's letters are no hex digit, so a prefix never starts both kinds.
export function concertOf(store: Records, prefix: string): ConcertRecord {
	const ids = store.ids();
	const starts = (id: string) =>
		prefix !== "" && (id.startsWith(prefix) || shortId(id).startsWith(prefix));
	const matching = ids.includes(prefix) ? [prefix] : ids.filter(starts);
	if (matching.length > 1) {
		const short = shortIds(ids);
		const listed = listedOf(matching.map((id) => short.label(id, false)));
		throw usageError(
			`'${prefix}' starts ${matching.length} concerts: ${listed}`,
			"Give more characters of the id",
		);
	}
	const found = matching[0] === undefined ? undefined : store.find(matching[0]);
	if (!found)
		throw usageError(
			`no concert '${prefix}' in the record`,
			"Check the id with 'maestro ls'",
		);
	return found;
}

// A stale instance the graph no longer places, after a resume with an IR that dropped its node, is left out.
export function readInOrder(store: Records, row: ConcertRecord) {
	const graph = indexGraph(row.ir);
	const recorded = store.instances(row.id);
	// Read after the instances, so the events hold the start of each one that runs.
	const events = store.events(row.id);
	const instances = inGraphOrder(row.ir, recorded, seen(new Map(), events)).map(
		(i) => ({ ...i, name: graph.instanceName(i) }),
	);
	return { instances, events };
}

export const instancesInOrder = (store: Records, row: ConcertRecord) =>
	readInOrder(store, row).instances;

export const concertsOf = (store: Records, prefixes: readonly string[]) => [
	...new Map(
		prefixes.map((p) => concertOf(store, p)).map((c) => [c.id, c]),
	).values(),
];

export type Stored = {
	session: Located;
	store: Records;
	values: Values;
	json: boolean;
};

function opened(path: string): Records {
	try {
		return openRecord(path);
	} catch (error) {
		if (!(error instanceof RefusedRecord)) throw error;
		throw new CliError(error.message);
	}
}

export async function withRecord<T>(
	located: Located,
	body: (store: Records) => Promise<T>,
): Promise<T> {
	await mkdir(located.dataPaths.root, { recursive: true });
	const store = opened(located.dataPaths.record);
	try {
		return await body(store);
	} finally {
		store.close();
	}
}

export async function withLocated<T>(
	deps: Deps,
	body: (located: Located, store: Records) => Promise<T>,
): Promise<T> {
	const located = locate(deps);
	return withRecord(located, (store) => body(located, store));
}

export type StoreRead<T> = {
	options: Options;
	fix: string;
	check: (values: Values, positionals: readonly string[]) => T;
};

// Nothing is opened when `check` throws.
export async function withStore<T>(
	{ options, fix, check }: StoreRead<T>,
	args: readonly string[],
	deps: Deps,
	body: (stored: Stored, parsed: T) => Promise<number>,
): Promise<number> {
	const { values, positionals } = parse(options, args, fix);
	const parsed = check(values, positionals);
	const session = locate(deps);
	return withRecord(session, (store) =>
		body({ session, store, values, json: isSet(values, "json") }, parsed),
	);
}

export const setupOf = (session: Session, host: Host) =>
	hostSetup(host, session.config.composed, session.config.roots);

export async function setupsOf(
	session: Located,
	{ composed, workspace }: Opened,
): Promise<(host: Host) => ReturnType<typeof hostSetup>> {
	const roots = await shownRoots(composed, session.deps.env, workspace);
	return (host) => hostSetup(host, composed, roots);
}
