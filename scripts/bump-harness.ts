// `just bump-harness <harness>`: tests and signs the open Renovate PR of a harness. A real harness spends.
import {
	mkdirSync,
	mkdtempSync,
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
	type Forge,
	forge,
	GIT_ENV,
	loadEnvFile,
	type Pull,
	SIGNING_KEY,
	signedAs,
	signingKeyOf,
} from "../.maestro/forge";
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
const RELEASE = /^\d+\.\d+\.\d+$/;
const MAIN = "origin/main";
const PI_LOGIN = "github-copilot";
const CLAUDE_TOKEN = "CLAUDE_CODE_OAUTH_TOKEN";
const LIVE_GATE = { claude: "MAESTRO_CLAUDE", pi: "MAESTRO_PI" };
// What the recorder and the tests start, beside the harness and the system's own commands.
const STEP_TOOLS = ["bun", "git", "bwrap"];

type Deps = {
	forge: Pick<Forge, "pulls" | "account" | "head" | "push">;
	/** The checkout whose origin is the forge; only read. */
	checkout: string;
};
// `signal` stops the running step; what the command made is still removed.
type Running = Deps & { signal: AbortSignal };

type Env = Record<string, string | undefined>;

async function capture(
	cwd: string,
	command: string[],
	env: Env,
	signal: AbortSignal,
) {
	signal.throwIfAborted();
	const child = Bun.spawn(command, {
		cwd,
		env,
		signal,
		stdin: "ignore",
		stdout: "pipe",
		stderr: "pipe",
	});
	const [out, err, code] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited,
	]);
	signal.throwIfAborted();
	return { out, err, code };
}

type Git = (args: string[], env?: Env) => Promise<string>;

const gitIn =
	(tree: string, signal: AbortSignal): Git =>
	async (args, env = GIT_ENV) => {
		const { out, err, code } = await capture(
			tree,
			["git", ...args],
			env,
			signal,
		);
		if (code !== 0)
			throw new Error(`git ${args.join(" ")} exited ${code}: ${err.trim()}`);
		return out.trim();
	};

// Everything the command makes on disk: a private `HOME`, a clone of main and a temporary folder under `root`.
type Workspace = { root: string; home: string; tree: string; git: Git };

const listed = (pulls: Pull[]) =>
	pulls.map((p) => `#${p.number} ${p.head}`).join(", ") || "none";

async function pullOf(harness: HarnessName, { forge }: Running) {
	const renovate = (await forge.pulls()).filter((p) =>
		p.head.startsWith("renovate/"),
	);
	// Renovate names a branch `renovate/<tool>-<major>.x`.
	const branch = new RegExp(`^renovate/${harness}-\\d`);
	const matching = renovate.filter((p) => branch.test(p.head));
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

// The maintainer's own git settings and login fetch, as in their checkout.
async function fetchInto(git: Git, branch: string, deps: Running) {
	await git(["init", "-q", "-b", "main"]);
	const origin = await gitIn(
		deps.checkout,
		deps.signal,
	)(["remote", "get-url", "origin"]);
	const refs = ["main", branch].map(
		(name) => `+refs/heads/${name}:refs/remotes/origin/${name}`,
	);
	await git(["fetch", "-q", "--no-tags", origin, ...refs], process.env);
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
	{ root, git }: Workspace,
	commit: string,
	signal: AbortSignal,
) {
	// The empty passphrase makes a locked key fail here, not wait on the terminal.
	const read = ["ssh-keygen", "-y", "-P", "", "-f", key];
	const { out, err, code } = await capture(root, read, GIT_ENV, signal);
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

// Reads the PR's head and the version it pins, and refuses it when it changes anything it may not.
async function accept(bump: Bump, workspace: Workspace, signal: AbortSignal) {
	const { harness, pull } = bump;
	const { git, tree } = workspace;
	const head = await git(["rev-parse", `origin/${pull.head}`]);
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
	return { head, version };
}

class Withheld extends Error {}

// One child process with a short environment of its own. Its output is printed once it holds no credential.
const stepRunner =
	(login: () => string[], base: Env, signal: AbortSignal) =>
	async (cwd: string, command: string[], env: Env) => {
		const before = login();
		const ran = await capture(cwd, command, { ...base, ...env }, signal);
		const output = `${ran.out}${ran.err}`;
		if (holds(output, [...before, ...login()]))
			throw new Withheld("its output holds a credential, so it is withheld");
		// The stdout of a command that passed is its answer to the caller, such as the folder mise installed into.
		const shown = ran.code === 0 ? ran.err : output;
		if (shown) console.error(shown.trimEnd());
		if (ran.code !== 0)
			throw new Error(`\`${command.join(" ")}\` exited ${ran.code}`);
		return ran.out;
	};

async function step<T>(name: string, work: () => Promise<T>) {
	console.error(`${name} …`);
	try {
		return await work();
	} catch (error) {
		throw new Error(
			`the step '${name}' failed: ${message(error)}\nNothing was pushed`,
		);
	}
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
	signal: AbortSignal,
) {
	const token = process.env[CLAUDE_TOKEN];
	const path = [
		...new Set(STEP_TOOLS.map((tool) => dirname(resolveBin(tool)))),
		"/usr/bin",
		"/bin",
	].join(delimiter);
	const base = { PATH: path, HOME: home, TMPDIR: join(root, "tmp") };
	const agentDir = piDirIn(home);
	const login = () => credentialsOf(harness, { token, agentDir });
	const exec = stepRunner(login, base, signal);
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

async function push(
	{ forge, signal }: Running,
	{ number, head: branch }: Pull,
	tree: string,
	made: string,
	head: string,
) {
	try {
		await forge.push(tree, made, branch, { lease: head }, signal);
	} catch (error) {
		const now = await forge.head(branch);
		// The forge can take the commit before the push is cut off.
		if (now === made) return;
		if (now === head) throw error;
		throw new Error(
			`the head of PR #${number} moved during the run, so nothing was pushed\nRun the command again`,
		);
	}
}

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

async function bumpIn(
	workspace: Workspace,
	harness: HarnessName,
	key: string,
	deps: Running,
) {
	const { forge, signal } = deps;
	const { home, tree, git } = workspace;
	if (harness === "pi") copyLogin(home);
	const pull = await pullOf(harness, deps);
	const account = await forge.account();
	const bump = { harness, pull, key };
	await fetchInto(git, pull.head, deps);
	const { head, version } = await accept(bump, workspace, signal);
	await git(["checkout", "-q", "--force", "--detach", MAIN]);
	const config = setPin(tree, harness, version);
	await runSteps(harness, config, workspace, signal);
	const made = await commit(bump, version, account, git);
	await push(deps, pull, tree, made, head);
	return `pushed one signed commit to PR #${pull.number}\nReview its diff, then merge it`;
}

function requiredKey() {
	const key = signingKeyOf(process.env);
	if (key) return resolve(key);
	throw new Error(
		`${SIGNING_KEY} is not set\nPoint it at the SSH key of the tour manager's account`,
	);
}

async function bumpHarness(harness: HarnessName, deps: Running) {
	const key = requiredKey();
	const root = mkdtempSync(join(tmpdir(), `bump-${harness}-`));
	try {
		return await bumpIn(makeWorkspace(root, deps.signal), harness, key, deps);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}

function stopOnSignal() {
	const stop = new AbortController();
	for (const name of ["SIGINT", "SIGTERM", "SIGHUP"] as const)
		process.once(name, () => stop.abort(new Error(`stopped by ${name}`)));
	return stop.signal;
}

/** Runs the command and returns its exit code. */
export async function main(asked: string | undefined, deps: Deps) {
	const harness = HARNESSES.find((h) => h === asked);
	if (!harness) {
		console.error(
			`bump-harness takes ${HARNESSES.join(" or ")}, not '${asked ?? ""}'`,
		);
		return 2;
	}
	try {
		loadEnvFile();
		console.log(
			await bumpHarness(harness, { ...deps, signal: stopOnSignal() }),
		);
		return 0;
	} catch (error) {
		console.error(message(error));
		return 1;
	}
}

if (import.meta.main)
	process.exit(await main(process.argv[2], { forge: forge(), checkout: REPO }));
