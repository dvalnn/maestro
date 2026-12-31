import { mkdir, mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { instanceKey } from "@maestro/core";
import { ConfigError } from "@maestro/core/config";
import { hostStore } from "@maestro/core/host";
import type {
	ConcertRecord,
	InstanceRecord,
	Records,
} from "@maestro/core/perform";
import {
	BASE_FILE,
	CHANGESET_PORT,
	findPartial,
	HOST_NAME,
	holdingGitDir,
	LANE_PORT,
	MESSAGE_FILE,
	patchFiles,
	targetGitDir,
} from "@maestro/host-repo";
import { type Ir, isPlainObject } from "@maestro/ir";
import {
	type Changes,
	hintLine,
	shellArg,
	shortIds,
	stateWord,
} from "@maestro/render-text/live";
import {
	type Command,
	colorOf,
	type Deps,
	isSet,
	type Options,
	only,
	parse,
	SHARED,
	splitFirst,
	textOf,
	type Values,
	warn,
	without,
} from "./command";
import type { Environment } from "./config";
import {
	artifactRefs,
	CliError,
	EXIT,
	NAME_CONCERT,
	orAbsent,
	paint,
	resolveInstanceName,
	table,
	usageError,
} from "./output";
import {
	artifactsOf,
	composeProblem,
	concertOf,
	instancesInOrder,
	type Located,
	openRecorded,
	openSession,
	overridesOf,
	type Stored,
	withLocated,
} from "./session";

const FIX = "Flags are listed in 'maestro changeset --help'";

// Its output is the diff itself, so it takes no --json.
const CHANGESET_OPTIONS = {
	...SHARED,
	repo: {
		type: "string",
		short: "C",
		arg: "repo",
		desc: "The checkout to work in, a relative path from the current directory (default: show, apply: the concert's target.repo; drop: the config's)",
	},
	node: {
		type: "string",
		arg: "id",
		desc: "show, apply: take this instance's changeset, as 'maestro ls <concert>' prints it, or a unique ending of its id",
	},
	partial: {
		type: "boolean",
		desc: "show, apply: with --node, take the work a failed agent left, not a changeset it made",
	},
	stat: { type: "boolean", desc: "show: print a diffstat, not the diff" },
	summary: {
		type: "boolean",
		desc: "show: print the concert's tour and title, and the files changed",
	},
	commit: {
		type: "boolean",
		desc: "apply: commit the staged change with the changeset's message",
	},
	yes: { type: "boolean", desc: "drop: do not ask before resetting" },
} as const satisfies Options;

type Action = "show" | "apply" | "drop";

// `show` and `apply` read the concert's recorded config, so take no `--preset` or `-c`.
function formOptions(args: readonly string[]): Options {
	const action = splitFirst(CHANGESET_OPTIONS, args).first;
	return action === "show" || action === "apply"
		? without(CHANGESET_OPTIONS, "preset", "config")
		: CHANGESET_OPTIONS;
}

const ACTION_FLAGS: Readonly<Record<Action, readonly string[]>> = {
	show: ["node", "partial", "stat", "summary"],
	apply: ["node", "partial", "commit"],
	drop: ["yes"],
};
const OWN_FLAGS = [...new Set(Object.values(ACTION_FLAGS).flat())];

const isAction = (word: string | undefined): word is Action =>
	word !== undefined && Object.hasOwn(ACTION_FLAGS, word);

function actionOf(word: string | undefined, values: Values): Action {
	if (!isAction(word))
		throw usageError(
			`expected show, apply or drop, got ${word === undefined ? "nothing" : `'${word}'`}`,
			"Run 'maestro changeset --help'",
		);
	const refused = OWN_FLAGS.find(
		(f) => values[f] !== undefined && !ACTION_FLAGS[word].includes(f),
	);
	if (refused !== undefined)
		throw usageError(
			`changeset ${word} takes no --${refused}`,
			`Drop --${refused}`,
		);
	if (isSet(values, "partial") && textOf(values, "node") === undefined)
		throw usageError(
			"--partial needs --node",
			"Pass --node <instance>, a failed agent from 'maestro ls <concert>'",
		);
	if (isSet(values, "stat") && isSet(values, "summary"))
		throw usageError(
			"--stat and --summary do not go together",
			"Drop one of them",
		);
	return word;
}

// The environment is the user's own, so their git config applies.
type Checkout = {
	repo: string;
	env: Environment;
	/** Git config set for each command, as `<key>=<value>`. */
	config?: string;
};

type Ran = { code: number; out: Uint8Array; err: string };

function run(
	{ repo, env, config }: Checkout,
	args: readonly string[],
	stdin?: Uint8Array,
): Ran {
	const set = config === undefined ? [] : ["-c", config];
	const p = Bun.spawnSync(["git", ...set, "-C", repo, ...args], {
		env: { ...env },
		stdin,
	});
	return {
		code: p.exitCode ?? 1,
		out: p.stdout,
		err: p.stderr.toString().trim(),
	};
}

function output(
	checkout: Checkout,
	args: readonly string[],
	stdin?: Uint8Array,
): Uint8Array {
	const ran = run(checkout, args, stdin);
	if (ran.code !== 0)
		throw new CliError(
			`git ${args[0]} failed in ${checkout.repo}: ${ran.err}\nFix what git reports, then run it again`,
		);
	return ran.out;
}

function git(checkout: Checkout, args: readonly string[]): string {
	return new TextDecoder().decode(output(checkout, args)).trimEnd();
}

// Git also reads the objects under `dir`, and writes none there. Quoted, its path may hold a `:`.
function borrowing({ repo, env }: Checkout, dir: string): Checkout {
	const own = env.GIT_ALTERNATE_OBJECT_DIRECTORIES;
	const dirs = [JSON.stringify(dir), ...(own ? [own] : [])].join(":");
	return { repo, env: { ...env, GIT_ALTERNATE_OBJECT_DIRECTORIES: dirs } };
}

type Picked = {
	checkout: Checkout;
	/** The checkout's path, as `-C` or the concert's snapshot names it. */
	repo: string;
	/** The recorded checkout no longer exists. */
	gone: boolean;
	/** The git directory of the target's store, which may hold a base the checkout lacks. */
	storeDir?: string;
	row: ConcertRecord;
	short: string;
	instance: string;
	base: string;
	message?: string;
	patches: string[];
};

const changesetOf = (ir: Ir, instance: InstanceRecord) =>
	artifactRefs(ir, instance.node, instance.outputs ?? {}).find(
		(r) => r.port === CHANGESET_PORT && r.pointer === "",
	)?.ref;

const partialOf = (instance: InstanceRecord) => {
	const partial = instance.enrichment?.partial;
	return typeof partial === "string" ? partial : undefined;
};

function named(
	{ session, store }: Pick<Stored, "session" | "store">,
	row: ConcertRecord,
	node: string,
	partial: boolean,
) {
	const names = new Map(instancesInOrder(store, row).map((i) => [i.name, i]));
	const name = resolveInstanceName(node, names.keys(), row.id);
	const instance = names.get(name);
	if (partial) {
		// A resume deletes the row that names the partial, not the partial.
		const kept =
			instance &&
			(partialOf(instance) ??
				findPartial(
					hostStore(session.dataPaths.root, HOST_NAME),
					row.id,
					name,
				));
		if (!instance || !kept)
			throw new CliError(
				`instance '${name}' of concert ${row.id} kept no partial work\nPick a failed agent from 'maestro ls ${row.id}'`,
			);
		return { instance, dir: kept };
	}
	const ref = instance && changesetOf(row.ir, instance);
	if (!instance || !ref)
		throw new CliError(
			`instance '${name}' of concert ${row.id} made no changeset\nName a changeset node from 'maestro ls ${row.id}'`,
		);
	return { instance, dir: join(artifactsOf(session, row.id), ref.path) };
}

// The changesets `maestro changeset show` can take, the one it takes by default first. Only instances `maestro ls` lists
// are considered; ties settle in record order.
function choices(store: Records, row: ConcertRecord) {
	const result = store.result(row.id);
	const listed = new Map(
		instancesInOrder(store, row).map((i) => [instanceKey(i), i]),
	);
	const ok = store
		.instances(row.id)
		.flatMap((i) => {
			const found = listed.get(instanceKey(i));
			return found ? [found] : [];
		})
		.filter((i) => i.status === "ok")
		.flatMap((instance) => {
			const ref = changesetOf(row.ir, instance);
			return ref ? [{ instance, ref }] : [];
		})
		.sort((a, b) => (a.instance.settledAt ?? 0) - (b.instance.settledAt ?? 0))
		.reverse();
	const isResult = ({ instance: i }: (typeof ok)[number]) =>
		i.node === result?.node && i.expansion === result?.expansion;
	return [...ok.filter(isResult), ...ok.filter((c) => !isResult(c))];
}

const defaultChoice = (store: Records, row: ConcertRecord) =>
	choices(store, row)[0];

type Choice = ReturnType<typeof choices>[number];

const pointerOf = ({ instance, ref }: Choice) => ({
	name: instance.name,
	path: ref.path,
});

export function changesetPointer(store: Records, row: ConcertRecord) {
	const found = defaultChoice(store, row);
	return found && pointerOf(found);
}

async function firstWithChanges(
	candidates: readonly Choice[],
	artifacts: string,
	short: string,
) {
	for (const choice of candidates) {
		// Any node can have a port of this name, so what it holds need not be a changeset.
		const read = await readChangeset(
			join(artifacts, choice.ref.path),
			short,
		).catch(() => undefined);
		if (read) return pointerOf(choice);
	}
	return undefined;
}

export async function keptOf(
	{ session, store }: Pick<Stored, "session" | "store">,
	row: ConcertRecord,
	short: string,
) {
	const artifacts = artifactsOf(session, row.id);
	const partials = instancesInOrder(store, row)
		.filter((i) => partialOf(i) !== undefined)
		.map((i) => i.name);
	const changeset = await firstWithChanges(
		choices(store, row),
		artifacts,
		short,
	);
	return { partials, changeset };
}

export function keptLines(
	{ partials, changeset }: Awaited<ReturnType<typeof keptOf>>,
	short: string,
): string[] {
	const show = (name: string) =>
		`maestro changeset show ${short} --node ${shellArg(name)}`;
	const kept = [
		...partials.map(
			(name) => `Partial work of ${name}: ${show(name)} --partial`,
		),
		...(changeset
			? [`Changeset of ${changeset.name}: ${show(changeset.name)}`]
			: []),
	];
	return [
		...(kept.length
			? kept
			: ["No partial work was saved, and no changeset has changes"]),
		"A resume discards what unfinished steps left in their lanes, saved or not. Take what you need first",
		`Go on from its settled steps and their sealed lane versions: maestro resume ${short}`,
	];
}

/** The lane version that what `changeset apply` takes by default was made from. */
export function earlierWork(
	store: Records,
	row: ConcertRecord,
): string | undefined {
	const found = defaultChoice(store, row);
	if (!found) return undefined;
	const { producer = found.instance } = found.ref;
	const made = store
		.instances(row.id)
		.find((i) => instanceKey(i) === instanceKey(producer));
	const version = made?.inputs?.[LANE_PORT];
	return typeof version === "string" ? version : undefined;
}

function chosen(
	{ session, store }: Pick<Stored, "session" | "store">,
	row: ConcertRecord,
	node?: string,
	partial = false,
) {
	if (node !== undefined) return named({ session, store }, row, node, partial);
	const found = defaultChoice(store, row);
	if (!found)
		throw new CliError(
			`concert ${row.id} made no changeset\nPick a concert that ends in a changeset node, from 'maestro ls'`,
		);
	const dir = join(artifactsOf(session, row.id), found.ref.path);
	return { instance: found.instance, dir };
}

const repoOf = (values: Readonly<Record<string, unknown>>) => {
	const { target } = values;
	const repo = isPlainObject(target) ? target.repo : undefined;
	return typeof repo === "string" ? repo : undefined;
};

const NAMES_REPO = "target.repo=";

const flagRepo = (deps: Deps, values: Values) => {
	const repo = textOf(values, "repo");
	return repo === undefined ? undefined : resolve(deps.cwd, repo);
};

async function checkoutOf(deps: Deps, values: Values): Promise<Checkout> {
	const own = overridesOf(values);
	const repo = flagRepo(deps, values);
	const sugar =
		repo === undefined ? [] : [`${NAMES_REPO}${JSON.stringify(repo)}`];
	const layered = { ...own, config: [...(own.config ?? []), ...sugar] };
	const { config } = await openSession(deps, layered);
	const found = repoOf(config.composed.values);
	if (found === undefined)
		throw usageError("config 'target.repo' is not set", "Pass -C <repo>");
	return { repo: found, env: deps.env };
}

type StoredRead = Pick<Stored, "session" | "store" | "values">;

// The `target.repo` of the concert's snapshot (ADR 0019).
function recordedRepo(
	{ session, store }: StoredRead,
	row: ConcertRecord,
	label: string,
): string {
	const opened = openRecorded(session, store, row);
	if (opened.kind === "does-not-compose")
		throw new CliError(
			`${composeProblem(label, opened.error)}\nPass -C <repo> to name its checkout`,
		);
	if (opened.kind === "predates" || opened.kind === "unreadable")
		throw new CliError(
			`${opened.problem}\nPass -C <repo> to name its checkout`,
		);
	const repo = repoOf(opened.composed.values);
	if (repo === undefined)
		throw new CliError(
			`concert ${label} ran with no target.repo\nPass -C <repo>`,
		);
	return repo;
}

const isDirectory = async (path: string) =>
	(await stat(path).catch(() => undefined))?.isDirectory() === true;

// A checkout `-C` names is never gone: git reports what is wrong with it.
async function checkoutFor(
	stored: StoredRead,
	row: ConcertRecord,
	label: string,
) {
	const { deps } = stored.session;
	const flagged = flagRepo(deps, stored.values);
	const repo = flagged ?? recordedRepo(stored, row, label);
	const gone = flagged === undefined && !(await isDirectory(repo));
	return { checkout: { repo, env: deps.env }, repo, gone };
}

function storeDirOf(
	{ dataPaths }: Located,
	row: ConcertRecord,
	changeset: string,
	goneRepo?: string,
) {
	const store = hostStore(dataPaths.root, HOST_NAME);
	const target = row.facts?.[HOST_NAME]?.target;
	if (typeof target === "string") return targetGitDir(store, target);
	// A resume clears the facts while it starts. The store that holds a partial also holds its base.
	return (
		holdingGitDir(store, changeset) ??
		(goneRepo === undefined ? undefined : targetGitDir(store, goneRepo))
	);
}

async function readChangeset(dir: string, short: string) {
	let base: string;
	let patches: string[];
	let message: string | undefined;
	try {
		base = (await readFile(join(dir, BASE_FILE), "utf8")).trim();
		message = await readFile(join(dir, MESSAGE_FILE), "utf8").catch(
			() => undefined,
		);
		patches = patchFiles(dir).map((f) => join(dir, f));
	} catch {
		throw new CliError(
			`the changeset of ${short} is not at ${dir}\nPerform the concert again, or pick another node with --node`,
		);
	}
	if (patches.length === 0)
		throw new CliError(
			`the changeset of ${short} is empty\nPick another node with --node`,
		);
	return { base, message, patches };
}

async function picked(stored: StoredRead, prefix: string): Promise<Picked> {
	const { session, store, values } = stored;
	const row = concertOf(store, prefix);
	const { instance, dir } = chosen(
		stored,
		row,
		textOf(values, "node"),
		isSet(values, "partial"),
	);
	const short = shortIds(store.ids()).label(row.id, false);
	const changeset = await readChangeset(dir, short);
	const at = await checkoutFor(stored, row, short);
	return {
		...changeset,
		...at,
		storeDir: storeDirOf(session, row, dir, at.gone ? at.repo : undefined),
		row,
		short,
		instance: instance.name,
	};
}

const holds = (checkout: Checkout, base: string) =>
	run(checkout, ["cat-file", "-e", `${base}^{commit}`]).code === 0;

const lentTo = ({ checkout, storeDir }: Picked) =>
	storeDir === undefined
		? checkout
		: borrowing(checkout, join(storeDir, "objects"));

// A read of a gone checkout takes the store alone. `GIT_DIR` satisfies `safe.bareRepository=explicit`, and the base's
// `.gitattributes` stand in for the checkout's.
function readable(p: Picked): Picked {
	const { gone, storeDir, base } = p;
	if (!gone || storeDir === undefined) return p;
	const env = { ...p.checkout.env, GIT_DIR: storeDir, GIT_ATTR_SOURCE: base };
	return { ...p, checkout: { repo: storeDir, env } };
}

function requireCheckout({ gone, repo, short }: Picked) {
	if (gone)
		throw new CliError(
			`the checkout ${repo} of concert ${short} is gone\nPass -C <repo> to name another checkout of it`,
		);
}

const missingBase = ({ base, repo, gone }: Picked) =>
	new CliError(
		gone
			? `base ${base} is neither in the checkout ${repo}, which is gone, nor in maestro's store\nPass -C <repo> to name another checkout of it`
			: `base ${base} is neither in ${repo} nor in maestro's store\nFetch it there, or pass -C <repo>`,
	);

function checked(p: Picked, { session, values }: Stored) {
	const { row, short, instance, base } = p;
	if (!holds(lentTo(p), base)) throw missingBase(p);
	if (row.status !== "ok")
		warn(
			session.deps,
			values,
			`concert ${short} is ${row.status}; this is ${instance}'s changeset, not a delivered result`,
		);
}

const colorFlag = (deps: Deps, values: Values) =>
	colorOf(deps, values).out ? "--color=always" : "--color=never";

const print = (deps: Deps, bytes: Uint8Array) => {
	if (bytes.length > 0) deps.stdoutBytes(bytes);
};

// `body` gets a checkout whose index and new objects are scratch, so the user's stays as it is.
async function reading<T>(p: Picked, body: (p: Picked) => T): Promise<T> {
	const objects = git(p.checkout, [
		"rev-parse",
		"--path-format=absolute",
		"--git-path",
		"objects",
	]);
	const { repo, env } = borrowing(lentTo(p), objects);
	const scratch = await mkdtemp(join(tmpdir(), "maestro-changeset-"));
	const own = {
		GIT_INDEX_FILE: join(scratch, "index"),
		GIT_OBJECT_DIRECTORY: join(scratch, "objects"),
	};
	try {
		await mkdir(own.GIT_OBJECT_DIRECTORY);
		// A split index keeps its shared part in the checkout's git directory.
		const config = "core.splitIndex=false";
		const checkout = { repo, env: { ...env, ...own }, config };
		return body({ ...p, checkout });
	} finally {
		await rm(scratch, { recursive: true, force: true });
	}
}

function treeOf({ checkout, base, patches }: Picked): string {
	git(checkout, ["read-tree", base]);
	for (const patch of patches) git(checkout, ["apply", "--cached", patch]);
	return git(checkout, ["write-tree"]);
}

const diffOf = (p: Picked, tree: string, flags: readonly string[]) =>
	output(p.checkout, ["diff", ...flags, p.base, tree]);

/** `undefined` off a terminal stdout, or when the concert has no changeset or its diff cannot be read. */
export async function changesOf(
	{ session, store }: Pick<Stored, "session" | "store">,
	id: string,
): Promise<Changes | undefined> {
	if (!session.deps.terminal) return undefined;
	try {
		const p = readable(await picked({ session, store, values: {} }, id));
		const stat = await reading(p, (r) => diffOf(r, treeOf(r), ["--numstat"]));
		const rows = new TextDecoder()
			.decode(stat)
			.split("\n")
			.filter(Boolean)
			.map((row) => row.split("\t"));
		const count = (n: string | undefined) => Number(n) || 0;
		return {
			files: rows.length,
			added: rows.reduce((sum, [added]) => sum + count(added), 0),
			removed: rows.reduce((sum, [, removed]) => sum + count(removed), 0),
		};
	} catch (error) {
		if (error instanceof CliError || error instanceof ConfigError)
			return undefined;
		throw error;
	}
}

function headOf(p: Picked, subject: string, store: Records, color: boolean) {
	const id = shortIds(store.ids()).label(p.row.id, color);
	const status = stateWord(p.row.status, color);
	const [sha = "", ...title] = subject.split(" ");
	const base = [paint("yellow", sha, color), ...title].join(" ");
	return `${id} (node ${p.instance}, concert ${status}) on base ${base}`;
}

function shown(stored: Stored, p: Picked) {
	const { session, values } = stored;
	const { deps } = session;
	const tree = treeOf(p);
	const subject = git(p.checkout, ["log", "-1", "--format=%h %s", p.base]);
	const colors = colorOf(deps, values);
	deps.stderr(headOf(p, subject, stored.store, colors.err));
	if (p.message !== undefined) deps.stdout(p.message.trimEnd());
	const color = colorFlag(deps, values);
	if (isSet(values, "summary")) {
		deps.stdout(
			table([
				[paint("dim", "tour", colors.out), orAbsent(p.row.tour, colors.out)],
				[paint("dim", "title", colors.out), orAbsent(p.row.title, colors.out)],
			]),
		);
		print(deps, diffOf(p, tree, [color, "--name-status"]));
	} else {
		const stat = isSet(values, "stat") ? ["--stat"] : [];
		print(deps, diffOf(p, tree, [color, ...stat]));
	}
	return EXIT.ok;
}

const dirty = (checkout: Checkout) =>
	git(checkout, ["status", "--porcelain", "--untracked-files=no"]) !== "";

function refused(p: Picked, patch: string, ran: Ran, deps: Deps): never {
	const name = basename(patch);
	const conflicts = git(p.checkout, ["diff", "--name-only", "--diff-filter=U"]);
	if (conflicts === "")
		throw new CliError(
			`${name} of ${p.short} does not apply in ${p.checkout.repo}: ${ran.err}\nUndo what applied with 'maestro cs drop'`,
		);
	deps.stderr(ran.err);
	throw new CliError(
		`${name} of ${p.short} conflicts in ${p.checkout.repo}\nResolve the conflicts and commit, or 'maestro cs drop'`,
		EXIT.rejected,
	);
}

const COMMIT_MODE = "160000";

// The objects the index names, changed from `HEAD` or in conflict. A submodule's commit is never in its superproject.
function stagedObjects(checkout: Checkout): string[] {
	const lines = (...args: string[]) =>
		git(checkout, args)
			.split("\n")
			.map((line) => line.split(/\s/));
	return [
		...lines("diff", "--cached", "--raw", "--no-abbrev").map(
			([, mode, , id]) => ({ mode, id }),
		),
		...lines("ls-files", "--unmerged").map(([mode, id]) => ({ mode, id })),
	].flatMap(({ mode, id }) =>
		id && !/^0+$/.test(id) && mode !== COMMIT_MODE ? [id] : [],
	);
}

// Git writes no object it can read from a borrowed directory, so the checkout is given those its index names.
function keepStaged(checkout: Checkout, borrowed: Checkout) {
	const ids = new TextEncoder().encode(stagedObjects(borrowed).join("\n"));
	const pack = output(borrowed, ["pack-objects", "--stdout", "-q"], ids);
	output(checkout, ["unpack-objects", "-q"], pack);
}

// A seed that added nothing is a commit of the target, which the checkout holds.
function onSeededWork({ row, checkout }: Picked) {
	const seed = row.facts?.[HOST_NAME]?.seed;
	return typeof seed === "string" && !holds(checkout, seed);
}

// A base only the store holds is borrowed for the three-way merge.
function stage(p: Picked, deps: Deps) {
	const lent = !holds(p.checkout, p.base);
	const checkout = lent ? lentTo(p) : p.checkout;
	try {
		for (const patch of p.patches) {
			const ran = run(checkout, ["apply", "--index", "--3way", patch]);
			if (ran.code !== 0) refused({ ...p, checkout }, patch, ran, deps);
		}
	} finally {
		if (lent) keepStaged(p.checkout, checkout);
	}
}

async function applied(stored: Stored, prefix: string) {
	const { session, values } = stored;
	const { deps } = session;
	const p = await picked(stored, prefix);
	requireCheckout(p);
	checked(p, stored);
	const commit = isSet(values, "commit");
	if (commit && !p.message?.trim())
		throw new CliError(
			`${p.short} has no commit message, so --commit has nothing to commit with\nDrop --commit, or give the changeset a message in the composition`,
		);
	if (dirty(p.checkout))
		throw new CliError(
			`${p.checkout.repo} has uncommitted changes\n${onSeededWork(p) ? "Commit the seeded work first, and do not stash it: the changeset builds on it" : "Commit or stash them first"}`,
		);
	stage(p, deps);
	const color = colorFlag(deps, values);
	print(deps, output(p.checkout, ["diff", color, "--cached", "--stat"]));
	const err = colorOf(deps, values).err;
	const head = `applied ${shortIds(stored.store.ids()).label(p.row.id, err)} (node ${p.instance}, concert ${stateWord(p.row.status, err)})`;
	if (commit) {
		git(p.checkout, ["commit", "-q", "-m", p.message ?? ""]);
		const made = git(p.checkout, ["rev-parse", "--short", "HEAD"]);
		deps.stderr(`${head} and committed it as ${made}`);
		return EXIT.ok;
	}
	const at = git(p.checkout, ["rev-parse", "--short", "HEAD"]);
	deps.stderr(`${head} on ${at}, staged`);
	deps.stderr(hintLine("Next: commit it, or 'maestro cs drop'", err));
	return EXIT.ok;
}

async function confirmed(deps: Deps, yes: boolean, repo: string) {
	if (yes) return true;
	if (!deps.confirm)
		throw usageError(
			"drop asks before it resets, and there is no terminal to ask on",
			"Pass --yes",
		);
	return deps.confirm(`Drop the uncommitted changes in ${repo}?`);
}

async function dropped(deps: Deps, values: Values) {
	const checkout = await checkoutOf(deps, values);
	if (!dirty(checkout)) {
		deps.stderr(`nothing to drop: ${checkout.repo} has no uncommitted changes`);
		return EXIT.ok;
	}
	deps.stderr(git(checkout, ["diff", "HEAD", "--stat"]));
	if (!(await confirmed(deps, isSet(values, "yes"), checkout.repo))) {
		deps.stderr("nothing dropped");
		return EXIT.ok;
	}
	git(checkout, ["reset", "-q", "--hard"]);
	deps.stderr(`dropped the uncommitted changes in ${checkout.repo}`);
	return EXIT.ok;
}

async function changesetRun(args: readonly string[], deps: Deps) {
	const { values, positionals } = parse(formOptions(args), args, FIX);
	const [word, ...rest] = positionals;
	const action = actionOf(word, values);
	if (action === "drop") {
		if (rest.length > 0)
			throw usageError(
				`changeset drop takes no concert, got ${rest.length}`,
				"Drop the concert, and pass -C <repo> for another checkout",
			);
		return dropped(deps, values);
	}
	const prefix = only(rest, "concert", NAME_CONCERT, action);
	return withLocated(deps, async (session, store) => {
		const stored = { session, store, values, json: false };
		if (action === "apply") return applied(stored, prefix);
		const p = readable(await picked(stored, prefix));
		checked(p, stored);
		return reading(p, (r) => shown(stored, r));
	});
}

export const changeset: Command = {
	pages: (args) => splitFirst(CHANGESET_OPTIONS, args).first === "show",
	usage:
		"changeset show|apply <concert> [flags]  (alias: cs)\n       maestro changeset drop [flags]",
	arguments: [["<concert>", "A concert, as 'maestro ls' lists it"]],
	options: CHANGESET_OPTIONS,
	formOptions,
	examples: [
		["What did the concert change?", "maestro changeset show 7f3c2a --stat"],
		[
			"Stage the concert's changeset in a checkout",
			"maestro changeset apply 7f3c2a -C ../app",
		],
		[
			"Take what a failed agent left, from one node instance",
			"maestro changeset apply 7f3c2a --node build --partial",
		],
		["Reset the checkout's uncommitted changes", "maestro changeset drop"],
	],
	execute: changesetRun,
};
