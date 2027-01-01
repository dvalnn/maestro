import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { basename, isAbsolute, join, resolve } from "node:path";
import { isJson, type Json } from "./json";
import { capture, type Options } from "./process";

const REPO = resolve(import.meta.dir, "..");
const DOTENV = "maestro/.env";
export const TOKEN_KEY = "MAESTRO_TM_TOKEN";
/** The environment variable naming the SSH key that signs the commits the token's account makes. */
export const SIGNING_KEY = "MAESTRO_TM_SIGNING_KEY";
// The forge's largest page.
const PAGE = 50;
// How the forge refuses to arm auto-merge on a PR that is already armed.
const ARMED = /^forge: 409 from .*already scheduled/is;
class HttpError extends Error {
	constructor(
		readonly status: number,
		message: string,
	) {
		super(message);
	}
}

async function orMissing<T>(read: () => Promise<T>): Promise<T | undefined> {
	try {
		return await read();
	} catch (error) {
		if (error instanceof HttpError && error.status === 404) return;
		throw error;
	}
}
const MERGE_STYLE = "fast-forward-only";

export type Issue = {
	number: number;
	title: string;
	body: string;
	labels: string[];
	milestone?: number;
	/** When it closed, in ms since the epoch; absent while open. */
	closed?: number;
	/** Its web page. */
	url: string;
};
export type Comment = { id: number; body: string; author: string };
/** A comment with when it was made, and the issue or PR it is on. */
export type Posted = Comment & {
	at: number;
	url: string;
	issue: number;
	pull: boolean;
};
/** `at` is its committer time. */
export type Commit = { sha: string; message: string; at: number; url: string };
/** A PR merged into `main` at `at`. */
export type Merged = {
	number: number;
	url: string;
	body: string;
	at: number;
	commits: Commit[];
};
/**
 * How a push replaces its branch: `"force"` whatever it held, `"fast-forward"` only as a descendant of it, or
 * `{ lease }` whatever it held only while it is still at commit `lease`.
 */
export type PushMode = "force" | "fast-forward" | { lease: string };

export type Pull = {
	number: number;
	head: string;
	sha: string;
	base: string;
	title: string;
	body: string;
	additions: number;
	deletions: number;
	files: number;
	/** Its head branch is in another repository. */
	fork?: true;
};
export type ReviewComment = { path: string; line?: number; body: string };
/**
 * `official` marks a reviewer whose review counts toward approval; `comments` is read only for an official, undismissed
 * review that requests changes and is newer than `after`, else none.
 */
export type Review = {
	id: number;
	state: string;
	official: boolean;
	dismissed: boolean;
	author: string;
	body: string;
	comments: ReviewComment[];
};
export const REQUEST_CHANGES = "REQUEST_CHANGES";
export type NewPull = {
	title: string;
	body: string;
	head: string;
	base: string;
};
export type NewIssue = {
	title: string;
	body: string;
	milestone?: number;
	labels: string[];
};
/** The forge ignores a name it does not know and lists every issue, so callers check each issue again. */
export type IssueQuery = { milestone?: string; label?: string };

type Asset = { name: string; url: string };
type Release = { id: number; assets: Asset[] };
// `target` is the commit the tag is made at when it does not exist yet.
type NewRelease = {
	tag: string;
	target: string;
	body: string;
	prerelease: boolean;
};

export type Account = { login: string; name: string; email: string };

/** Labels are named, never given by id. */
export type Forge = {
	/** Read once from `GET /user`. */
	account(signal?: AbortSignal): Promise<Account>;
	login(): Promise<string>;
	milestone(title: string): Promise<number | undefined>;
	issue(number: number): Promise<Issue>;
	findIssue(number: number): Promise<Issue | undefined>;
	open(query: IssueQuery): Promise<Issue[]>;
	/** The `count` most recently updated closed issues. */
	closed(count: number): Promise<Issue[]>;
	pinned(): Promise<number[]>;
	pulls(signal?: AbortSignal): Promise<Pull[]>;
	setLabels(issue: number, labels: string[]): Promise<void>;
	edit(issue: number, change: { body?: string; closed?: true }): Promise<void>;
	/** Oldest first. */
	comments(issue: number): Promise<Comment[]>;
	comment(issue: number, body: string): Promise<number>;
	/** The commits on `main` made at `since` or later, by committer time. */
	commitsSince(since: number): Promise<Commit[]>;
	/** The PRs merged into `main` at `since` or later, with their commits. */
	mergedSince(since: number): Promise<Merged[]>;
	/** The comments made at `since` or later, on `issue` alone, oldest first, when given. */
	commentsSince(since: number, issue?: number): Promise<Posted[]>;
	editComment(id: number, body: string): Promise<void>;
	file(issue: NewIssue): Promise<number>;
	/** Marks `issue` blocked by `blocker`, unless it already is. */
	depend(issue: number, blocker: number): Promise<void>;
	/** The open issues `issue` depends on. */
	blockers(issue: number): Promise<number[]>;
	/** `signal` kills the push. */
	push(
		dir: string,
		commit: string,
		branch: string,
		mode: PushMode,
		signal?: AbortSignal,
	): Promise<void>;
	openPull(pull: NewPull): Promise<number>;
	editPull(pull: number, title: string, body: string): Promise<void>;
	/** Attaches the file at `path` to issue or PR `number` and returns the URL it is served at. */
	attach(number: number, path: string): Promise<string>;
	/** Has the forge fast-forward `main` to `pull` once its required checks pass, unless that is already armed. */
	arm(pull: number): Promise<void>;
	/** Oldest first. */
	reviews(pull: number, after: number): Promise<Review[]>;
	/** Asks each of `reviewers` to review `pull` again. */
	requestReview(pull: number, reviewers: string[]): Promise<void>;
	head(branch: string, signal?: AbortSignal): Promise<string>;
	release(tag: string): Promise<Release | undefined>;
	createRelease(release: NewRelease): Promise<Release>;
	upload(id: number, path: string): Promise<void>;
	/** Rejects a `url` not on the forge's host, so the token reaches no other. */
	download(url: string): Promise<Uint8Array>;
	closeMilestone(id: number): Promise<void>;
};

/** The absolute path of the signing key, so that it holds in any folder git runs in. */
export function signingKeyOf(env: Record<string, string | undefined>) {
	const key = env[SIGNING_KEY] || undefined;
	if (key && !existsSync(key))
		throw new Error(
			`${SIGNING_KEY} names no file: ${key}\nPoint it at the SSH key of the tour manager's account`,
		);
	return key && resolve(key);
}

/** Git's whole environment, so the operator's settings cannot change a commit and no forge token reaches git. */
export const GIT_ENV = {
	PATH: process.env.PATH ?? "/usr/bin:/bin",
	GIT_CONFIG_NOSYSTEM: "1",
	GIT_CONFIG_GLOBAL: "/dev/null",
	GIT_TERMINAL_PROMPT: "0",
};

export const CLAUDE_TOKEN = "CLAUDE_CODE_OAUTH_TOKEN";

/** Spread over a child's inherited environment, takes the forge's and Claude's tokens out of it. */
export const NO_TOKENS = {
	[TOKEN_KEY]: undefined,
	[CLAUDE_TOKEN]: undefined,
};

/** The environment and options that make git commit as `account`, signed with the SSH key at `key` when given. */
export function signedAs(account: Account, key: string | undefined) {
	const env = {
		GIT_AUTHOR_NAME: account.name,
		GIT_AUTHOR_EMAIL: account.email,
		GIT_COMMITTER_NAME: account.name,
		GIT_COMMITTER_EMAIL: account.email,
	};
	const options = key
		? [
				"-c",
				"gpg.format=ssh",
				"-c",
				`user.signingKey=${key}`,
				"-c",
				"commit.gpgSign=true",
			]
		: [];
	return { env, options };
}

export type Send = (url: string, init: RequestInit) => Promise<Response>;

export function dotenvPath(env: NodeJS.ProcessEnv) {
	const set = env.XDG_CONFIG_HOME;
	const config =
		set && isAbsolute(set) ? set : join(env.HOME || homedir(), ".config");
	return join(config, DOTENV);
}

/** Never overrides a variable already set. */
export function loadEnvFile(env: NodeJS.ProcessEnv = process.env) {
	const file = dotenvPath(env);
	try {
		process.loadEnvFile(file);
	} catch (error) {
		if ((error as { code?: string }).code === "ENOENT") return;
		throw new Error(
			`cannot read ${file}: ${error instanceof Error ? error.message : String(error)}\nMake it readable, or remove it`,
		);
	}
}

async function run(command: string[], { env, ...options }: Options = {}) {
	const { out, err, code } = await capture(command, {
		...options,
		env: { ...process.env, ...env },
	});
	if (code !== 0) throw new Error(`forge: ${err.trim() || `exit ${code}`}`);
	return out;
}

const REMOTE =
	/^(?:[a-z+]+:\/\/)?(?:[^@/]+@)?(?<host>[^:/]+)(?::\d*)?[:/](?<owner>[^/]+)\/(?<repo>[^/]+?)(?:\.git)?\/?$/i;

async function credentials(env: NodeJS.ProcessEnv, checkout: string) {
	const token = env[TOKEN_KEY];
	if (!token)
		throw new Error(
			`forge: ${TOKEN_KEY} is not set\nSet it in ${dotenvPath(env)}`,
		);
	const url = (
		await run(["git", "remote", "get-url", "origin"], { cwd: checkout })
	).trim();
	const { host, owner, repo } = REMOTE.exec(url)?.groups ?? {};
	if (!host || !owner || !repo)
		throw new Error(
			`forge: cannot read a forge from the origin remote ${url}\nSet origin to the forge's ssh or https URL`,
		);
	return { host, owner, repo, token };
}

/** The form in which a push gives git the token. */
export const basicOf = (token: string) =>
	Buffer.from(`${token}:`).toString("base64");

type Credentials = Awaited<ReturnType<typeof credentials>>;

type CallOptions = {
	body?: unknown;
	repoScoped?: boolean;
	signal?: AbortSignal;
};

async function call(
	creds: () => Promise<Credentials>,
	send: Send,
	method: string,
	path: string,
	{ body, repoScoped = true, signal }: CallOptions = {},
) {
	const form = body instanceof FormData;
	const { host, owner, repo, token } = await creds();
	const base = `https://${host}/api/v1`;
	const response = await send(
		`${base}${repoScoped ? `/repos/${owner}/${repo}` : ""}${path}`,
		{
			method,
			signal,
			headers: {
				Authorization: `token ${token}`,
				Accept: "application/json",
				// A form carries its own multipart boundary in its content type.
				...(body && !form ? { "Content-Type": "application/json" } : {}),
			},
			body: form ? body : body ? JSON.stringify(body) : undefined,
		},
	);
	const out = await response.text();
	if (!response.ok)
		throw new HttpError(
			response.status,
			`forge: ${response.status} from ${method} ${path}: ${out.trim()}`,
		);
	const decoded: unknown = out.trim() ? JSON.parse(out) : undefined;
	return { decoded, host };
}

async function push(
	creds: () => Promise<Credentials>,
	dir: string,
	commit: string,
	branch: string,
	mode: PushMode,
	signal?: AbortSignal,
) {
	const ref = `refs/heads/${branch}`;
	// A leased push names no `+`: it would override the lease and force over whatever the branch holds.
	const refspec = `${mode === "force" ? "+" : ""}${commit}:${ref}`;
	const lease =
		typeof mode === "object" ? [`--force-with-lease=${ref}:${mode.lease}`] : [];
	const { host, owner, repo, token } = await creds();
	// The header goes through git's environment, so the token reaches no argv, config file or remote URL.
	await run(
		["git", "push", ...lease, `https://${host}/${owner}/${repo}.git`, refspec],
		{
			cwd: dir,
			signal,
			env: {
				GIT_TERMINAL_PROMPT: "0",
				GIT_CONFIG_COUNT: "1",
				GIT_CONFIG_KEY_0: "http.extraHeader",
				GIT_CONFIG_VALUE_0: `Authorization: Basic ${basicOf(token)}`,
			},
		},
	);
}

function object(value: unknown, what: string): Json {
	if (!isJson(value)) throw new Error(`forge: ${what} is not an object`);
	return value;
}

function objects(value: unknown, what: string): Json[] {
	if (!Array.isArray(value)) throw new Error(`forge: ${what} is not a list`);
	return value.map((v) => object(v, what));
}

function num(o: Json, key: string): number {
	const v = o[key];
	if (typeof v !== "number" || !Number.isInteger(v))
		throw new Error(`forge: ${key} is not a number`);
	return v;
}

const text = (o: Json, key: string) =>
	typeof o[key] === "string" ? o[key] : "";

function time(o: Json, key: string): number | undefined {
	const v = o[key];
	if (typeof v !== "string") return undefined;
	const at = Date.parse(v);
	if (Number.isNaN(at)) throw new Error(`forge: ${key} is not a time`);
	return at;
}

function issueOf(o: Json): Issue {
	const labels = objects(o.labels ?? [], "labels").map((l) => text(l, "name"));
	const milestone = o.milestone ? object(o.milestone, "milestone") : undefined;
	return {
		number: num(o, "number"),
		title: text(o, "title"),
		body: text(o, "body"),
		labels,
		milestone: milestone ? num(milestone, "id") : undefined,
		closed: time(o, "closed_at"),
		url: text(o, "html_url"),
	};
}

/** What Forgejo calls the author of a deleted account. */
export const GHOST = "Ghost";

const authorOf = (o: Json) =>
	o.user ? text(object(o.user, "user"), "login") : GHOST;

const commentOf = (o: Json): Comment => ({
	id: num(o, "id"),
	body: text(o, "body"),
	author: authorOf(o),
});

function timeOf(o: Json, key: string): number {
	const at = time(o, key);
	if (at === undefined) throw new Error(`forge: ${key} is not a time`);
	return at;
}

function commitOf(o: Json): Commit {
	const commit = object(o.commit, "commit");
	const committer = object(commit.committer, "committer");
	return {
		sha: text(o, "sha"),
		message: text(commit, "message"),
		at: timeOf(committer, "date"),
		url: text(o, "html_url"),
	};
}

// The forge gives a comment its issue's page or its PR's, never both.
function postedOf(o: Json): Posted {
	const pull = text(o, "pull_request_url");
	const number = /\/(\d+)$/.exec(pull || text(o, "issue_url"))?.[1];
	if (!number) throw new Error("forge: a comment names no issue");
	return {
		...commentOf(o),
		at: timeOf(o, "created_at"),
		url: text(o, "html_url"),
		issue: Number(number),
		pull: pull !== "",
	};
}

const isMergedSince = (since: number) => (o: Json) =>
	o.merged === true &&
	timeOf(o, "merged_at") >= since &&
	text(object(o.base, "base"), "ref") === "main";

// The commit list's extras cost the forge time, and no reader takes them.
const BARE_COMMITS = { verification: "false", files: "false" };

function pullOf(o: Json): Pull {
	const head = object(o.head, "head");
	const base = object(o.base, "base");
	return {
		number: num(o, "number"),
		head: text(head, "ref"),
		sha: text(head, "sha"),
		base: text(base, "ref"),
		title: text(o, "title"),
		body: text(o, "body"),
		additions: num(o, "additions"),
		deletions: num(o, "deletions"),
		files: num(o, "changed_files"),
		fork: head.repo_id === base.repo_id ? undefined : true,
	};
}

const releaseOf = (body: unknown): Release => {
	const o = object(body, "release");
	return {
		id: num(o, "id"),
		assets: objects(o.assets ?? [], "assets").map((a) => ({
			name: text(a, "name"),
			url: text(a, "browser_download_url"),
		})),
	};
};

async function formOf(path: string) {
	const form = new FormData();
	form.set(
		"attachment",
		new File([await Bun.file(path).bytes()], basename(path)),
	);
	return form;
}

type Api = (
	method: string,
	path: string,
	body?: unknown,
	signal?: AbortSignal,
) => Promise<unknown>;

function reviewCommentOf(o: Json): ReviewComment {
	for (const line of [o.position, o.original_position])
		if (typeof line === "number" && line > 0)
			return { path: text(o, "path"), line, body: text(o, "body") };
	return { path: text(o, "path"), body: text(o, "body") };
}

async function reviewOf(
	api: Api,
	pull: number,
	after: number,
	o: Json,
): Promise<Review> {
	const id = num(o, "id");
	const state = text(o, "state");
	const official = o.official === true;
	const dismissed = o.dismissed === true;
	const path = `/pulls/${pull}/reviews/${id}/comments`;
	const fed = official && !dismissed && state === REQUEST_CHANGES && id > after;
	return {
		id,
		state,
		official,
		dismissed,
		author: authorOf(o),
		body: text(o, "body"),
		comments: fed
			? objects(await api("GET", path), path).map(reviewCommentOf)
			: [],
	};
}

const query = (params: Record<string, string | number | undefined>) =>
	new URLSearchParams(
		Object.entries(params).flatMap(([k, v]) =>
			v === undefined ? [] : [[k, String(v)]],
		),
	).toString();

async function all(
	api: Api,
	path: string,
	params: Record<string, string | undefined>,
	signal?: AbortSignal,
	last: (page: Json[]) => boolean = () => false,
) {
	const items: Json[] = [];
	for (let page = 1; ; page++) {
		const got = objects(
			await api(
				"GET",
				`${path}?${query({ ...params, limit: PAGE, page })}`,
				undefined,
				signal,
			),
			path,
		);
		items.push(...got);
		if (got.length === 0 || last(got)) return items;
	}
}

export function forge(
	env: NodeJS.ProcessEnv = process.env,
	send: Send = fetch,
	checkout = REPO,
): Forge {
	let credentialsOnce: Promise<Credentials> | undefined;
	const creds = () => {
		credentialsOnce ??= credentials(env, checkout);
		return credentialsOnce;
	};
	const api: Api = async (method, path, body, signal) =>
		(await call(creds, send, method, path, { body, signal })).decoded;
	const readIssue = async (number: number): Promise<Issue> =>
		issueOf(object(await api("GET", `/issues/${number}`), "issue"));
	let account: Promise<Account> | undefined;
	const whoami = async (signal?: AbortSignal): Promise<Account> => {
		const { decoded, host } = await call(creds, send, "GET", "/user", {
			repoScoped: false,
			signal,
		});
		const user = object(decoded, "user");
		const login = text(user, "login");
		if (!login) throw new Error("forge: GET /user gave no login");
		return {
			login,
			name: text(user, "full_name") || login,
			email: text(user, "email") || `${login}@noreply.${host}`,
		};
	};
	let repo: Promise<Json> | undefined;
	let labelIds: Promise<Map<string, number>> | undefined;
	const idOf = async (name: string) => {
		labelIds ??= all(api, "/labels", {}).then(
			(ls) => new Map(ls.map((l) => [text(l, "name"), num(l, "id")])),
		);
		const id = (await labelIds).get(name);
		if (id === undefined)
			throw new Error(`forge: no label ${name}\nCreate it on the forge`);
		return id;
	};
	const cached = (signal?: AbortSignal) => {
		account ??= whoami(signal);
		return account;
	};
	const commitsSince = async (since: number) => {
		const params = { sha: "main", stat: "false", ...BARE_COMMITS };
		// A later commit can carry an earlier time, so one old commit ends nothing; a whole page of them does.
		const old = (page: Json[]) => page.every((c) => commitOf(c).at < since);
		const found = await all(api, "/commits", params, undefined, old);
		return found.map(commitOf).filter((c) => c.at >= since);
	};
	const mergedOf = async (o: Json): Promise<Merged> => {
		const number = num(o, "number");
		const path = `/pulls/${number}/commits`;
		const held = await all(api, path, BARE_COMMITS);
		return {
			number,
			url: text(o, "html_url"),
			body: text(o, "body"),
			at: timeOf(o, "merged_at"),
			commits: held.map(commitOf),
		};
	};
	const mergedSince = async (since: number) => {
		const params = { state: "closed", sort: "recentupdate" };
		// A merge updates its PR, so none past a page last updated before `since` merged after it.
		const old = (page: Json[]) =>
			page.every((p) => timeOf(p, "updated_at") < since);
		const closed = await all(api, "/pulls", params, undefined, old);
		return Promise.all(closed.filter(isMergedSince(since)).map(mergedOf));
	};
	const commentsSince = async (since: number, issue?: number) => {
		const params = { since: new Date(since).toISOString() };
		// One issue's comments are not paged.
		const path = `/issues/${issue}/comments?${query(params)}`;
		const found =
			issue === undefined
				? await all(api, "/issues/comments", params)
				: objects(await api("GET", path), path);
		// The forge's `since` goes by the last edit.
		return found.map(postedOf).filter((c) => c.at >= since);
	};
	return {
		commitsSince,
		mergedSince,
		commentsSince,
		account: cached,
		login: async () => (await cached()).login,
		milestone: async (title) => {
			const found = await all(api, "/milestones", {
				state: "all",
				name: title,
			});
			const milestone = found.find((m) => text(m, "title") === title);
			return milestone ? num(milestone, "id") : undefined;
		},
		issue: readIssue,
		findIssue: async (number) => orMissing(() => readIssue(number)),
		open: async ({ milestone, label }) =>
			(
				await all(api, "/issues", {
					state: "open",
					type: "issues",
					milestones: milestone,
					labels: label,
				})
			).map(issueOf),
		closed: async (count) =>
			objects(
				await api(
					"GET",
					`/issues?${query({ state: "closed", type: "issues", sort: "recentupdate", limit: count })}`,
				),
				"/issues",
			).map(issueOf),
		pinned: async () =>
			objects(await api("GET", "/issues/pinned"), "/issues/pinned").map((i) =>
				num(i, "number"),
			),
		pulls: async (signal) =>
			(await all(api, "/pulls", { state: "open" }, signal)).map(pullOf),
		setLabels: async (issue, labels) => {
			await api("PUT", `/issues/${issue}/labels`, { labels });
		},
		edit: async (issue, { body, closed }) => {
			await api("PATCH", `/issues/${issue}`, {
				...(body !== undefined && { body }),
				...(closed && { state: "closed" }),
			});
		},
		comments: async (issue) => {
			// The endpoint is not paged: it lists every comment at once.
			const path = `/issues/${issue}/comments`;
			return objects(await api("GET", path), path).map(commentOf);
		},
		comment: async (issue, body) =>
			num(
				object(
					await api("POST", `/issues/${issue}/comments`, { body }),
					"comment",
				),
				"id",
			),
		editComment: async (id, body) => {
			await api("PATCH", `/issues/comments/${id}`, { body });
		},
		file: async ({ labels, ...issue }) =>
			num(
				object(
					await api("POST", "/issues", {
						...issue,
						labels: await Promise.all(labels.map(idOf)),
					}),
					"issue",
				),
				"number",
			),
		depend: async (issue, blocker) => {
			const path = `/issues/${issue}/dependencies`;
			const blockers = objects(await api("GET", path), path);
			if (blockers.some((b) => num(b, "number") === blocker)) return;
			repo ??= api("GET", "").then((r) => object(r, "repo"));
			const found = await repo;
			await api("POST", path, {
				owner: text(object(found.owner, "owner"), "login"),
				repo: text(found, "name"),
				index: blocker,
			});
		},
		blockers: async (issue) => {
			const path = `/issues/${issue}/dependencies`;
			return objects(await api("GET", path), path)
				.filter((b) => text(b, "state") === "open")
				.map((b) => num(b, "number"));
		},
		push: (dir, commit, branch, mode, signal) =>
			push(creds, dir, commit, branch, mode, signal),
		openPull: async (pull) =>
			num(object(await api("POST", "/pulls", pull), "pull"), "number"),
		editPull: async (pull, title, body) => {
			await api("PATCH", `/pulls/${pull}`, { title, body });
		},
		attach: async (number, path) => {
			const url = `/issues/${number}/assets?${query({ name: basename(path) })}`;
			return text(
				object(await api("POST", url, await formOf(path)), "attachment"),
				"browser_download_url",
			);
		},
		arm: async (pull) => {
			try {
				await api("POST", `/pulls/${pull}/merge`, {
					Do: MERGE_STYLE,
					merge_when_checks_succeed: true,
				});
			} catch (error) {
				if (!(error instanceof Error && ARMED.test(error.message))) throw error;
			}
		},
		reviews: async (pull, after) => {
			const reviews = await all(api, `/pulls/${pull}/reviews`, {});
			return Promise.all(reviews.map((r) => reviewOf(api, pull, after, r)));
		},
		requestReview: async (pull, reviewers) => {
			await api("POST", `/pulls/${pull}/requested_reviewers`, { reviewers });
		},
		head: async (branch, signal) => {
			const path = `/branches/${branch}`;
			const found = object(await api("GET", path, undefined, signal), "branch");
			return text(object(found.commit, "commit"), "id");
		},
		release: async (tag) =>
			orMissing(async () =>
				releaseOf(await api("GET", `/releases/tags/${tag}`)),
			),
		createRelease: async ({ tag, target, body, prerelease }) =>
			releaseOf(
				await api("POST", "/releases", {
					tag_name: tag,
					target_commitish: target,
					name: tag,
					body,
					prerelease,
				}),
			),
		upload: async (id, path) => {
			const url = `/releases/${id}/assets?${query({ name: basename(path) })}`;
			await api("POST", url, await formOf(path));
		},
		download: async (url) => {
			const { host, token } = await creds();
			const at = new URL(url);
			if (at.protocol !== "https:" || at.hostname !== host)
				throw new Error(`forge: ${url} is not on ${host}`);
			const response = await send(url, {
				headers: { Authorization: `token ${token}` },
			});
			if (!response.ok)
				throw new HttpError(
					response.status,
					`forge: ${response.status} from GET ${url}`,
				);
			return new Uint8Array(await response.arrayBuffer());
		},
		closeMilestone: async (id) => {
			const path = `/milestones/${id}`;
			if (text(object(await api("GET", path), path), "state") === "closed")
				return;
			await api("PATCH", path, { state: "closed" });
		},
	};
}
