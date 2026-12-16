import {
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	rmSync,
} from "node:fs";
import { dirname, join } from "node:path";
import type { Account } from "../../.maestro/forge";

/** The directory a tree sits in under its commit, so `maestro ls` names a factory concert's workspace after it. */
const TREE_DIR = "maestro-tm";

/** How much of a failed command's output a landing error keeps. */
const OUTPUT_TAIL = 2000;

/** The command that installs a tree's dependencies as its lockfile has them. */
const INSTALL = ["bun", "install", "--frozen-lockfile"];

/** The jj workspace a slice lands in (factory.md, Rules, Landing and PRs). */
export type Landing = {
	/** Brings the commits `origin` gained since the last fetch into the repository. */
	fetch(): Promise<void>;
	/** Each of `paths` whose content differs between commits `from` and `to`. */
	changed(
		from: string,
		to: string,
		paths: readonly string[],
	): Promise<string[]>;
	/**
	 * Creates workspace `name` at `dir` on revision `base`, colocated with git, in place of any a failed landing left
	 * there.
	 */
	open(dir: string, name: string, base: string): Promise<void>;
	/**
	 * Describes the change of the workspace at `dir` as `message` and returns its commit id. The workspace moves to a new
	 * empty change on it, so git sees a clean checkout at the commit, as `maestro cs apply` requires.
	 */
	describe(dir: string, message: string): Promise<string>;
	/** Folds the change of the workspace at `dir` into its parent, described as `message`, and returns its commit id. */
	squash(dir: string, message: string): Promise<string>;
	/**
	 * Re-creates each commit of `onto..head`, oldest first, on commit `onto` in the workspace at `dir`, described as it
	 * is, authored and signed as the account, and returns the new tip's commit id; `"conflicted"` when any copy conflicts.
	 * The workspace moves to a new empty change on the tip, as `describe` leaves it.
	 */
	rebase(
		dir: string,
		head: string,
		onto: string,
	): Promise<{ commit: string } | "conflicted">;
	/**
	 * Re-creates each commit of `onto..head`, oldest first, on commit `onto` in the workspace at `dir` from the patches
	 * the restack concert's changeset at `changeset` holds, one commit for each `apply` patch with the patches that fix
	 * it folded in. Each commit keeps its original description, and its author unless the account made it; all are
	 * signed. Returns the new tip's commit id, and leaves the workspace on a new change on it; `"refused"` when the
	 * changeset does not hold one commit per original, or a commit it creates introduces a conflict marker. `fix` is
	 * what the resolvers changed (`Fix`), given the `rejected` apply steps of the concert.
	 */
	restack(
		dir: string,
		head: string,
		onto: string,
		changeset: string,
		rejected: number,
	): Promise<{ commit: string; fix: Fix } | "refused">;
	/** The commit where commit `head` forked from commit `onto`: their newest common ancestor. */
	mergeBase(head: string, onto: string): Promise<string>;
	/** Whether the revset `onto` holds a commit that is no ancestor of commit `head`, so `head` cannot fast-forward it. */
	behind(head: string, onto: string): Promise<boolean>;
	/** Forgets workspace `name` and removes `dir`. */
	close(dir: string, name: string): Promise<void>;
	/**
	 * The commit `revision` names in the repository.
	 * @throws Error when it names none or more than one.
	 */
	commit(revision: string): Promise<string>;
	/**
	 * A jj workspace of the repository at the commit `revision` names, at `root/<commit>/maestro-tm`, with its dependencies
	 * installed, and returns its directory. It reuses the tree there, installs again to heal a half install, rebuilds a
	 * commit's directory whose tree is no workspace and removes every other tree under `root` except those of the commits in `keep`,
	 * which running concerts perform in; `"all"` keeps every tree.
	 * @throws Error when `revision` names no single commit, or the workspace or its install fails.
	 */
	tree(
		revision: string,
		root: string,
		keep: readonly string[] | "all",
	): Promise<string>;
	/**
	 * Merges commit `head` onto commit `onto` and, when they conflict only in ways a builder can be told, commits the
	 * merge with git's conflict markers left in, `onto` its parent, and returns it; else returns the paths it cannot
	 * tell, uncommitted; undefined when they merge cleanly.
	 * @throws Error when the merge cannot run.
	 */
	conflicts(
		head: string,
		onto: string,
	): Promise<Conflicts | { untold: string[] } | undefined>;
};

/**
 * A conflicting merge's `commit` and its conflicted `paths`: each holds git's markers but those in `deletedOnto`, which
 * `onto` deleted and the merge holds as `head` changed it, and `deletedInHead`, which `head` deleted and it holds as
 * `onto` changed it.
 */
export type Conflicts = {
	commit: string;
	paths: string[];
	deletedOnto: string[];
	deletedInHead: string[];
};

/**
 * The stages of each path in git's `merge-tree -z` conflicted file entries, `<mode> <oid> <stage>\t<path>` each: 1 is
 * the merge base, 2 the merge's first side, 3 its second.
 */
function stagesOf(entries: readonly string[]) {
	const stages = new Map<string, string>();
	for (const entry of entries) {
		const tab = entry.indexOf("\t");
		const path = entry.slice(tab + 1);
		const stage = entry.slice(tab - 1, tab);
		stages.set(path, `${stages.get(path) ?? ""}${stage}`);
	}
	return stages;
}

/**
 * The patch files of the restack changeset at `dir`, grouped by the commit they re-create: a patch the `apply` node
 * wrote starts a group, and a patch a resolver wrote joins the one before. A patch file's subject
 * names the lane version that wrote it, `<concert>.<instance>`, possibly folded onto continuation lines.
 */
function patchGroups(dir: string) {
	const groups: string[][] = [];
	const patches = readdirSync(dir)
		.filter((f) => f.endsWith(".patch"))
		.sort();
	for (const name of patches) {
		const file = join(dir, name);
		const header = /^Subject: (.*(?:\n[ \t].*)*)/m.exec(
			readFileSync(file, "utf8"),
		)?.[1];
		const group = header?.replace(/\s+/g, " ").trim().endsWith("/apply")
			? undefined
			: groups.at(-1);
		if (group) group.push(file);
		else groups.push([file]);
	}
	return groups;
}

/** The most lines (added plus removed) the resolvers of a restack change for the fix to be small. */
const SMALL_FIX_LINES = 20;

/** A line a patch adds that opens or closes a conflict marker. */
const MARKER = /^\+(<{7}|>{7})( |\r?$)/m;

/**
 * What the resolvers of a restack changed: `small` when they changed `SMALL_FIX_LINES` lines or fewer and only files
 * their commit's `apply` patch left conflict markers in, and every rejected apply step has a resolver patch (a conflict
 * with no markers, as a file `main` deleted, or one no resolver fixed, leaves none); their `diff`, and the `files` they
 * changed, which are undefined when a rejected apply step has no resolver patch: the restack is then unfixed, and
 * no list of files stands for what it changed.
 */
export type Fix = { small: boolean; diff: string; files?: string[] };

/** The files `patch` adds a conflict marker to. */
function markedFiles(patch: string) {
	const marked = new Set<string>();
	let path = "";
	for (const line of patch.split("\n")) {
		path = /^diff --git a\/.* b\/(.*)$/.exec(line)?.[1] ?? path;
		if (MARKER.test(line)) marked.add(path);
	}
	return marked;
}

/** Each file `patch` changes with the lines it adds plus removes there, a binary file's being infinite. */
async function changedIn(patch: string) {
	const numstat = await run(dirname(patch), [
		"git",
		"apply",
		"--numstat",
		patch,
	]);
	return numstat
		.split("\n")
		.filter(Boolean)
		.map((row) => {
			const [added = "", removed = "", path = ""] = row.split("\t");
			return [
				path,
				added === "-" ? Infinity : Number(added) + Number(removed),
			] as const;
		});
}

/** The diff of format-patch `text`, without its mail header and, when it has one, its signature. */
function diffOf(text: string) {
	const signed = text.lastIndexOf("\n-- \n");
	return text.slice(
		text.search(/^diff --git /m),
		signed < 0 ? undefined : signed + 1,
	);
}

/** The `Fix` of the resolver patches in `groups`, as `patchGroups` makes them, of a restack with `rejected` apply steps. */
async function fixOf(
	groups: readonly string[][],
	rejected: number,
): Promise<Fix> {
	let lines = 0;
	let stray = false;
	const files = new Set<string>();
	const diffs: string[] = [];
	for (const [apply, ...resolvers] of groups) {
		const marked = markedFiles(apply ? readFileSync(apply, "utf8") : "");
		for (const patch of resolvers) {
			const text = readFileSync(patch, "utf8");
			diffs.push(diffOf(text));
			for (const [path, count] of await changedIn(patch)) {
				lines += count;
				files.add(path);
				stray ||= !marked.has(path);
			}
		}
	}
	const resolved = rejected <= groups.filter((g) => g.length > 1).length;
	return {
		small: lines <= SMALL_FIX_LINES && !stray && resolved,
		diff: diffs.join("\n"),
		files: resolved ? [...files] : undefined,
	};
}

/** The jj fileset naming exactly the file at root-relative `path`. */
const rootFile = (path: string) => `root-file:${JSON.stringify(path)}`;

/** The stdout, the `tail` of the output and the exit code of `command` in `cwd`. */
async function capture(cwd: string, command: string[]) {
	const child = Bun.spawn(command, { cwd, stdout: "pipe", stderr: "pipe" });
	const [out, err, code] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited,
	]);
	return { out, err, tail: `${out}${err}`.trim().slice(-OUTPUT_TAIL), code };
}

/**
 * The stdout of `command` in `cwd` and its exit code, one of `codes`.
 * @throws Error with the tail of its output when it exits with another.
 */
async function exec(cwd: string, command: string[], codes: number[]) {
	const { out, tail, code } = await capture(cwd, command);
	if (!codes.includes(code))
		throw new Error(`${command.join(" ")} exited ${code}:\n${tail}`);
	return { out, code };
}

/**
 * The stdout of `command` in `cwd`.
 * @throws Error with the tail of its output when it exits non-zero.
 */
const run = async (cwd: string, command: string[]) =>
	(await exec(cwd, command, [0])).out;

/**
 * The local bookmark a conflicted merge is committed under for jj to import it, then forgotten, so no ref is left while
 * jj still knows the commit.
 */
const CONFLICTS = "maestro-tm/conflicts";

/**
 * The jj config that leaves a pushed branch rewritable, which jj's default protects as an untracked remote bookmark:
 * a revision squashes into the PR head it was cut at.
 */
const REWRITABLE = 'revset-aliases."immutable_heads()"="trunk() | tags()"';

/**
 * The jj config that makes `account` author and committer of what jj writes, and signs it with the SSH key at
 * `signingKey` when there is one. It rides each command's `--config`, so no jj config file changes.
 */
function identity(account: Account, signingKey?: string) {
	const settings = [
		`user.name=${JSON.stringify(account.name)}`,
		`user.email=${JSON.stringify(account.email)}`,
		...(signingKey
			? [
					'signing.behavior="own"',
					'signing.backend="ssh"',
					`signing.key=${JSON.stringify(signingKey)}`,
				]
			: []),
	];
	return settings.flatMap((setting) => ["--config", setting]);
}

/**
 * The commit `revision` names in the repository at `repo`.
 * @throws Error when it names none or more than one.
 */
async function commitOf(repo: string, revision: string) {
	const commits = (
		await run(repo, [
			"jj",
			"log",
			"-r",
			revision,
			"--no-graph",
			"-T",
			'commit_id ++ "\\n"',
		])
	)
		.split("\n")
		.filter(Boolean);
	const [commit] = commits;
	if (!commit || commits.length > 1)
		throw new Error(`${revision} names ${commits.length} commits, not one`);
	return commit;
}

/** Landing workspaces of the jj repository at `repo`, whose commits `account` authors and, given `signingKey`, signs. */
export function landing(
	repo: string,
	account: Account,
	signingKey?: string,
): Landing {
	const as = identity(account, signingKey);
	const forget = (name: string) =>
		run(repo, ["jj", "workspace", "forget", name]);
	/** Makes the account author of `revision` in the workspace at `dir`, and returns the commit id of its head. */
	const claim = async (dir: string, revision: string) => {
		await run(dir, [
			"jj",
			...as,
			"metaedit",
			"--update-author",
			"-r",
			revision,
		]);
		return (
			await run(dir, [
				"jj",
				"log",
				"-r",
				`heads(${revision})`,
				"--no-graph",
				"-T",
				"commit_id",
			])
		).trim();
	};
	/** The `template` of `revision` in the workspace at `dir`. */
	const show = async (dir: string, revision: string, template: string) =>
		(
			await run(dir, [
				"jj",
				"log",
				"-r",
				revision,
				"--no-graph",
				"-T",
				template,
			])
		).trim();
	/** The revset of the copies in `made`, each `[, original, copy]`, whose original the account authored; a commit someone else pushed keeps its author. */
	const authored = async (dir: string, made: RegExpExecArray[]) => {
		const own: string[] = [];
		for (const [, old = "", copy = ""] of made)
			if ((await show(dir, old, "author.email()")) === account.email)
				own.push(copy);
		return own.join(" | ");
	};
	/** The commit ids of `range` in the workspace at `dir`, oldest first. */
	const commitsOf = async (dir: string, range: string) =>
		(
			await run(dir, [
				"jj",
				"log",
				"--reversed",
				"-r",
				range,
				"--no-graph",
				"-T",
				'commit_id ++ "\\n"',
			])
		)
			.split("\n")
			.filter(Boolean);
	/**
	 * Whether a commit of `range` in the workspace at `dir` adds a conflict marker. `just check` parses no marker in a
	 * file it does not read, so git looks at each commit's own change for an added `<<<<<<<` or `>>>>>>>` line.
	 */
	const hasMarker = async (dir: string, range: string) => {
		for (const made of await commitsOf(dir, range)) {
			const diff = await run(dir, [
				"git",
				"diff",
				"--no-ext-diff",
				"--no-color",
				"-U0",
				`${made}^`,
				made,
			]);
			if (MARKER.test(diff)) return true;
		}
		return false;
	};
	/**
	 * A new change on `parent` in the workspace at `dir` that holds the `patches` and the description of `original`,
	 * and its author unless the account is.
	 */
	const recreate = async (
		dir: string,
		original: string,
		parent: string,
		patches: readonly string[],
	) => {
		const description = await show(dir, original, "description");
		await run(dir, ["jj", ...as, "new", "-m", description, parent]);
		for (const patch of patches) await run(dir, ["git", "apply", patch]);
		if ((await show(dir, original, "author.email()")) === account.email) return;
		const author = await show(
			dir,
			original,
			'author.name() ++ " <" ++ author.email() ++ ">"',
		);
		await run(dir, ["jj", ...as, "metaedit", "--author", author]);
	};
	const open = async (dir: string, name: string, base: string) => {
		await forget(name);
		rmSync(dir, { recursive: true, force: true });
		mkdirSync(dirname(dir), { recursive: true });
		await run(repo, [
			"jj",
			"workspace",
			"add",
			"--colocate",
			"--name",
			name,
			"-r",
			base,
			dir,
		]);
	};
	const close = async (dir: string, name: string) => {
		await forget(name);
		rmSync(dir, { recursive: true, force: true });
	};
	/** The name of the workspace of the tree of `commit`, apart from `tree-<commit>`, a tree made before `TREE_DIR`. */
	const treeName = (commit: string) => `${TREE_DIR}-${commit.slice(0, 12)}`;
	return {
		fetch: async () => {
			await run(repo, ["jj", "git", "fetch", "--remote", "origin"]);
		},
		changed: async (from, to, paths) =>
			paths.length
				? (
						await run(repo, [
							"jj",
							"diff",
							"--from",
							from,
							"--to",
							to,
							"--name-only",
							...paths.map(rootFile),
						])
					)
						.split("\n")
						.filter(Boolean)
				: [],
		open,
		describe: async (dir, message) => {
			await run(dir, ["jj", ...as, "describe", "-m", message]);
			await run(dir, ["jj", ...as, "new"]);
			return claim(dir, "@-");
		},
		squash: async (dir, message) => {
			await run(dir, [
				"jj",
				"--config",
				REWRITABLE,
				...as,
				"squash",
				"-m",
				message,
			]);
			return claim(dir, "@-");
		},
		rebase: async (dir, head, onto) => {
			// jj reports each copy on stderr, oldest first: `Duplicated <commit> as <change> <commit> <subject>`.
			const copy = await capture(dir, [
				"jj",
				...as,
				"duplicate",
				"-r",
				`${onto}..${head}`,
				"--onto",
				onto,
			]);
			const made = [...copy.err.matchAll(/Duplicated (\w+) as (\w+)/g)];
			if (copy.code !== 0 || !made.length)
				throw new Error(`jj duplicate exited ${copy.code}:\n${copy.tail}`);
			const copies = made.map((m) => m[2]).join(" | ");
			if (await show(dir, `conflicts() & (${copies})`, "commit_id"))
				return "conflicted";
			const own = await authored(dir, made);
			if (own)
				await run(dir, ["jj", ...as, "metaedit", "--update-author", "-r", own]);
			// `signing.behavior="own"` leaves a copy that keeps another author unsigned, which signed `main` refuses.
			if (signingKey) await run(dir, ["jj", ...as, "sign", "-r", copies]);
			const commit = await show(dir, `heads(${copies})`, "commit_id");
			await run(dir, ["jj", ...as, "new", commit]);
			return { commit };
		},
		restack: async (dir, head, onto, changeset, rejected) => {
			const groups = patchGroups(changeset);
			const originals = await commitsOf(dir, `${onto}..${head}`);
			if (originals.length !== groups.length) return "refused";
			let parent = onto;
			for (const [i, original] of originals.entries()) {
				await recreate(dir, original, parent, groups[i] ?? []);
				parent = "@";
			}
			await run(dir, ["jj", ...as, "new"]);
			// `signing.behavior="own"` leaves a commit that keeps another author unsigned, which signed `main` refuses.
			if (signingKey)
				await run(dir, ["jj", ...as, "sign", "-r", `${onto}..@-`]);
			if (await hasMarker(dir, `${onto}..@-`)) return "refused";
			return {
				commit: await show(dir, "@-", "commit_id"),
				fix: await fixOf(groups, rejected),
			};
		},
		behind: async (head, onto) =>
			(
				await run(repo, [
					"jj",
					"log",
					"-r",
					`${onto} ~ ::${head}`,
					"--no-graph",
					"-T",
					"commit_id",
				])
			).trim() !== "",
		mergeBase: (head, onto) => commitOf(repo, `fork_point(${head} | ${onto})`),
		close,
		commit: (revision) => commitOf(repo, revision),
		tree: async (revision, root, keep) => {
			const commit = await commitOf(repo, revision);
			const dir = join(root, commit, TREE_DIR);
			mkdirSync(root, { recursive: true });
			for (const other of readdirSync(root).filter(
				(n) => n !== commit && keep !== "all" && !keep.includes(n),
			))
				await close(join(root, other), treeName(other));
			if (!existsSync(join(dir, ".jj"))) {
				// Clears the commit's whole directory: a half tree, or a tree made before `TREE_DIR` unless a running
				// concert still performs in it.
				const parent = join(root, commit);
				const held =
					existsSync(join(parent, ".jj")) &&
					(keep === "all" || keep.includes(commit));
				if (!held) rmSync(parent, { recursive: true, force: true });
				await open(dir, treeName(commit), commit);
			}
			await run(dir, INSTALL);
			return dir;
		},
		conflicts: async (head, onto) => {
			// git's merge exits 1 on a conflict, writing the tree with the markers in.
			const merged = await exec(
				repo,
				[
					"git",
					"merge-tree",
					"--write-tree",
					"-z",
					"--no-messages",
					onto,
					head,
				],
				[0, 1],
			);
			if (merged.code === 0) return undefined;
			const [tree = "", ...entries] = merged.out.split("\0").filter(Boolean);
			const stages = stagesOf(entries);
			const paths = [...stages.keys()];
			// Only a text file both sides changed holds markers; a binary one holds the first side's version.
			const marked = (
				await exec(
					repo,
					[
						"git",
						"--literal-pathspecs",
						"grep",
						"-lzIE",
						"-e",
						"^<{7,} ",
						tree,
						"--",
						...paths,
					],
					[0, 1],
				)
			).out
				.split("\0")
				.filter(Boolean)
				.map((p) => p.slice(tree.length + 1));
			const deletedOnto = paths.filter((p) => stages.get(p) === "13");
			const deletedInHead = paths.filter((p) => stages.get(p) === "12");
			const untold = paths.filter(
				(p) =>
					!marked.includes(p) &&
					!deletedOnto.includes(p) &&
					!deletedInHead.includes(p),
			);
			if (untold.length) return { untold };
			const commit = (
				await run(repo, [
					"git",
					"-c",
					`user.name=${account.name}`,
					"-c",
					`user.email=${account.email}`,
					"commit-tree",
					tree,
					"-p",
					onto,
					"-m",
					`Merge ${head} onto ${onto}`,
				])
			).trim();
			await run(repo, ["git", "update-ref", `refs/heads/${CONFLICTS}`, commit]);
			await run(repo, ["jj", "bookmark", "forget", CONFLICTS]);
			return { commit, paths, deletedOnto, deletedInHead };
		},
	};
}
