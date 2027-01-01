import { cpSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import type {
	Comment,
	Forge,
	Issue,
	NewIssue,
	NewPull,
	Pull,
	Review,
} from "../../.maestro/forge";
import type { Run } from "./bump-runs";
import type { Conflicts, Fix, Landing } from "./land";
import type {
	Check,
	Concert,
	Maestro,
	Report,
	Result,
	SliceRead,
	Spend,
} from "./maestro";
import type { Release, Tools } from "./tools";

export const MILESTONE = "v0.1.0";
export const MILESTONE_ID = 11;
export const FIRST_PULL = 30;
export const BOT = "forge-bot";

export type Stored = Issue & { open: boolean; comments: Comment[] };

/** Runs the real pages commands against a local Git remote and a fixed forge account. */
export function pagesFixture(dir: string) {
	const checkout = join(dir, "checkout");
	const source = resolve(import.meta.dir, "../..");
	mkdirSync(checkout);
	for (const name of ["scripts", ".maestro"])
		cpSync(join(source, name), join(checkout, name), {
			recursive: true,
			verbatimSymlinks: true,
		});
	for (const name of ["packages", "node_modules"])
		symlinkSync(join(source, name), join(checkout, name));
	const env = {
		PATH: `${dir}:${process.env.PATH ?? ""}`,
		HOME: dir,
		XDG_CONFIG_HOME: join(dir, "config"),
		XDG_DATA_HOME: dir,
		XDG_RUNTIME_DIR: dir,
		XDG_CACHE_HOME: dir,
		MAESTRO_TM_TOKEN: "test-token",
	};
	const git = (...args: string[]) => {
		const run = Bun.spawnSync(["git", ...args], { cwd: checkout, env });
		if (run.exitCode !== 0) throw new Error(run.stderr.toString());
		return run.stdout.toString().trimEnd();
	};
	const remote = join(dir, "pages.git");
	const branch = "site-days";
	const key = join(dir, "pages-key");
	const generated = Bun.spawnSync(
		["ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-f", key],
		{ env },
	);
	if (generated.exitCode !== 0) throw new Error(generated.stderr.toString());
	git("init", "-q", "-b", branch);
	git("remote", "add", "origin", "https://forge.example/owner/factory.git");
	git("init", "-q", "--bare", remote);
	const site = (...args: string[]) => git(`--git-dir=${remote}`, ...args);
	const upstream = () => {
		git("add", "--all");
		git(
			"-c",
			"user.name=Another Author",
			"-c",
			"user.email=other@example.test",
			"commit",
			"-qm",
			"Site maintenance",
		);
		git("push", "-q", remote, branch);
		return site("rev-parse", branch);
	};
	writeFileSync(join(checkout, "index.html"), "the site index");
	// Only add the site's files, not the copy of the scripts used to run the CLI.
	writeFileSync(
		join(checkout, ".git/info/exclude"),
		"/scripts\n/.maestro\n/packages\n/node_modules\n",
	);
	upstream();
	const preload = join(dir, "forge.ts");
	const contacts = join(dir, "forge-contacts");
	writeFileSync(
		preload,
		`import { appendFileSync } from "node:fs";
globalThis.fetch = async (input) => {
	appendFileSync(${JSON.stringify(contacts)}, "HTTP\\n");
	const url = new URL(input);
	const path = url.pathname;
	if (path === "/api/v1/user") return Response.json({ login: "tour-bot", full_name: "Tour Manager", email: "tour@example.test" });
	if (path.endsWith("/milestones")) return Response.json(url.searchParams.get("page") === "1" ? [{ id: 1, title: "test" }] : []);
	if (path.endsWith("/branches/main")) return Response.json({ commit: { id: "sha-main" } });
	if (path.endsWith("/issues")) return Response.json([]);
	return new Response("Unexpected forge request", { status: 404 });
};\n`,
	);
	const settings = {
		MAESTRO_TM_PAGES_REPO: remote,
		MAESTRO_TM_PAGES_BRANCH: branch,
		MAESTRO_TM_PAGES_KEY: key,
	};
	const run = (
		script: string,
		args: string[],
		pages: Record<string, string> = settings,
	) => {
		const child = Bun.spawnSync(
			[
				process.execPath,
				"--no-env-file",
				"--preload",
				preload,
				script,
				...args,
			],
			{
				cwd: checkout,
				env: { ...env, ...pages },
				timeout: 10_000,
			},
		);
		return {
			code: child.exitCode,
			out: child.stdout.toString(),
			err: child.stderr.toString(),
		};
	};
	return {
		checkout,
		remote,
		branch,
		key,
		contacts,
		settings,
		site,
		upstream,
		run,
	};
}

const unused = async (): Promise<never> => {
	throw new Error("forge: the factory makes no release call");
};

const unread = async (): Promise<never> => {
	throw new Error("forge: the factory reads no history");
};

/**
 * Like Forgejo given a name it does not know, it ignores every query and lists all open issues. `cut` names a write
 * that fails once, as a tick cut short would.
 */
export function fakeForge(
	issues: Stored[],
	cut?: string,
	events: string[] = [],
	milestone = MILESTONE,
) {
	const writes: string[] = [];
	let uploading = false;
	const depends = new Set<string>();
	const opened: NewPull[] = [];
	const blocking: Record<number, number[]> = {};
	const heads: Record<string, string> = {};
	const pins: number[] = [];
	const closedPulls = new Set<number>();
	const reviews: Record<number, Review[]> = {};
	// `#<n>: <body>` of each comment on a PR, which is no stored issue.
	const pullComments: string[] = [];
	const closed: Issue[] = [
		{
			number: 1,
			title: "An old one",
			url: "https://forge.example/issues/1",
			body: "",
			labels: [],
		},
	];
	const pulls: Pull[] = [
		{
			number: 20,
			head: "maestro-tm/i6",
			sha: "sha20",
			base: "main",
			title: "Greet",
			body: "Closes #6",
			additions: 3,
			deletions: 1,
			files: 2,
		},
	];
	let next = 100;
	let nextComment = 1000;
	let failing = cut;
	const write = (line: string) => {
		if (failing && line.startsWith(failing)) {
			failing = undefined;
			throw new Error(`forge: cut at ${line}`);
		}
		writes.push(line);
	};
	const find = (n: number) => {
		const issue = issues.find((i) => i.number === n);
		if (!issue) throw new Error(`no issue #${n}`);
		return issue;
	};
	const forge: Forge = {
		account: async () => ({ login: BOT, name: BOT, email: `${BOT}@x` }),
		login: async () => BOT,
		milestone: async (title) =>
			title === milestone ? MILESTONE_ID : undefined,
		issue: async (n) => {
			const issue = issues.find((i) => i.number === n);
			if (!issue) throw new Error(`forge: 404 from GET /issues/${n}: {}`);
			return issue;
		},
		findIssue: async (n) => issues.find((i) => i.number === n),
		open: async () => issues.filter((i) => i.open),
		closed: async () => [
			...closed,
			...issues.filter((i) => !i.open && i.closed !== undefined),
		],
		pinned: async () => pins,
		pulls: async () =>
			pulls
				.filter((p) => !closedPulls.has(p.number))
				.map((p) => ({ ...p, sha: heads[p.head] ?? p.sha })),
		setLabels: async (n, labels) => {
			write(`labels #${n} ${labels.join(" ")}`);
			find(n).labels = labels;
		},
		edit: async (n, { body, closed }) => {
			write(`edit #${n}${closed ? " closed" : ""}`);
			const issue = find(n);
			if (body !== undefined) issue.body = body;
			if (closed) issue.open = false;
		},
		comments: async (n) => find(n).comments,
		commitsSince: unread,
		mergedSince: unread,
		commentsSince: unread,
		comment: async (n, body) => {
			write(`comment #${n}`);
			const issue = issues.find((i) => i.number === n);
			if (issue) issue.comments.push({ id: nextComment, body, author: BOT });
			else pullComments.push(`#${n}: ${body}`);
			return nextComment++;
		},
		editComment: async (id, body) => {
			write(`edit comment ${id}`);
			const comment = issues
				.flatMap((i) => i.comments)
				.find((c) => c.id === id);
			if (!comment) throw new Error(`no comment ${id}`);
			comment.body = body;
		},
		file: async (issue: NewIssue) => {
			write(`file #${next} ${issue.title}: ${issue.labels.join(" ")}`);
			issues.push({
				...issue,
				number: next,
				url: `https://forge.example/issues/${next}`,
				open: true,
				comments: [],
			});
			return next++;
		},
		depend: async (n, blocker) => {
			if (depends.has(`${n}<${blocker}`)) return;
			write(`depend #${n} on #${blocker}`);
			depends.add(`${n}<${blocker}`);
			blocking[n] = [...(blocking[n] ?? []), blocker];
		},
		blockers: async (n) =>
			(blocking[n] ?? []).filter(
				(b) => issues.find((i) => i.number === b)?.open ?? !closedPulls.has(b),
			),
		push: async (dir, commit, branch, mode) => {
			const held = heads[branch] ?? pulls.find((p) => p.head === branch)?.sha;
			if (typeof mode === "object" && held !== mode.lease)
				throw new Error(`forge: push of ${commit} refused, ${branch} moved`);
			write(`push ${commit} as ${branch} from ${dir}`);
			heads[branch] = commit;
		},
		openPull: async (pull) => {
			write(`pull ${pull.head} to ${pull.base}: ${pull.title}`);
			const number = FIRST_PULL + opened.length;
			opened.push(pull);
			pulls.push({
				...pull,
				number,
				sha: "",
				additions: 0,
				deletions: 0,
				files: 0,
			});
			return number;
		},
		editPull: async (n, title, body) => {
			write(`rewrite #${n}: ${title}`);
			const pull = pulls.find((p) => p.number === n);
			if (pull) Object.assign(pull, { title, body });
		},
		attach: async (n, path) => {
			write(`attach #${n} ${basename(path)}`);
			// The forge answers 500 to two uploads to one PR at once.
			if (uploading) throw new Error("forge: two uploads at once");
			uploading = true;
			await Promise.resolve();
			uploading = false;
			return `https://forge.example/attachments/${basename(path)}`;
		},
		arm: async (n) => write(`arm #${n}`),
		reviews: async (n) => reviews[n] ?? [],
		requestReview: async (n, reviewers) =>
			write(`request review of #${n} from ${reviewers.join(", ")}`),
		head: async (branch) => {
			events.push(`head ${branch}`);
			return (
				heads[branch] ??
				(pulls.find((p) => p.head === branch)?.sha || `sha-${branch}`)
			);
		},
		release: unused,
		createRelease: unused,
		upload: unused,
		download: unused,
		closeMilestone: unused,
	};
	return {
		forge,
		writes,
		find,
		opened,
		blocking,
		pins,
		pulls,
		closedPulls,
		reviews,
		pullComments,
		closed,
	};
}

export const NO_REPORT: Report = { obstacles: [], lessons: [], sightings: [] };
const BUILT: Report["built"] = {
	spec: "/artifacts/spec.md",
	upheld: "/artifacts/upheld.md",
};
const ENCORES = ["s2"];
const spendOf = (short: string): Spend => ({
	short,
	encore: ENCORES.includes(short),
	elapsedMs: 720_000,
	input: 100,
	output: 14_000,
	cacheRead: 812_000,
	cacheWrite: 131_000,
	fixes: 0,
});

/** A concert as the fake record holds it: `base` is the commit its lane was cut from. */
export type Recorded = Concert & { base?: string };

/** Held by the tree of every concert in `fakeMaestro`, until its `moduleDirById` says otherwise. */
export const TREE_COMMIT = "e".repeat(40);

/** The change of each commit `fakeLanding` diffs, which it records in `diffed`. */
export const TINY_DIFF = "--- a/x.ts\n+++ b/x.ts\n@@ -1 +1 @@\n-old\n+new";

export function fakeMaestro(
	concerts: Recorded[],
	results: Record<string, Result>,
	reports: Record<string, Report>,
	events: string[] = [],
	slices: Record<string, SliceRead> = {},
) {
	const starts: string[][] = [];
	const logs: (string | undefined)[] = [];
	const cwds: (string | undefined)[] = [];
	const moduleDirById: Record<string, string> = {};
	// The page of each digest that drew one, by concert.
	const pages: Record<string, string> = {};
	const applied: string[] = [];
	const pruned = new Set<string>();
	// The tours a live process performs on.
	const performing = new Set<string>();
	const marks: string[] = [];
	const unmarkable = new Set<string>();
	let marking = true;
	const row = (c: Recorded): Recorded => (marking ? { keep: false, ...c } : c);
	let refusal: string | undefined;
	// What each `apply` answers, in order, before it answers `applied`.
	const replies: ("applied" | "conflicted")[] = [];
	let checked: Check = { status: "ok", patch: false };
	const checks: string[] = [];
	const maestro: Maestro = {
		// Real maestro stamps every concert; a list with no times takes its place in `concerts`, newest first.
		concerts: async (tour, limit = 20, kind) =>
			concerts
				// maestro writes a settle time for every settled concert; a fixture without one settled as it started,
				// and one without either times its place in the record, newest first
				.map((c, i) => ({
					...row(c),
					startedAt: c.startedAt ?? concerts.length - i,
					settledAt:
						c.status === "running"
							? undefined
							: (c.settledAt ?? c.startedAt ?? concerts.length - i),
				}))
				.filter(
					(c) =>
						(c.tour === tour || c.tour?.startsWith(`${tour}.`)) &&
						(!kind ||
							(c.pack === kind.pack && c.composition === kind.composition)),
				)
				.slice(0, limit === "all" ? undefined : limit),
		running: async () => concerts.filter((c) => c.status === "running"),
		ofKind: async (kind) =>
			concerts
				.filter(
					(c) => c.pack === kind.pack && c.composition === kind.composition,
				)
				.map(row),
		hasKeep: async () => marking,
		keep: async (id, keep) => {
			if (unmarkable.has(id)) throw new Error(`a prune has ${id}`);
			marks.push(`${keep ? "keep" : "clear"} ${id}`);
		},
		slice: async (id) => slices[id] ?? "untiered",
		base: async (id) => concerts.find((c) => c.id === id)?.base,
		check: async (id) => {
			checks.push(id);
			return checked;
		},
		result: async (id) => {
			const result = results[id];
			if (!result) throw new Error(`no result for ${id}`);
			return result;
		},
		page: async (id) => pages[id],
		start: async (args, log, cwd) => {
			logs.push(log);
			cwds.push(cwd);
			if (refusal) throw new Error(refusal);
			starts.push(args);
			events.push("start");
			return "started";
		},
		report: async (id) => ({ built: BUILT, ...(reports[id] ?? NO_REPORT) }),
		spend: async (id) => spendOf(id),
		rejected: async () => 0,
		has: async (id) => !pruned.has(id),
		isPerforming: async (tour) => performing.has(tour),
		tree: async (id) =>
			moduleDirById[id] ??
			`/cache/maestro-factory/trees/${TREE_COMMIT}/maestro-tm/.maestro`,
		apply: async (id, dir) => {
			applied.push(`${id} in ${dir}`);
			return replies.shift() ?? "applied";
		},
		changeset: async (id) => `/artifacts/${id}/changeset`,
	};
	return {
		maestro,
		starts,
		logs,
		cwds,
		moduleDirById,
		pages,
		pruned,
		performing,
		applied,
		checks,
		marks,
		unmarkable,
		withoutKeep: () => (marking = false),
		refuse: (r: string) => (refusal = r),
		replyApply: (...next: ("applied" | "conflicted")[]) =>
			replies.push(...next),
		settleCheck: (settle: Check) => (checked = settle),
	};
}

/** The directories `fakeTools` gives for a `mise.toml` its `pinned` does not name. */
export const TOOL_DIRS = ["/tools/bun/bin", "/tools/just"];

export function fakeTools() {
	const pinned: Record<string, string[]> = {};
	const releases: Release[] = [];
	let refusal: string | undefined;
	const tools: Tools = {
		directories: async (config) => {
			if (refusal) throw new Error(refusal);
			return pinned[config ?? ""] ?? TOOL_DIRS;
		},
		releases: async () => releases,
	};
	return { tools, pinned, releases, refuseTools: (r: string) => (refusal = r) };
}

/** Records each bump the tick starts, and holds the commits that count as signed. */
export function fakeBumps() {
	const bumped: Run[] = [];
	const signed = new Set<string>();
	return {
		bumps: {
			start: (run: Run) => void bumped.push(run),
			signed: async (commit: string) => signed.has(commit),
		},
		bumped,
		signed,
	};
}

const SMALL_FIX: Fix = { small: true, diff: "", files: [] };

/** Logs each step, and fails at the step named `failAt` with `output` until it is healed. */
export function fakeLanding(failAt?: keyof Landing, output = "") {
	const changed: string[] = [];
	const compared: string[] = [];
	const diffed: string[] = [];
	// A file's text at a revision, keyed `<revision>:<path>`.
	const sources: Record<string, string> = {};
	const steps: string[] = [];
	const trees: string[] = [];
	const kept: (string[] | "all")[] = [];
	const conflicting: Record<
		string,
		Omit<Conflicts, "commit"> | { untold: string[] }
	> = {};
	const behind = new Set<string>();
	const rebasing = new Set<string>();
	const refused = new Set<string>();
	const fixes = new Map<string, Fix>();
	// `<commit> <issue>` of each commit that is not the issue's own.
	const foreign = new Set<string>();
	const unknown = new Set<string>();
	// The shared trace of each forge head read, the fetch and each start, in order.
	const events: string[] = [];
	let failing = failAt;
	const step = (name: keyof Landing, line: string) => {
		if (name === failing) throw new Error(output);
		steps.push(line);
	};
	const landing: Landing = {
		fetch: async () => {
			if (failing === "fetch") throw new Error(output);
			events.push("fetch");
		},
		open: async (dir, name, base) =>
			step("open", `open ${name} at ${dir} on ${base}`),
		describe: async (dir, message) => {
			step("describe", `describe ${dir}: ${message}`);
			return "abc123";
		},
		description: async () => "kept description\n",
		squash: async (dir, message) => {
			step("squash", `squash ${dir}: ${message}`);
			return "abc123";
		},
		rebase: async (dir, commit, onto) => {
			step("rebase", `rebase ${commit} onto ${onto} in ${dir}`);
			return rebasing.has(commit)
				? "conflicted"
				: { commit: `rebased-${commit}` };
		},
		restack: async (dir, head, onto, changeset) => {
			step(
				"restack",
				`restack ${head} onto ${onto} from ${changeset} in ${dir}`,
			);
			return refused.has(head)
				? "refused"
				: { commit: `restacked-${head}`, fix: fixes.get(head) ?? SMALL_FIX };
		},
		behind: async (head) => behind.has(head),
		mergeBase: async (head) => `fork-${head}`,
		close: async (dir, name) => step("close", `close ${name} at ${dir}`),
		isOwn: async (commit, issue) => {
			if (failing === "isOwn") throw new Error(output);
			return !foreign.has(`${commit} ${issue}`);
		},
		commit: async (revision) => {
			if (unknown.has(revision)) throw new Error(`${revision} names 0 commits`);
			return revision;
		},
		diff: async (commit) => {
			diffed.push(commit);
			return TINY_DIFF;
		},
		source: async (revision, path) => sources[`${revision}:${path}`],
		changed: async (from, to, paths) => {
			compared.push(`${from}..${to}`);
			return paths.filter((p) => changed.includes(p));
		},
		tree: async (revision, root, keep) => {
			kept.push(keep === "all" ? keep : [...keep]);
			if (failing === "tree") throw new Error(output);
			trees.push(revision);
			return join(root, revision, "maestro-tm");
		},
		conflicts: async (head) => {
			const found = conflicting[head];
			return found && "untold" in found
				? found
				: found && { commit: `merged-${head}`, ...found };
		},
	};
	return {
		landing,
		steps,
		events,
		trees,
		kept,
		unknown,
		behind,
		rebasing,
		refused,
		fixes,
		foreign,
		changed,
		compared,
		diffed,
		sources,
		conflicting,
		heal: () => (failing = undefined),
	};
}
