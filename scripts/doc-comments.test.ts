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
	exceptions: { file: string; symbol?: string; reason: string }[] = [],
) {
	const dir = mkdtempSync(join(tmpdir(), "doc-comments-"));
	dirs.push(dir);
	for (const script of ["doc-comments.ts", "lintable-files.ts"])
		cpSync(join(import.meta.dir, script), join(dir, "scripts", script));
	writeFileSync(
		join(dir, "scripts", "doc-comments-exceptions.json"),
		JSON.stringify(exceptions),
	);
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

test("separated blocks leave the check silent", () => {
	const dir = checkout({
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
	});
	const result = check(dir);
	expect(result.code).toBe(0);
	expect(result.out).toBe("");
	expect(result.err).toBe("");
});

test("a new file git does not track is checked, and one it ignores is not", () => {
	const stacked = "/** first */\n/** second */\n";
	const dir = checkout(
		{ ".gitignore": "ignored.ts\n" },
		{ "src/untracked.ts": stacked, "src/ignored.ts": stacked },
	);
	const result = check(dir);
	expect(result.code).toBe(1);
	expect(result.err).toContain("src/untracked.ts:1");
	expect(result.err).not.toContain("src/ignored.ts");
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
			"export const j = <div>\n/* example */\n/** example */\n</div>;\nexport const k = <p>/** example */ text</p>;\n",
		"src/regex.ts":
			"export const r = /\\/*x/;\n// */\n/** doc */\nexport const q = 1;\n",
	});
	expect(check(dir)).toEqual({ code: 0, out: "", err: "" });
	const pair = checkout({
		"src/sep.ts": "/* first */\u2029/** second */\nexport const x = 1;",
	});
	expect(check(pair).err).toMatch(/src\/sep\.ts:1(?!\d)/);
});

const words = (n: number) => Array(n).fill("w").join(" ");

const located = (text: string, pattern: RegExp) =>
	[...text.matchAll(pattern)].map((m) => m[0]);

// `file:line` of each line holding the marker `BAD`.
const marked = (file: string, lines: string[]) =>
	lines.flatMap((line, i) =>
		line.includes("BAD") ? [`${file}:${i + 1}`] : [],
	);

test("a doc comment is refused unless it sits on an export, an exported object's member or a member of an interface, type literal, class or enum", () => {
	const lines = [
		"/** ok: export */",
		"export const a = 1;",
		"/** ok: by name */",
		"const b = 1;",
		"/** ok: renamed */",
		"const r = 1;",
		"/** ok: second declarator */",
		"const d1 = 1, d2 = 2;",
		"/** ok: destructured */",
		"const { e1 } = { e1: 1 };",
		"/** ok: through an exported name */",
		"const holder = { m5 };",
		"export { b, r as z, d2, e1, holder };",
		"export { d } from './x';",
		"/** BAD: not exported, its name only re-exported from another module */",
		"const d = 1;",
		"/** ok: shorthand of an exported object */",
		"function m1() {}",
		"/** ok: renamed in an exported object */",
		"function m2() {}",
		"/** ok: nested in an exported object */",
		"function m3() {}",
		"/** ok: default-exported object */",
		"function m4() {}",
		"/** ok: member of an object exported by name */",
		"function m5() {}",
		"/** BAD: member of an object that is not exported */",
		"function m6() {}",
		"const unused = { m6 };",
		"export const iter = { m1 };",
		"export const loop = { while: m2, inner: { m3 } } as const;",
		"export default { m4 } satisfies object;",
		"export const o = {",
		"  /** BAD: property */",
		"  p: 1,",
		"};",
		"type T = {",
		"  /** ok: literal member */",
		"  q: string;",
		"};",
		"class K {",
		"  /** ok: class member */",
		"  m = 1;",
		"}",
		"const KE = class {",
		"  /** ok: class expression member */",
		"  m = 1;",
		"};",
		"enum E {",
		"  /** ok: enum member */",
		"  A,",
		"}",
		"interface I {",
		"  /** ok: interface member */",
		"  m: string;",
		"}",
		"interface /** BAD: name */ Named {}",
		"class Sub extends /** BAD: heritage */ K {}",
		"interface J {",
		"  m: string;",
		"  /** BAD: before the closing brace */",
		"}",
		"const s = 1; /** BAD: trailing */",
		"export const after = 1;",
		"export function f() {",
		"  /** BAD: local sharing an exported name */",
		"  const b = 1;",
		"  return b;",
		"}",
	];
	const result = check(checkout({ "src/doc.ts": lines.join("\n") }));
	expect(result.code).toBe(1);
	expect(located(result.err, /src\/doc\.ts:\d+/g)).toEqual(
		marked("src/doc.ts", lines),
	);
	expect(result.err.trim().split("\n").at(-1)).toContain("Use `//`");
});

test("a comment over 40 words is refused unless it is a directive or listed, and a listed exception that matches none is refused", () => {
	const a = [
		"export const keep = 1;",
		`// BAD ${words(20)}`,
		`// ${words(20)}`,
		"export const b = 2;",
		"/**",
		` * ${words(40)}`,
		" */",
		"export const c = 3;",
		`// biome-ignore lint/a: ${words(50)}`,
		`// @ts-expect-error ${words(50)}`,
		`/* @ts-ignore ${words(50)} */`,
		`// @ts-nocheck ${words(50)}`,
		`/// <reference path="x" /> ${words(50)}`,
		`/// <amd-module name="x" /> ${words(50)}`,
		`/// BAD ${words(40)}`,
		`export const t = 1; // ${words(30)}`,
		`// ${words(30)}`,
		"",
		`// ${words(30)}`,
		`export const w = 1; // ${words(30)}`,
	];
	const ex = [
		`// ${words(41)}`,
		"export function longOne() {",
		`  // ${words(41)}`,
		"}",
		`export const u = 1; // ${words(41)}`,
		"export const v = 1;",
		`// BAD ${words(41)}`,
		"export function other() {}",
	];
	const dir = checkout(
		{
			"src/a.ts": a.join("\n"),
			"src/ex.ts": ex.join("\n"),
			"src/ex2.ts": `// BAD ${words(41)}\nexport function longOne() {}\n`,
			"src/header.ts": `// ${words(41)}\nimport "./ex";\n`,
			"src/gone.ts": "// short\nexport const gone = 1;\n",
		},
		{},
		[
			{ file: "src/ex.ts", symbol: "longOne", reason: "r" },
			{ file: "src/ex.ts", symbol: "u", reason: "r" },
			{ file: "src/header.ts", reason: "r" },
			{ file: "src/gone.ts", symbol: "gone", reason: "r" },
		],
	);
	const result = check(dir);
	expect(result.code).toBe(1);
	expect(located(result.err, /src\/\w+\.ts:\d+/g)).toEqual([
		...marked("src/a.ts", a),
		...marked("src/ex.ts", ex),
		"src/ex2.ts:1",
	]);
	expect(result.err).toContain(
		"doc-comments-exceptions.json: src/gone.ts gone",
	);
	expect(result.err).not.toMatch(/src\/header\.ts/);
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
		join(import.meta.dir, "lintable-files.ts"),
		join(dir, "scripts", "lintable-files.ts"),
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
