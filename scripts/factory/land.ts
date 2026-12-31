import {
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	rmSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { mailDiff } from "@maestro/classics";
import type { Account } from "../../.maestro/forge";

// The directory a tree sits in under its commit, so `maestro ls` names a factory concert's workspace after it.
const TREE_DIR = "maestro-tm";

const OUTPUT_TAIL = 2000;

const INSTALL = ["bun", "install", "--frozen-lockfile"];

/** The jj workspace a slice lands in (factory.md, Rules, Landing and PRs). */
export type Landing = {
	fetch(): Promise<void>;
	diff(commit: string): Promise<string>;
	/** The file at `revision`; absent when the revision has no such path. */
	source(revision: string, path: string): Promise<string | undefined>;
	changed(
		from: string,
		to: string,
		paths: readonly string[],
	): Promise<string[]>;
	/** In place of any workspace a failed landing left there. */
	open(dir: string, name: string, base: string): Promise<void>;
	/**
	 * The workspace moves to a new empty change, so git sees a clean checkout at the commit, as `maestro cs apply`
	 * requires.
	 */
	describe(dir: string, message: string): Promise<string>;
	description(dir: string, revision: string): Promise<string>;
	/** Whether the account authored `commit` and its `Refs` line names `issue`. */
	isOwn(commit: string, issue: number): Promise<boolean>;
	squash(dir: string, message: string): Promise<string>;
	/**
	 * Authored and signed as the account; `"conflicted"` when any copy conflicts. Leaves the workspace on a new empty
	 * change, as `describe` does.
	 */
	rebase(
		dir: string,
		head: string,
		onto: string,
	): Promise<{ commit: string } | "conflicted">;
	/**
	 * One commit per `apply` patch, its fix patches folded in; each keeps its original description and author, unless the
	 * account made it. `"refused"` when the changeset does not hold one commit per original, or a commit introduces a
	 * conflict marker.
	 */
	restack(
		dir: string,
		head: string,
		onto: string,
		changeset: string,
		rejected: number,
	): Promise<{ commit: string; fix: Fix } | "refused">;
	mergeBase(head: string, onto: string): Promise<string>;
	/** Whether the revset `onto` holds a commit that is no ancestor of commit `head`, so `head` cannot fast-forward it. */
	behind(head: string, onto: string): Promise<boolean>;
	close(dir: string, name: string): Promise<void>;
	commit(revision: string): Promise<string>;
	/**
	 * Installs again to heal a half install, and removes every other tree under `root` except those of the commits in
	 * `keep`, which running concerts perform in; `"all"` keeps every tree.
	 */
	tree(
		revision: string,
		root: string,
		keep: readonly string[] | "all",
	): Promise<string>;
	/**
	 * Commits the merge with git's conflict markers left in when they conflict only in ways a builder can be told, else
	 * returns the paths it cannot tell, uncommitted; undefined when they merge cleanly.
	 */
	conflicts(
		head: string,
		onto: string,
	): Promise<Conflicts | { untold: string[] } | undefined>;
};

/**
 * Each path holds git's markers, but those in `deletedOnto` (`onto` deleted it, the merge holds `head`'s change) and
 * `deletedInHead`.
 */
export type Conflicts = {
	commit: string;
	paths: string[];
	deletedOnto: string[];
	deletedInHead: string[];
};

// The stages of each path in git's `merge-tree -z` conflicted file entries, `<mode> <oid> <stage>\t<path>` each: 1 is
// the merge base, 2 the merge's first side, 3 its second.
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

// A patch the `apply` node wrote starts a group, and a patch a resolver wrote joins the one before. A patch's subject
// names the lane version that wrote it, `<concert>.<instance>`, possibly folded onto continuation lines.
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

// Added plus removed lines.
const SMALL_FIX_LINES = 20;

const MARKER = /^\+(<{7}|>{7})( |\r?$)/m;

/**
 * `small`: at most `SMALL_FIX_LINES` changed, only in files the `apply` patch left conflict markers in, every rejected
 * step resolved. `files` is undefined when a rejected apply step has no resolver patch.
 */
export type Fix = { small: boolean; diff: string; files?: string[] };

function markedFiles(patch: string) {
	const marked = new Set<string>();
	let path = "";
	for (const line of patch.split("\n")) {
		path = /^diff --git a\/.* b\/(.*)$/.exec(line)?.[1] ?? path;
		if (MARKER.test(line)) marked.add(path);
	}
	return marked;
}

// A binary file counts as infinite lines.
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
			diffs.push(mailDiff(text));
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

const rootFile = (path: string) => `root-file:${JSON.stringify(path)}`;

// Pins colour off on every jj command, so a template read does not depend on the operator's `ui.color`.
const NO_COLOR = ["--color", "never"];

async function capture(
	cwd: string,
	[program, ...args]: string[],
	env?: Record<string, string | undefined>,
) {
	const command = [
		program ?? "",
		...(program === "jj" ? NO_COLOR : []),
		...args,
	];
	const child = Bun.spawn(command, {
		cwd,
		env: { ...process.env, ...env },
		stdout: "pipe",
		stderr: "pipe",
	});
	const [out, err, code] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited,
	]);
	return { out, err, tail: `${out}${err}`.trim().slice(-OUTPUT_TAIL), code };
}

async function exec(
	cwd: string,
	command: string[],
	codes: number[],
	env?: Record<string, string | undefined>,
) {
	const { out, tail, code } = await capture(cwd, command, env);
	if (!codes.includes(code))
		throw new Error(`${command.join(" ")} exited ${code}:\n${tail}`);
	return { out, code };
}

export const run = async (
	cwd: string,
	command: string[],
	env?: Record<string, string | undefined>,
) => (await exec(cwd, command, [0], env)).out;

// The local bookmark a conflicted merge is committed under for jj to import it, then forgotten, so no ref is left while
// jj still knows the commit.
const CONFLICTS = "maestro-tm/conflicts";

// Leaves a pushed branch rewritable, which jj's default protects as an untracked remote bookmark: a revision squashes
// into the PR head it was cut at.
const REWRITABLE = 'revset-aliases."immutable_heads()"="trunk() | tags()"';

// It rides each command's `--config`, so no jj config file changes.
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

export function landing(
	repo: string,
	account: Account,
	signingKey?: string,
): Landing {
	const as = identity(account, signingKey);
	const forget = (name: string) =>
		run(repo, ["jj", "workspace", "forget", name]);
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
	// `just check` parses no marker in a file it does not read, so git looks at each commit's own change.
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
	// Apart from `tree-<commit>`, the name of a tree made before `TREE_DIR`.
	const treeName = (commit: string) => `${TREE_DIR}-${commit.slice(0, 12)}`;
	return {
		fetch: async () => {
			await run(repo, ["jj", "git", "fetch", "--remote", "origin"]);
		},
		diff: async (commit) =>
			(await run(repo, ["jj", "diff", "-r", commit, "--git"])).trimEnd(),
		source: async (revision, path) => {
			const shown = await capture(repo, [
				"jj",
				"file",
				"show",
				"-r",
				revision,
				rootFile(path),
			]);
			if (shown.code === 0) return shown.out;
			if (shown.err.includes("No such path")) return undefined;
			throw new Error(
				`jj file show ${path} exited ${shown.code}:\n${shown.tail}`,
			);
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
		description: (dir, revision) => show(dir, revision, "description"),
		isOwn: async (commit, issue) => {
			const [author, ...description] = (
				await show(repo, commit, 'author.email() ++ "\\n" ++ description')
			).split("\n");
			return (
				author === account.email &&
				new RegExp(`^Refs:.*#${issue}\\b`, "m").test(description.join("\n"))
			);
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
			// The copies land between `onto` and this workspace's `@`, so `onto..@-` names them whatever other workspaces do.
			await run(dir, ["jj", ...as, "new", onto]);
			await run(dir, [
				"jj",
				...as,
				"duplicate",
				"-r",
				`${onto}..${head}`,
				"--insert-before",
				"@",
			]);
			const copies = `${onto}..@-`;
			if (await show(dir, `conflicts() & (${copies})`, "commit_id"))
				return "conflicted";
			// A copy keeps its original's author, so the account's own copies are the ones it authors.
			const own = `${copies} & author_email(exact:${JSON.stringify(account.email)})`;
			if (await show(dir, own, "commit_id"))
				await run(dir, ["jj", ...as, "metaedit", "--update-author", "-r", own]);
			// `signing.behavior="own"` leaves a copy that keeps another author unsigned, which signed `main` refuses.
			if (signingKey) await run(dir, ["jj", ...as, "sign", "-r", copies]);
			return { commit: await show(dir, "@-", "commit_id") };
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
