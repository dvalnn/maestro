import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

export function run(cwd: string, command: string[], env = {}, mayFail = false) {
	const ran = Bun.spawnSync(command, { cwd, env: { ...process.env, ...env } });
	if (ran.exitCode !== 0 && !mayFail)
		throw new Error(ran.stderr.toString() || ran.stdout.toString());
	return ran.stdout.toString();
}

export async function unpackBase(base: string, tree: string) {
	// An archive and no worktree: a worktree would write into the caller's repository.
	const archive = join(tree, "base.tar");
	run(process.cwd(), ["git", "archive", "-o", archive, base]);
	run(tree, ["tar", "-xf", archive]);
	await rm(archive);
}

export async function withBaseTree<T>(
	base: string,
	use: (tree: string) => Promise<T>,
) {
	const tree = await mkdtemp(join(tmpdir(), "maestro-base-"));
	try {
		await unpackBase(base, tree);
		// Tests of this repository run git in their tree, so the base tree is a repository of one commit.
		run(tree, ["git", "init", "-q"]);
		run(tree, ["git", "add", "-A"]);
		run(tree, [
			"git",
			"-c",
			"user.name=maestro",
			"-c",
			"user.email=maestro@localhost",
			"-c",
			"commit.gpgsign=false",
			"commit",
			"-q",
			"-m",
			"base",
		]);
		run(tree, ["bun", "install", "--frozen-lockfile"]);
		return await use(tree);
	} finally {
		await rm(tree, { recursive: true, force: true });
	}
}
