import {
	copyFileSync,
	mkdirSync,
	mkdtempSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

export const ROOT = resolve(import.meta.dir, "..");

export function lint(cwd: string, ...files: string[]) {
	return Bun.spawnSync(
		[
			join(ROOT, "node_modules/.bin/biome"),
			"lint",
			"--vcs-enabled=false",
			"--error-on-warnings",
			"--reporter=json",
			...files,
		],
		{ cwd },
	);
}

/** Lints sources, keyed by path from the repository root, in a scratch tree that holds this repository's rules. */
export function lintSources(sources: Record<string, string>) {
	const dir = mkdtempSync(join(tmpdir(), "lint-sources-"));
	try {
		copyFileSync(join(ROOT, "biome.json"), join(dir, "biome.json"));
		symlinkSync(join(ROOT, "lint"), join(dir, "lint"));
		for (const [file, source] of Object.entries(sources)) {
			mkdirSync(join(dir, dirname(file)), { recursive: true });
			writeFileSync(join(dir, file), source);
		}
		return lint(dir, ...Object.keys(sources));
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}
