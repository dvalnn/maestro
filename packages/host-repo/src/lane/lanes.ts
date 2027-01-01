import {
	chmodSync,
	copyFileSync,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmdirSync,
	rmSync,
	statSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve as resolvePath } from "node:path";
import { isPlainObject } from "@maestro/ir";
import type { Bind } from "../sandbox/index";

/**
 * Written `<concert id>.<node instance id>`; the same text is a lane ref (D-27). Concert ids hold no `.`, so the first
 * `.` splits the two.
 */
export type Version = string;

export type Changeset = { base: string; patches: string[] };

/**
 * How `Lane.apply` meets a patch that does not apply cleanly:
 * - `3way`: merges it, leaving conflict markers in the working copy
 * - `clean`: refuses it, leaving the working copy as it was
 */
export type ApplyStrategy = "3way" | "clean";

/** Content a fresh lane starts from that no commit of the target holds: it becomes a commit in the store. */
export type Seed =
	// The checkout's `HEAD` with its tracked changes and its untracked files that git does not ignore.
	| { kind: "working-copy" }
	// `base` with the patch file at `patch`, an absolute path, applied.
	| { kind: "patch"; patch: string; base: string };

export type Standing = "holds" | "held" | "apart";

export interface Lane {
	readonly dir: string;
	/** Host paths to bind read-only at the same paths (`SandboxSpec.readOnly`): the store's objects, which git in the lane reads. */
	readonly readOnly: Bind[];
	/**
	 * Host paths to bind writable at the same paths: the lane's own git directory, so git there writes its index, HEAD,
	 * refs and objects. The host never reads it back (ADR 0027).
	 */
	readonly writable: Bind[];
	readonly checkedOut: boolean;
	/** The target or seed commit the lane chain was cut from, not the commit a fork or extend opened at. */
	readonly base: string;
	/** The commit the working copy stands on: the one it was opened at, or the one `seal` recorded. */
	head(): string;
	/**
	 * How the working copy's commit, or `of`, stands to `commit`: `holds` it (it is that commit or a descendant), `held` by it
	 * (it is an ancestor of `commit`), or `apart` when neither holds the other.
	 */
	standing(commit: string, of?: string): Promise<Standing>;
	/**
	 * The lane-relative files `seal` would record a change to, and the new nested repositories it would refuse, as written:
	 * git never quotes them.
	 */
	changes(): Promise<string[]>;
	/**
	 * Records the working copy's content as the node instance's version. Ignored files are left out, and a nested
	 * repository is refused. At most once.
	 */
	seal(): Promise<Version>;
	/** The working copy's content as a changeset from the lane chain's base. Records no version and no ref. */
	changeset(): Promise<Changeset>;
	/**
	 * Returns the lane-relative files that conflict. `3way` stops at the first conflicting patch, markers left in place;
	 * `clean` applies all or nothing.
	 * @throws on a malformed patch or objects the store lacks; the working copy is left as it was.
	 */
	apply(changeset: Changeset, strategy?: ApplyStrategy): Promise<string[]>;
	/** Removes the working copy and its git directory. A version it sealed stays. */
	discard(): void;
	/** Makes the git directory anew at `head()`, so no sandbox reads what an earlier one left there (ADR 0027). */
	renew(): void;
}

/** Where a fresh lane starts that is not cut at its base: `commit` descends from `base`. */
export type Start = { kind: "start"; commit: string; base: string };

/** `result` is the version's own commit and `was` the one its work followed; `commit` holds that work on `base`. */
export type Carried = {
	commit: string;
	base: string;
	result: string;
	was: string;
};

// A binary file or a nested repository counts as a file with no lines.
type Changed = { files: number; added: number; removed: number };

/** The files `base` and the work both changed on the same lines. */
export type Clash = { base: string; conflicts: string[] };

/**
 * Every `at` is the node instance whose lane it opens. A claim belongs to its instance: opening `at` again takes back
 * whatever an earlier run of `at` left, its lane and its version.
 */
export interface Lanes {
	/** A new lane cut from a commit of the target, from a seed taken now, or at a `Start`. */
	fresh(from: string | Seed | Start, at: Version): Promise<Lane>;
	/**
	 * The work of `v` on its lane chain's base, merged onto `onto`. Touches no lane. `v`'s own commit when `onto` is that
	 * base, or is left out; and `onto` alone when that already holds the work.
	 */
	carry(v: Version, onto?: string | Seed): Promise<Carried | Clash>;
	/**
	 * The commit a fresh lane from `seed` would be cut from now: one per content and base, and the base when unchanged.
	 * @throws on a patch that does not apply, or an untracked nested repository.
	 */
	seed(seed: Seed): Promise<string>;
	/** Those of `versions` whose lane chain was cut from other files than a fresh lane from `from` now would be. A version not sealed is left out. */
	outdated(
		versions: readonly Version[],
		from: string | Seed,
	): Promise<Version[]>;
	/** A new lane holding `v`'s content. Any number of times, from any concert (lane refs, D-27). */
	fork(v: Version, at: Version): Promise<Lane>;
	/** `fork` for a node that only reads: `changed` counts nothing in it, and a failure calls it a read. */
	read(v: Version, at: Version): Promise<Lane>;
	/**
	 * Continues `v`'s working copy in place (ignored files kept) as instance `at`'s lane, or checks out its sealed content.
	 * @throws if another instance extended `v` since the last `releaseExtensions`, or `v` is of another concert.
	 */
	extend(v: Version, at: Version): Promise<Lane>;
	/** Frees every version of `concert` for one more `extend`. Its versions and lanes stay. */
	releaseExtensions(concert: string): Promise<void>;
	/**
	 * Records the commits `revs` names (`A..B`, `C^!`, or a bare `B` from `base`) as version `at`, based on the merge
	 * base of the range's ends. Opens no lane.
	 * @throws on an unresolvable, empty or nonlinear `revs`.
	 */
	commits(revs: string, base: string, at: Version): Promise<void>;
	/**
	 * The patch series from the lane chain's base up to `v`, or, given `since`, the patches after that version, with its
	 * commit as the base. Unchanged versions add no patch.
	 * @throws when `since` is not an ancestor of `v`.
	 */
	changeset(v: Version, since?: Version): Promise<Changeset>;
	/**
	 * What `at`'s working copy holds beyond the commit it last opened at, read without touching the lane. Undefined when it
	 * was not opened for writing since `since`, in epoch ms.
	 * @throws once `signal` aborts, after its git process has ended.
	 */
	changed(
		at: Version,
		since: number,
		signal: AbortSignal,
	): Promise<Changed | undefined>;
	/** Lane bytes on disk for a concert: its working copies and their git directories. The shared store is not counted. */
	diskUse(concert: string): Promise<number>;
	/**
	 * Removes the working copy and git directory of each of a concert's lanes. Its versions stay, so a fork, a read, a
	 * changeset or an extend still finds them; an extend checks its version out again.
	 */
	drop(concert: string): Promise<void>;
	/** Removes a concert's lanes and versions, and returns the lane bytes freed. Forks other concerts made keep their content. */
	prune(concert: string): Promise<number>;
}

/** A sparse checkout: cone-mode directories relative to the repository root, or gitignore-style `patterns`. */
export type Sparse = string[] | { patterns: string[] };

export type LanesOptions = {
	/** The target repository. Only read: its checkout, refs and objects are never written (HOST-03). */
	target: string;
	root: string;
	sparse?: Sparse;
};

const IDENTITY = { name: "maestro", email: "maestro@localhost" };

// Fixed identity and no system or user config, so the operator's settings cannot change a version.
const GIT_ENV = {
	PATH: process.env.PATH ?? "/usr/bin:/bin",
	GIT_CONFIG_NOSYSTEM: "1",
	GIT_CONFIG_GLOBAL: "/dev/null",
	GIT_TERMINAL_PROMPT: "0",
	GIT_AUTHOR_NAME: IDENTITY.name,
	GIT_AUTHOR_EMAIL: IDENTITY.email,
	GIT_COMMITTER_NAME: IDENTITY.name,
	GIT_COMMITTER_EMAIL: IDENTITY.email,
};

const operatorConfig = () => ({
	HOME: process.env.HOME,
	XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
	GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL,
	GIT_CONFIG_SYSTEM: process.env.GIT_CONFIG_SYSTEM,
	GIT_CONFIG_NOSYSTEM: process.env.GIT_CONFIG_NOSYSTEM,
});

// `core.splitIndex` would write a shared index into the checkout's git directory, and `index.sparse` trees that only the
// checkout holds into the scratch index.
const CAPTURE_CONFIG: [string, string][] = [
	["core.hooksPath", "/dev/null"],
	["core.fsmonitor", "false"],
	["core.splitIndex", "false"],
	["index.sparse", "false"],
];

// git runs no filter whose `clean` and `process` are empty.
const DISABLED: Record<string, [string, string][]> = {
	filter: [
		["clean", ""],
		["process", ""],
		["required", "false"],
	],
	hook: [["enabled", "false"]],
};

// `git config --get-regexp` exits 1 when no key matches.
const NO_KEY = 1;

export const DEFAULT_BASE = "HEAD";

// `git merge-base` exits 1 when the commits share no ancestor.
const NO_COMMON_ANCESTOR = 1;

// `git merge-base --is-ancestor` exits 1 when the first commit is not an ancestor of the second.
const NOT_ANCESTOR = 1;
// `git merge-tree` exits 1 when the merge has conflicts.
const CONFLICTED = 1;

// What the host keeps of a lane's git directory and copies into each one it makes: its index, its config with
// the commit identity, and the sparse set.
const HOST_FILES = [
	"index",
	"config",
	"config.worktree",
	"info/sparse-checkout",
];

// Beside them in `host`, for a lane a node can write: the commit it was opened at, and when.
const OPENED_FILE = "opened.json";

type Opened = { commit: string; at: number };

const isOpened = (v: unknown): v is Opened =>
	isPlainObject(v) && typeof v.commit === "string" && typeof v.at === "number";

function openedIn(host: string): Opened | undefined {
	const file = join(host, OPENED_FILE);
	if (!existsSync(file)) return undefined;
	const record: unknown = JSON.parse(readFileSync(file, "utf8"));
	return isOpened(record) ? record : undefined;
}

// Removes `path` whole, even where a sandbox took a directory's permissions away; the host owns every file in a lane.
function removeTree(path: string) {
	try {
		rmSync(path, { recursive: true, force: true });
	} catch {
		openUp(path);
		rmSync(path, { recursive: true, force: true });
	}
}

// lstat, so no link is followed.
function openUp(path: string) {
	if (!lstatSync(path, { throwIfNoEntry: false })?.isDirectory()) return;
	chmodSync(path, 0o700);
	for (const name of readdirSync(path)) openUp(join(path, name));
}

const copyPresent = (from: string, to: string, files: string[]) => {
	for (const f of files)
		if (existsSync(join(from, f))) copyFileSync(join(from, f), join(to, f));
};

// The time is read first, since another process can replace the index.
function copyTimed(index: string, to: string) {
	const { atime, mtimeMs } = statSync(index);
	copyFileSync(index, to);
	// git rereads a file no older than its index, so a later time on the copy would hide an edit.
	utimesSync(to, atime, Math.floor(mtimeMs) / 1000);
}

const EXTENSION_REF = /^refs\/maestro\/[^/]+\/[^/]+\/extended(-by\/[^/]+)?$/;

const REVS_FIX = "Pass A..B, C^!, or a branch, tag or commit id";

// git's well-known empty tree. As the attribute source it disables the lane's `.gitattributes`.
// `--attr-source` (git 2.41) sets the minimum git version; `MIN_GIT` in install.sh must follow it.
const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

async function spawnGit(
	args: string[],
	env: Record<string, string | undefined> = {},
	stdin?: string,
	encoding: "utf8" | "latin1" = "utf8",
	signal?: AbortSignal,
) {
	const p = Bun.spawn(["git", ...args], {
		env: { ...GIT_ENV, ...env },
		stdin: stdin === undefined ? "ignore" : Buffer.from(stdin, encoding),
		stdout: "pipe",
		stderr: "pipe",
		signal,
	});
	const [out, err, code] = await Promise.all([
		new Response(p.stdout)
			.arrayBuffer()
			.then((bytes) => Buffer.from(bytes).toString(encoding)),
		new Response(p.stderr).text(),
		p.exited,
	]);
	return { out, err, code };
}

class GitError extends Error {
	constructor(
		readonly cmd: string | undefined,
		readonly stderr: string,
		readonly where: string | undefined,
	) {
		super(`git ${cmd} failed: ${stderr}`);
	}
}

function ranAgainst(args: string[]) {
	const c = args.indexOf("-C");
	if (c >= 0) return args[c + 1];
	return args
		.find((a) => a.startsWith("--git-dir="))
		?.slice("--git-dir=".length);
}

export async function revisionOf(
	target: string,
	base: string,
): Promise<string | null> {
	const { out, code } = await spawnGit([
		"-C",
		target,
		"rev-parse",
		"--verify",
		"--quiet",
		"--end-of-options",
		`${base}^{commit}`,
	]);
	return code === 0 ? out.trim() : null;
}

async function git(...a: Parameters<typeof spawnGit>): Promise<string> {
	const { out, err, code } = await spawnGit(...a);
	const [args] = a;
	if (code !== 0) {
		const cmd = args.find(
			(a, i) => !a.startsWith("-") && !/^-c$/i.test(args[i - 1] ?? ""),
		);
		throw new GitError(cmd, err.trim(), ranAgainst(args));
	}
	return out;
}

type FsError = Error & { code: string; path?: string };
const isFsError = (e: unknown): e is FsError =>
	e instanceof Error && typeof (e as FsError).code === "string";

const UNWRITABLE = new Set(["EACCES", "EPERM", "EROFS", "ENOSPC", "ENOTDIR"]);

function reasonOf(e: unknown, root: string) {
	if (e instanceof GitError) {
		const at = e.where ?? root;
		return {
			at,
			why: `git ${e.cmd}: ${e.stderr.replace(/^(fatal|error): /, "")}`,
			fix: `Check that ${at} is an intact git repository, then retry`,
		};
	}
	if (!isFsError(e)) return undefined;
	if (e.code === "ENOENT" && e.path === "git")
		return {
			at: undefined,
			why: "git was not found",
			fix: "Install git, or put it on PATH",
		};
	const at = e.path ?? root;
	return {
		at,
		// "EACCES: permission denied, mkdir '/x'" reads as "permission denied"
		why: e.message.replace(/^[A-Z]+: /, "").replace(/, \w+( '.*)?$/s, ""),
		fix: UNWRITABLE.has(e.code)
			? `Check that ${root} is writable and has free space, then retry`
			: `Check that ${at} still exists and that nothing else is changing ${root}, then retry`,
	};
}

/** What a raw fs or git failure of `what` tells the user, or `undefined` for an error the lanes raised on purpose. */
export function explainFailure(what: string, e: unknown, root: string) {
	const r = reasonOf(e, root);
	if (!r) return undefined;
	const where = r.at ? ` at ${r.at}` : "";
	return { message: `cannot ${what}${where}: ${r.why}`, hint: r.fix };
}

/** Rewrites a raw fs or git failure of `what` for the user; an error the lanes raised on purpose is returned as it is. */
export function describeFailure(
	what: string,
	e: unknown,
	root: string,
): unknown {
	const told = explainFailure(what, e, root);
	return told ? new Error(`${told.message}\n${told.hint}`) : e;
}

type Names = Record<string, (args: unknown[]) => string>;

const LANES_NAMES: Names = {
	fresh: ([, at]) => `open a fresh lane for ${at}`,
	carry: ([v]) => `carry the work of ${v} over`,
	seed: () => "take the seed",
	fork: ([v, at]) => `fork the lane of ${v} for ${at}`,
	read: ([v, at]) => `read the lane of ${v} for ${at}`,
	extend: ([v, at]) => `extend the lane of ${v} for ${at}`,
	releaseExtensions: ([concert]) =>
		`release the lane extensions of concert ${concert}`,
	commits: ([, , at]) => `record the target commits as ${at}`,
	changeset: ([v]) => `read the changeset of ${v}`,
	changed: ([at]) => `count the changes of lane ${at}`,
	diskUse: ([concert]) => `measure the disk use of concert ${concert}`,
	drop: ([concert]) => `drop the lane directories of concert ${concert}`,
	prune: ([concert]) => `prune concert ${concert}`,
};

const laneNames = (at: Version): Names => ({
	changes: () => `list the changes of lane ${at}`,
	seal: () => `seal lane ${at}`,
	changeset: () => `read the changeset of lane ${at}`,
	apply: () => `apply a changeset to lane ${at}`,
	discard: () => `discard lane ${at}`,
});

function guarded<T extends object>(obj: T, root: string, names: Names): T {
	const out: Record<string, unknown> = { ...(obj as Record<string, unknown>) };
	for (const [op, fn] of Object.entries(obj)) {
		if (typeof fn !== "function") continue;
		out[op] = (...args: unknown[]) => {
			const fail = (e: unknown) => {
				throw describeFailure(names[op]?.(args) ?? op, e, root);
			};
			try {
				const r = fn(...args);
				return r instanceof Promise ? r.catch(fail) : r;
			} catch (e) {
				return fail(e);
			}
		};
	}
	return out as T;
}

const value = async (...a: Parameters<typeof git>) => (await git(...a)).trim();

// A ref- and filename-safe, reversible spelling of an id: no `/`, no `.`, nothing git forbids in a ref.
const enc = (s: string) =>
	encodeURIComponent(s).replace(
		/[.!~*'()]/g,
		(c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
	);

function concertId(c: string): string {
	if (!c || c.includes("."))
		throw new Error(
			`not a concert id: ${JSON.stringify(c)} (must be non-empty and contain no ".")`,
		);
	return c;
}

function parse(v: Version): { concert: string; node: string } {
	const i = v.indexOf(".");
	if (i <= 0 || i === v.length - 1)
		throw new Error(
			`not a version: ${JSON.stringify(v)} (expected <concert id>.<node instance id>)`,
		);
	return { concert: v.slice(0, i), node: v.slice(i + 1) };
}

/** The git directory of the store at `root`, which exists once a lane has been cut in it. */
export const gitDirOf = (root: string) => join(root, "store.git");

// A store that a prune may delete, until it is marked or put back.
const asideDirOf = (root: string) => join(root, "store.aside");

// A store whose deletion may have begun, which nothing may use again.
const markedDirOf = (root: string) => join(root, "store.marked");

/** Every name the store at `root` can have. */
export const storeDirsOf = (root: string) => [
	gitDirOf(root),
	asideDirOf(root),
	markedDirOf(root),
];

/** Whether `root` holds a store under any name, one that a process is still making included. */
export const holdsStore = (root: string) =>
	readdirSync(root).some((name) => name.startsWith("store."));

const OPEN_KEEPS_MS = 24 * 60 * 60_000;

// git writes a store's `HEAD` only when it makes the store, so its modification time can say when the store was opened.
const stampOf = (gitDir: string) => join(gitDir, "HEAD");

// Whether the move happened. Each move of a store is one rename, so of two processes only one wins.
function moved(from: string, to: string) {
	try {
		renameSync(from, to);
		return true;
	} catch (e) {
		if (isLostRace(e)) return false;
		throw e;
	}
}

const LOST_RACE = new Set(["ENOENT", "ENOTEMPTY", "EEXIST"]);

/** Whether a rename or a removal failed because another process moved, removed or filled the directory first. */
export const isLostRace = (e: unknown) => isFsError(e) && LOST_RACE.has(e.code);

function stamped(gitDir: string) {
	const now = new Date();
	try {
		utimesSync(stampOf(gitDir), now, now);
		return true;
	} catch (e) {
		if (isFsError(e) && e.code === "ENOENT") return false;
		throw e;
	}
}

/** Keeps the store at `root` from a removal for 24 hours, and puts back one that a removal moved aside. False when there is none. */
export function enterStore(root: string): boolean {
	const store = gitDirOf(root);
	const aside = asideDirOf(root);
	return (
		stamped(store) ||
		// Stamped before the move, so no other removal finds it in place and unused.
		(stamped(aside) && moved(aside, store)) ||
		// A removal can put it back between the two looks.
		stamped(store)
	);
}

function openedLately(gitDir: string) {
	const stamp = statSync(stampOf(gitDir), { throwIfNoEntry: false });
	return stamp !== undefined && Date.now() - stamp.mtimeMs < OPEN_KEEPS_MS;
}

async function holdsRef(gitDir: string) {
	if (!existsSync(gitDir)) return false;
	const args = [`--git-dir=${gitDir}`, "for-each-ref", "--count=1"];
	const { out, err, code } = await spawnGit(args);
	if (code === 0) return out !== "" || err !== ""; // git only warns of a broken ref
	// Another process can move the store away meanwhile. The next rename then fails.
	if (!existsSync(gitDir)) return false;
	throw new GitError("for-each-ref", err.trim(), gitDir);
}

const deleteMarked = (root: string) =>
	rm(markedDirOf(root), { recursive: true, force: true });

async function markedUnused(root: string, needed: () => boolean) {
	const aside = asideDirOf(root);
	let unused = false;
	try {
		// The stamp first: an open after this read puts the store back, so the mark fails.
		unused = !openedLately(aside) && !needed() && !(await holdsRef(aside));
	} finally {
		if (!unused) moved(aside, gitDirOf(root));
	}
	return unused && moved(aside, markedDirOf(root));
}

/**
 * Deletes the store at `root` unless it holds a ref, was opened in the last 24 hours or is `needed`, which is asked again
 * once the store is aside. Finishes a removal that was stopped. False when the store stays.
 */
export async function removeStore(
	root: string,
	needed: (last: boolean) => boolean,
	signal?: AbortSignal,
): Promise<boolean> {
	const store = gitDirOf(root);
	await deleteMarked(root);
	if (!existsSync(asideDirOf(root))) {
		if (needed(false) || (await holdsRef(store))) return false;
		if (signal?.aborted || openedLately(store)) return false;
		if (!moved(store, asideDirOf(root))) return !existsSync(store);
	}
	if (!(await markedUnused(root, () => needed(true)))) return false;
	await deleteMarked(root);
	return true;
}

/** Allocated (not apparent) bytes of a file tree. Links are not followed. */
export function bytesOnDisk(p: string): number {
	const s = lstatSync(p, { throwIfNoEntry: false });
	if (!s) return 0;
	let n = s.blocks * 512;
	if (s.isDirectory())
		for (const e of readdirSync(p)) n += bytesOnDisk(join(p, e));
	return n;
}

export function openLanes(options: LanesOptions): Lanes {
	const target = resolvePath(options.target);
	const root = resolvePath(options.root);
	const { sparse } = options;
	const store = gitDirOf(root);
	// The host's git names the store, the work tree and the lane's `host` index, never the lane's git directory, which a
	// sandbox writes. The one exception is `checkedOutLane`, which sets sparse there before any sandbox runs (ADR 0027).
	const G = (...a: string[]) => [
		// A fetch starts git's own maintenance, which may delete an object no ref names (ADR 0005).
		"-c",
		"maintenance.auto=false",
		`--git-dir=${store}`,
		`--attr-source=${EMPTY_TREE}`,
		...a,
	];
	const refs = (v: Version) => {
		const { concert, node } = parse(v);
		const p = `refs/maestro/${enc(concert)}/${enc(node)}`;
		return {
			own: `${p}/`,
			version: `${p}/version`,
			base: `${p}/base`,
			extended: `${p}/extended`,
			extendedBy: (at: Version) => `${p}/extended-by/${enc(parse(at).node)}`,
		};
	};
	const concertDir = (c: string) => join(root, "lanes", enc(concertId(c)));
	// A lane is one directory: `work` is the working copy, `git` its git directory, which a sandbox writes, and `host`
	// what the host keeps from it: the index it seals through and the sparse set, which no sandbox sees.
	const paths = (v: Version) => {
		const { concert, node } = parse(v);
		const home = join(concertDir(concert), enc(node));
		return {
			home,
			dir: join(home, "work"),
			gitdir: join(home, "git"),
			host: join(home, "host"),
		};
	};

	// Created aside and renamed in, so concerts racing to create it all end up with the one store.
	async function initStore() {
		if (enterStore(root) || existsSync(store)) return;
		mkdirSync(root, { recursive: true });
		const aside = join(root, `store.init-${crypto.randomUUID()}`);
		// Recursive, as a prune can remove the empty `root` first.
		mkdirSync(aside, { recursive: true, mode: 0o700 });
		await git(["init", "-q", "--bare", "--template=", aside]);
		try {
			renameSync(aside, store);
		} catch (e) {
			rmSync(aside, { recursive: true, force: true });
			if (!existsSync(store)) throw e;
		}
	}

	// The target is only read (by upload-pack).
	async function importBase(base: string): Promise<string> {
		const sha = await value([
			"-C",
			target,
			"rev-parse",
			"--verify",
			"--end-of-options",
			`${base}^{commit}`,
		]).catch((e) => {
			throw /Needed a single revision/.test(String(e))
				? new Error(
						`base '${base}' is not a commit in ${target}. Pass a branch, tag or commit id`,
					)
				: e;
		});
		return importCommit(sha);
	}

	async function importCommit(sha: string): Promise<string> {
		await initStore();
		const have = await git(G("cat-file", "-e", `${sha}^{commit}`)).then(
			() => true,
			() => false,
		);
		if (!have)
			await git(
				G("fetch", "-q", "--no-tags", "--no-write-fetch-head", target, sha),
			);
		return sha;
	}

	// The operator's git config with every command it names overridden. As environment, since `-c` splits at a `=` in a name.
	async function captureEnv(): Promise<GitEnv> {
		const env = operatorConfig();
		const { out, err, code } = await spawnGit(
			[
				"-C",
				target,
				"config",
				"--null",
				"--name-only",
				"--get-regexp",
				"^(filter|hook)\\..+\\.",
			],
			env,
		);
		if (code !== 0 && code !== NO_KEY)
			throw new GitError("config", err.trim(), target);
		const drivers = new Set(
			nulSplit(out).map((key) => key.slice(0, key.lastIndexOf("."))),
		);
		const settings = [
			...CAPTURE_CONFIG,
			...[...drivers].flatMap((driver) =>
				(DISABLED[driver.slice(0, driver.indexOf("."))] ?? []).map(
					([key, v]) => [`${driver}.${key}`, v] as const,
				),
			),
		];
		const numbered = Object.fromEntries(
			settings.flatMap(([key, v], i) => [
				[`GIT_CONFIG_KEY_${i}`, key],
				[`GIT_CONFIG_VALUE_${i}`, v],
			]),
		);
		return {
			...env,
			...numbered,
			GIT_OPTIONAL_LOCKS: "0",
			GIT_CONFIG_COUNT: String(settings.length),
		};
	}

	// The checkout's index holds the stat data that tells an unchanged file from a changed one, and its sparse set.
	async function copyIndex(to: string, env: GitEnv) {
		const from = await value(
			[
				"-C",
				target,
				"rev-parse",
				"--path-format=absolute",
				"--git-path",
				"index",
			],
			env,
		);
		if (existsSync(from)) copyTimed(from, to);
	}

	async function refuseNested(checkout: IndexGit) {
		// git lists a nested repository as its directory, and any other untracked file by name.
		const nested = (
			await nulFields(checkout, ["ls-files", "-o", "--exclude-standard"])
		).filter((path) => path.endsWith("/"));
		if (nested.length)
			throw new Error(
				`target.seed: untracked nested repository at ${nested.join(", ")} in ${target}; a lane would lack its files. Ignore its path, or move it out of the checkout`,
			);
	}

	// `add` stores a file it rereads as it stands on disk, so a filter-managed one that is unchanged since the index was
	// written goes back to the committed content. A staged one stays as `add` left it.
	async function keepCommitted(
		writing: IndexGit,
		base: string,
		staged: DiffEntry[],
		stats: Map<string, string>,
	) {
		const settled = new Set(staged.map((e) => e.path));
		const added = diffEntries(
			await nulFields(writing, [
				"diff-index",
				"--cached",
				"--no-renames",
				base,
			]),
		).filter((e) => e.status === "M" && !settled.has(e.path));
		const managed = await filterManaged(writing, added);
		const unchanged = managed.filter(
			(e) => stats.get(e.path) === statOf(join(target, e.path)),
		);
		await setEntries(
			writing,
			unchanged.map((e) => `${e.mode} ${e.oldSha}\t${e.path}`),
		);
	}

	async function workingCopyTree(base: string, index: string) {
		const env = await captureEnv();
		await copyIndex(index, env);
		const wt = ["-C", target];
		const reading = { wt, idx: { ...env, GIT_INDEX_FILE: index } };
		// Only the store takes objects. It has every object of `base`, but none that is only staged.
		const writing = {
			wt,
			idx: { ...reading.idx, GIT_OBJECT_DIRECTORY: join(store, "objects") },
		};
		await refuseNested(reading);
		const staged = diffEntries(
			await nulFields(reading, [
				"diff-index",
				"--cached",
				"--no-renames",
				base,
			]),
		);
		const entries = indexEntries(
			await nulFields(reading, ["ls-files", "-s", "-t"]),
		);
		const absent = new Set(
			entries.filter((e) => e.tag === SKIPPED).map((e) => e.path),
		);
		const links = await gitlinks(reading);
		const present = staged.filter((e) => !absent.has(e.path));
		// Read before any write to the index, which can drop stat data.
		const stats = indexStats(
			await git([...wt, "ls-files", "--debug", "-z"], reading.idx),
		);
		await setEntries(reading, present.flatMap(unstaged));
		await addExcept(writing, links, "--sparse");
		await keepCommitted(writing, base, staged, stats);
		await recordLinks(writing, links);
		await setEntries(
			writing,
			staged.filter((e) => absent.has(e.path)).map(committed),
		);
		return value([...wt, "write-tree"], writing.idx);
	}

	async function patchedTree(
		{ patch, base: named }: Seed & { kind: "patch" },
		base: string,
		index: string,
	) {
		const idx = { GIT_INDEX_FILE: index };
		await git(G("read-tree", base), idx);
		await git(G("apply", "--cached", "--", patch), idx).catch((e) => {
			throw e instanceof GitError
				? new Error(
						`target.seed: patch '${patch}' does not apply to ${baseName(named)}: ${e.stderr.replace(/^error: /, "")}\nPoint target.seed.patch at a patch made against that base`,
					)
				: e;
		});
		return value(G("write-tree"), idx);
	}

	async function takeSeed(seed: Seed): Promise<string> {
		const base = await importBase(
			seed.kind === "patch" ? seed.base : DEFAULT_BASE,
		);
		const scratch = mkdtempSync(join(root, "seed-"));
		const index = join(scratch, "index");
		try {
			const tree =
				seed.kind === "patch"
					? await patchedTree(seed, base, index)
					: await workingCopyTree(base, index);
			return await commitOn(base, tree, "seed");
		} finally {
			removeTree(scratch);
		}
	}

	async function commitOn(base: string, tree: string, message: string) {
		if (tree === (await value(G("rev-parse", `${base}^{tree}`)))) return base;
		// The base's own date, so the commit id depends on nothing but the content and the base.
		const date = await value(G("log", "-1", "--format=@%ct +0000", base));
		return value(G("commit-tree", tree, "-p", base, "-m", message), {
			GIT_AUTHOR_DATE: date,
			GIT_COMMITTER_DATE: date,
		});
	}

	async function parsedRevs(...args: string[]): Promise<string[]> {
		const { out, err, code } = await spawnGit([
			"-C",
			target,
			"rev-parse",
			...args,
		]);
		if (code !== 0) throw new Error(`${err.trim()}\n${REVS_FIX}`);
		return out.split("\n").filter(Boolean);
	}

	const peeled = async (sha: string) => {
		const [commit = ""] = await parsedRevs(
			"--verify",
			"--end-of-options",
			`${sha}^{commit}`,
		);
		return importCommit(commit);
	};

	const baseName = (base: string) =>
		base === DEFAULT_BASE ? DEFAULT_BASE : `target.base '${base}'`;

	const notLinear = (revs: string) =>
		new Error(
			`'${revs}' is not one linear series of commits. Pass A..B or C^! with no merge in it`,
		);

	// The head `revs` names and `from`, the commit it excludes, or `base` when it excludes none (`bare`).
	async function ends(revs: string, base: string) {
		// `--` makes git refuse a name it cannot resolve, rather than drop it as a path.
		const names = await parsedRevs(
			"--revs-only",
			"--end-of-options",
			revs,
			"--",
		);
		const heads = names.filter((n) => !n.startsWith("^"));
		const [head] = heads;
		// Several exclusions come only from a merge's `C^!`, whose merge the merge check refuses.
		const exclusion = names.find((n) => n.startsWith("^"));
		if (head === undefined)
			throw new Error(`'${revs}' names no revision\n${REVS_FIX}`);
		if (heads.length > 1) throw notLinear(revs);
		return {
			head: await peeled(head),
			from: exclusion
				? await peeled(exclusion.slice(1))
				: await importBase(base),
			bare: exclusion === undefined,
		};
	}

	// git gives one of several merge bases; several imply a merge in the range, which the merge check refuses.
	async function mergeBaseOf(revs: string, from: string, head: string) {
		const found = await spawnGit(G("merge-base", from, head));
		if (found.code === NO_COMMON_ANCESTOR)
			throw new Error(`'${revs}' shares no history with its base\n${REVS_FIX}`);
		if (found.code !== 0) throw new Error(`${found.err.trim()}\n${REVS_FIX}`);
		return found.out.trim();
	}

	async function series(revs: string, base: string) {
		const { head, from, bare } = await ends(revs, base);
		const mergeBase = await mergeBaseOf(revs, from, head);
		if (mergeBase === head) {
			const past = bare
				? baseName(base)
				: `its base ${await value(G("rev-parse", "--short", head))}`;
			throw new Error(
				`'${revs}' names no commit past ${past}. Pass a range with a commit in it, such as main..feature`,
			);
		}
		if (await value(G("rev-list", "--merges", "-1", `${mergeBase}..${head}`)))
			throw notLinear(revs);
		return { head, base: mergeBase };
	}

	// One atomic ref transaction. A `create` fails if the ref exists, which is how "at most once" holds.
	const updateRefs = (lines: string[]) =>
		git(G("update-ref", "--stdin"), {}, `start\n${lines.join("\n")}\ncommit\n`);

	async function createOnce(lines: string[], taken: string) {
		try {
			await updateRefs(lines);
		} catch (e) {
			throw /exists/.test(String(e)) ? new Error(taken) : e;
		}
	}

	const exists = (ref: string) =>
		git(G("rev-parse", "--verify", "-q", ref)).then(
			() => true,
			() => false,
		);

	async function resolve(v: Version) {
		const r = refs(v);
		try {
			return {
				commit: await value(G("rev-parse", "--verify", r.version)),
				base: await value(G("rev-parse", "--verify", r.base)),
			};
		} catch {
			throw new Error(
				`unknown version ${v}: not sealed, or pruned\nWrite a lane ref as <id>.<name>, both as 'maestro ls <concert> --json' gives them`,
			);
		}
	}

	async function isAncestor(ancestor: string, commit: string) {
		const found = await spawnGit(
			G("merge-base", "--is-ancestor", ancestor, commit),
		);
		if (found.code === 0) return true;
		if (found.code === NOT_ANCESTOR) return false;
		throw new Error(found.err.trim());
	}

	async function sinceCommit(v: Version, commit: string, since: Version) {
		const from = (await resolve(since)).commit;
		if (!(await isAncestor(from, commit)))
			throw new Error(
				`${since} is not an ancestor of ${v}\nPass a version that ${v} extends`,
			);
		return from;
	}

	// Saves a prune one git process per store. Loose refs first: git writes `packed-refs` before it deletes the loose refs
	// it packed. Only git reads a reftable.
	const mayHoldRefs = (prefix: string) => {
		if (existsSync(join(store, prefix))) return true;
		if (existsSync(join(store, "reftable"))) return true;
		const packed = join(store, "packed-refs");
		return (
			existsSync(packed) && readFileSync(packed, "utf8").includes(` ${prefix}`)
		);
	};
	const refsUnder = async (prefix: string) =>
		mayHoldRefs(prefix)
			? (await value(G("for-each-ref", "--format=%(refname)", prefix)))
					.split("\n")
					.filter(Boolean)
			: [];
	const deleteRefs = async (names: string[]) => {
		if (names.length) await updateRefs(names.map((r) => `delete ${r}`));
	};

	async function takeBack(at: Version) {
		const p = paths(at);
		removeTree(p.home);
		await deleteRefs(await refsUnder(refs(at).own));
		return p;
	}

	async function claim(at: Version) {
		const p = await takeBack(at);
		mkdirSync(p.home, { recursive: true });
		return p;
	}

	async function checkout(at: Version, commit: string) {
		const p = await claim(at);
		try {
			mkdirSync(p.dir);
			mkdirSync(join(p.host, "info"), { recursive: true });
			writeFileSync(
				join(p.host, "config"),
				`[user]\n\tname = ${IDENTITY.name}\n\temail = ${IDENTITY.email}\n`,
			);
			await git(
				[...G(`--work-tree=${p.dir}`), "read-tree", "--reset", "-u", commit],
				{ GIT_INDEX_FILE: join(p.host, "index") },
			);
		} catch (e) {
			removeTree(p.home);
			throw e;
		}
	}

	// A lane opened before the host kept its own index had a git directory no sandbox could write, so it is taken as the
	// host's.
	function adopt(at: Version) {
		const { home, gitdir, host } = paths(at);
		if (existsSync(host)) return;
		// Made aside and renamed in, so a cut leaves no `host` short of the files it takes.
		const aside = mkdtempSync(join(home, "host.adopt-"));
		mkdirSync(join(aside, "info"));
		copyPresent(gitdir, aside, HOST_FILES);
		renameSync(aside, host);
	}

	// The lane's git directory, made anew from what the host keeps, so nothing a sandbox left there is read or followed.
	// It is empty of objects and borrows the store's through alternates. Its `.git` file is rewritten too.
	function rebuild(at: Version, commit: string) {
		const { dir, gitdir, host } = paths(at);
		removeTree(gitdir);
		mkdirSync(join(gitdir, "objects", "info"), { recursive: true });
		mkdirSync(join(gitdir, "refs"));
		mkdirSync(join(gitdir, "info"));
		writeFileSync(
			join(gitdir, "objects", "info", "alternates"),
			`${join(store, "objects")}\n`,
		);
		writeFileSync(join(gitdir, "HEAD"), `${commit}\n`);
		copyPresent(host, gitdir, HOST_FILES);
		removeTree(join(dir, ".git"));
		writeFileSync(join(dir, ".git"), `gitdir: ${gitdir}\n`);
	}

	// Points the lane's git at `head`, on a git directory made anew.
	function open(
		at: Version,
		head: string,
		base: string,
		checkedOut: boolean,
	): Lane {
		const { home, dir, gitdir, host } = paths(at);
		const idx = { GIT_INDEX_FILE: join(host, "index") };
		let current = head;
		const point = (commit: string) => {
			current = commit;
			rebuild(at, commit);
		};
		adopt(at);
		point(head);
		const lg: LaneGit = { dir, wt: G(`--work-tree=${dir}`), idx, at };
		const { wt } = lg;
		const staged = async () => {
			const repositories = await stage(lg);
			const tree = await value([...wt, "write-tree"], idx);
			const fields = await nulFields(lg, [
				"diff-tree",
				"-r",
				"--no-renames",
				// The lane's own `.gitmodules` can tell git to leave a submodule out.
				"--ignore-submodules=none",
				head,
				tree,
			]);
			return { tree, changed: diffEntries(fields), repositories };
		};
		return guarded<Lane>(
			{
				dir,
				readOnly: [{ src: join(store, "objects") }],
				writable: [{ src: gitdir }],
				checkedOut,
				base,
				head: () => current,
				standing: async (commit, of = current) => {
					if (await isAncestor(commit, of)) return "holds";
					return (await isAncestor(of, commit)) ? "held" : "apart";
				},
				async changes() {
					const { changed, repositories } = await staged();
					// A repository in place of a tracked file has that file's path.
					return [...new Set([...changed.map((e) => e.path), ...repositories])];
				},
				async seal() {
					const { tree, changed, repositories } = await staged();
					const moved = changed.filter((e) => e.mode === GITLINK);
					const nested = [...moved.map((e) => e.path), ...repositories];
					if (nested.length)
						throw new Error(
							`${at}: nested repository at ${nested.join(", ")}; its files cannot be sealed. Remove its .git directory`,
						);
					const commit = changed.length
						? await value(G("commit-tree", tree, "-p", head, "-m", at))
						: head;
					const r = refs(at);
					await createOnce(
						[`create ${r.version} ${commit}`, `create ${r.base} ${base}`],
						`${at} is already sealed`,
					);
					point(commit);
					return at;
				},
				async changeset() {
					const { tree, changed } = await staged();
					const commit = changed.length
						? await value(G("commit-tree", tree, "-p", head, "-m", at))
						: head;
					const mbox = await git(
						G(
							"format-patch",
							"--stdout",
							"--no-signature",
							`${base}..${commit}`,
						),
					);
					return { base, patches: splitMbox(mbox) };
				},
				apply: (changeset, strategy = "3way") =>
					applyChangeset(lg, changeset, strategy),
				discard: () => removeTree(home),
				renew: () => rebuild(at, current),
			},
			root,
			laneNames(at),
		);
	}

	// A working copy checked out from `head`, narrowed to `sparse`. This is the host's only git call on a lane's git
	// directory, made before any sandbox has run there; the host keeps the sparse set it writes (ADR 0027).
	async function checkedOutLane(at: Version, head: string, base: string) {
		const lane = open(at, head, base, true);
		if (!sparse) return lane;
		const { dir, gitdir, host } = paths(at);
		const set = [
			`--git-dir=${gitdir}`,
			`--work-tree=${dir}`,
			`--attr-source=${EMPTY_TREE}`,
			"sparse-checkout",
			"set",
		];
		const idx = { GIT_INDEX_FILE: join(host, "index") };
		// Patterns go on stdin, so no argument limit bounds them.
		const { err, code } = Array.isArray(sparse)
			? await spawnGit([...set, "--cone", "--", ...sparse], idx)
			: await spawnGit(
					[...set, "--no-cone", "--stdin"],
					idx,
					`${sparse.patterns.join("\n")}\n`,
				);
		try {
			if (code !== 0) throw new Error(`target.sparse: ${err.trim()}`);
			copyPresent(
				gitdir,
				host,
				HOST_FILES.filter((f) => f !== "index"),
			);
			rebuild(at, head);
			return lane;
		} catch (e) {
			lane.discard();
			throw e;
		}
	}

	async function diskUse(concert: string) {
		return bytesOnDisk(concertDir(concert));
	}

	async function drop(concert: string) {
		removeTree(concertDir(concert));
	}

	async function checkedOutAt(at: Version, commit: string, base: string) {
		await checkout(at, commit);
		return checkedOutLane(at, commit, base);
	}

	async function forkLane(v: Version, at: Version) {
		const { commit, base } = await resolve(v);
		return checkedOutAt(at, commit, base);
	}

	async function writable(at: Version, opening: Promise<Lane>) {
		const lane = await opening;
		const opened: Opened = { commit: lane.head(), at: Date.now() };
		writeFileSync(join(paths(at).host, OPENED_FILE), JSON.stringify(opened));
		return lane;
	}

	// Works on a copy of the index, thrown away. git ends before the copy goes, so it cannot write there again.
	async function changedSince(
		at: Version,
		commit: string,
		signal: AbortSignal,
	) {
		const { dir, host } = paths(at);
		const scratch = mkdtempSync(join(tmpdir(), "maestro-changed-"));
		try {
			const index = join(scratch, "index");
			copyTimed(join(host, "index"), index);
			const reading: LaneRead = {
				dir,
				// `-C`, since git takes paths from its own directory, which can be inside the lane.
				wt: ["-C", dir, ...G(`--work-tree=${dir}`), ...SPARSE],
				idx: { GIT_INDEX_FILE: index },
				signal,
			};
			await unstage(reading, commit);
			const { repositories, files } = await untracked(reading);
			await refresh(reading);
			await nameNew(reading, files);
			const changed = await differingFrom(reading, commit);
			return { ...changed, files: changed.files + repositories.length };
		} finally {
			removeTree(scratch);
		}
	}

	async function moveIn(v: Version, at: Version, commit: string, base: string) {
		const to = (await claim(at)).home;
		try {
			renameSync(paths(v).home, to); // replaces the empty claimed directory
		} catch (e) {
			rmdirSync(to);
			throw e;
		}
		return open(at, commit, base, false);
	}

	const cutAt = (from: string | Seed) =>
		typeof from === "string" ? importBase(from) : takeSeed(from);

	async function merged(since: string, onto: string, commit: string) {
		const { out, err, code } = await spawnGit(
			G(
				"merge-tree",
				"--write-tree",
				"--no-messages",
				"--name-only",
				"-z",
				`--merge-base=${since}`,
				onto,
				commit,
			),
		);
		if (code !== 0 && code !== CONFLICTED) throw new Error(err.trim());
		const [tree = "", ...conflicts] = nulSplit(out);
		return { tree, conflicts };
	}

	return guarded<Lanes>(
		{
			async fresh(from, at) {
				parse(at);
				if (typeof from === "object" && from.kind === "start")
					return writable(at, checkedOutAt(at, from.commit, from.base));
				const sha = await cutAt(from);
				return writable(at, checkedOutAt(at, sha, sha));
			},
			async carry(v, onto) {
				const { commit, base: was } = await resolve(v);
				const base = onto === undefined ? was : await cutAt(onto);
				const from = { base, result: commit, was };
				if (base === was) return { commit, ...from };
				const { tree, conflicts } = await merged(was, base, commit);
				if (conflicts.length) return { base, conflicts };
				return { commit: await commitOn(base, tree, "encore"), ...from };
			},
			seed: takeSeed,
			async outdated(versions, from) {
				const treeOf = (commit: string) =>
					value(G("rev-parse", `${commit}^{tree}`));
				const now = await treeOf(await cutAt(from));
				const found: Version[] = [];
				for (const v of versions) {
					const sealed = await resolve(v).catch(() => undefined);
					if (sealed && (await treeOf(sealed.base)) !== now) found.push(v);
				}
				return found;
			},
			fork: (v, at) => writable(at, forkLane(v, at)),
			read: forkLane,
			async extend(v, at) {
				if (parse(v).concert !== parse(at).concert)
					throw new Error(
						`${at} cannot extend ${v}: a lane extends only versions of its own concert. Fork it instead`,
					);
				const { commit, base } = await resolve(v);
				const r = refs(v);
				if (await exists(r.extendedBy(at)))
					return writable(at, checkedOutAt(at, commit, base));
				const held = [r.extended, r.extendedBy(at)];
				await createOnce(
					held.map((ref) => `create ${ref} ${commit}`),
					`version ${v} is already extended`,
				);
				try {
					return await writable(
						at,
						existsSync(paths(v).home)
							? moveIn(v, at, commit, base)
							: checkedOutAt(at, commit, base),
					);
				} catch (e) {
					await deleteRefs(held);
					throw e;
				}
			},
			async releaseExtensions(concert) {
				const held = await refsUnder(`refs/maestro/${enc(concert)}/`);
				await deleteRefs(held.filter((ref) => EXTENSION_REF.test(ref)));
			},
			async commits(revs, base, at) {
				parse(at);
				const found = await series(revs, base);
				const r = refs(at);
				await takeBack(at);
				await createOnce(
					[
						`create ${r.version} ${found.head}`,
						`create ${r.base} ${found.base}`,
					],
					`${at} is already sealed`,
				);
			},
			async changeset(v, since) {
				const { commit, base: laneBase } = await resolve(v);
				const base =
					since === undefined ? laneBase : await sinceCommit(v, commit, since);
				const mbox = await git(
					G("format-patch", "--stdout", "--no-signature", `${base}..${commit}`),
				);
				return { base, patches: splitMbox(mbox) };
			},
			async changed(at, since, signal) {
				const opened = openedIn(paths(at).host);
				return opened && opened.at >= since
					? changedSince(at, opened.commit, signal)
					: undefined;
			},
			diskUse,
			drop,
			async prune(concert) {
				const freed = await diskUse(concert);
				await drop(concert);
				await deleteRefs(await refsUnder(`refs/maestro/${enc(concert)}/`));
				return freed;
			},
		},
		root,
		LANES_NAMES,
	);
}

// Each patch starts with format-patch's fixed `From <sha> Mon Sep 17 ...` line, which no diff line can match.
function splitMbox(mbox: string): string[] {
	if (!mbox) return [];
	return mbox
		.split(/^(?=From [0-9a-f]{40} Mon Sep 17 00:00:00 2001$)/m)
		.filter(Boolean);
}

type GitEnv = Record<string, string | undefined>;

// `wt` names the repository and work tree, `idx` the index.
type IndexGit = { wt: string[]; idx: GitEnv; signal?: AbortSignal };

type LaneRead = IndexGit & { dir: string };

type LaneGit = LaneRead & { at: Version };

const nulSplit = (out: string) => out.split("\0").filter(Boolean);

// Paths as written: `-z` output is never quoted.
const nulFields = async (l: IndexGit, args: string[], stdin?: string) =>
	nulSplit(await git([...l.wt, ...args, "-z"], l.idx, stdin));

const GITLINK = "160000";

type DiffEntry = {
	oldMode: string;
	mode: string;
	oldSha: string;
	sha: string;
	status: string;
	path: string;
};

// The entries of `-z` raw diff output without renames: a `:<old mode> <new mode> <old sha> <new sha> <status>` field,
// then its path.
const diffEntries = (fields: string[]): DiffEntry[] =>
	fields.flatMap((f, i) => {
		if (i % 2) return [];
		const [oldMode = "", mode = "", oldSha = "", sha = "", status = ""] = f
			.slice(1)
			.split(" ");
		return [{ oldMode, mode, oldSha, sha, status, path: fields[i + 1] ?? "" }];
	});

// The latin1 paths, without the `/` git ends a nested repository's with.
async function untracked({ wt, idx, signal }: IndexGit) {
	const args = [...wt, "ls-files", "-o", "--exclude-standard", "-z"];
	const { repositories = [], files = [] } = Object.groupBy(
		nulSplit(await git(args, idx, undefined, "latin1", signal)),
		(path) => (path.endsWith("/") ? "repositories" : "files"),
	);
	return { repositories: repositories.map((path) => path.slice(0, -1)), files };
}

// Sets the index back to `commit` where a capture staged other content, so a file changed back since does not count. A
// file `commit` lacks stays, since git can ignore it now.
async function unstage(l: IndexGit, commit: string) {
	const args = ["diff-index", "--cached", "--no-renames", "--raw", "-z"];
	// The lane's own `.gitmodules` can tell git to leave a submodule out.
	const shown = [...l.wt, ...args, "--ignore-submodules=none", commit];
	const staged = diffEntries(
		nulSplit(await git(shown, l.idx, undefined, "latin1", l.signal)),
	);
	const lines = staged.filter((e) => e.status !== "A").map(committed);
	await setEntries(l, lines, "latin1");
}

// The id git gives where there is no object.
const NO_OBJECT = "0".repeat(40);

// git's well-known empty blob.
const EMPTY_BLOB = "e69de29bb2d1d6434b8b29ae775ad8c2e48c5391";

// Settles a file with a new timestamp and unchanged content.
const refresh = ({ wt, idx, signal }: IndexGit) =>
	git(
		[...wt, "update-index", "-q", "--refresh"],
		idx,
		undefined,
		"latin1",
		signal,
	);

// Puts the new `files`, latin1 paths, in the index by name, with no content and no stat data, so git takes each from the
// working tree.
const nameNew = (l: IndexGit, files: string[]) =>
	setEntries(
		l,
		files.map((path) => `100644 ${EMPTY_BLOB}\t${path}`),
		"latin1",
	);

// Whether `path`, a latin1 path in `dir`, is under a directory of the lane that may not be searched.
// A path beyond a symlink is not in the lane, wherever the link leads.
function hidden(dir: string, path: string) {
	try {
		if (beyondSymlink(dir, path)) return false;
		lstatSync(
			Buffer.concat([Buffer.from(`${dir}/`), Buffer.from(path, "latin1")]),
		);
		return false;
	} catch (e) {
		return isFsError(e) && e.code === "EACCES";
	}
}

// `-` for a binary file.
const linesOf = (count: string | undefined) =>
	count === "-" ? 0 : Number(count);

const isLink = (e: DiffEntry) => e.mode === GITLINK || e.oldMode === GITLINK;

// From `--raw --numstat -z` output: every raw entry, two fields each, then every `<added>\t<removed>\t<path>`. A file
// that lost its difference since the refresh has an entry and no counts.
function rawAndCounts(fields: string[]) {
	const first = fields.findIndex((f, i) => i % 2 === 0 && !f.startsWith(":"));
	const split = first < 0 ? fields.length : first;
	const raw = diffEntries(fields.slice(0, split));
	return {
		entries: new Map(raw.map((e) => [e.path, e])),
		counts: fields.slice(split),
	};
}

// How the working tree differs from `commit`, in the files the index names.
async function differingFrom(
	{ dir, wt, idx, signal }: LaneRead,
	commit: string,
): Promise<Changed> {
	const args = ["diff-index", "--no-renames", "--raw", "--numstat", "-z"];
	// `dirty` overrides the lane's own `.gitmodules` and compares the commit alone: a look for uncommitted edits would run
	// the commands a nested repository's config names.
	const shown = [...wt, ...args, "--ignore-submodules=dirty", commit];
	const fields = nulSplit(await git(shown, idx, undefined, "latin1", signal));
	const { entries, counts } = rawAndCounts(fields);
	const changed = { files: 0, added: 0, removed: 0 };
	for (const field of counts) {
		const [plus, minus, ...rest] = field.split("\t");
		const path = rest.join("\t");
		const entry = entries.get(path);
		// git gives a file it may not look at as removed.
		if (entry?.status === "D" && hidden(dir, path)) continue;
		changed.files += 1;
		if (entry && isLink(entry)) continue;
		changed.added += linesOf(plus);
		changed.removed += linesOf(minus);
	}
	return changed;
}

// A gitlink's path goes to git and back as latin1, a character for each byte, so that a name which is not UTF-8 is still
// the one git excludes.
async function gitlinks({ wt, idx }: IndexGit) {
	const args = [...wt, "ls-files", "-s", "-t", "-z"];
	const out = await git(args, idx, undefined, "latin1");
	return indexEntries(nulSplit(out))
		.filter((e) => e.mode === GITLINK)
		.map((e) => e.path);
}

// `add` runs a git status in each repository the index holds as a gitlink, under that repository's own config, which can
// name any command. So `add` leaves the gitlinks out, and `recordLinks` takes them, which runs none.
const addExcept = (
	{ wt, idx }: IndexGit,
	paths: string[],
	...flags: string[]
) =>
	git(
		[
			...wt,
			"add",
			"-A",
			...flags,
			"--pathspec-from-file=-",
			"--pathspec-file-nul",
		],
		idx,
		paths.map((path) => `:(exclude,literal)${path}`).join("\0"),
		"latin1",
	);

const recordLinks = ({ wt, idx }: IndexGit, links: string[]) =>
	git(
		[
			...wt,
			"update-index",
			"--add",
			"--remove",
			"--replace",
			"--ignore-skip-worktree-entries",
			"-z",
			"--stdin",
		],
		idx,
		links.map((path) => `${path}\0`).join(""),
		"latin1",
	);

// Whether a directory above `path`, a latin1 path in `dir`, is a symlink.
function beyondSymlink(dir: string, path: string) {
	let at = Buffer.from(dir);
	for (const name of path.split("/").slice(0, -1)) {
		at = Buffer.concat([at, Buffer.from(`/${name}`, "latin1")]);
		const found = lstatSync(at, { throwIfNoEntry: false });
		if (!found?.isDirectory()) return found?.isSymbolicLink() ?? false;
	}
	return false;
}

// With sparse checkout on, git takes a file the sparse set leaves out as changed when it is present, and still leaves out
// one that is absent.
const SPARSE = ["-c", "core.sparseCheckout=true"];

// Drops each tracked file that a nested repository stands in place of: git lists no untracked path the index holds, and
// a failed apply would restore the file over the repository.
async function dropReplaced(l: IndexGit) {
	const args = [...l.wt, "ls-files", "-k", "-z"];
	const lines = nulSplit(await git(args, l.idx, undefined, "latin1"))
		.filter((path) => path.endsWith("/"))
		.map((path) => `0 ${NO_OBJECT}\t${path.slice(0, -1)}`);
	await setEntries(l, lines, "latin1");
}

// Returns the paths, as written, of the new nested repositories, which it leaves out of the index.
const LISTING_MS = 5 * 60_000;

// A lane can hold a pipe where git reads a file, and git then waits for a writer. This listing is the first git process
// to read the `.gitignore` files, so its limit covers those after it.
async function listed(l: IndexGit, at: Version) {
	const signal = AbortSignal.timeout(LISTING_MS);
	return untracked({ ...l, signal }).catch((e) => {
		if (!signal.aborted) throw e;
		throw new Error(
			`${at}: git did not finish listing the lane's files. Check that no .gitignore in it is a pipe`,
		);
	});
}

async function stage({ dir, wt, idx, at }: LaneGit) {
	const l = { wt: [...wt, ...SPARSE], idx };
	await dropReplaced(l);
	const { repositories } = await listed(l, at);
	// git refuses to be given a path beyond a symlink, and `add` drops that entry itself.
	const links = (await gitlinks(l)).filter((path) => !beyondSymlink(dir, path));
	await addExcept(l, [...links, ...repositories]);
	await recordLinks(l, links);
	return repositories.map((path) => Buffer.from(path, "latin1").toString());
}

// `ls-files -t` tags so an entry the working copy leaves out, as a sparse set does.
const SKIPPED = "S";

// The entries of `ls-files -s -t` output: `<tag> <mode> <sha> <stage>\t<path>`.
const indexEntries = (fields: string[]) =>
	fields.map((f) => {
		const tab = f.indexOf("\t");
		const [tag, mode] = f.slice(0, tab).split(" ");
		return { tag, mode, path: f.slice(tab + 1) };
	});

// Each path's `<mtime seconds>:<nanoseconds> <size>`, from `ls-files --debug -z` output.
const indexStats = (out: string) =>
	new Map(
		[
			...out.matchAll(
				/([^\0]+)\0 +ctime: .*\n +mtime: (\d+:\d+)\n.*\n.*\n +size: (\d+)\t.*\n/g,
			),
		].map(([, path = "", mtime, size]) => [path, `${mtime} ${size}`]),
	);

const SECOND_NS = 1_000_000_000n;

// The index holds a size in 32 bits.
const SIZE_LIMIT = 2n ** 32n;

// The file's stat data in the form of `indexStats`. git itself compares whole seconds and rereads a file as new as its
// index, through the filter that this capture turns off.
function statOf(path: string) {
	const s = lstatSync(path, { bigint: true, throwIfNoEntry: false });
	return (
		s &&
		`${s.mtimeNs / SECOND_NS}:${s.mtimeNs % SECOND_NS} ${s.size % SIZE_LIMIT}`
	);
}

const NO_FILTER = new Set(["unspecified", "unset"]);

async function filterManaged(l: IndexGit, entries: DiffEntry[]) {
	if (!entries.length) return [];
	const out = await git(
		[...l.wt, "check-attr", "-z", "--stdin", "filter"],
		l.idx,
		entries.map((e) => `${e.path}\0`).join(""),
	);
	// `<path>`, `filter` and its value, for each path in order. The value is empty for `filter=`.
	const fields = out.split("\0");
	return entries.filter((_, i) => !NO_FILTER.has(fields[i * 3 + 2] ?? ""));
}

// A line of `update-index --index-info`. Mode 0, of a file the base lacks, removes the entry.
const committed = (e: DiffEntry) => `${e.oldMode} ${e.oldSha}\t${e.path}`;

// The entry with its stat data dropped, so `add` reads the file from disk. A new file keeps its entry, or `add` would
// leave out one that git ignores. The later `add` and `update-index` settle the rest.
function unstaged(e: DiffEntry): string[] {
	if (e.mode === GITLINK) return [];
	if (e.status === "A") return [`${e.mode} ${e.sha}\t${e.path}`];
	return e.status === "M" || e.status === "T" ? [committed(e)] : [];
}

// `encoding` is the one the paths in `lines` were read with.
async function setEntries(
	{ wt, idx, signal }: IndexGit,
	lines: string[],
	encoding: "utf8" | "latin1" = "utf8",
) {
	if (lines.length)
		await git(
			[...wt, "update-index", "-z", "--index-info"],
			idx,
			lines.map((line) => `${line}\0`).join(""),
			encoding,
			signal,
		);
}

// The files a patch touches, a rename giving both names.
// @throws if the patch is malformed
async function patchFiles(l: LaneGit, patch: string) {
	// `-z` numstat gives `<added>\t<deleted>\t<path>`, naming only the new path of a rename; `-R` names the old one.
	const read = (...direction: string[]) =>
		nulFields(l, ["apply", ...direction, "--numstat"], patch);
	const fields = [...(await read()), ...(await read("-R"))];
	return [...new Set(fields.map((f) => f.replace(/^\S+\t\S+\t/, "")))];
}

async function applyPatch(l: LaneGit, patch: string, strategy: ApplyStrategy) {
	const mode = strategy === "3way" ? "--3way" : "--index";
	// git apply resolves the patch's paths against the working directory, not the work tree.
	const clean = await git(
		["-C", l.dir, ...l.wt, "apply", mode],
		l.idx,
		patch,
	).then(
		() => true,
		() => false,
	);
	if (clean) return [];
	const unmerged = (await nulFields(l, ["ls-files", "-u"])).map((f) =>
		f.slice(f.indexOf("\t") + 1),
	);
	return unmerged.length ? [...new Set(unmerged)] : patchFiles(l, patch);
}

async function applyChangeset(
	l: LaneGit,
	cs: Changeset,
	strategy: ApplyStrategy,
): Promise<string[]> {
	await stage(l);
	const before = await value([...l.wt, "write-tree"], l.idx);
	const restore = () =>
		git([...l.wt, "read-tree", "--reset", "-u", before], l.idx);
	const conflicts = await applyPatches(l, cs, strategy).catch(async (e) => {
		await restore();
		throw new Error(
			`${l.at}: the changeset cannot be applied: ${e instanceof Error ? e.message : e}`,
		);
	});
	if (conflicts.length && strategy === "clean") await restore();
	return conflicts;
}

async function applyPatches(
	l: LaneGit,
	cs: Changeset,
	strategy: ApplyStrategy,
): Promise<string[]> {
	await git([...l.wt, "cat-file", "-e", `${cs.base}^{commit}`]).catch(() => {
		throw new Error(
			`its base ${cs.base} is not in the store. Pass the changeset of a version sealed from this target`,
		);
	});
	for (const [j, patch] of cs.patches.entries())
		await patchFiles(l, patch).catch(() => {
			throw new Error(
				`patch ${j} is malformed. Pass the changeset of a sealed version`,
			);
		});
	for (const patch of cs.patches) {
		const conflicts = await applyPatch(l, patch, strategy);
		if (conflicts.length) return conflicts;
	}
	return [];
}
