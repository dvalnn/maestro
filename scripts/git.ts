import { GIT_ENV } from "../.maestro/forge";
import { capture } from "../.maestro/process";

export type Env = Record<string, string | undefined>;

/** `env` is git's whole environment, `GIT_ENV` when left out. */
export type Git = (args: string[], env?: Env) => Promise<string>;

export class GitError extends Error {
	constructor(
		message: string,
		readonly stderr: string,
	) {
		super(message);
	}
}

/** Runs git in `tree` until `signal` aborts, and returns its trimmed output. */
export const gitIn =
	(tree: string, signal?: AbortSignal): Git =>
	async (args, env = GIT_ENV) => {
		const { out, err, code } = await capture(["git", ...args], {
			cwd: tree,
			env,
			signal,
		});
		if (code !== 0)
			throw new GitError(
				`git ${args.join(" ")} exited ${code}: ${err.trim()}`,
				err,
			);
		return out.trim();
	};
