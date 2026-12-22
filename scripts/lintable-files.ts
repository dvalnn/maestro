import { statSync } from "node:fs";
import { resolve } from "node:path";

function exists(path: string): boolean {
	try {
		statSync(path);
		return true;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
		throw error;
	}
}

/** The files git tracks and the new ones it does not ignore. A file deleted from the working tree is left out. */
export function lintableFiles(root: string, ...pathspecs: string[]): string[] {
	const result = Bun.spawnSync(
		[
			"git",
			"ls-files",
			"-z",
			"--cached",
			"--others",
			"--exclude-standard",
			"--",
			...pathspecs,
		],
		{ cwd: root },
	);
	if (result.exitCode !== 0)
		throw new Error(`git ls-files failed in ${root}: ${result.stderr}`);
	return result.stdout
		.toString()
		.split("\0")
		.filter((f) => f && exists(resolve(root, f)));
}
