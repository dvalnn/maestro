import { afterEach, describe, expect, test } from "bun:test";
import { cp, mkdir, symlink } from "node:fs/promises";
import { join } from "node:path";
import type { ComposeInput } from "@maestro/core/compose";
import type { HostInstance, HostNodeResult } from "@maestro/core/host";
import { openRecord, perform } from "@maestro/core/perform";
import { type Ir, parseIr, type WorkerRef } from "@maestro/ir";
import { composeIr, fakeHost } from "@maestro/testkit";
import {
	cleanup,
	DEMO,
	demoSource,
	FIXTURES,
	packOf,
	scratch,
} from "./fixtures/packs";
import {
	claimsOf,
	codeHashOf,
	type Loader,
	moduleLoader,
	openFile,
	openPack,
	rewriteModules,
	withCurrentHashes,
} from "./loader";
import { CliError, EXIT } from "./output";

const GOLDEN = join(FIXTURES, "../../../ir/fixtures");
const SHA256 = /^sha256:[0-9a-f]{64}$/;

afterEach(cleanup);

function built(
	result: ReturnType<Awaited<ReturnType<typeof openPack>>["build"]>,
): Ir {
	if (!result.ok) throw new Error(JSON.stringify(result.diagnostics));
	return result.ir;
}

const composed = (ir: Ir, loader: Loader, over: Partial<ComposeInput> = {}) =>
	composeIr(ir, { loadCode: loader.loadCode, ...over });

const demoPack = async () =>
	openPack({ dir: await packOf(join(DEMO, "index.ts"), await scratch()) });

const golden = async (name: string) => {
	const parsed = parseIr(await Bun.file(join(GOLDEN, name)).json());
	if (!parsed.ok) throw new Error(JSON.stringify(parsed.diagnostics));
	return parsed.ir;
};

const refsOf = (ir: Ir): WorkerRef[] =>
	ir.nodes.flatMap((n) => {
		if (n.kind === "code") return [n.worker];
		return (n.kind === "parMap" || n.kind === "parFind") && n.key
			? [n.key]
			: [];
	});

const workerOf = (ir: Ir, id: string) => {
	const node = ir.nodes.find((n) => n.id === id);
	if (node?.kind !== "code") throw new Error(`no code node '${id}'`);
	return node.worker;
};

describe("a pack", () => {
	test("builds through its bundle, names its functions by identity, and composes", async () => {
		const pack = await demoPack();
		expect(pack.pack).toEqual({ id: "demo", version: "1.0.0" });
		expect(claimsOf([pack])).toEqual({
			demo: { echo: ["times"], greet: ["name", "loud"], ticket: ["handle"] },
		});
		const ir = built(pack.build("greet", { name: "x" }));
		const hash = await Bun.file(join(pack.dir, "index.js")).bytes();
		const expected = `sha256:${new Bun.CryptoHasher("sha256").update(hash).digest("hex")}`;
		expect(workerOf(ir, "helpers_exclaim")).toEqual({
			runtime: "ts",
			module: "index.js",
			export: "helpers.exclaim",
			codeHash: expected,
		});
		expect(workerOf(ir, "shape").export).toBe("shape");
		expect((await composed(ir, pack)).ok).toBe(true);
	});

	test("opens a prerelease SDK when the range admits its release without naming its prerelease", async () => {
		const opened = [];
		for (const [sdk, range] of [
			["0.4.0-rc.2", "*"],
			["0.4.0-rc.2", "^0.4.0"],
			["0.5.0-rc.1", ">=0.4.0-rc.2"],
		]) {
			const dir = await packOf(join(DEMO, "index.ts"), await scratch(), {
				sdk: range,
			});
			opened.push(
				await openPack({ dir }, sdk).then(
					(pack) => pack.pack,
					(e: Error) => e.message,
				),
			);
		}
		expect(opened).toEqual([
			{ id: "demo", version: "1.0.0" },
			{ id: "demo", version: "1.0.0" },
			{ id: "demo", version: "1.0.0" },
		]);
	});

	test("ranks prereleases by their exact version when the range names their release", async () => {
		const dir = await packOf(join(DEMO, "index.ts"), await scratch(), {
			sdk: ">=0.4.0-rc.2",
		});
		const error = await openPack({ dir }, "0.4.0-rc.1").catch(
			(e: Error) => e.message,
		);
		expect(error).toBe(
			`pack 'demo' at ${dir} needs SDK >=0.4.0-rc.2, and this maestro has 0.4.0-rc.1\nRebuild the pack against SDK 0.4.0-rc.1, or remove ${dir}`,
		);
		const pack = await openPack({ dir }, "0.4.0-rc.3");
		expect(pack.pack).toEqual({ id: "demo", version: "1.0.0" });
	});

	test("refuses an SDK and its release outside the range with the existing message and fix", async () => {
		const dir = await packOf(join(DEMO, "index.ts"), await scratch(), {
			sdk: "^99.0.0",
		});
		const error = await openPack({ dir }, "0.4.0-rc.2").catch(
			(e: Error) => e.message,
		);
		expect(error).toBe(
			`pack 'demo' at ${dir} needs SDK ^99.0.0, and this maestro has 0.4.0-rc.2\nRebuild the pack against SDK 0.4.0-rc.2, or remove ${dir}`,
		);
	});

	test("refuses a stable SDK outside the range", async () => {
		const dir = await packOf(join(DEMO, "index.ts"), await scratch(), {
			sdk: "^0.4.1",
		});
		const error = await openPack({ dir }, "0.4.0").catch(
			(e: Error) => e.message,
		);
		expect(error).toBe(
			`pack 'demo' at ${dir} needs SDK ^0.4.1, and this maestro has 0.4.0\nRebuild the pack against SDK 0.4.0, or remove ${dir}`,
		);
	});

	test("refuses a prerelease SDK whose release falls past the range's upper bound", async () => {
		const dir = await packOf(join(DEMO, "index.ts"), await scratch(), {
			sdk: "<0.5.0",
		});
		const error = await openPack({ dir }, "0.5.0-rc.1").catch(
			(e: Error) => e.message,
		);
		expect(error).toBe(
			`pack 'demo' at ${dir} needs SDK <0.5.0, and this maestro has 0.5.0-rc.1\nRebuild the pack against SDK 0.5.0-rc.1, or remove ${dir}`,
		);
	});

	test("opens a prerelease SDK with build metadata when the range admits its release", async () => {
		const dir = await packOf(join(DEMO, "index.ts"), await scratch(), {
			sdk: "^0.4.0",
		});
		const pack = await openPack({ dir }, "0.4.0-rc.2+abc123");
		expect(pack.pack).toEqual({ id: "demo", version: "1.0.0" });
	});

	test("refuses a prerelease SDK when the range only admits a later release", async () => {
		const dir = await packOf(join(DEMO, "index.ts"), await scratch(), {
			sdk: "^0.4.1",
		});
		const error = await openPack({ dir }, "0.4.0-rc.2").catch(
			(e: Error) => e.message,
		);
		expect(error).toBe(
			`pack 'demo' at ${dir} needs SDK ^0.4.1, and this maestro has 0.4.0-rc.2\nRebuild the pack against SDK 0.4.0-rc.2, or remove ${dir}`,
		);
	});

	test.each<
		[string, Record<string, unknown>, string, { at?: string; sdk?: string }?]
	>([
		[
			"a missing directory",
			{},
			"pack directory '<dir>/nope' does not exist",
			{ at: "nope" },
		],
		["a missing manifest", {}, "Give the pack a JSON manifest", { at: ".." }],
		[
			"a manifest off its schema",
			{ sdk: undefined },
			"maestro-pack.json: manifest must have required property 'sdk'",
		],
		[
			"an SDK out of range",
			{ sdk: "^99.0.0" },
			"pack 'demo' at <dir> needs SDK ^99.0.0, and this maestro has",
		],
		[
			"a manifest naming hosts",
			{ hosts: { fake: "^1.0.0" } },
			"maestro-pack.json: manifest must NOT have additional properties",
		],
		[
			"an entry outside the pack",
			{ entry: "../index.js" },
			"pack 'demo' at <dir> has entry '../index.js' outside its directory",
		],
		[
			"an entry that links outside the pack",
			{ entry: "link.js" },
			"pack 'demo' at <dir> has entry 'link.js' outside its directory",
		],
		[
			"an entry that does not import",
			{ entry: "broken.js" },
			"pack 'demo' at <dir>: cannot load its entry 'broken.js'",
		],
		[
			"an entry that is a directory",
			{ entry: "dist" },
			"pack 'demo' at <dir>: cannot load its entry 'dist'",
		],
		[
			"an entry without the SDK's glue",
			{ entry: "plain.js" },
			"pack 'demo' at <dir>: its entry exports no describe() and build()",
		],
		[
			"an entry whose describe() is off shape",
			{ entry: "odd.js" },
			"pack 'demo' at <dir>: describe().0 must have required property 'name'",
		],
		[
			"a composition that declares another pack than the manifest's",
			{ id: "other" },
			"pack 'other' at <dir>: composition 'echo' declares pack 'demo'\nDrop its export, or set its pack to 'other'",
		],
	])("refuses %s, naming the pack", async (_, over, message, how = {}) => {
		const dir = await packOf(
			join(DEMO, "index.ts"),
			join(await scratch(), "pack"),
			over,
		);
		await mkdir(join(dir, "dist"));
		await Bun.write(join(dir, "broken.js"), "export const = ;");
		await Bun.write(join(dir, "plain.js"), "export const x = 1;");
		await Bun.write(
			join(dir, "odd.js"),
			"export const describe = () => [{}];\nexport const build = () => '';",
		);
		await Bun.write(join(dir, "../index.js"), "");
		await symlink(join(dir, "../index.js"), join(dir, "link.js"));
		const error = await openPack(
			{ dir: join(dir, how.at ?? ".") },
			how.sdk,
		).catch((e: Error) => e);
		expect(error).toBeInstanceOf(CliError);
		expect(String(error).replaceAll(dir, "<dir>")).toContain(message);
	});

	test("refuses an invalid manifest id without printing its pattern", async () => {
		const dir = await packOf(join(DEMO, "index.ts"), await scratch(), {
			id: "Bad/id",
		});
		const manifest = join(dir, "maestro-pack.json");
		const error = await openPack({ dir }).catch((e: Error) => e.message);
		expect(error).toEqual(expect.stringContaining(`${manifest}: manifest.id`));
		expect(error).not.toEqual(expect.stringContaining("^[a-z][a-z0-9_-]*$"));
	});

	test("fails a build whose IR breaks the schema, which the pack itself does not check", async () => {
		const dir = await packOf(join(DEMO, "index.ts"), await scratch(), {
			entry: "bad.js",
		});
		await Bun.write(
			join(dir, "bad.js"),
			`export const describe = () => [{ name: "bad", params: { properties: {}, required: [] }, examples: [] }];
export const build = () => '{"irVersion":"1.0"}';`,
		);
		const result = (await openPack({ dir })).build("bad", {});
		expect(result.ok ? [] : result.diagnostics).toContainEqual(
			expect.objectContaining({
				code: "IR.schema",
				message: expect.stringContaining("missing required property 'nodes'"),
			}),
		);
	});

	test("gives a throw of its entry as a diagnostic, with a fix when the message holds none", async () => {
		const dir = await packOf(join(DEMO, "index.ts"), await scratch());
		await Bun.write(join(dir, "index.js"), 'throw new Error("no cover");');
		await expect(openPack({ dir })).rejects.toMatchObject({
			diagnostics: [
				{
					code: "BUILD.threw",
					hint: expect.stringContaining(`remove ${dir}`),
				},
			],
		});
	});

	test("rethrows an error of maestro's own from before the build function runs", async () => {
		const pack = await demoPack();
		expect(() => pack.build("greet", { name: () => "x" })).toThrow("cloned");
	});

	test("refuses two packs that share an id, naming both", async () => {
		const one = await demoPack();
		const two = await demoPack();
		expect(() => claimsOf([one, two])).toThrow(
			`pack id 'demo' is taken twice, by ${one.dir} and by ${two.dir}`,
		);
	});
});

describe("a bare file", () => {
	test("builds from its own entry, bundled in memory, and composes", async () => {
		const file = await openFile(join(FIXTURES, "hello.ts"));
		expect(file.pack).toEqual({ id: "hello", version: "0.0.0" });
		const ir = built(file.build("hello", {}));
		expect(workerOf(ir, "exclaim")).toMatchObject({
			module: "hello.ts",
			export: "exclaim",
		});
		expect(workerOf(ir, "exclaim").codeHash).toMatch(SHA256);
		expect((await composed(ir, file)).ok).toBe(true);
	});

	test("names helpers by distinct relative paths and takes the sorted first export", async () => {
		const dir = await scratch();
		await Bun.write(
			join(dir, "a.dir/tool.ts"),
			"export function zeta() { return {}; } export { zeta as alpha };",
		);
		await Bun.write(
			join(dir, "a.dir/tool.js"),
			"export function second() { return {}; }",
		);
		await Bun.write(
			join(dir, "z/tool.ts"),
			`export { zeta as alias } from "../a.dir/tool.ts";
export function third() { return {}; }`,
		);
		const entry = join(dir, "tools.ts");
		await Bun.write(
			entry,
			`import { code, composition } from "@maestro/sdk";
import { alias, third } from "./z/tool.ts";
import { second } from "./a.dir/tool.js";
export const tools = composition("tools", { examples: [{}] }, () => {
	code(alias);
	code(second);
	return code(third);
});`,
		);
		const result = (await openFile(entry)).build("tools", {});
		expect(result.ok).toBe(true);
		const refs = refsOf(built(result));
		expect(refs.map((ref) => ref.export).toSorted()).toEqual([
			"a%2Edir/tool%2Ejs.second",
			"a%2Edir/tool%2Ets.alpha",
			"z/tool%2Ets.third",
		]);
		expect(refs.map((ref) => ref.module)).toEqual([
			"tools.ts",
			"tools.ts",
			"tools.ts",
		]);
	});

	test("refuses a code function that neither the entry nor its relative modules export", async () => {
		const dir = await scratch();
		await Bun.write(join(dir, "helper.ts"), 'export const text = "hello";');
		const entry = join(dir, "private.ts");
		await Bun.write(
			entry,
			`import { code, composition, Text } from "@maestro/sdk";
import { text } from "./helper.ts";
function local() { return { text }; }
export const hidden = composition("hidden", { examples: [{}] }, () =>
	code(local, { out: { text: Text() } }),
);`,
		);
		const result = (await openFile(entry)).build("hidden", {});
		expect(result.ok ? [] : result.diagnostics.map((d) => d.code)).toContain(
			"SCOPE.export",
		);
	});

	test("names a helper by its path from the file when reached through a symlinked directory", async () => {
		const dir = await scratch();
		await Bun.write(
			join(dir, "real/lib/util.ts"),
			"export function tally() { return {}; }",
		);
		await Bun.write(
			join(dir, "real/t.ts"),
			`import { code, composition } from "@maestro/sdk";
import { tally } from "./lib/util.ts";
export const t = composition("t", { examples: [{}] }, () => code(tally));`,
		);
		await symlink(join(dir, "real"), join(dir, "link"));
		const ir = built((await openFile(join(dir, "link/t.ts"))).build("t", {}));
		expect(refsOf(ir).map((ref) => ref.export)).toEqual([
			"lib/util%2Ets.tally",
		]);
	});

	test("exports only the file's own names when it imports no relative module", async () => {
		const dir = await scratch();
		const entry = join(dir, "solo.ts");
		await Bun.write(
			entry,
			`import { code, composition } from "@maestro/sdk";
export function one() { return {}; }
export const solo = composition("solo", { examples: [{}] }, () => code(one));`,
		);
		const { text = "" } = await openFile(entry);
		const encoded = Buffer.from(text).toString("base64");
		const namespace = await import(`data:text/javascript;base64,${encoded}`);
		expect(Object.keys(namespace).toSorted()).toEqual([
			"build",
			"describe",
			"one",
			"solo",
		]);
	});

	test.each([
		[
			"the author's line when the SDK crashes in a call",
			"const node = code(undefined as never);\nreturn node;",
			{ hint: "Fix the file", source: { line: 3, column: 14 } },
		],
		[
			"no line when the stack holds no author frame",
			"return code(undefined as never);",
			{ code: "BUILD.threw", source: undefined },
		],
		[
			"the author's line when the message names lines of other files",
			'throw new Error([1, 2, 3, 4, 5, 6].map((n) => "outline.yaml:" + n + ":1").join("\\n"));',
			{ source: { line: 3, column: 11 } },
		],
		[
			"no line for a thrown value without a stack",
			'throw "no outline";',
			{ message: expect.stringMatching(/no outline$/), source: undefined },
		],
		[
			"the error's name when it has no message",
			"throw new RangeError();",
			{ message: expect.stringMatching(/threw: RangeError$/) },
		],
		[
			"the diagnostic of another SDK copy as it is",
			'throw Object.assign(new Error(), { diagnostic: { code: "ACME.region", message: "no region" } });',
			{ code: "ACME.region", message: "no region" },
		],
	])("a build throw gives %s", async (_, body, expected) => {
		const entry = join(await scratch(), "draft.ts");
		await Bun.write(
			entry,
			`import { code, composition } from "@maestro/sdk";
export const draft = composition("draft", { examples: [{}] }, () => {
${body}
});`,
		);
		const result = (await openFile(entry)).build("draft", {});
		expect(result.ok ? [] : result.diagnostics).toMatchObject([expected]);
	});

	test("locates a throw in a file or helper reached through a symlinked directory", async () => {
		const dir = await scratch();
		await Bun.write(
			join(dir, "real/lib/util.ts"),
			'export function fail() {\n\tthrow new Error("helper");\n}',
		);
		await Bun.write(
			join(dir, "real/t.ts"),
			`import { composition } from "@maestro/sdk";
import { fail } from "./lib/util.ts";
export const own = composition("own", { examples: [{}] }, () => {
	throw new Error("entry");
});
export const helped = composition("helped", { examples: [{}] }, () => {
	fail();
	return 1;
});`,
		);
		await symlink(join(dir, "real"), join(dir, "link"));
		const file = await openFile(join(dir, "link/t.ts"));
		const sourceOf = (name: string) => {
			const result = file.build(name, {});
			return result.ok ? undefined : result.diagnostics[0]?.source;
		};
		expect(sourceOf("own")).toMatchObject({
			file: join(dir, "real/t.ts"),
			line: 4,
		});
		expect(sourceOf("helped")).toMatchObject({
			file: join(dir, "real/lib/util.ts"),
			line: 2,
		});
	});

	test("keeps the text it bundled, which its codeHash names", async () => {
		const file = await openFile(join(FIXTURES, "hello.ts"));
		const ir = built(file.build("hello", {}));
		expect(file.text).toBeDefined();
		expect(file.text).not.toContain("sourceMappingURL=");
		expect(file.text).not.toContain("debugId=");
		expect(workerOf(ir, "exclaim").codeHash).toBe(codeHashOf(file.text ?? ""));
	});

	test("hashes its imports, so a changed helper changes its codeHash", async () => {
		const dir = await scratch();
		await cp(FIXTURES, dir, { recursive: true, verbatimSymlinks: true });
		const hash = async () =>
			workerOf(
				built((await openFile(join(dir, "hello.ts"))).build("hello", {})),
				"exclaim",
			).codeHash;
		const before = await hash();
		await Bun.write(
			join(dir, "demo/helpers.ts"),
			"export const exclaim = () => ({ text: '?' });",
		);
		expect(await hash()).not.toBe(before);
	});

	test("loads when it re-exports another pack's tagged composition", async () => {
		const dir = await scratch();
		await cp(FIXTURES, dir, { recursive: true, verbatimSymlinks: true });
		const file = join(dir, "mine.ts");
		await Bun.write(file, 'export { echo } from "./demo/index";\n');
		const bundle = await openFile(file);
		expect(bundle.compositions.map((c) => [c.name, c.pack])).toEqual([
			["echo", "demo"],
		]);
	});

	test("inlines a Markdown text import into the IR", async () => {
		const dir = await scratch();
		await Bun.write(join(dir, "prompt.md"), "# Task\n\nMarkdown marker.\n");
		const file = join(dir, "texted.ts");
		await Bun.write(
			file,
			`import { code, composition, Text } from "@maestro/sdk";
import TEXT from "./prompt.md" with { type: "text" };
export const same = (i: { text: string }) => i;
export const texted = composition("texted", { examples: [{}] }, () =>
	code(same, { in: { text: TEXT }, out: { text: Text() } }),
);
`,
		);
		const ir = built((await openFile(file)).build("texted", {}));
		expect(JSON.stringify(ir)).toContain("# Task\\n\\nMarkdown marker.");
	});

	test.each([
		["view/theme.css", "body { color: red; }", 'import "./view/theme.css";'],
		[
			"view/page.html",
			'<!doctype html><script type="module" src="./page.js"></script>',
			'export { default as page } from "./view/page.html";',
		],
	])(
		"refuses a plain import of %s by its source path",
		async (path, content, assetImport) => {
			const dir = await scratch();
			const file = join(dir, "view.ts");
			await Promise.all([
				Bun.write(join(dir, path), content),
				Bun.write(join(dir, "view/page.js"), 'export const title = "Page";'),
				Bun.write(
					file,
					`${assetImport}
import { code, composition } from "@maestro/sdk";
export const show = () => ({});
export const view = composition("view", { examples: [{}] }, () => code(show));`,
				),
			]);

			const refusal = await openFile(file).then(
				() => "",
				(error: Error) => error.message,
			);
			expect(refusal.split(path)).toHaveLength(2);
			expect(refusal).not.toContain("view/page.js");
		},
	);

	test("inlines binary imports with base64 and bytes into the IR", async () => {
		const dir = await scratch();
		const file = join(dir, "binary.ts");
		await Promise.all([
			Bun.write(join(dir, "encoded.bin"), Uint8Array.of(0, 255)),
			Bun.write(join(dir, "raw.bin"), Uint8Array.of(128, 1)),
			Bun.write(
				file,
				`import { code, composition, Text } from "@maestro/sdk";
import encoded from "./encoded.bin" with { type: "base64" };
import raw from "./raw.bin" with { type: "bytes" };
export const same = (i: { text: string }) => i;
export const binary = composition("binary", { examples: [{}] }, () =>
	code(same, { in: { text: encoded + ":" + raw.join(",") }, out: { text: Text() } }),
);`,
			),
		]);

		const ir = built((await openFile(file)).build("binary", {}));
		expect(ir.nodes[0]).toMatchObject({ literals: { text: "AP8=:128,1" } });
	});

	test("refuses a file whose import does not resolve, naming the import and where it sits", async () => {
		const file = join(await scratch(), "lost.ts");
		await Bun.write(file, 'import x from "./nope";\nexport const y = x;\n');
		const error = (await openFile(file).catch((e: CliError) => e)) as CliError;
		expect(error.message).toContain(`${file}:1:15`);
		expect(error.message).toContain("./nope");
		expect(error.exit).toBe(EXIT.failed);
	});

	test("fails a function exported under two names, naming both, with no location inside its bundle", async () => {
		const file = await openFile(join(FIXTURES, "twice.ts"));
		const result = file.build("twice", {});
		expect(result.ok ? [] : result.diagnostics).toEqual([
			{
				code: "SCOPE.export",
				severity: "error",
				message:
					"function 'exclaim' is exported under two names, 'again.exclaim' and 'exclaim'",
				hint: expect.any(String),
			},
		]);
	});
});

describe("an IR file", () => {
	test("loads its modules relative to its directory, checked against codeHash, and composes", async () => {
		const result = await composed(
			await golden("minimal.json"),
			moduleLoader(GOLDEN),
		);
		expect(result.ok).toBe(true);
	});

	test.each([
		[
			"a module whose bytes differ from its codeHash",
			(text: string) => `${text}\n`,
			false,
			/'greet\.ts'.*sha256:\w+.*sha256:54d8\w+/,
			/codeHash/,
		],
		[
			"a module that imports a file its codeHash does not cover",
			(text: string) => `import "./helper";\n${text}`,
			true,
			/'greet\.ts'.*'\.\/helper'/,
			/maestro compose --out/,
		],
		[
			"a module that imports the SDK's loader subpath",
			(text: string) => `import "@maestro/sdk/loader";\n${text}`,
			true,
			/'greet\.ts'.*'@maestro\/sdk\/loader'/,
			/maestro compose --out/,
		],
		["a missing module", undefined, false, /\S+\/greet\.ts/, /\S/],
	])(
		"refuses %s before any node starts",
		async (_, edit, rehash, message, hint) => {
			const dir = await scratch();
			const file = join(dir, "greet.ts");
			if (edit)
				await Bun.write(
					file,
					edit(await Bun.file(join(GOLDEN, "greet.ts")).text()),
				);
			await Bun.write(join(dir, "helper.ts"), "");
			const loader = moduleLoader(dir);
			const ir = await golden("minimal.json");
			const result = await composed(
				rehash ? await withCurrentHashes(ir, loader.codeHash) : ir,
				loader,
			);
			expect(result.ok ? [] : result.diagnostics).toMatchObject([
				{
					code: "SCOPE.export",
					message: expect.stringMatching(message),
					hint: expect.stringMatching(hint),
				},
			]);
		},
	);

	test("resolves maestro:stdlib to the engine's stdlib, and an export it lacks is a compose error", async () => {
		const ir = await golden("fanout-fanin-loop.json");
		expect((await composed(ir, moduleLoader(GOLDEN))).ok).toBe(true);
		const lacking = {
			...ir,
			nodes: ir.nodes.map((n) =>
				n.kind === "code" && n.worker.export === "get"
					? { ...n, worker: { ...n.worker, export: "nope" } }
					: n,
			),
		};
		const result = await composed(lacking, moduleLoader(GOLDEN));
		expect(result.ok ? [] : result.diagnostics.map((d) => d.message)).toEqual([
			expect.stringContaining(
				": maestro's stdlib has no exported function 'nope'",
			),
		]);
	});

	test.each([
		[
			"a pack built",
			async () => {
				const pack = await demoPack();
				return {
					ir: built(pack.build("greet", { name: "x" })),
					from: pack.dir,
				};
			},
		],
		[
			"a file naming the stdlib",
			async () => ({
				ir: await golden("fanout-fanin-loop.json"),
				from: GOLDEN,
			}),
		],
		[
			"a file naming a group's key function",
			async () => ({
				ir: await golden("guards-and-escalation.json"),
				from: GOLDEN,
			}),
		],
	])(
		"IR %s, with its modules rewritten relative to another directory, loads from there",
		async (_, source) => {
			const { ir, from } = await source();
			const out = join(await scratch(), "saved");
			await mkdir(out);
			const rewritten = rewriteModules(ir, from, out);
			const loader = moduleLoader(out);
			const refs = refsOf(rewritten);
			expect(refs.length).toBeGreaterThan(0);
			const loaded = await Promise.all(refs.map((ref) => loader.loadCode(ref)));
			expect(loaded.map((code) => typeof code)).toEqual(
				refs.map(() => "function"),
			);
			expect(
				refsOf(rewritten).map((r) => r.module === "maestro:stdlib"),
			).toEqual(refsOf(ir).map((r) => r.module === "maestro:stdlib"));
		},
	);
});

describe("a held module", () => {
	test("a second load returns the first bytes after the file is overwritten", async () => {
		const dir = await scratch();
		const file = join(dir, "greet.ts");
		const source = await Bun.file(join(GOLDEN, "greet.ts")).text();
		await Bun.write(file, source);
		await Bun.write(join(dir, "helper.ts"), "");
		const loader = moduleLoader(dir);
		const ref: WorkerRef = {
			runtime: "ts",
			module: "greet.ts",
			export: "greet",
			codeHash: "sha256:unused",
		};
		const before = await loader.codeHash(ref);
		await Bun.write(file, `${source}\n// rebuilt\n`);
		expect(await loader.codeHash(ref)).toBe(before);
		expect(await moduleLoader(dir).codeHash(ref)).not.toBe(before);
	});
	test("a pack rebuilt after it opened still loads its code nodes from the first build", async () => {
		const dir = await scratch();
		const packDir = join(dir, "pack");
		await mkdir(packDir);
		await packOf(join(await demoSource(), "index.ts"), packDir);
		const first = await openPack({ dir: packDir });
		await packOf(
			join(await demoSource((t) => t.replace('"v1"', '"v2"')), "index.ts"),
			packDir,
		);
		const ir = built(first.build("greet", { name: "x" }));
		expect((await composed(ir, first)).ok).toBe(true);
		const second = await openPack({ dir: packDir });
		expect((await composed(ir, second)).ok).toBe(false);
	});
});

describe("resume", () => {
	test("a resume from a node of a changed bundle runs the new code, and not an unchanged host node", async () => {
		const dir = await scratch();
		const packDir = join(dir, "pack");
		await mkdir(packDir);
		await packOf(join(await demoSource(), "index.ts"), packDir);
		const first = await openPack({ dir: packDir });
		const record = openRecord(join(dir, "record.db"));
		const started: string[] = [];
		const attempts = new Map<string, number>();
		const step = (instance: HostInstance): HostNodeResult => {
			const id = instance.node.id;
			started.push(id);
			attempts.set(id, (attempts.get(id) ?? 0) + 1);
			if (id === "echo/echo" && attempts.get(id) === 1)
				return { outcome: "failed", reason: "flaky" };
			return { outcome: "ok", outputs: { text: id } };
		};
		const hosts = [fakeHost({ steps: { first: step, "echo/echo": step } })];
		const options = {
			hosts,
			config: { values: { dataRoot: dir }, sources: [], layers: [] },
			roots: { user: join(dir, "roots"), packs: {} },
			recordPath: join(dir, "record.db"),
			dir,
			concurrency: 4,
		};
		const ir = built(first.build("greet", { name: "x" }));
		const failed = await perform({
			...options,
			ir,
			loadCode: first.loadCode,
		});
		expect((await failed.done).outcome).toBe("failed");

		await packOf(
			join(await demoSource((t) => t.replace('"v1"', '"v2"')), "index.ts"),
			packDir,
		);
		const second = await openPack({ dir: packDir });
		const stored = record.find(failed.id)?.ir;
		if (!stored) throw new Error("the failed concert is not recorded");
		expect((await composed(stored, second)).ok).toBe(false);
		const rehashed = await withCurrentHashes(stored, second.codeHash);
		expect((await composed(rehashed, second)).ok).toBe(true);
		const resumed = await perform({
			...options,
			ir: rehashed,
			resume: failed.id,
			from: { node: "shape", keys: [] },
			loadCode: second.loadCode,
		});
		expect(await resumed.done).toMatchObject({
			outcome: "ok",
			outputs: { text: "echo/echo" },
		});
		expect(started).toEqual(["first", "echo/echo", "echo/echo"]);
		const shape = record
			.instances(failed.id)
			.filter((i) => i.node === "shape" && !i.stale);
		expect(shape.map((i) => i.outputs)).toEqual([{ text: "first v2" }]);
		record.close();
	});
});
