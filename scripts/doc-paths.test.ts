import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { scan } from "./doc-paths";

function repo(files: Record<string, string>) {
	const dir = mkdtempSync(join(tmpdir(), "doc-paths-"));
	for (const [path, text] of Object.entries(files)) {
		mkdirSync(dirname(join(dir, path)), { recursive: true });
		writeFileSync(join(dir, path), text);
	}
	Bun.spawnSync(["git", "init", "-q"], { cwd: dir });
	return dir;
}

test("every missing path of a root or docs/ doc is reported, under each checked directory", () => {
	const dir = repo({
		"README.md": "See `.maestro/a`, `packages/b`, `packs/c` and `scripts/d`.\n",
		"docs/agents/x.md": "See `docs/e`, `skills/f`, `lint/g` and `.claude/h`.\n",
		"docs/y.md": "Not checked: `src/i`, `node_modules/j`, scripts/k.\n",
		"docs/adr/0001-z.md": "History: `scripts/gone.ts`.\n",
		"packages/cli/README.md": "Unchecked: `scripts/gone.ts`.\n",
	});
	expect(scan(dir).toSorted()).toEqual([
		"README.md: names .maestro/a, which does not exist",
		"README.md: names packages/b, which does not exist",
		"README.md: names packs/c, which does not exist",
		"README.md: names scripts/d, which does not exist",
		"docs/agents/x.md: names .claude/h, which does not exist",
		"docs/agents/x.md: names docs/e, which does not exist",
		"docs/agents/x.md: names lint/g, which does not exist",
		"docs/agents/x.md: names skills/f, which does not exist",
	]);
});

test("a file, or a directory holding one, exists unless git ignores all of it", () => {
	const dir = repo({
		".gitignore": "dist/\n",
		"README.md":
			"`scripts/a.ts` `packages/b` `packages/b/` `packages/old` `packages/old/dist/c.js`\n",
		"scripts/a.ts": "",
		"packages/b/src/index.ts": "",
		"packages/old/dist/c.js": "",
	});
	expect(scan(dir)).toEqual([
		"README.md: names packages/old, which does not exist",
		"README.md: names packages/old/dist/c.js, which does not exist",
	]);
});

test("a path is checked without its arguments, after a fenced block too", () => {
	const dir = repo({
		"README.md":
			"```sh\necho `date`\n```\n\nRun `scripts/a.sh --flag` or `scripts/b.sh\n--flag`.\n",
		"scripts/a.sh": "",
	});
	expect(scan(dir)).toEqual([
		"README.md: names scripts/b.sh, which does not exist",
	]);
});

test("a path with a placeholder or a glob is skipped", () => {
	const dir = repo({
		"README.md":
			"`docs/<name>.md` `docs/*.md` `docs/a?.md` `docs/{a,b}.md` `docs/[0-9].md` `docs/$name` `docs/…` `docs/...` `docs/<the name>.md`\n",
	});
	expect(scan(dir)).toEqual([]);
});

test("the script exits non-zero and prints each doc and path on stderr", () => {
	const dir = repo({ "README.md": "`scripts/gone.ts`\n" });
	const child = Bun.spawnSync([
		"bun",
		resolve(import.meta.dir, "doc-paths.ts"),
		dir,
	]);
	expect(child.exitCode).toBe(1);
	expect(child.stderr.toString()).toContain(
		"README.md: names scripts/gone.ts, which does not exist",
	);
});
