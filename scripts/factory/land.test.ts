import { expect, test } from "bun:test";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Account } from "../../.maestro/forge";
import { landing } from "./land";

const account: Account = {
	login: "maestro-tm",
	name: "Tour Manager",
	email: "tm@forge.example",
};
const owner = {
	JJ_USER: "Owner",
	JJ_EMAIL: "owner@example.com",
	JJ_CONFIG: "",
};

const jj = (cwd: string, ...args: string[]) => {
	const run = Bun.spawnSync(["jj", ...args], {
		cwd,
		env: { ...process.env, ...owner },
	});
	if (run.exitCode !== 0) throw new Error(run.stderr.toString());
	return run.stdout.toString().trim();
};

// A jj repository whose commits `feat` and, on it, `top` are an owner's, with `main` beneath them.
function repository() {
	const dir = mkdtempSync(join(tmpdir(), "factory-land-"));
	jj(dir, "git", "init");
	writeFileSync(join(dir, "a"), "a\n");
	jj(dir, "commit", "-m", "base");
	jj(dir, "bookmark", "create", "main", "-r", "@-");
	writeFileSync(join(dir, "b"), "b\n");
	jj(dir, "commit", "-m", "feat");
	writeFileSync(join(dir, "c"), "c\n");
	jj(dir, "commit", "-m", "fix");
	const top = jj(dir, "log", "-r", "@-", "--no-graph", "-T", "commit_id");
	return { dir, top };
}

const who = (dir: string, revision: string) =>
	jj(
		dir,
		"log",
		"-r",
		revision,
		"--no-graph",
		"-T",
		'author.name() ++ "|" ++ author.email() ++ "|" ++ committer.name() ++ "|" ++ committer.email() ++ "|" ++ if(signature, "signed", "unsigned")',
	);
const WHO = "Tour Manager|tm@forge.example|Tour Manager|tm@forge.example";

function keyFile() {
	const path = join(mkdtempSync(join(tmpdir(), "factory-key-")), "key");
	const made = Bun.spawnSync(["ssh-keygen", "-q", "-N", "", "-f", path]);
	if (made.exitCode !== 0) throw new Error(made.stderr.toString());
	return path;
}

test("a described commit carries the account as author and committer, unsigned without a key", async () => {
	const { dir } = repository();
	const lands = landing(dir, account);
	const described = await lands.describe(dir, "feat: x");
	expect(who(dir, described)).toBe(`${WHO}|unsigned`);
});

test("a described commit and a rebase read their commit ids whole while the jj config colours always", async () => {
	const { dir, top } = repository();
	jj(dir, "config", "set", "--repo", "ui.color", "always");
	jj(dir, "new", "main");
	jj(dir, "commit", "-m", "moved");
	jj(dir, "bookmark", "set", "main", "-r", "@-");
	const lands = landing(dir, account);
	const work = join(mkdtempSync(join(tmpdir(), "factory-color-")), "ws");
	await lands.open(work, "ws", "main");
	const rebased = await lands.rebase(work, top, "main");
	if (rebased === "conflicted") throw new Error("the range conflicted");
	expect(rebased.commit).toMatch(/^[0-9a-f]{40}$/);
	expect(await lands.describe(work, "feat: x")).toMatch(/^[0-9a-f]{40}$/);
});

test("a described commit leaves git a clean checkout, which maestro cs apply accepts, and writes after it squash into it", async () => {
	const { dir } = repository();
	const lands = landing(dir, account);
	writeFileSync(join(dir, "d"), "d\n");
	const described = await lands.describe(dir, "feat: x");
	const status = () =>
		Bun.spawnSync(["git", "status", "--porcelain"], { cwd: dir })
			.stdout.toString()
			.trim();
	expect(status()).toBe("");
	writeFileSync(join(dir, "e"), "e\n");
	const squashed = await lands.squash(dir, "feat: x");
	expect(jj(dir, "file", "list", "-r", squashed)).toBe("a\nb\nc\nd\ne");
	expect(squashed).not.toBe(described);
	expect(status()).toBe("");
});

test("a squash folds the change into its parent, even a pushed branch head, described anew and the account's", async () => {
	const { dir, top } = repository();
	const remote = mkdtempSync(join(tmpdir(), "factory-remote-"));
	Bun.spawnSync(["git", "init", "--bare", "-q", remote]);
	jj(dir, "git", "remote", "add", "origin", remote);
	jj(dir, "bookmark", "create", "pr", "-r", "@-");
	jj(dir, "git", "push", "--bookmark", "pr");
	jj(dir, "bookmark", "untrack", "pr@origin");
	jj(dir, "bookmark", "forget", "pr");
	writeFileSync(join(dir, "d"), "d\n");
	const squashed = await landing(dir, account).squash(dir, "feat: y");
	expect(
		jj(
			dir,
			"log",
			"-r",
			"main..@-",
			"--no-graph",
			"-T",
			'description.first_line() ++ "\n"',
		),
	).toBe("feat: y\nfeat");
	expect(jj(dir, "file", "list", "-r", squashed)).toBe("a\nb\nc\nd");
	expect(who(dir, squashed)).toBe(`${WHO}|unsigned`);
	expect(squashed).not.toBe(top);
});

test("a landed commit outlives its forgotten workspace and a fetch, and a workspace reopened on it pushes it", async () => {
	const { dir } = repository();
	const remote = mkdtempSync(join(tmpdir(), "factory-remote-"));
	Bun.spawnSync(["git", "init", "--bare", "-q", remote]);
	jj(dir, "git", "remote", "add", "origin", remote);
	jj(dir, "git", "push", "--remote", "origin", "--bookmark", "main");
	const lands = landing(dir, account);
	const work = join(mkdtempSync(join(tmpdir(), "factory-ws-")), "i7");
	await lands.open(work, "factory-i7", "main");
	writeFileSync(join(work, "d"), "d\n");
	const described = await lands.describe(work, "feat: x");
	await lands.close(work, "factory-i7");
	await lands.fetch();
	expect(await lands.commit(described)).toBe(described);
	expect(
		jj(
			dir,
			"log",
			"--no-graph",
			"-T",
			"commit_id",
			"-r",
			`${described} & ::visible_heads()`,
		),
	).toBe(described);
	await lands.open(work, "factory-i7", described);
	const pushed = Bun.spawnSync(
		["git", "push", remote, `${described}:refs/heads/maestro-tm/i7`],
		{ cwd: work },
	);
	expect(pushed.exitCode).toBe(0);
	const head = Bun.spawnSync(["git", "rev-parse", "maestro-tm/i7"], {
		cwd: remote,
	});
	expect(head.stdout.toString().trim()).toBe(described);
});

test("with a signing key set, a described commit is signed", async () => {
	const { dir } = repository();
	const lands = landing(dir, account, keyFile());
	const described = await lands.describe(dir, "feat: x");
	expect(who(dir, described)).toBe(`${WHO}|signed`);
});

test("a fetch brings the commits origin gained into the repository", async () => {
	const origin = mkdtempSync(join(tmpdir(), "factory-origin-"));
	jj(origin, "git", "init");
	writeFileSync(join(origin, "a"), "a\n");
	jj(origin, "commit", "-m", "base");
	jj(origin, "bookmark", "create", "main", "-r", "@-");
	const dir = mkdtempSync(join(tmpdir(), "factory-clone-"));
	jj(dir, "git", "clone", origin, dir);
	const lands = landing(dir, account);
	writeFileSync(join(origin, "b"), "b\n");
	jj(origin, "commit", "-m", "merged");
	jj(origin, "bookmark", "set", "main", "-r", "@-");
	const tip = jj(origin, "log", "-r", "main", "--no-graph", "-T", "commit_id");
	expect(() => jj(dir, "log", "-r", tip)).toThrow();
	await lands.fetch();
	expect(jj(dir, "log", "-r", tip, "--no-graph", "-T", "commit_id")).toBe(tip);
});

test("behind tells a head main is no ancestor of, mergeBase where they forked, and rebase re-creates each commit past main on it, as the signing account, leaving the workspace on a new change, and says when one conflicts", async () => {
	const made = repository();
	const base = jj(
		made.dir,
		"log",
		"-r",
		"main",
		"--no-graph",
		"-T",
		"commit_id",
	);
	// The account made the first commit of the range, an owner pushed the second by hand.
	const feat0 = jj(
		made.dir,
		"log",
		"-r",
		`${made.top}-`,
		"--no-graph",
		"-T",
		"commit_id",
	);
	Bun.spawnSync(["jj", "metaedit", "--update-author", "-r", feat0], {
		cwd: made.dir,
		env: {
			...process.env,
			JJ_USER: account.name,
			JJ_EMAIL: account.email,
			JJ_CONFIG: "",
		},
	});
	const { dir } = made;
	const top = jj(dir, "log", "-r", "@-", "--no-graph", "-T", "commit_id");
	const feat = jj(dir, "log", "-r", `${top}-`, "--no-graph", "-T", "commit_id");
	const lands = landing(dir, account, keyFile());
	expect(await lands.behind(top, base)).toBe(false);
	expect(await lands.mergeBase(top, base)).toBe(base);
	jj(dir, "new", base);
	writeFileSync(join(dir, "m"), "m\n");
	jj(dir, "commit", "-m", "moved");
	jj(dir, "bookmark", "set", "main", "-r", "@-");
	const moved = jj(dir, "log", "-r", "main", "--no-graph", "-T", "commit_id");
	expect(await lands.behind(top, moved)).toBe(true);
	expect(await lands.mergeBase(top, moved)).toBe(base);
	// A revset names the parents of a commit: `top`'s is `feat`, which `moved` lacks, and `feat`'s is `base`, which it
	// has.
	expect(await lands.behind(moved, `${top}-`)).toBe(true);
	expect(await lands.behind(moved, `${feat}-`)).toBe(false);
	const work = join(mkdtempSync(join(tmpdir(), "factory-rebase-")), "ws");
	await lands.open(work, "ws", moved);
	const rebased = await lands.rebase(work, top, moved);
	if (rebased === "conflicted") throw new Error("the range conflicted");
	const { commit } = rebased;
	const log = (revision: string, template: string) =>
		jj(work, "log", "-r", revision, "--no-graph", "-T", template);
	expect(log(`${commit}--`, "commit_id")).toBe(moved);
	expect(jj(work, "file", "list", "-r", commit)).toBe("a\nb\nc\nm");
	expect(log(`${commit}-|${commit}`, 'description.first_line() ++ " "')).toBe(
		"fix feat",
	);
	expect(who(work, `${commit}-`)).toBe(`${WHO}|signed`);
	expect(who(work, commit)).toStartWith("Owner|owner@example.com|");
	expect(who(work, commit)).toEndWith("|signed");
	expect(jj(work, "log", "-r", "@-", "--no-graph", "-T", "commit_id")).toBe(
		commit,
	);
	expect(
		Bun.spawnSync(["git", "status", "--porcelain"], { cwd: work })
			.stdout.toString()
			.trim(),
	).toBe("");
	// Main gains a `c` the range's second commit clashes with.
	jj(dir, "new", moved);
	writeFileSync(join(dir, "c"), "other\n");
	jj(dir, "commit", "-m", "clash");
	jj(dir, "bookmark", "set", "main", "-r", "@-");
	const clash = jj(dir, "log", "-r", "main", "--no-graph", "-T", "commit_id");
	await lands.open(work, "ws", clash);
	expect(await lands.rebase(work, top, clash)).toBe("conflicted");
});

// Each patch is a git commit named as its lane version is, so format-patch writes its subject as the real one is.
function restackChangeset(
	resolved: Record<string, string> | false = { c: "c\n" },
	{ markers = true, first = false, signed = true, dash = false } = {},
) {
	const git = mkdtempSync(join(tmpdir(), "factory-patches-"));
	const run = (...args: string[]) => {
		const done = Bun.spawnSync(["git", ...args], {
			cwd: git,
			env: {
				...process.env,
				GIT_AUTHOR_NAME: "maestro",
				GIT_AUTHOR_EMAIL: "m@localhost",
				GIT_COMMITTER_NAME: "maestro",
				GIT_COMMITTER_EMAIL: "m@localhost",
			},
		});
		if (done.exitCode !== 0) throw new Error(done.stderr.toString());
	};
	run("init", "-q", "-b", "main");
	writeFileSync(join(git, "a"), "a\n");
	run("add", ".");
	run("commit", "-qm", "base");
	run("checkout", "-qb", "stack");
	const steps: [Record<string, string>, string][] = [
		// A setext underline of seven `=` is no conflict marker.
		[
			{ b: first ? "<<<<<<< a\nb\n=======\n>>>>>>> b\n" : "b\n=======\n" },
			"run.fold[0]/first/apply",
		],
		...(first
			? [
					[{ b: "b\n" }, "run.fold[0]/first/resolve"] satisfies [
						Record<string, string>,
						string,
					],
				]
			: []),
		// A long subject is folded onto a continuation line, which is where `/apply` then ends.
		[
			{
				c: markers
					? `<<<<<<< a\nc\n=======\n>>>>>>> b\n${dash ? "- \n" : ""}`
					: "c\n",
				e: "e\n",
			},
			`${"long-".repeat(15)}run.fold[1]/step/apply`,
		],
		...(resolved
			? [
					[resolved, "run.fold[1]/step/resolve"] satisfies [
						Record<string, string>,
						string,
					],
				]
			: []),
	];
	for (const [files, version] of steps) {
		for (const [file, text] of Object.entries(files))
			writeFileSync(join(git, file), text);
		run("add", ".");
		run("commit", "-qm", version);
	}
	const dir = mkdtempSync(join(tmpdir(), "factory-changeset-"));
	run(
		"format-patch",
		"-q",
		...(signed ? [] : ["--no-signature"]),
		"-o",
		dir,
		"main",
	);
	return dir;
}

test("restack re-creates each commit past main from the changeset's patches, a resolver's folded into the commit it follows, with its description, the account's authorship and its signature, and refuses patches that map to no such commits or leave a conflict marker", async () => {
	const made = repository();
	const { dir } = made;
	const feat = jj(dir, "log", "-r", "@--", "--no-graph", "-T", "commit_id");
	const base = jj(dir, "log", "-r", "main", "--no-graph", "-T", "commit_id");
	Bun.spawnSync(["jj", "metaedit", "--update-author", "-r", feat], {
		cwd: dir,
		env: {
			...process.env,
			JJ_USER: account.name,
			JJ_EMAIL: account.email,
			JJ_CONFIG: "",
		},
	});
	const top = jj(dir, "log", "-r", "@-", "--no-graph", "-T", "commit_id");
	jj(dir, "new", base);
	writeFileSync(join(dir, "m"), "m\n");
	jj(dir, "commit", "-m", "moved");
	jj(dir, "bookmark", "set", "main", "-r", "@-");
	const moved = jj(dir, "log", "-r", "main", "--no-graph", "-T", "commit_id");
	const lands = landing(dir, account, keyFile());
	const work = join(mkdtempSync(join(tmpdir(), "factory-restack-")), "ws");
	await lands.open(work, "ws", moved);
	const changeset = restackChangeset();
	const log = (revision: string, template: string) =>
		jj(work, "log", "-r", revision, "--no-graph", "-T", template);
	const head = log("@", "commit_id");
	const lone = mkdtempSync(join(tmpdir(), "factory-changeset-"));
	writeFileSync(
		join(lone, "0001.patch"),
		"Subject: [PATCH] run.fold[0]/first/apply\n",
	);
	expect(await lands.restack(work, top, moved, lone, 0)).toBe("refused");
	expect(log("@", "commit_id")).toBe(head);

	const stacked = await lands.restack(work, top, moved, changeset, 1);
	if (stacked === "refused") throw new Error("the patches did not map");
	const { commit } = stacked;
	// The fix is the resolver's diff alone, without the mail header and signature.
	expect(stacked.fix.diff).toStartWith("diff --git a/c b/c");
	expect(stacked.fix.diff).toEndWith("->>>>>>> b\n");
	expect(log(`${commit}--`, "commit_id")).toBe(moved);
	expect(log(`${commit}-|${commit}`, 'description.first_line() ++ " "')).toBe(
		"fix feat",
	);
	expect(jj(work, "file", "list", "-r", `${commit}-`)).toBe("a\nb\nm");
	expect(jj(work, "file", "list", "-r", commit)).toBe("a\nb\nc\ne\nm");
	expect(jj(work, "file", "show", "-r", commit, "c")).toBe("c");
	expect(who(work, `${commit}-`)).toBe(`${WHO}|signed`);
	expect(who(work, commit)).toStartWith("Owner|owner@example.com|");
	expect(who(work, commit)).toEndWith("|signed");
	expect(log("@-", "commit_id")).toBe(commit);
	const marked = join(mkdtempSync(join(tmpdir(), "factory-restack-")), "ws");
	await lands.open(marked, "marked", moved);
	expect(
		await lands.restack(marked, top, moved, restackChangeset(false), 1),
	).toBe("refused");
	// The resolver's fix is small up to 20 lines added plus removed, in the files its commit's apply patch left markers
	// in only, and when no rejected apply step lacks a resolver patch.
	const lines = (n: number) => "x\n".repeat(n);
	const fixes: [
		Record<string, string> | false,
		{ markers?: boolean; first?: boolean },
		number,
	][] = [
		[{ c: "c\n" }, {}, 1],
		// The four marker lines come out and sixteen go in, then seventeen.
		[{ c: lines(16) }, {}, 1],
		[{ c: lines(17) }, {}, 1],
		// A file the apply patch left no markers in, one it did not touch, and one only another commit's did.
		[{ c: "c\n", e: "e2\n" }, {}, 1],
		[{ c: "c\n", d: "d\n" }, {}, 1],
		[{ c: "c\n", b: "b2\n" }, { first: true }, 2],
		// A rejected apply no resolver patch fixed leaves the files unknown, though another commit's were fixed.
		[{ c: "c\n", b: "b2\n" }, { first: true }, 3],
		// A binary file counts as infinite lines.
		[{ c: "\0\0" }, {}, 1],
		// A rejected apply with no markers (main deleted the file) and no resolver patch is no small fix, though a restack
		// that rejected none is.
		[false, { markers: false }, 1],
		[false, { markers: false }, 0],
	];
	const seen: [boolean, string[] | undefined][] = [];
	for (const [resolved, options, rejected] of fixes) {
		const dir = join(mkdtempSync(join(tmpdir(), "factory-restack-")), "ws");
		await lands.open(dir, "fix", moved);
		const fixed = await lands.restack(
			dir,
			top,
			moved,
			restackChangeset(resolved, options),
			rejected,
		);
		if (fixed === "refused") throw new Error("the patches did not map");
		seen.push([fixed.fix.small, fixed.fix.files]);
		await lands.close(dir, "fix");
	}
	// An unsigned patch ending in a removed `- ` line ends in `-- `, which is no signature.
	for (const options of [
		{},
		{ signed: false },
		{ signed: false, dash: true },
	]) {
		const dir = join(mkdtempSync(join(tmpdir(), "factory-restack-")), "ws");
		await lands.open(dir, "fix", moved);
		const fixed = await lands.restack(
			dir,
			top,
			moved,
			restackChangeset({ c: "c\n" }, options),
			1,
		);
		if (fixed === "refused") throw new Error("the patches did not map");
		expect(fixed.fix.diff).toContain("-=======\n");
		expect(fixed.fix.diff.endsWith("-- \n")).toBe("dash" in options);
		await lands.close(dir, "fix");
	}
	expect(seen).toEqual([
		[true, ["c"]],
		[true, ["c"]],
		[false, ["c"]],
		[false, ["c", "e"]],
		[false, ["c", "d"]],
		[false, ["b", "c"]],
		[false, undefined],
		[false, ["c"]],
		[false, undefined],
		[true, []],
	]);
});

test("changed names the given paths that differ between two commits, a path added since included", async () => {
	const { dir, top } = repository();
	const main = jj(dir, "log", "-r", "main", "--no-graph", "-T", "commit_id");
	const lands = landing(dir, account);
	expect(await lands.changed(main, top, ["a", "c", "new"])).toEqual(["c"]);
	expect(await lands.changed(main, top, [])).toEqual([]);
});

function treeRepository() {
	const dir = mkdtempSync(join(tmpdir(), "factory-tree-"));
	jj(dir, "git", "init");
	mkdirSync(join(dir, "dep"));
	writeFileSync(
		join(dir, "dep/package.json"),
		'{"name":"dep","version":"1.0.0"}\n',
	);
	writeFileSync(
		join(dir, "package.json"),
		'{"name":"t","private":true,"dependencies":{"dep":"file:./dep"}}\n',
	);
	writeFileSync(join(dir, ".gitignore"), "node_modules\n");
	const installed = Bun.spawnSync(["bun", "install"], { cwd: dir });
	if (installed.exitCode !== 0) throw new Error(installed.stderr.toString());
	rmSync(join(dir, "node_modules"), { recursive: true });
	mkdirSync(join(dir, ".maestro"));
	writeFileSync(join(dir, ".maestro/slice.ts"), "export default 1;\n");
	jj(dir, "commit", "-m", "graph");
	jj(dir, "bookmark", "create", "main", "-r", "@-");
	writeFileSync(join(dir, ".maestro/slice.ts"), "export default 2;\n");
	jj(dir, "commit", "-m", "next");
	const at = (revision: string) =>
		jj(dir, "log", "-r", revision, "--no-graph", "-T", "commit_id");
	return { dir, main: at("main"), next: at("@-") };
}

test("a tree is a workspace of its commit with its dependencies installed, reused, and the only one kept but those a running concert holds", async () => {
	const { dir, main, next } = treeRepository();
	const root = join(mkdtempSync(join(tmpdir(), "factory-trees-")), "trees");
	const lands = landing(dir, account);
	const first = await lands.tree("main", root, []);
	// Nested under its commit, so `maestro ls` names the workspace after the tour manager, not the commit.
	expect(first).toBe(join(root, main, "maestro-tm"));
	expect(readFileSync(join(first, ".maestro/slice.ts"), "utf8")).toBe(
		"export default 1;\n",
	);
	expect(existsSync(join(first, "node_modules/dep/package.json"))).toBe(true);
	writeFileSync(join(first, "kept"), "k\n");
	expect(await lands.tree(main, root, [])).toBe(first);
	expect(existsSync(join(first, "kept"))).toBe(true);
	const second = await lands.tree(next, root, []);
	expect(readdirSync(root)).toEqual([next]);
	expect(readFileSync(join(second, ".maestro/slice.ts"), "utf8")).toBe(
		"export default 2;\n",
	);
	expect(jj(dir, "workspace", "list")).not.toContain(
		`maestro-tm-${main.slice(0, 12)}`,
	);
	// A running concert's tree survives the start of another.
	await lands.tree(main, root, [next]);
	expect(readdirSync(root).sort()).toEqual([main, next].sort());
});

test("a tree made with every tree kept removes none, nor a running concert's older tree of its commit", async () => {
	const { dir, main, next } = treeRepository();
	const root = join(mkdtempSync(join(tmpdir(), "factory-trees-")), "trees");
	const lands = landing(dir, account);
	await lands.tree(main, root, []);
	// A tree made before the `maestro-tm` directory, which a running concert may still perform in.
	jj(dir, "workspace", "add", "--name", "old", "-r", next, join(root, next));
	writeFileSync(join(root, next, "running"), "r\n");
	const made = await lands.tree(next, root, "all");
	expect(readdirSync(root).sort()).toEqual([main, next].sort());
	expect(made).toBe(join(root, next, "maestro-tm"));
	expect(existsSync(join(root, next, "running"))).toBe(true);
	expect(existsSync(join(made, ".maestro/slice.ts"))).toBe(true);
});

test("a tree directory that is no workspace is rebuilt, and a revision naming no single commit is refused", async () => {
	const { dir, main } = treeRepository();
	const root = join(mkdtempSync(join(tmpdir(), "factory-trees-")), "trees");
	mkdirSync(join(root, main), { recursive: true });
	writeFileSync(join(root, main, "half"), "h\n");
	const lands = landing(dir, account);
	const tree = await lands.tree(main, root, []);
	expect(existsSync(join(root, main, "half"))).toBe(false);
	expect(existsSync(join(tree, ".maestro/slice.ts"))).toBe(true);
	await expect(lands.tree("main | @", root, [])).rejects.toThrow("not one");
});

test("conflicts commits a conflicting merge onto main with git's markers in, which a workspace opens, and leaves a clean one alone", async () => {
	const { dir, top } = repository();
	const main = jj(dir, "log", "-r", "main", "--no-graph", "-T", "commit_id");
	const lands = landing(dir, account);
	expect(await lands.conflicts(top, main)).toBeUndefined();
	jj(dir, "new", "main");
	writeFileSync(join(dir, "c"), "main\n");
	writeFileSync(join(dir, "café"), "main\n");
	writeFileSync(join(dir, "a\tb"), "main\n");
	writeFileSync(join(dir, ":(bad)f"), "main\n");
	writeFileSync(join(dir, ".gitattributes"), "wide conflict-marker-size=9\n");
	writeFileSync(join(dir, "wide"), "main\n");
	jj(dir, "commit", "-m", "moved");
	const moved = jj(dir, "log", "-r", "@-", "--no-graph", "-T", "commit_id");
	jj(dir, "new", top);
	writeFileSync(join(dir, "café"), "pr\n");
	writeFileSync(join(dir, "a\tb"), "pr\n");
	writeFileSync(join(dir, ":(bad)f"), "pr\n");
	writeFileSync(join(dir, ".gitattributes"), "wide conflict-marker-size=9\n");
	writeFileSync(join(dir, "wide"), "pr\n");
	jj(dir, "commit", "-m", "pr");
	const pr = jj(dir, "log", "-r", "@-", "--no-graph", "-T", "commit_id");
	const found = await lands.conflicts(pr, moved);
	expect(found && { ...found, commit: undefined }).toEqual({
		commit: undefined,
		paths: [":(bad)f", "a\tb", "c", "café", "wide"],
		deletedOnto: [],
		deletedInHead: [],
	});
	const commit = found && "commit" in found ? found.commit : "";
	expect(
		jj(dir, "log", "-r", `${commit}-`, "--no-graph", "-T", "commit_id"),
	).toBe(moved);
	expect(jj(dir, "bookmark", "list")).not.toContain("conflicts");
	const workspace = join(
		mkdtempSync(join(tmpdir(), "factory-conflicts-")),
		"w",
	);
	await lands.open(workspace, "conflicts", commit);
	expect(readFileSync(join(workspace, "c"), "utf8")).toBe(
		`<<<<<<< ${moved}\nmain\n=======\nc\n>>>>>>> ${pr}\n`,
	);
	expect(readFileSync(join(workspace, "wide"), "utf8")).toStartWith(
		`<<<<<<<<< ${moved}\n`,
	);
});

test("conflicts names a path one side deleted while the other changed it apart", async () => {
	const { dir, top } = repository();
	const lands = landing(dir, account);
	jj(dir, "new", top);
	writeFileSync(join(dir, "b"), "changed\n");
	rmSync(join(dir, "c"));
	jj(dir, "commit", "-m", "onto");
	const onto = jj(dir, "log", "-r", "@-", "--no-graph", "-T", "commit_id");
	jj(dir, "new", top);
	rmSync(join(dir, "b"));
	writeFileSync(join(dir, "c"), "changed\n");
	jj(dir, "commit", "-m", "head");
	const head = jj(dir, "log", "-r", "@-", "--no-graph", "-T", "commit_id");
	const found = await lands.conflicts(head, onto);
	expect(found && { ...found, commit: undefined }).toEqual({
		commit: undefined,
		paths: ["b", "c"],
		deletedOnto: ["c"],
		deletedInHead: ["b"],
	});
	const commit = found && "commit" in found ? found.commit : "";
	const workspace = join(
		mkdtempSync(join(tmpdir(), "factory-conflicts-deleted-")),
		"w",
	);
	await lands.open(workspace, "conflicts-deleted", commit);
	expect(readFileSync(join(workspace, "b"), "utf8")).toBe("changed\n");
	expect(readFileSync(join(workspace, "c"), "utf8")).toBe("changed\n");
});

test.each([
	["a binary file both sides changed", "binary"],
	["a file both sides renamed apart", "rename"],
])(
	"conflicts commits nothing for %s, which no builder can be told how to resolve, and names it",
	async (_, kind) => {
		const { dir } = repository();
		const lands = landing(dir, account);
		writeFileSync(join(dir, "bin"), new Uint8Array([0, 1, 2]));
		jj(dir, "commit", "-m", "binary");
		const base = jj(dir, "log", "-r", "@-", "--no-graph", "-T", "commit_id");
		const side = (byte: number) => {
			jj(dir, "new", base);
			if (kind === "binary")
				writeFileSync(join(dir, "bin"), new Uint8Array([0, byte]));
			else {
				rmSync(join(dir, "b"));
				writeFileSync(join(dir, `b${byte}`), "b\n");
			}
			jj(dir, "commit", "-m", `side ${byte}`);
			return jj(dir, "log", "-r", "@-", "--no-graph", "-T", "commit_id");
		};
		const onto = side(7);
		const found = await lands.conflicts(side(9), onto);
		expect(found && "untold" in found && found.untold.length > 0).toBe(true);
		const untold = found && "untold" in found ? found.untold : [];
		expect(untold).toEqual(
			kind === "binary" ? ["bin"] : expect.arrayContaining(["b7", "b9"]),
		);
		expect(jj(dir, "bookmark", "list")).not.toContain("conflicts");
	},
);

test("a commit is an issue's own when the account authored it and its Refs line names the issue", async () => {
	const { dir, top } = repository();
	const lands = landing(dir, account);
	writeFileSync(join(dir, "d"), "d\n");
	const own = await lands.describe(dir, "feat: x\n\nRefs: #70\n");
	const at = (template: string, revision: string) =>
		jj(dir, "log", "-r", revision, "--no-graph", "-T", template);
	const change = at("change_id", top);
	jj(dir, "describe", "-r", change, "-m", "fix\n\nRefs: #7\n");
	const byOwner = at("commit_id", change);
	expect(await lands.isOwn(own, 70)).toBe(true);
	expect(await lands.isOwn(own, 7)).toBe(false);
	expect(await lands.isOwn(byOwner, 7)).toBe(false);
});
