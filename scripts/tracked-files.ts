import { statSync } from "node:fs";
import { resolve } from "node:path";

/** Whether `path` exists; only a missing path is false, any other access error throws. */
function exists(path: string): boolean {
	try {
		statSync(path);
		return true;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
		throw error;
	}
}

/** The git-tracked files under `root` matching `pathspecs`, by repo-relative path; a file deleted from the working tree is left out. */
export function trackedFiles(root: string, ...pathspecs: string[]): string[] {
	const result = Bun.spawnSync(["git", "ls-files", "-z", "--", ...pathspecs], {
		cwd: root,
	});
	if (result.exitCode !== 0)
		throw new Error(`git ls-files failed in ${root}: ${result.stderr}`);
	return result.stdout
		.toString()
		.split("\0")
		.filter((f) => f && exists(resolve(root, f)));
}
