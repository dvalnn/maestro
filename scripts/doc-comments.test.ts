import { afterEach, expect, test } from "bun:test";
import {
	cpSync,
	mkdirSync,
	mkdtempSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const dirs: string[] = [];

afterEach(() => {
	for (const dir of dirs.splice(0))
		rmSync(dir, { recursive: true, force: true });
});

// The copied script resolves `typescript` through the repo's installed packages.
function linkModules(dir: string) {
	symlinkSync(
		join(import.meta.dir, "..", "node_modules"),
		join(dir, "node_modules"),
	);
}

function runGit(dir: string, ...args: string[]) {
	const result = Bun.spawnSync(["git", ...args], { cwd: dir });
	expect(result.exitCode).toBe(0);
}

function checkout(
	tracked: Record<string, string>,
	untracked: Record<string, string> = {},
) {
	const dir = mkdtempSync(join(tmpdir(), "doc-comments-"));
	dirs.push(dir);
	for (const script of ["doc-comments.ts", "tracked-files.ts"])
		cpSync(join(import.meta.dir, script), join(dir, "scripts", script));
	linkModules(dir);
	runGit(dir, "init", "-q");
	for (const [path, content] of Object.entries(tracked)) {
		mkdirSync(dirname(join(dir, path)), { recursive: true });
		writeFileSync(join(dir, path), content);
	}
	runGit(dir, "add", "--", ...Object.keys(tracked));
	for (const [path, content] of Object.entries(untracked)) {
		mkdirSync(dirname(join(dir, path)), { recursive: true });
		writeFileSync(join(dir, path), content);
	}
	return dir;
}

function check(dir: string) {
	const result = Bun.spawnSync(["bun", "scripts/doc-comments.ts"], {
		cwd: dir,
	});
	return {
		code: result.exitCode,
		out: result.stdout.toString(),
		err: result.stderr.toString(),
	};
}

test("stacked blocks in tracked TypeScript files are refused and each pair is located on stderr", () => {
	const dir = checkout({
		"src/a.ts": [
			"/** first */",
			"/**",
			" * second",
			" */",
			"export const a = 1;",
			"/**",
			" * third",
			" */",
			"/** fourth */",
			"export const b = 2;",
		].join("\n"),
		"src/b.tsx": "/* ordinary block */\n/** doc */\nexport const b = 1;\n",
		"src/c.mts": "/** first */\n/** second */\nexport const c = 1;\n",
	});
	const result = check(dir);
	expect(result.code).not.toBe(0);
	expect(result.err).toMatch(/src\/a\.ts:(?:1|2)(?!\d)/);
	expect(result.err).toMatch(/src\/a\.ts:(?:8|9)(?!\d)/);
	expect(result.err).toMatch(/src\/b\.tsx:(?:1|2)(?!\d)/);
	expect(result.err).toMatch(/src\/c\.mts:(?:1|2)(?!\d)/);
	// R2: the fix comes last, after every pair.
	const lines = result.err.trim().split("\n");
	expect(lines.at(-1)).not.toMatch(/:\d+/);
	expect(
		lines.slice(0, -1).filter((l) => /\.(ts|tsx|mts):\d+/.test(l)),
	).toHaveLength(4);
});

test("separated blocks and untracked TypeScript files leave the check silent", () => {
	const dir = checkout(
		{
			"src/clean.ts": [
				"/** first */",
				"",
				"/** second */",
				"export const a = 1;",
				"/** third */",
				"export const b = 2;",
				"/** fourth */",
				"export const c = 3;",
			].join("\n"),
			"src/ignored.js": "/** first */\n/** second */\n",
		},
		{ "src/untracked.ts": "/** first */\n/** second */\n" },
	);
	const result = check(dir);
	expect(result.code).toBe(0);
	expect(result.out).toBe("");
	expect(result.err).toBe("");
});

test("a stacked pair at the end of a file, after a block close with a note, or on CR line ends is found, and a line comment is not a close", () => {
	const dir = checkout({
		"src/end.ts": "export const a = 1;\n/** first */\n/** second */",
		"src/cr.ts": "/** first */\r/** second */\rexport const x = 1;",
		"src/sep.ts": "/** first */\u2028/** second */\u2029export const x = 1;",
		"src/crlf.ts": "/** first */\r\n/** second */\r\nexport const x = 1;",
		"src/two.ts": "/** a */ /** b */\n/** doc */\nexport const t = 1;",
		"src/slash.ts": "// /* text */\n/** doc */\nexport const s = 1;",
		"src/note.ts": "/** stale */ // note\n/** doc */\nexport const n = 1;\n",
		"src/line.ts": "// mentions */\n/** doc */\nexport const l = 1;\n",
	});
	const result = check(dir);
	expect(result.code).toBe(1);
	expect(result.err).toMatch(/src\/end\.ts:2(?!\d)/);
	expect(result.err).toMatch(/src\/cr\.ts:1(?!\d)/);
	expect(result.err).toMatch(/src\/note\.ts:1(?!\d)/);
	expect(result.err).toMatch(/src\/sep\.ts:1(?!\d)/);
	expect(result.err).toMatch(/src\/crlf\.ts:1(?!\d)/);
	expect(result.err).toMatch(/src\/two\.ts:1(?!\d)/);
	expect(result.err).not.toContain("src/line.ts");
	expect(result.err).not.toContain("src/slash.ts");
});

test("delimiters inside a template literal, a string, a regex literal or JSX text are not comments, and U+2029 ends a line between a pair", () => {
	const dir = checkout({
		"src/template.ts": "export const t = `\n/* example */\n/** example */`;\n",
		"src/string.ts":
			'export const s = "/* a */";\nexport const u = "/** b */";\n',
		"src/jsx.tsx":
			"export const j = <div>\n/* example */\n/** example */\n</div>;\n",
		"src/regex.ts":
			"export const r = /\\/*x/;\n// */\n/** doc */\nexport const q = 1;\n",
	});
	expect(check(dir)).toEqual({ code: 0, out: "", err: "" });
	const pair = checkout({
		"src/sep.ts": "/* first */\u2029/** second */\nexport const x = 1;",
	});
	expect(check(pair).err).toMatch(/src\/sep\.ts:1(?!\d)/);
});

test("a failed scan names the cause and a fix without a stack trace", () => {
	const dir = mkdtempSync(join(tmpdir(), "doc-comments-"));
	dirs.push(dir);
	linkModules(dir);
	cpSync(
		join(import.meta.dir, "doc-comments.ts"),
		join(dir, "scripts", "doc-comments.ts"),
	);
	cpSync(
		join(import.meta.dir, "tracked-files.ts"),
		join(dir, "scripts", "tracked-files.ts"),
	);
	const result = check(dir);
	expect(result.code).toBe(2);
	expect(result.err).toContain("git ls-files failed");
	expect(result.err).toContain("Run it in a git checkout");
	expect(result.err).not.toContain("    at ");
});

test("a tracked file that cannot be read fails the check with a fix and no stack trace", () => {
	const dir = checkout({ "src/a.ts": "export const a = 1;\n" });
	// A file where the directory was makes the tracked path unreachable, not missing.
	rmSync(join(dir, "src"), { recursive: true });
	writeFileSync(join(dir, "src"), "");
	const result = check(dir);
	expect(result.code).toBe(2);
	expect(result.err).toContain("src/a.ts");
	expect(result.err).toContain("make the path named reachable and readable");
	expect(result.err).not.toContain("    at ");
});
