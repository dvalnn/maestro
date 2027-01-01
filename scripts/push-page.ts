// Pushes the page of one day's digest to the pages repository: bun scripts/push-page.ts 2026-12-30.html
import { existsSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import {
	dotenvPath,
	type Forge,
	forge,
	GIT_ENV,
	loadEnvFile,
	signedAs,
	signingKeyOf,
} from "../.maestro/forge";
import { isDate, PROJECT } from "./digest-day";
import { message } from "./factory/text";
import { type Git, GitError, gitIn } from "./git";
import { limitOf } from "./limit";

const REPO_KEY = "MAESTRO_TM_PAGES_REPO";
const BRANCH_KEY = "MAESTRO_TM_PAGES_BRANCH";
const KEY_KEY = "MAESTRO_TM_PAGES_KEY";
const SETTINGS = [REPO_KEY, BRANCH_KEY, KEY_KEY];
const LIMIT_MS = 60_000;
const EXIT_FAILED = 1;
const EXIT_USAGE = 2;
const USAGE = "usage: bun scripts/push-page.ts <date>.html";

// A link to the key in git's folder, where git starts ssh, so that no path needs quoting for the shell and ssh.
const KEY_LINK = "key";
// `-i` would fall back to the machine's default keys when the file is gone; `IdentityFile` never does.
const SSH = [
	"ssh -F none",
	`-o IdentityFile=${KEY_LINK}`,
	"-o IdentitiesOnly=yes",
	"-o IdentityAgent=none",
	"-o BatchMode=yes",
	"-o StrictHostKeyChecking=yes",
	"-o LogLevel=ERROR",
].join(" ");
const SSH_ENV = { ...GIT_ENV, GIT_ADVICE: "0", GIT_SSH_COMMAND: SSH };

type Env = NodeJS.ProcessEnv;
type Pages = { repo: string; branch: string; key: string };
type Deps = {
	env: Env;
	forge: Pick<Forge, "account">;
	/** Stops the push. */
	signal: AbortSignal;
};

/** Whether any of the pages settings is set, so that a half-made setup still shows as a failed push. */
export const wantsPages = (env: Env) => SETTINGS.some((name) => env[name]);

/** Aborts one minute from now. */
export const pushLimit = () =>
	limitOf(LIMIT_MS, "the limit of one minute ran out");

function pagesOf(env: Env): Pages {
	const { [REPO_KEY]: repo, [BRANCH_KEY]: branch, [KEY_KEY]: key } = env;
	if (!repo || !branch || !key) {
		const missing = SETTINGS.filter((name) => !env[name]).join(", ");
		throw new Error(`not set: ${missing}\nSet them in ${dotenvPath(env)}`);
	}
	if (!existsSync(key))
		throw new Error(
			`${KEY_KEY} names no file: ${key}\nPoint it at the SSH key that may push to the pages repository`,
		);
	return { repo, branch, key };
}

function dateIn(file: string) {
	const date = basename(file, ".html");
	if (basename(file) !== `${date}.html` || !isDate(date))
		throw new Error(
			`${file} is not named <date>.html\nName it for its day, such as 2026-12-30.html`,
		);
	if (!existsSync(file))
		throw new Error(`no such file: ${file}\nGive the path of a day's page`);
	return date;
}

// Lines of git that add nothing to the reason beside them.
const NOISE =
	/^(To |error: failed to push|Please make sure you have|and the repository exists)/;

// A branch that moved before the push reached the forge, or while the forge took it.
const OVERTAKEN = /! \[rejected\]|is at \w+ but expected/;
// ssh prints this and goes on without the key, so the forge then refuses a login that offered none.
const UNUSABLE_KEY = /^Load key .*": (.+)$/m;

const reasonIn = (stderr: string) =>
	stderr
		.split("\n")
		.map((line) => line.replace(/^remote:/, "").trim())
		.filter((line) => line && !NOISE.test(line))
		.join("; ");

// Why the forge took no fetch or push, and what the operator does about it.
function refusalOf(stderr: string, { repo, branch, key }: Pages) {
	if (stderr.includes("Host key verification failed"))
		return `this machine does not trust the host key of ${repo}\nCheck the host's key, then put it in ~/.ssh/known_hosts`;
	const unusable = UNUSABLE_KEY.exec(stderr)?.[1]?.trim();
	if (unusable)
		return `ssh cannot use the key ${key}: ${unusable}\nPoint ${KEY_KEY} at a private key that only its owner can read`;
	// ssh also ends here, with no other word, when the key has a passphrase.
	if (stderr.includes("Permission denied (publickey"))
		return `${repo} took no login with the key ${key}\nCheck that the key ${KEY_KEY} names has write access there and no passphrase`;
	if (stderr.includes("couldn't find remote ref"))
		return `${BRANCH_KEY} names no branch of the pages repository: ${branch}\nSet it to a branch that exists there`;
	if (OVERTAKEN.test(stderr))
		return `another commit reached ${branch} during the push\nPush the page again`;
	return `${reasonIn(stderr)}\nCheck that ${REPO_KEY} is right and that the key may push there`;
}

const contacting =
	(git: Git, pages: Pages) =>
	async (...args: string[]) => {
		try {
			await git(args, SSH_ENV);
		} catch (error) {
			if (!(error instanceof GitError)) throw error;
			throw new Error(refusalOf(error.stderr, pages));
		}
	};

/**
 * Pushes `file` as one commit on the newest commit of the pages branch, unless the branch already holds the same page.
 * Returns the page's path in the pages repository.
 * @throws Error with the reason when the page is not pushed.
 */
export async function pushPage(file: string, { env, forge, signal }: Deps) {
	const date = dateIn(file);
	const pages = pagesOf(env);
	const { repo, branch, key } = pages;
	const signingKey = signingKeyOf(env);
	const path = `site/${PROJECT}-${date}.html`;
	const ref = `refs/heads/${branch}`;
	const dir = mkdtempSync(join(tmpdir(), "maestro-push-page-"));
	const git = gitIn(dir, signal);
	const contact = contacting(git, pages);
	try {
		await git(["init", "-q"]);
		symlinkSync(resolve(key), join(dir, KEY_LINK));
		const page = await git([
			"hash-object",
			"-w",
			"--no-filters",
			resolve(file),
		]);
		await contact("fetch", "-q", "--depth=1", "--no-tags", "--", repo, ref);
		await git(["reset", "-q", "FETCH_HEAD"]);
		const held = await git(["ls-tree", "--object-only", "HEAD", "--", path]);
		if (held === page) return path;
		const entry = `100644,${page},${path}`;
		await git(["update-index", "--add", "--cacheinfo", entry]);
		const as = signedAs(await forge.account(signal), signingKey);
		const subject = `Add the ${PROJECT} digest of ${date}`;
		await git([...as.options, "commit", "-q", "-m", subject], {
			...GIT_ENV,
			...as.env,
		});
		await contact("push", "-q", "--", repo, `HEAD:${ref}`);
		return path;
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

function fileAsked(argv: string[]) {
	const { positionals } = parseArgs({ args: argv, allowPositionals: true });
	const [file, ...rest] = positionals;
	if (file === undefined || rest.length)
		throw new Error(`it takes one file, got ${positionals.length}`);
	return file;
}

async function main(argv: string[]) {
	let file: string;
	try {
		file = fileAsked(argv);
	} catch (error) {
		console.error(`push page: ${message(error)}\n${USAGE}`);
		return EXIT_USAGE;
	}
	try {
		loadEnvFile();
		const deps = { env: process.env, forge: forge(), signal: pushLimit() };
		console.log(`pushed ${await pushPage(file, deps)}`);
		return 0;
	} catch (error) {
		console.error(`push page: ${message(error)}`);
		return EXIT_FAILED;
	}
}

if (import.meta.main) process.exitCode = await main(process.argv.slice(2));
