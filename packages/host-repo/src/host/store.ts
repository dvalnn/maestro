import {
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	realpathSync,
	renameSync,
	rmdirSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import { sha256Hex } from "@maestro/core";
import type { HostResources } from "@maestro/core/host";
import { isPlainObject, messageOf } from "@maestro/ir";
import {
	bytesOnDisk,
	enterStore,
	explainFailure,
	gitDirOf,
	holdsStore,
	isLostRace,
	type Lanes,
	openLanes,
	removeStore,
	type Sparse,
	storeDirsOf,
	type Version,
} from "../lane/index";
import { HOST_NAME } from "./config";

// The leading hex digits of a target's realpath SHA-256 that name its directory under `<data root>/hosts/repo`.
const TARGET_ID_LENGTH = 16;
const TARGET_ID = new RegExp(`^[0-9a-f]{${TARGET_ID_LENGTH}}$`);

const SESSIONS = "sessions";
const SESSION_FILE = "session.json";
const HARNESS_DIR = "harness";

/**
 * The store of one target, `<host store>/<target id>/`: its lanes and versions (ADR 0005), and its harness sessions
 * under `sessions/`.
 */
export type TargetStore = {
	target: string;
	root: string;
	lanes: Lanes;
};

export type Session = {
	/** `<concert id>.<node instance id>` of the instance that started it: the value of an agent's `session` port. */
	id: string;
	/** The UUID its harness knows it by. */
	harnessId: string;
	harness: string;
	home: string;
	dir: string;
	/**
	 * Host path of the harness extras its runs are given, as recorded when it started: the agent can write its harness's
	 * config dir, but not this record. None when it has no extras.
	 */
	extras?: string;
};

const targetRoot = (store: string, target: string) =>
	join(store, sha256Hex(target).slice(0, TARGET_ID_LENGTH));

// Links followed before a chain is taken to be a loop.
const MAX_LINKS = 40;

// `undefined` for anything but a link, including a path below a file.
function linkAt(path: string) {
	try {
		return readlinkSync(path);
	} catch {
		return undefined;
	}
}

const partsOf = (path: string) => path.split(sep).filter(Boolean);

// `realpathSync` for an absolute path that may be gone: the links that remain are followed, in the filesystem's order, so
// a `..` in a link's text applies after the link before it.
function remainingRealPath(path: string): string {
	const rest = partsOf(path);
	let real: string = sep;
	let links = 0;
	for (let part = rest.shift(); part !== undefined; part = rest.shift()) {
		// `join` applies `.` and `..`, and `real` holds no link for them to skip.
		const here = join(real, part);
		const link = links < MAX_LINKS ? linkAt(here) : undefined;
		if (link === undefined) real = here;
		else {
			links += 1;
			if (isAbsolute(link)) real = sep;
			rest.unshift(...partsOf(link));
		}
	}
	return real;
}

// The directory of the target that `repo` leads to now.
const rootLedTo = (store: string, repo: string) =>
	targetRoot(store, remainingRealPath(resolve(repo)));

const enteredGitDir = (root: string) =>
	enterStore(root) ? gitDirOf(root) : undefined;

/** The git directory of the store `repo` has, kept from a prune for 24 hours, or `undefined` while it has none. */
export const targetGitDir = (store: string, repo: string): string | undefined =>
	enteredGitDir(rootLedTo(store, repo));

export function openTarget(
	store: string,
	repo: string,
	sparse?: Sparse,
): TargetStore {
	const target = realpathSync(resolve(repo));
	const root = targetRoot(store, target);
	enterStore(root);
	return { target, root, lanes: openLanes({ target, root, sparse }) };
}

const targetRoots = (store: string) =>
	existsSync(store)
		? readdirSync(store)
				.filter((name) => TARGET_ID.test(name))
				.map((name) => join(store, name))
		: [];

// The target is read only to cut a fresh lane, which neither a read, usage, drop nor release does.
const lanesAt = (root: string) => openLanes({ target: root, root });

const sessionsDir = (root: string) => join(root, SESSIONS);
const homeOf = (root: string, id: string) =>
	join(sessionsDir(root), encodeURIComponent(id));

const PARTIALS = "partials";
// Per concert: each agent instance's latest session, after any handoff, one file per instance id. `prune` frees it with its concert.
const LATEST = "latest";

export type Latest = {
	node: string;
	keys: string[];
	session: string;
	/** Digest of the prompt, relayed text and graph attachments it last answered; absent until it has, or when it failed. */
	job?: string;
};

const latestDir = (root: string, concert: string) =>
	join(root, LATEST, encodeURIComponent(concert));

const WRITE_TRIES = 5;

// A prune can remove a new directory until it holds a file, once for each prune that runs.
function writeInNew(dir: string, name: string, text: string, tries = 1) {
	try {
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, name), text);
	} catch (error) {
		if (tries === WRITE_TRIES) throw error;
		writeInNew(dir, name, text, tries + 1);
	}
}

export function keepLatest(
	root: string,
	concert: string,
	instance: string,
	latest: Latest,
) {
	const dir = latestDir(root, concert);
	writeInNew(dir, encodeURIComponent(instance), JSON.stringify(latest));
}

const isLatest = (v: unknown): v is Latest =>
	isPlainObject(v) &&
	typeof v.node === "string" &&
	typeof v.session === "string" &&
	Array.isArray(v.keys) &&
	v.keys.every((k) => typeof k === "string") &&
	(v.job === undefined || typeof v.job === "string");

export function latestOf(root: string, concert: string): Latest[] {
	const dir = latestDir(root, concert);
	if (!existsSync(dir)) return [];
	return readdirSync(dir).flatMap((name) => {
		const value = recordAt(join(dir, name), "");
		return isLatest(value) ? [value] : [];
	});
}

// The partial being written, under its instance's directory, which no lookup gives.
const ASIDE = "writing";
// Pads a partial's number, so that names sort as numbers do.
const PARTIAL_DIGITS = 10;

const partialsOf = (root: string, v: Version) =>
	join(root, PARTIALS, encodeURIComponent(v));

/**
 * Keeps what `write` puts in its directory as the partial of `v`, a changeset outside the lane chain, in place of the
 * earlier one. A stop at any point leaves one of the two whole.
 */
export function replacePartial(
	root: string,
	v: Version,
	write: (dir: string) => void,
): string {
	const dir = partialsOf(root, v);
	const aside = join(dir, ASIDE);
	write(aside);
	// Numbered over every target's store, not timed: the clock can step back between two writes.
	const earlier = targetRoots(dirname(root)).flatMap((r) =>
		wholePartials(r, v),
	);
	const next = Math.max(0, ...earlier.map((p) => Number(p.name))) + 1;
	const name = String(next).padStart(PARTIAL_DIGITS, "0");
	const kept = join(dir, name);
	renameSync(aside, kept);
	for (const other of readdirSync(dir))
		if (other !== name)
			rmSync(join(dir, other), { recursive: true, force: true });
	return kept;
}

// An older store wrote its patches straight into the instance's directory, so only a directory in it is known whole.
function wholePartials(root: string, v: Version) {
	const dir = partialsOf(root, v);
	if (!existsSync(dir)) return [];
	return readdirSync(dir, { withFileTypes: true })
		.filter((entry) => entry.isDirectory() && entry.name !== ASIDE)
		.map(({ name }) => ({ name, path: join(dir, name) }));
}

/** The git directory of the target's store that holds `path`, kept from a prune for 24 hours, or `undefined` when none does. */
export function holdingGitDir(store: string, path: string): string | undefined {
	const root = targetRoots(store).find((r) => path.startsWith(`${r}${sep}`));
	return root && enteredGitDir(root);
}

/** The newest complete partial any target's store keeps of `instance`, named as `ls` shows it. */
export function findPartial(
	store: string,
	concert: string,
	instance: string,
): string | undefined {
	return targetRoots(store)
		.flatMap((root) => wholePartials(root, `${concert}.${instance}`))
		.sort((a, b) => a.name.localeCompare(b.name))
		.at(-1)?.path;
}

function concertPartials(root: string, concert: string): string[] {
	const dir = join(root, PARTIALS);
	return existsSync(dir)
		? readdirSync(dir)
				.filter((f) => decodeURIComponent(f).startsWith(`${concert}.`))
				.map((f) => join(dir, f))
		: [];
}

export function mintSession(
	root: string,
	harness: string,
	concert: string,
	instance: string,
	extras?: string,
): Session {
	const id = `${concert}.${instance}`;
	const home = homeOf(root, id);
	rmSync(home, { recursive: true, force: true });
	const dir = join(home, HARNESS_DIR);
	const harnessId = crypto.randomUUID();
	const recorded = { ...(extras !== undefined && { extras }) };
	const record = { harness, concert, harnessId, ...recorded };
	// The file first, as it keeps a prune from removing the directory beside it.
	writeInNew(home, SESSION_FILE, JSON.stringify(record));
	mkdirSync(dir);
	return { id, harnessId, harness, home, dir, ...recorded };
}

type Meta = {
	harness: string;
	concert: string;
	harnessId: string;
	extras?: unknown;
};

const isMeta = (v: unknown): v is Meta =>
	isPlainObject(v) &&
	typeof v.harness === "string" &&
	typeof v.concert === "string" &&
	typeof v.harnessId === "string";

function recordAt(dir: string, file = SESSION_FILE): unknown {
	try {
		return JSON.parse(readFileSync(join(dir, file), "utf8"));
	} catch {
		return undefined;
	}
}

export function findSession(root: string, id: string): Session | undefined {
	const home = homeOf(root, id);
	const meta = recordAt(home);
	if (!isMeta(meta)) return undefined;
	const { harness, harnessId, extras } = meta;
	return {
		id,
		harnessId,
		harness,
		home,
		dir: join(home, HARNESS_DIR),
		...(typeof extras === "string" && { extras }),
	};
}

export function openSession(root: string, id: string): Session {
	const home = homeOf(root, id);
	if (!existsSync(home)) {
		const node = id.slice(id.indexOf(".") + 1);
		throw new Error(
			`session ${id} of node '${node}' is not in the store: its concert was pruned. Perform the composition anew`,
		);
	}
	const found = findSession(root, id);
	if (!found)
		throw new Error(
			`session record '${join(home, SESSION_FILE)}' is malformed. Perform the composition anew`,
		);
	return found;
}

// Under `SESSIONS` in an older store: one file per version an agent wrote, named by the version, holding its session
// id.
const LEGACY_WRITTEN = "written";

function legacyPointers(dir: string, concert: string): string[] {
	const written = join(dir, LEGACY_WRITTEN);
	return existsSync(written)
		? readdirSync(written)
				.filter((f) => decodeURIComponent(f).startsWith(`${concert}.`))
				.map((f) => join(written, f))
		: [];
}

// A home is the concert's by its id, by its record, or, for an older one whose record is unreadable, by a file naming it.
function concertSessions(root: string, concert: string): string[] {
	const dir = sessionsDir(root);
	if (!existsSync(dir)) return [];
	const pointers = legacyPointers(dir, concert);
	const named = new Set(pointers.map((p) => readFileSync(p, "utf8")));
	const own = (name: string) => {
		const id = decodeURIComponent(name);
		if (id.startsWith(`${concert}.`)) return true;
		// Only an older store's home is named by no concert. Reading every record would open each session in the store.
		if (id.includes(".")) return false;
		const meta = recordAt(join(dir, name));
		return isPlainObject(meta) ? meta.concert === concert : named.has(name);
	};
	const homes = readdirSync(dir).filter(
		(name) => name !== LEGACY_WRITTEN && own(name),
	);
	return [...homes.map((name) => join(dir, name)), ...pointers];
}

const concertFiles = (root: string, concert: string) => [
	...concertSessions(root, concert),
	...concertPartials(root, concert),
	...[latestDir(root, concert)].filter((dir) => existsSync(dir)),
];

export async function concertUsage(
	store: string,
	concert: string,
): Promise<number> {
	let bytes = 0;
	for (const root of targetRoots(store)) {
		bytes += await lanesAt(root).diskUse(concert);
		for (const p of concertFiles(root, concert)) bytes += bytesOnDisk(p);
	}
	return bytes;
}

/** What the running instance's lane holds beyond where it opened; undefined when it opened none for writing since `since`. */
export async function changedLane(
	store: string,
	at: Version,
	since: number,
	signal: AbortSignal,
) {
	for (const root of targetRoots(store)) {
		const changed = await lanesAt(root).changed(at, since, signal);
		if (changed) return changed;
	}
	return undefined;
}

/** Keeps its versions and sessions. */
export async function dropWork(store: string, concert: string) {
	for (const root of targetRoots(store)) await lanesAt(root).drop(concert);
}

export async function releaseConcert(store: string, concert: string) {
	for (const root of targetRoots(store)) {
		await lanesAt(root).prune(concert);
		for (const p of concertFiles(root, concert))
			rmSync(p, { recursive: true, force: true });
	}
}

export async function releaseExtensions(store: string, concert: string) {
	for (const root of targetRoots(store))
		await lanesAt(root).releaseExtensions(concert);
}

type Sweep = NonNullable<HostResources["sweep"]>;
export type RecordedFacts = Parameters<Sweep>[1];
type SweepWarning = Awaited<ReturnType<Sweep>>[number];

// The directories the recorded concerts' targets lead to, or `undefined` while one cannot be told: a concert has no
// facts, or its target cannot be followed and the store has no directory for the path.
function rootsInUse(store: string, recorded: RecordedFacts) {
	const targets = new Set<string>();
	for (const facts of recorded()) {
		if (facts === undefined) return undefined;
		const target = facts[HOST_NAME]?.target;
		if (typeof target === "string") targets.add(target);
	}
	const roots = new Set<string>();
	for (const target of targets) {
		const root = rootLedTo(store, target);
		if (!existsSync(resolve(target)) && !existsSync(root)) return undefined;
		roots.add(root);
	}
	return roots;
}

const holdsFile = (dir: string, except: readonly string[] = []): boolean =>
	readdirSync(dir, { withFileTypes: true }).some((entry) => {
		const path = join(dir, entry.name);
		if (except.includes(path)) return false;
		return !entry.isDirectory() || holdsFile(path);
	});

// Another process can remove what the walk reads. A part of `root` then goes unseen, so it counts as holding a file.
function mayHoldFile(root: string) {
	try {
		return holdsFile(root, storeDirsOf(root));
	} catch (error) {
		if (!isLostRace(error)) throw error;
		return true;
	}
}

// Every directory under `dir`, each after those in it.
const dirsIn = (dir: string): string[] =>
	readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
		const path = join(dir, entry.name);
		return entry.isDirectory() ? [...dirsIn(path), path] : [];
	});

// A concert can open `root` meanwhile. The directories are listed before the check, so one made after a file or a store
// is never removed.
function removeEmpty(root: string) {
	try {
		const dirs = [...dirsIn(root), root];
		if (holdsStore(root) || holdsFile(root)) return;
		for (const dir of dirs) rmdirSync(dir);
	} catch (error) {
		if (!isLostRace(error)) throw error;
	}
}

/** Removes the directory of each target that nothing uses. Returns a warning for each that it could not remove. */
export async function removeUnused(
	store: string,
	recorded: RecordedFacts,
	signal?: AbortSignal,
): Promise<SweepWarning[]> {
	const warnings: SweepWarning[] = [];
	const atFirst = rootsInUse(store, recorded);
	for (const root of targetRoots(store)) {
		if (signal?.aborted) break;
		const needed = (last: boolean) => {
			const used = last ? rootsInUse(store, recorded) : atFirst;
			return !used || used.has(root) || mayHoldFile(root);
		};
		try {
			if (await removeStore(root, needed, signal)) removeEmpty(root);
		} catch (error) {
			const what = "remove an unused repository folder";
			const told = explainFailure(what, error, root);
			warnings.push(told ?? { message: messageOf(error) });
		}
	}
	return warnings;
}
