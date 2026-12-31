// `just bump-harness <harness>`: tests and signs the open Renovate PR of a harness. A real harness spends.
import {
	closeSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { copyPiLogin } from "@maestro/harness-pi";
import { resolveBin } from "@maestro/host-repo/harness";
import {
	type Account,
	basicOf,
	CLAUDE_TOKEN,
	type Forge,
	forge,
	GIT_ENV,
	loadEnvFile,
	NO_TOKENS,
	type Pull,
	SIGNING_KEY,
	signedAs,
	signingKeyOf,
	TOKEN_KEY,
} from "../.maestro/forge";
import { capture } from "../.maestro/process";
import {
	begin,
	cacheOf,
	enter,
	finish,
	lockBump,
	logOf,
	type Outcome,
	type Run as RunFolder,
} from "./factory/bump-runs";
import { message } from "./factory/text";
import { type Run, tools } from "./factory/tools";
import {
	credentialsOf,
	fixturesOf,
	HARNESSES,
	type HarnessName,
	holds,
	pinOf,
} from "./record-fixtures";

const REPO = resolve(import.meta.dir, "..");
const PIN_FILE = "mise.toml";
export const RELEASE = /^\d+\.\d+\.\d+$/;
const MAIN = "origin/main";
const PI_LOGIN = "github-copilot";
const LIVE_GATE = { claude: "MAESTRO_CLAUDE", pi: "MAESTRO_PI" };
// What the recorder and the tests start, beside the harness and the system's own commands.
const STEP_TOOLS = ["bun", "git", "bwrap"];
const LIMIT_MS = 30 * 60_000;
// How much of a failure's output its text keeps, in characters.
const OUTPUT_TAIL = 2000;
const COMMIT = /^[0-9a-f]{40}$/;

type Deps = {
	forge: Pick<Forge, "pulls" | "account" | "head" | "push">;
	/** The checkout whose origin is the forge; only read. */
	checkout: string;
};
// `signal` stops the running step, for the limit as for a signal; what the command made is still removed.
type Running = Deps & {
	signal: AbortSignal;
	limit: AbortSignal;
	step: Step;
	secrets: Secrets;
};

type Env = Record<string, string | undefined>;

type Git = (args: string[], env?: Env) => Promise<string>;

const gitIn =
	(tree: string, signal?: AbortSignal): Git =>
	async (args, env = GIT_ENV) => {
		const { out, err, code } = await capture(["git", ...args], {
			cwd: tree,
			env,
			signal,
		});
		if (code !== 0)
			throw new Error(`git ${args.join(" ")} exited ${code}: ${err.trim()}`);
		return out.trim();
	};

// Everything the command makes on disk: a private `HOME`, a clone of main and a temporary folder under `root`.
type Workspace = { root: string; home: string; tree: string; git: Git };

const listed = (pulls: Pull[]) =>
	pulls.map((p) => `#${p.number} ${p.head}`).join(", ") || "none";

/** Renovate's PRs of `harness`: it names a branch `renovate/<tool>-<major>.x`. */
export function pullsOf(harness: HarnessName, pulls: readonly Pull[]) {
	const branch = new RegExp(`^renovate/${harness}-\\d`);
	return pulls.filter((p) => !p.fork && branch.test(p.head));
}

async function pullOf({ harness, commit }: Asked, { forge, signal }: Running) {
	const pulls = await forge.pulls(signal);
	const matching = pullsOf(harness, pulls);
	if (commit) return pullAt(commit, matching);
	const renovate = pulls.filter((p) => p.head.startsWith("renovate/"));
	const [pull] = matching;
	if (!pull)
		throw new Error(
			`no open Renovate PR bumps ${harness}; Renovate's open PRs: ${listed(renovate)}\nWait for Renovate to open one`,
		);
	if (matching.length > 1)
		throw new Error(
			`${matching.length} open Renovate PRs bump ${harness}: ${listed(matching)}\nClose all but one`,
		);
	return pull;
}

function pullAt(commit: string, pulls: readonly Pull[]) {
	const pull = pulls.find((p) => p.sha === commit);
	if (pull) return pull;
	throw new Moved(
		`no open Renovate PR is at commit ${commit}, so nothing was pushed\nRun the command again`,
	);
}

const originOf = ({ checkout, signal }: Running) =>
	gitIn(checkout, signal)(["remote", "get-url", "origin"]);

// The maintainer's own git settings and login fetch, as in their checkout.
async function fetchInto(git: Git, branch: string, origin: string) {
	await git(["init", "-q", "-b", "main"]);
	const refs = ["main", branch].map(
		(name) => `+refs/heads/${name}:refs/remotes/origin/${name}`,
	);
	const env = { ...process.env, ...NO_TOKENS };
	await git(["fetch", "-q", "--no-tags", origin, ...refs], env);
}

function setPin(tree: string, harness: HarnessName, version: string) {
	const file = join(tree, PIN_FILE);
	const pin = new RegExp(`^(${harness}\\s*=\\s*")[^"\\n]*"`, "m");
	const config = readFileSync(file, "utf8").replace(
		pin,
		(_, start) => `${start}${version}"`,
	);
	if (pinOf(config, harness) !== version)
		throw new Error(
			`${PIN_FILE} does not pin ${harness} as \`${harness} = "x.y.z"\`\nWrite the pin so`,
		);
	writeFileSync(file, config);
	return config;
}

async function isSignedWith(
	key: string,
	{ root, git }: Pick<Workspace, "root" | "git">,
	commit: string,
	signal?: AbortSignal,
) {
	// The empty passphrase makes a locked key fail here, not wait on the terminal.
	const read = ["ssh-keygen", "-y", "-P", "", "-f", key];
	const { out, err, code } = await capture(read, {
		cwd: root,
		env: GIT_ENV,
		signal,
	});
	if (code !== 0)
		throw new Error(
			`cannot read the public half of ${key}: ${err.trim()}\nPoint ${SIGNING_KEY} at an SSH private key without a passphrase`,
		);
	const signers = join(root, "allowed-signers");
	writeFileSync(signers, `* namespaces="git" ${out}`);
	// Git picks the verifier by the signature's own format, and a GPG or X.509 one would pass on the user's keyring.
	const options = [
		`gpg.ssh.allowedSignersFile=${signers}`,
		"gpg.openpgp.program=false",
		"gpg.x509.program=false",
	].flatMap((option) => ["-c", option]);
	return git([...options, "verify-commit", commit]).then(
		() => true,
		() => false,
	);
}

/** Whether the key that signs the tour manager's commits signed `commit`, in the repository at `repo`. */
export async function isSigned(repo: string, commit: string) {
	const key = signingKeyOf(process.env);
	if (!key) return false;
	const root = mkdtempSync(join(tmpdir(), "bump-signed-"));
	try {
		return await isSignedWith(resolve(key), { root, git: gitIn(repo) }, commit);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}

type Bump = { harness: HarnessName; pull: Pull; key: string };

async function checkFixtures(
	{ harness, pull, key }: Bump,
	workspace: Workspace,
	{ base, head }: { base: string; head: string },
	signal: AbortSignal,
) {
	const { git } = workspace;
	const fixtures = fixturesOf(harness);
	if (!(await git(["diff", "--name-only", base, head, "--", fixtures]))) return;
	const commits = await git(["rev-list", "--count", `${base}..${head}`]);
	if (commits === "1" && (await isSignedWith(key, workspace, head, signal)))
		return;
	throw new Error(
		`PR #${pull.number} changes ${fixtures} outside one single commit signed with the key ${SIGNING_KEY} names\nHave Renovate rebase the PR, which drops that change`,
	);
}

// Reads the version the PR's head pins, and refuses the PR when it changes anything it may not. Returns main's config
// with that pin, which the tree now holds.
async function accept(
	bump: Bump,
	workspace: Workspace,
	head: string,
	signal: AbortSignal,
) {
	const { harness, pull } = bump;
	const { git, tree } = workspace;
	const base = await git(["merge-base", MAIN, head]);
	const version = pinOf(await git(["show", `${head}:${PIN_FILE}`]), harness);
	if (!RELEASE.test(version))
		throw new Error(
			`PR #${pull.number} pins ${harness} to ${JSON.stringify(version)}, not to a release x.y.z\nWait for Renovate to propose a release`,
		);
	// The base with the pin alone changed: whatever else sets the PR apart from it is not the bump's.
	await git(["checkout", "-q", "--detach", base]);
	setPin(tree, harness, version);
	await git(["add", PIN_FILE]);
	const others = await git([
		"diff",
		"--cached",
		"--name-only",
		"--no-renames",
		head,
		"--",
		".",
		`:(exclude)${fixturesOf(harness)}`,
	]);
	if (others)
		throw new Error(
			`PR #${pull.number} changes more than the ${harness} pin and its fixtures: ${others.split("\n").join(", ")}\nHave Renovate rebase the PR, which drops those changes`,
		);
	await checkFixtures(bump, workspace, { base, head }, signal);
	await git(["checkout", "-q", "--force", "--detach", MAIN]);
	return { version, config: setPin(tree, harness, version) };
}

class Withheld extends Error {
	constructor() {
		super("its output holds a credential, so it is withheld");
	}
}

// The PR's head is not the commit the run is for.
class Moved extends Error {}

class CommandFailed extends Error {
	constructor(
		message: string,
		readonly output: string,
	) {
		super(message);
	}
}

const base64 = (text: string) =>
	Buffer.from(text).toString("base64").replace(/=+$/, "");

const formsOf = (secret: string) => [
	secret,
	encodeURIComponent(secret),
	base64(secret),
	basicOf(secret).replace(/=+$/, ""),
];

type Secrets = {
	add(...secrets: string[]): void;
	/** Reads the harness login anew, and keeps each credential it held before. */
	readLogin(): void;
	/** Whether `text` holds a known credential, plain or encoded. */
	in(text: string): boolean;
};

function secretsOf(login: () => string[]): Secrets {
	const known = new Set<string>();
	const add = (...secrets: string[]) => {
		for (const secret of secrets) if (secret) known.add(secret);
	};
	const readLogin = () => add(...login());
	return {
		add,
		readLogin,
		in: (text) => {
			readLogin();
			return holds(text, [...known].flatMap(formsOf));
		},
	};
}

// A login in the address of `origin`: a forge also takes a token as the user name alone.
function loginIn(origin: string): string[] {
	if (!URL.canParse(origin)) return [];
	const { protocol, username, password } = new URL(origin);
	if (!password)
		return protocol.startsWith("http")
			? [username, decodeURIComponent(username)]
			: [];
	const [user, pass] = [username, password].map(decodeURIComponent);
	return [password, pass ?? "", `${user}:${pass}`];
}

// One child process with a short environment of its own. Its output is printed once it holds no credential.
const stepRunner =
	(secrets: Secrets, base: Env, signal: AbortSignal) =>
	async (cwd: string, command: string[], env: Env) => {
		secrets.readLogin();
		const ran = await capture(command, {
			cwd,
			env: { ...base, ...env },
			signal,
		});
		const output = `${ran.out}${ran.err}`;
		if (secrets.in(output)) throw new Withheld();
		// The stdout of a command that passed is its answer to the caller, such as the folder mise installed into.
		const shown = ran.code === 0 ? ran.err : output;
		if (shown) console.error(shown.trimEnd());
		if (ran.code !== 0)
			throw new CommandFailed(
				`\`${command.join(" ")}\` exited ${ran.code}\nNothing was pushed`,
				output,
			);
		return ran.out;
	};

type Step = <T>(name: string, work: () => Promise<T>) => Promise<T>;

type Journal = {
	step: Step;
	/** Names the commit the run is for, which names its folder. A hand run learns it from the forge. */
	open(commit: string): void;
	/** The text of the failure `error`, to print. */
	fail(error: unknown, secrets: Secrets): string;
	pushed(): void;
};

// Follows the run step by step, and keeps that in the run's folder once there is one.
function journalOf(place: Omit<RunFolder, "commit">): Journal {
	let run: RunFolder | undefined;
	let at = "";
	const settle = (outcome: Outcome) => run && finish(run, outcome);
	return {
		step: (name, work) => {
			console.error(`${name} …`);
			at = name;
			if (run) enter(run, name);
			return work();
		},
		open: (commit) => {
			if (run) return;
			run = { ...place, commit };
			begin(run, Date.now());
			enter(run, at);
		},
		fail: (error, secrets) => {
			const output = error instanceof CommandFailed ? error.output : "";
			const clean = !secrets.in(`${output}\n${message(error)}`);
			const text = clean ? message(error) : new Withheld().message;
			if (error instanceof Moved) settle({ outcome: "moved" });
			else
				settle({
					outcome: "failed",
					step: at,
					text: `${clean ? output : ""}\n${text}`.trim().slice(-OUTPUT_TAIL),
				});
			return `the step '${at}' failed: ${text}`;
		},
		pushed: () => settle({ outcome: "pushed" }),
	};
}

// Returns a folder that holds the harness alone: the steps run outside a sandbox, and a release may ship a `bun`.
async function installHarness(
	harness: HarnessName,
	config: string,
	root: string,
	exec: Run,
): Promise<string> {
	const [dir = ""] = await tools(
		resolveBin("mise"),
		[harness],
		exec,
	).directories(config, MAIN);
	// Without it, the steps after would start another copy from PATH.
	const bin = Bun.which(harness, { PATH: dir });
	if (!bin)
		throw new Error(`mise installed no ${harness} executable in ${dir}`);
	const own = join(root, "bin");
	mkdirSync(own);
	symlinkSync(bin, join(own, harness));
	return own;
}

async function record(
	harness: HarnessName,
	kept: string,
	bun: (args: string[]) => Promise<string>,
	signal: AbortSignal,
) {
	try {
		await bun(["scripts/record-fixtures.ts", harness, kept]);
	} catch (error) {
		// Only output that was printed names the folder.
		if (error instanceof Withheld || signal.aborted)
			rmSync(kept, { recursive: true, force: true });
		throw error;
	}
}

async function runSteps(
	harness: HarnessName,
	config: string,
	{ root, home, tree }: Workspace,
	{ signal, step, secrets }: Running,
) {
	const token = process.env[CLAUDE_TOKEN];
	const path = [
		...new Set(STEP_TOOLS.map((tool) => dirname(resolveBin(tool)))),
		"/usr/bin",
		"/bin",
	].join(delimiter);
	const base = { PATH: path, HOME: home, TMPDIR: join(root, "tmp") };
	const exec = stepRunner(secrets, base, signal);
	const installed = await step("install the release", () =>
		installHarness(harness, config, root, exec),
	);
	const bun = (args: string[], env: Env = {}) =>
		exec(tree, ["bun", ...args], {
			PATH: `${installed}${delimiter}${path}`,
			...env,
		});
	// Only a step that runs claude itself gets its token.
	const real = harness === "claude" ? { [CLAUDE_TOKEN]: token } : {};
	const adapter = `./packages/harness-${harness}`;
	await step("install the dependencies", () =>
		bun(["install", "--frozen-lockfile"]),
	);
	await step("record the fixtures", () =>
		record(harness, `${root}-recordings`, (args) => bun(args, real), signal),
	);
	await step("test the adapter", () => bun(["test", adapter]));
	await step("run the live tests", () =>
		bun(["test", adapter, "./packages/cli/src/repo.test.ts"], {
			...real,
			[LIVE_GATE[harness]]: "1",
		}),
	);
}

async function commit(
	{ harness, key }: Bump,
	version: string,
	account: Account,
	git: Git,
) {
	const { env, options } = signedAs(account, key);
	await git(["add", "--all", "--", PIN_FILE, fixturesOf(harness)]);
	await git(
		[
			...options,
			"commit",
			"-q",
			"-m",
			`build: bump ${harness} to ${version} with its fixtures`,
		],
		{ ...GIT_ENV, ...env },
	);
	return git(["rev-parse", "HEAD"]);
}

// Undefined when it cannot be read, as after the limit, which also ends the read.
const headOf = async ({ forge, limit }: Running, branch: string) =>
	limit.aborted ? undefined : forge.head(branch, limit).catch(() => undefined);

async function push(
	deps: Running,
	{ number, head: branch }: Pull,
	tree: string,
	made: string,
	head: string,
) {
	try {
		await deps.forge.push(tree, made, branch, { lease: head }, deps.signal);
	} catch (error) {
		const now = await headOf(deps, branch);
		// The forge can take the commit before the push is cut off.
		if (now === made) return;
		if (now === undefined)
			throw new Error(
				`${message(error)}\nThe commit ${made} may have reached PR #${number}`,
			);
		if (now === head) throw new Error(`${message(error)}\nNothing was pushed`);
		throw movedFrom(number);
	}
}

const movedFrom = (pull: number) =>
	new Moved(
		`the head of PR #${pull} moved, so nothing was pushed\nRun the command again`,
	);

const piDirIn = (home: string) => join(home, ".pi", "agent");

function makeWorkspace(root: string, signal: AbortSignal): Workspace {
	const [home, tree] = [join(root, "home"), join(root, "tree")];
	for (const dir of [home, tree, join(root, "tmp")]) mkdirSync(dir);
	return { root, home, tree, git: gitIn(tree, signal) };
}

function copyLogin(home: string) {
	const from = process.env.PI_CODING_AGENT_DIR || undefined;
	if (!copyPiLogin(PI_LOGIN, piDirIn(home), from))
		throw new Error(
			`the pi login file in ${from ?? "~/.pi/agent"} holds no GitHub Copilot login\nRun pi and log in to GitHub Copilot`,
		);
}

async function setUp(harness: HarnessName, home: string, deps: Running) {
	// First, since the address may hold a login that a later error quotes.
	const origin = await originOf(deps);
	deps.secrets.add(...loginIn(origin));
	const key = requiredKey();
	if (harness === "pi") copyLogin(home);
	return { origin, key };
}

async function bumpIn(
	workspace: Workspace,
	{ harness, commit: asked, open }: Asked & Pick<Journal, "open">,
	deps: Running,
) {
	const { forge, signal, step } = deps;
	const { home, tree, git } = workspace;
	const { origin, key } = await step("check the setup", () =>
		setUp(harness, home, deps),
	);
	const { pull, account } = await step("find the PR", async () => ({
		pull: await pullOf({ harness, commit: asked }, deps),
		account: await forge.account(signal),
	}));
	const head = await step("fetch the PR", async () => {
		await fetchInto(git, pull.head, origin);
		const fetched = await git(["rev-parse", `origin/${pull.head}`]);
		if (asked && fetched !== asked) throw movedFrom(pull.number);
		open(fetched);
		return fetched;
	});
	const bump = { harness, pull, key };
	const { version, config } = await step("check the PR", () =>
		accept(bump, workspace, head, signal),
	);
	await runSteps(harness, config, workspace, deps);
	const made = await step("commit the bump", () =>
		commit(bump, version, account, git),
	);
	await step("push the commit", () => push(deps, pull, tree, made, head));
	return `pushed one signed commit to PR #${pull.number}\nReview its diff, then merge it`;
}

function requiredKey() {
	const key = signingKeyOf(process.env);
	if (key) return resolve(key);
	throw new Error(
		`${SIGNING_KEY} is not set\nPoint it at the SSH key of the tour manager's account`,
	);
}

// `commit` is the one the tick checked: the run is for that head of the PR, or for none.
type Asked = { harness: HarnessName; commit?: string };

function secretsIn(harness: HarnessName, home: string) {
	const token = process.env[CLAUDE_TOKEN];
	const secrets = secretsOf(() =>
		credentialsOf(harness, { token, agentDir: piDirIn(home) }),
	);
	secrets.add(process.env[TOKEN_KEY] ?? "");
	return secrets;
}

// A run killed outright never reaches its `finally`. The caller holds the lock that `prefix` names, so no run that still
// goes owns such a folder. The length keeps out the recordings, which are kept on purpose.
function removeLeft(prefix: string) {
	for (const name of readdirSync(tmpdir()))
		if (name.startsWith(prefix) && name.length === prefix.length + 6)
			rmSync(join(tmpdir(), name), { recursive: true, force: true });
}

// Returns the exit code.
async function bumpHarness(
	asked: Asked,
	deps: Deps & Pick<Running, "signal" | "limit">,
	cache: string,
) {
	const { harness, commit } = asked;
	const journal = journalOf({ cache, harness });
	if (commit) journal.open(commit);
	// The lock is in `cache`: a run under another cache holds another lock, so its folders get another name.
	const prefix = `bump-${harness}-${Bun.hash(cache).toString(36)}-`;
	removeLeft(prefix);
	const root = mkdtempSync(join(tmpdir(), prefix));
	const workspace = makeWorkspace(root, deps.signal);
	const secrets = secretsIn(harness, workspace.home);
	try {
		const { step, open } = journal;
		const running = { ...deps, step, secrets };
		const done = await bumpIn(workspace, { ...asked, open }, running);
		journal.pushed();
		console.log(done);
		return 0;
	} catch (error) {
		console.error(journal.fail(error, secrets));
		return 1;
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}

/** Starts the command on `commit` in a process of its own, which outlives this one. */
export function startBump(run: RunFolder) {
	const log = openSync(logOf(run), "w");
	const command = [import.meta.path, run.harness, run.commit];
	Bun.spawn([process.execPath, ...command], {
		cwd: REPO,
		detached: true,
		stdio: ["ignore", log, log],
	}).unref();
	closeSync(log);
}

function limitOf(ms: number) {
	const limit = new AbortController();
	const stop = () =>
		limit.abort(new Error("the run reached its time limit, so it was stopped"));
	const timer = setTimeout(stop, ms);
	return { limit: limit.signal, clear: () => clearTimeout(timer) };
}

function stopOnSignal() {
	const stop = new AbortController();
	for (const name of ["SIGINT", "SIGTERM", "SIGHUP"] as const)
		process.once(name, () => stop.abort(new Error(`stopped by ${name}`)));
	return stop.signal;
}

async function bumpLocked(asked: Asked, deps: Deps) {
	const { harness } = asked;
	const cache = cacheOf(process.env);
	const free = lockBump({ cache, harness });
	if (!free) {
		console.error(
			`a bump of ${harness} already runs\nWait for it to end, then run the command again`,
		);
		return 1;
	}
	const { limit, clear } = limitOf(LIMIT_MS);
	const signal = AbortSignal.any([stopOnSignal(), limit]);
	try {
		return await bumpHarness(asked, { ...deps, signal, limit }, cache);
	} finally {
		clear();
		free();
	}
}

/** Runs the command and returns its exit code. `commit` stops the run when the PR's head is another one. */
export async function main(
	asked: string | undefined,
	deps: Deps,
	commit?: string,
) {
	const harness = HARNESSES.find((h) => h === asked);
	if (!harness) {
		console.error(
			`bump-harness takes ${HARNESSES.join(" or ")}, not '${asked ?? ""}'`,
		);
		return 2;
	}
	if (commit !== undefined && !COMMIT.test(commit)) {
		console.error(`bump-harness takes a whole commit id, not '${commit}'`);
		return 2;
	}
	try {
		loadEnvFile();
		return await bumpLocked({ harness, commit }, deps);
	} catch (error) {
		console.error(message(error));
		return 1;
	}
}

if (import.meta.main)
	process.exit(
		await main(
			process.argv[2],
			{ forge: forge(), checkout: REPO },
			process.argv[3],
		),
	);
