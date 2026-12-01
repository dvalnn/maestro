import { afterEach, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import type { HarnessRequest } from "@maestro/host-repo/harness";
import { cleanup } from "./fixtures/packs";
import { GREET, hostOf, json, world } from "./fixtures/world";
import * as hosts from "./hosts";
import { builtinHosts } from "./hosts";

afterEach(cleanup);

const COLUMNS = 80;

/**
 * A world whose workspace forks the demo pack's `builder`, tuned by the workspace and user config files and by preset
 * `risky`, and holds a profile with no model; the user holds a pi profile.
 */
async function roster() {
	const w = await world();
	const write = (path: string, text: string) => Bun.write(path, text);
	const builder = join(w.cwd, ".maestro/profiles/demo/builder");
	await mkdir(join(w.cwd, ".maestro/skills/jj"), { recursive: true });
	await Promise.all([
		write(
			join(builder, "profile.yaml"),
			"runtime: { harness: claude, model: sonnet, thinking: high }\ninstructions: instructions.md\nattachments:\n  style: { path: style.md, hint: for the house style }\nlimits: { timeout: 45m, tokens: 2000000 }\ncontext: { strategy: handoff, at: 25%, max: 2 }\n",
		),
		write(join(builder, "instructions.md"), "Build it.\nTest it.\n"),
		write(join(builder, "style.md"), "terse\n"),
		write(
			join(w.pack, "profiles/builder/profile.yaml"),
			"limits: { tokens: 1 }\n",
		),
		write(
			join(w.pack, "profiles/reviewer/profile.yaml"),
			"runtime: { harness: stub, model: none }\n",
		),
		write(
			join(w.cwd, ".maestro/profiles/broken/profile.yaml"),
			"runtime: { harness: pi }\n",
		),
		write(
			join(w.cwd, ".maestro/profiles/slow/profile.yaml"),
			"runtime: { harness: pi }\nlimits: { timeout: soon }\n",
		),
		write(
			join(w.env.XDG_CONFIG_HOME, "maestro/profiles/scout/profile.yaml"),
			"runtime: { harness: pi, model: gpt }\n",
		),
		write(
			join(w.cwd, ".maestro/config.yaml"),
			`packs: [${w.pack}]\nprofiles:\n  demo/builder:\n    attachments:\n      jj: { path: .maestro/skills/jj, hint: for jj }\n`,
		),
		write(
			join(w.env.XDG_CONFIG_HOME, "maestro/config.yaml"),
			"profiles:\n  demo/builder:\n    readOnly: [/srv/kb]\n",
		),
		write(
			join(w.cwd, ".maestro/presets/risky.yaml"),
			"profiles:\n  demo/builder:\n    runtime: { model: opus }\n",
		),
	]);
	const hosts = builtinHosts({});
	const call = (args: string[], over: Parameters<typeof w.call>[1] = {}) =>
		w.call(args, { hosts, ...over });
	return { ...w, call };
}

const TUNED = [
	"--preset",
	"risky",
	"-c",
	"profiles.demo/builder.limits.tokens=3000000",
];

describe("agent ls", () => {
	// Seam: agent ls's terminal stdout.
	test("the terminal roster has a bold header and dim absent values", async () => {
		const w = await roster();
		const terminal = () => ({ columns: 200, rows: 24 });
		const on = await w.call(["agent", "ls", "--color"], { terminal });
		expect(on.code).toBe(0);
		expect(on.out).toStartWith("\u001b[1m");
		expect(stripVTControlCharacters(on.out).split("\n")[0]).toMatch(
			/^profile +harness +model +from$/,
		);
		const dash = RegExp.escape("\u001b[2m-\u001b[22m");
		expect(on.out).toMatch(new RegExp(`^broken +pi +${dash} +workspace$`, "m"));
		expect(on.out).toMatch(
			new RegExp(`^slow +${dash} +${dash} +workspace$`, "m"),
		);
	});
	test("lists each profile with its runtime and winning root, a pack shadow marked, a harness set without a model shown, a broken row's faults under it", async () => {
		const w = await roster();
		const listed = await w.call(["agent", "ls"]);
		expect(listed.err).toBe("");
		expect(listed.code).toBe(0);
		expect(listed.out.split("\n")).toEqual([
			"profile        harness  model   from",
			"broken         pi       -       workspace",
			"demo/builder   claude   sonnet  workspace  [shadows pack]",
			"demo/reviewer  stub     none    pack",
			"scout          pi       gpt     user",
			"slow           -        -       workspace",
			"  limits.timeout 'soon' is not a duration",
		]);
	});

	test("a profile with neither harness nor model shows dashes and no fault", async () => {
		const w = await roster();
		await Bun.write(
			join(w.cwd, ".maestro/profiles/bare/profile.yaml"),
			"runtime: {}\n",
		);
		const listed = await w.call(["agent", "ls"]);
		expect(listed.out).toMatch(/^bare +- +- +workspace$/m);
		expect(listed.out).not.toContain("no harness or model");
	});

	test("--json gives each row's fields, and an empty roster says where profiles go", async () => {
		const w = await roster();
		const { profiles } = json(await w.call(["agent", "ls", "--json"]));
		expect(profiles).toEqual([
			{
				name: "broken",
				root: "workspace",
				dir: join(w.cwd, ".maestro/profiles/broken"),
				shadowsPack: false,
				harness: "pi",
			},
			{
				name: "demo/builder",
				root: "workspace",
				dir: join(w.cwd, ".maestro/profiles/demo/builder"),
				shadowsPack: true,
				harness: "claude",
				model: "sonnet",
			},
			expect.objectContaining({ name: "demo/reviewer", root: "pack" }),
			expect.objectContaining({ name: "scout", root: "user" }),
			expect.objectContaining({
				name: "slow",
				error: "profile slow: limits.timeout 'soon' is not a duration",
			}),
		]);
		const empty = await (await world()).call(["agent", "ls"]);
		expect(empty).toMatchObject({
			code: 0,
			out: "",
			err: "no profile in any profile root\nCreate .maestro/profiles/<name>/profile.yaml, or install a pack that ships one",
		});
	});
});

describe("agent show", () => {
	test("shows a path in the namespace directory relative to the profile directory", async () => {
		const w = await roster();
		const dir = join(w.cwd, ".maestro/profiles/demo");
		await Promise.all([
			Bun.write(join(dir, "shared/guide.md"), "guide\n"),
			Bun.write(
				join(dir, "sharer/profile.yaml"),
				"runtime: { harness: stub, model: none }\ninstructions: ../shared/guide.md\nattachments:\n  all: { path: ../shared, hint: shared }\n",
			),
		]);
		const shown = await w.call(["agent", "show", "demo/sharer"]);
		expect(shown).toMatchObject({ code: 0, err: "" });
		expect(shown.out).toContain("../shared/guide.md, 1 line");
		expect(shown.out).toMatch(/^\s*all\s+\.\.\/shared\/\s/m);
	});

	test("shows harness extras after the instructions, with their source and the directory's top-level entries", async () => {
		const w = await roster();
		const dir = join(w.cwd, ".maestro/profiles/demo/kit");
		await Promise.all([
			Bun.write(
				join(dir, "profile.yaml"),
				"runtime: { harness: stub, model: none }\ninstructions: i.md\nharnessExtras: extras\n",
			),
			Bun.write(join(dir, "i.md"), "Be terse.\n"),
			Bun.write(join(dir, "extras/models.json"), "{}\n"),
			Bun.write(join(dir, "extras/lib/index.js"), "x\n"),
			Bun.write(join(w.cwd, "kit/settings.json"), "{}\n"),
		]);
		const shown = await w.call(["agent", "show", "demo/kit"]);
		expect(shown).toMatchObject({ code: 0, err: "" });
		expect(shown.out).toContain(
			"Instructions  i.md, 1 line\n\nExtras        extras/\n  entries     lib/ models.json\n\n",
		);
		const set = await w.call([
			"agent",
			"show",
			"demo/kit",
			"-c",
			`profiles.demo/kit.harnessExtras=${join(w.cwd, "kit")}`,
		]);
		expect(set.out).toContain(
			"Extras        kit/  [-c]\n  entries     settings.json\n",
		);
	});

	test("names each preset layer by its own name, a later preset winning a key", async () => {
		const w = await roster();
		await Bun.write(
			join(w.cwd, ".maestro/presets/stub.yaml"),
			"profiles:\n  demo/builder:\n    runtime: { thinking: low }\n",
		);
		const shown = await w.call([
			"agent",
			"show",
			"demo/builder",
			...["--preset", "risky", "--preset", "stub"],
		]);
		expect(shown).toMatchObject({ code: 0, err: "" });
		expect(shown.out).toContain(
			"  model       opus  [preset risky]\n  thinking    low  [preset stub]\n",
		);
	});

	test('a preset\'s profiles."*" stubs a profile only the config files name, show and config naming the preset', async () => {
		const w = await roster();
		await Bun.write(
			join(w.cwd, ".maestro/presets/stub.yaml"),
			'profiles:\n  "*": { runtime: !replace { harness: stub } }\n',
		);
		const stub = ["--preset", "risky", "--preset", "stub"];
		const shown = await w.call(["agent", "show", "demo/builder", ...stub]);
		expect(shown).toMatchObject({ code: 0, err: "" });
		expect(shown.out).toContain(
			"  harness     stub  [preset stub]\n  model       stub\n",
		);
		const config = await w.call(["config", ...GREET, ...stub], {
			hosts: [...builtinHosts({}), hostOf()],
		});
		expect(config).toMatchObject({ code: 0, err: "" });
		expect(config.out).toMatch(
			/^profiles\.\*\.runtime\.harness +preset stub +"stub" +.*stub\.yaml:2$/m,
		);
	});

	test("prints each section at column 15, a value's source only where a layer above the profile set it, uncoloured when piped", async () => {
		const w = await roster();
		const shown = await w.call(["agent", "show", "demo/builder", ...TUNED]);
		expect(shown).toMatchObject({ code: 0, err: "" });
		expect(shown.out).toBe(`demo/builder
  from        .maestro/profiles/demo/builder/
  shadows     demo pack: profiles/builder/

Runtime
  harness     claude
  model       opus  [preset risky]
  thinking    high

Instructions  instructions.md, 2 lines

Attachments   host                 agent
  style       style.md             /in/style.md
  jj          .maestro/skills/jj/  /in/jj  [workspace config]

Read-only     host     agent
              /srv/kb  /srv/kb  [user config]

Limits
  timeout     45m
  tokens      3000000  [-c]

Context
  strategy    handoff
  at          25%
  max         2

Environment   declared only
  tools       Bash Read Write Edit
  subagents   off
  skills      none
  mcp         none
  hooks       none
  files       none
  compaction  claude's own
Run maestro agent probe demo/builder --preset risky -c profiles.demo/builder.limits.tokens=3000000 to check it against claude`);
		const shownLines = shown.out.split("\n").slice(0, -1);
		expect(shownLines.some((l) => l.trim() !== "")).toBe(true);
		expect(shownLines.filter((l) => Bun.stringWidth(l) > COLUMNS)).toEqual([]);
		const colored = await w.call(["agent", "show", "demo/builder", ...TUNED], {
			terminal: () => ({ columns: COLUMNS, rows: 24 }),
		});
		expect(colored.out).not.toBe(shown.out);
		expect(Bun.stripANSI(colored.out)).toBe(shown.out);
	});

	test("paints the source of the instructions dim in colour", async () => {
		const w = await roster();
		const args = [
			"agent",
			"show",
			"demo/builder",
			"-c",
			`profiles.demo/builder.instructions=${join(w.cwd, ".maestro/profiles/demo/builder/instructions.md")}`,
		];
		const plain = await w.call(args);
		expect(plain.out).toContain("2 lines  [-c]");
		const colored = await w.call(args, {
			terminal: () => ({ columns: COLUMNS, rows: 24 }),
		});
		expect(colored.out).toContain("2 lines  \x1b[2m[-c]\x1b[22m");
	});

	test("leaves out empty sections but Environment, which a harness without a baseline does not declare", async () => {
		const w = await roster();
		await Bun.write(
			join(w.cwd, ".maestro/profiles/later/profile.yaml"),
			"runtime: { harness: codex, model: gpt }\n",
		);
		expect((await w.call(["agent", "show", "later"])).out).toBe(
			`later
  from        .maestro/profiles/later/

Runtime
  harness     codex
  model       gpt

Environment   not declared by codex`,
		);
	});

	test("--json gives the same fields, paths absolute", async () => {
		const w = await roster();
		const dir = join(w.cwd, ".maestro/profiles/demo/builder");
		const shown = json(
			await w.call(["agent", "show", "demo/builder", "--json", ...TUNED]),
		);
		expect(shown).toMatchObject({
			name: "demo/builder",
			root: "workspace",
			dir,
			shadows: [join(w.pack, "profiles/builder")],
			runtime: { harness: "claude", model: "opus", thinking: "high" },
			instructions: [join(dir, "instructions.md")],
			attachments: {
				style: {
					path: join(dir, "style.md"),
					hint: "for the house style",
					agent: "/in/style.md",
				},
				jj: { path: join(w.cwd, ".maestro/skills/jj"), agent: "/in/jj" },
			},
			readOnly: ["/srv/kb"],
			limits: { timeout: "45m", tokens: 3000000 },
			context: { strategy: "handoff", at: "25%", max: 2 },
			environment: { declared: { subagents: false, compaction: "harness" } },
		});
		const config = (file: string, line: number) => ({
			file: join(file, "config.yaml"),
			line,
		});
		expect(shown.sources).toMatchObject({
			"runtime.harness": {
				layer: "directory",
				file: join(dir, "profile.yaml"),
				line: 1,
			},
			"runtime.model": {
				layer: "preset",
				file: join(w.cwd, ".maestro/presets/risky.yaml"),
				line: 3,
			},
			"limits.tokens": {
				layer: "flag",
				flag: "-c profiles.demo/builder.limits.tokens=3000000",
			},
			"attachments.jj.path": {
				layer: "workspace",
				...config(join(w.cwd, ".maestro"), 5),
			},
			"readOnly.0": {
				layer: "user",
				...config(join(w.env.XDG_CONFIG_HOME, "maestro"), 3),
			},
		});
	});

	test("pi's profile declares pi's baseline", async () => {
		const w = await roster();
		expect((await w.call(["agent", "show", "scout"])).out).toBe(`scout
  from        ${join(w.env.XDG_CONFIG_HOME, "maestro/profiles/scout")}/

Runtime
  harness     pi
  model       gpt

Environment   declared only
  tools       read bash edit write
  subagents   off
  skills      none
  mcp         none
  hooks       none
  files       none
  compaction  pi's own
Run maestro agent probe scout to check it against pi`);
	});

	test("an unknown profile is refused with the nearest name", async () => {
		const w = await roster();
		expect(await w.call(["agent", "show", "demo/bilder"])).toMatchObject({
			code: 1,
			err: "error: profile demo/bilder is in no profile root\n  Did you mean 'demo/builder'?",
		});
	});
});

describe("agent show, a profile with a harness or model unset", () => {
	test("shows - for each, says there is no harness to declare an environment, exits 0 and ends with the fix on stderr", async () => {
		const w = await roster();
		await Bun.write(
			join(w.cwd, ".maestro/profiles/bare/profile.yaml"),
			"limits: { tokens: 1 }\n",
		);
		const shown = await w.call(["agent", "show", "bare"]);
		expect(shown.code).toBe(0);
		expect(shown.out).toBe(`bare
  from        .maestro/profiles/bare/

Runtime
  harness     -
  model       -

Limits
  tokens      1

Environment   no harness to declare one`);
		expect(shown.err).toBe(
			"harness and model unset\n  Set profiles.bare.runtime in .maestro/config.yaml",
		);
		await Bun.write(
			join(w.cwd, ".maestro/presets/stubbed.yaml"),
			"profiles:\n  '*':\n    runtime: { harness: stub, model: none }\n",
		);
		expect((await w.call(["agent", "show", "bare"])).err).toBe(
			"harness and model unset\n  Pass --preset stubbed",
		);
	});

	test("a model alone unset still declares the harness's environment, and the fix names the model", async () => {
		const w = await roster();
		const shown = await w.call(["agent", "show", "broken"]);
		expect(shown.code).toBe(0);
		expect(shown.out).toContain("  harness     pi\n  model       -\n");
		expect(shown.out).toContain("Environment   declared only");
		expect(shown.err).toBe(
			"model unset\n  Set profiles.broken.runtime.model in .maestro/config.yaml",
		);
	});
});

describe("agent probe", () => {
	/** The stub's report, laid over its own: MCP servers it does not declare, one named long, and no word on hooks. */
	const LONG = "internal-knowledge-base-search-for-the-whole-house";
	const STRAY = JSON.stringify({ mcp: ["github", LONG], hooks: null });

	test("starts the stub as a concert would, checks each part of its report, and exits 0 when nothing contradicts", async () => {
		const w = await roster();
		const probed = await w.call(["agent", "probe", "demo/reviewer"]);
		expect(probed).toMatchObject({
			code: 0,
			err: "probing stub for demo/reviewer…",
		});
		expect(probed.out).toEndWith(`Environment   probed stub
✓ tools       none
✓ subagents   off
✓ skills      none
✓ mcp         none
✓ hooks       none
✓ files       none
? compaction  stub's own

0 faults`);
	});

	test("prints only the title, runtime, context and environment sections", async () => {
		const w = await roster();
		const probed = await w.call(["agent", "probe", "demo/reviewer"]);
		const sections = probed.out.split("\n\n");
		expect(sections[0]).toStartWith("demo/reviewer\n  harness     stub");
		expect(sections[0]).not.toContain("from");
		expect(sections.at(-2)).toStartWith("Environment   probed stub");
		for (const absent of ["Instructions", "Attachments", "Limits"])
			expect(probed.out).not.toContain(absent);
	});

	test("the harness row and the Environment title carry the version the harness reported", async () => {
		const w = await roster();
		const probed = await w.call(["agent", "probe", "demo/reviewer"], {
			env: { MAESTRO_STUB_ENVIRONMENT: '{"version":"1.2.3"}' },
		});
		expect(probed.out).toContain("harness     stub 1.2.3");
		expect(probed.out).toContain("probed stub 1.2.3");
	});

	test("a part the harness loads and the profile does not declare is a fault under its row, wrapped within 80 columns, which exits 1; an unreported part is ?", async () => {
		const w = await roster();
		const env = { MAESTRO_STUB_ENVIRONMENT: STRAY };
		const probed = await w.call(["agent", "probe", "demo/reviewer"], {
			env,
		});
		expect(probed.code).toBe(1);
		expect(probed.out).toEndWith(`✗ mcp         none
              github loaded, not declared
              ${LONG} loaded, not
              declared
? hooks       none
✓ files       none
? compaction  stub's own

2 faults`);
		const probedLines = probed.out.split("\n");
		expect(probedLines.some((l) => l.trim() !== "")).toBe(true);
		expect(probedLines.filter((l) => Bun.stringWidth(l) > COLUMNS)).toEqual([]);
		const colored = await w.call(["agent", "probe", "demo/reviewer"], {
			env,
			terminal: () => ({ columns: COLUMNS, rows: 24 }),
		});
		expect(Bun.stripANSI(colored.out)).toBe(probed.out);

		const { environment } = json(
			await w.call(["agent", "probe", "demo/reviewer", "--json"], {
				env,
			}),
		);
		expect(environment.observed).toMatchObject({ mcp: ["github", LONG] });
		expect(environment.observed).not.toHaveProperty("hooks");
		expect(environment.checks).toContainEqual({
			part: "mcp",
			mark: "✗",
			faults: ["github loaded, not declared", `${LONG} loaded, not declared`],
		});
	});

	test("a host that cannot start a sandbox fails the probe with the sandbox's fix last, not a login hint", async () => {
		const w = await roster();
		const access = spyOn(fs, "accessSync").mockImplementation(() => {
			throw new Error("ENOENT");
		});
		try {
			const probed = await w.call(["agent", "probe", "demo/reviewer"]);
			expect(probed.code).toBe(1);
			expect(probed.err).toEndWith("Install bash at /bin/bash");
		} finally {
			access.mockRestore();
		}
	});

	test("keeps the model's window the harness reports, which show then prints under Context and --json carries", async () => {
		const w = await roster();
		const shownJson = async () =>
			json(await w.call(["agent", "show", "demo/reviewer", "--json"]));
		expect((await shownJson()).window).toBeNull();
		const silent = await w.call(["agent", "probe", "demo/reviewer"]);
		expect(silent.out).toContain("\nContext\n? window      not reported\n");
		const env = { MAESTRO_STUB_ENVIRONMENT: '{"window":200000}' };
		const probed = await w.call(["agent", "probe", "demo/reviewer"], {
			env,
		});
		expect(probed.out).toContain(
			"\nContext\n  window      200000  kept for stub none\n",
		);
		expect((await shownJson()).window).toBe(200_000);
	});

	test.each(["{not json", "[1]"])(
		"a MAESTRO_STUB_ENVIRONMENT of %s is a failure",
		async (value) => {
			const w = await roster();
			const env = { MAESTRO_STUB_ENVIRONMENT: value };
			expect(
				await w.call(["agent", "probe", "demo/reviewer"], { env }),
			).toMatchObject({
				code: 1,
				err: `probing stub for demo/reviewer…\nerror: MAESTRO_STUB_ENVIRONMENT holds '${value}', not a JSON object\n  Set it to an object such as '{"mcp":["github"]}', or unset it`,
			});
		},
	);

	/** A world whose profile `demo/kit` sets harness extras, on harness `harness` with `fields` besides. */
	async function kitted(harness: string, fields = "") {
		const w = await roster();
		const dir = join(w.cwd, ".maestro/profiles/demo/kit");
		await Promise.all([
			Bun.write(
				join(dir, "profile.yaml"),
				`runtime: { harness: ${harness}, model: none }\nharnessExtras: extras\n${fields}`,
			),
			Bun.write(join(dir, "extras/models.json"), "{}\n"),
			Bun.write(join(dir, "extras/lib/index.js"), "x\n"),
		]);
		return w;
	}

	/** The shipped harnesses, and the stub again as `kit`, which takes harness extras. */
	const withKit = () => {
		const shipped = hosts.builtinHarnesses;
		return spyOn(hosts, "builtinHarnesses").mockImplementation((env) => {
			const all = shipped(env);
			const stub = all.find((h) => h.name === "stub");
			return stub
				? [...all, { ...stub, name: "kit", extrasProblems: () => [] }]
				: all;
		});
	};

	test("an extras finding fails the probe before it starts the harness", async () => {
		const w = await kitted("stub");
		expect(await w.call(["agent", "probe", "demo/kit"])).toMatchObject({
			code: 1,
			err: "error: profiles.demo/kit.harnessExtras: stub takes no harness extras\n  Drop harnessExtras from profile demo/kit, or run it on a harness that takes them",
		});
	});

	test("with no context window known, the probe starts the harness once the extras checks pass, and lists the extras entries beside the environment", async () => {
		const w = await kitted(
			"kit",
			'context: { strategy: handoff, at: "25%", max: 1 }\n',
		);
		const spy = withKit();
		try {
			const probed = await w.call(["agent", "probe", "demo/kit"]);
			expect(probed).toMatchObject({
				code: 0,
				err: "probing kit for demo/kit…",
			});
			expect(probed.out).toContain(
				"\n\nExtras        extras/\n  entries     lib/ models.json\n\nEnvironment   ",
			);
		} finally {
			spy.mockRestore();
		}
	});

	test("a profile with no harness is a usage error naming the fix", async () => {
		const w = await roster();
		await Bun.write(
			join(w.cwd, ".maestro/profiles/bare/profile.yaml"),
			"limits: { tokens: 1 }\n",
		);
		expect(await w.call(["agent", "probe", "bare"])).toMatchObject({
			code: 2,
			err: "error: profile bare leaves harness and model unset, so there is nothing to probe\n  Set profiles.bare.runtime in .maestro/config.yaml",
		});
		await Bun.write(
			join(w.cwd, ".maestro/presets/stubbed.yaml"),
			"profiles:\n  bare:\n    runtime: { harness: stub, model: none }\n",
		);
		expect((await w.call(["agent", "probe", "bare"])).err).toContain(
			"\n  Pass --preset stubbed",
		);
	});

	test("a harness no build ships is refused, naming the ones that are", async () => {
		const w = await roster();
		await Bun.write(
			join(w.cwd, ".maestro/profiles/later/profile.yaml"),
			"runtime: { harness: codex, model: gpt }\n",
		);
		const probed = await w.call(["agent", "probe", "later"]);
		expect(probed.code).toBe(2);
		for (const carried of ["codex", "profiles.later.runtime.harness"])
			expect(probed.err).toContain(carried);
		for (const loaded of ["pi", "claude", "antigravity", "stub"])
			expect(probed.err).toMatch(new RegExp(`\\b${loaded}\\b`));
	});

	test("passes anchored and home-expanded sandbox.readOnly and sandbox.path entries as absolute paths to the harness probe", async () => {
		const w = await roster();
		const vendor = join(w.cwd, "vendor");
		const bin = join(w.cwd, "bin");
		const homeTools = join(w.root, "tools");
		const homeBin = join(w.root, "bin");
		await Promise.all(
			[vendor, bin, homeTools, homeBin].map((d) =>
				mkdir(d, { recursive: true }),
			),
		);
		await Bun.write(
			join(w.cwd, ".maestro/config.yaml"),
			`packs: [${w.pack}]\nsandbox:\n  readOnly: [vendor]\n  path: [bin]\n`,
		);
		let seen: HarnessRequest | undefined;
		const shipped = hosts.builtinHarnesses;
		const spy = spyOn(hosts, "builtinHarnesses").mockImplementation((env) =>
			shipped(env).map((h) =>
				h.name === "stub"
					? {
							...h,
							run: (req) => {
								seen = req;
								return h.run(req);
							},
						}
					: h,
			),
		);
		try {
			const probed = await w.call(["agent", "probe", "demo/reviewer"]);
			expect(probed.code).toBe(0);
			expect(seen?.readOnly).toContainEqual({ src: vendor });
			expect(seen?.readOnly).toContainEqual({ src: bin });
			expect(seen?.env?.PATH).toStartWith(`${bin}:`);
		} finally {
			spy.mockRestore();
		}

		await Bun.write(
			join(w.cwd, ".maestro/config.yaml"),
			`packs: [${w.pack}]\nsandbox:\n  readOnly: [vendor, ~/tools, "~"]\n  path: [bin, ~/bin]\n`,
		);
		const child = Bun.spawn(
			[
				process.execPath,
				join(import.meta.dir, "maestro.ts"),
				"agent",
				"probe",
				"demo/reviewer",
			],
			{
				cwd: w.cwd,
				env: { ...process.env, ...w.env, HOME: w.root },
				stdout: "pipe",
				stderr: "pipe",
			},
		);
		expect(await child.exited).toBe(0);
	});
});

test.each([
	[
		["agent"],
		"expected ls, show, probe or prompt, got nothing\nRun 'maestro agent ls', 'maestro agent show <profile>', or 'maestro agent probe <profile>'",
	],
	[
		["agent", "list"],
		"expected ls, show, probe or prompt, got 'list'\nRun 'maestro agent ls', 'maestro agent show <profile>', or 'maestro agent probe <profile>'",
	],
	[
		["agent", "ls", "scout"],
		"agent ls takes no profile, got 1\nRun 'maestro agent show <profile>' for one profile",
	],
	[
		["agent", "probe"],
		"maestro agent probe needs a profile\nName one as 'maestro agent ls' lists it",
	],
	[
		["agent", "show", "scout", "--yaml"],
		"unknown flag --yaml\nRun 'maestro agent ls', 'maestro agent show <profile>', or 'maestro agent probe <profile>'",
	],
	[
		["agent", "show", "scout", "--probe"],
		"unknown flag --probe\nRun 'maestro agent ls', 'maestro agent show <profile>', or 'maestro agent probe <profile>'",
	],
	[
		["agent", "show"],
		"maestro agent show needs a profile\nName one as 'maestro agent ls' lists it",
	],
	[
		["agent", "prompt"],
		"maestro agent prompt needs a composition\nName it by file path or <pack>.<composition>",
	],
	[
		["agent", "prompt", "smoke"],
		"maestro agent prompt needs a node\nName an agent node, as 'maestro compose <composition>' lists them",
	],
	[
		["agent", "show", "scout", "--seat", "a/b"],
		"unknown flag --seat\nRun 'maestro agent ls', 'maestro agent show <profile>', or 'maestro agent probe <profile>'",
	],
])("agent %j is a usage error", async (args, err) => {
	const w = await roster();
	const refused = await w.call(args);
	expect(refused.code).toBe(2);
	const [what = "", ...fix] = err.split("\n");
	expect(refused.err).toStartWith(`error: ${what}\n`);
	expect(refused.err).toEndWith(`\n  ${fix.join("\n")}`);
});
