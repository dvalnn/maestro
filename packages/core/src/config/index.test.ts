import { describe, expect, test } from "bun:test";
import { availableParallelism, homedir } from "node:os";
import { join } from "node:path";
import {
	ConfigError,
	commandLineOf,
	configDiagnostic,
	coreConfig,
	coreDefaults,
	type LayerName,
	layered,
	layeredOver,
	parseLayer,
	sourceOf,
	splitLayer,
	valuesLayer,
} from "./index";

const USER = "/home/u/.config/maestro/config.yaml";
const WORKSPACE = "/w/.maestro/config.yaml";

const parse = (
	text: string,
	file = WORKSPACE,
	layer: LayerName = "workspace",
) =>
	parseLayer(text, {
		file,
		layer,
		paths: [["dataRoot"], ["packs"], ["target", "repo"]],
	});

function refusal(make: () => unknown) {
	try {
		make();
	} catch (e) {
		if (e instanceof ConfigError)
			return e.diagnostics.map((d) => [d.code, d.message, d.source]);
		throw e;
	}
	throw new Error("expected a ConfigError");
}

describe("merge tags", () => {
	const user = () =>
		parse("a:\n  b: 1\n  c: 2\nlist: [x]\nkeep: 1\n", USER, "user");

	test("a mapping merges by key, and any other value is replaced whole", () => {
		const top = parse("a:\n  b: 3\nlist: [y]\n");
		expect(layered([user(), top]).values).toEqual({
			a: { b: 3, c: 2 },
			list: ["y"],
			keep: 1,
		});
	});

	test("!replace, !append and !delete apply to what is beneath", () => {
		const top = parse(
			"a: !replace\n  d: 4\nlist: !append [y]\nkeep: !delete\n",
		);
		const composed = layered([user(), top]);
		expect(composed.values).toEqual({ a: { d: 4 }, list: ["x", "y"] });
		expect(sourceOf(composed, ["list", "0"])).toEqual({
			layer: "user",
			file: USER,
			base: "/home/u/.config/maestro",
			line: 4,
		});
		expect(sourceOf(composed, ["list", "1"])).toMatchObject({
			file: WORKSPACE,
		});
	});

	test("!append over nothing is the list itself", () => {
		expect(layered([parse("list: !append [y]\n")]).values).toEqual({
			list: ["y"],
		});
	});

	test("!append over a scalar puts it before the appended items", () => {
		const layers = [user(), parse("keep: !append [2, 3]\n")];
		expect(() => layered(layers)).not.toThrow();
		expect(layered(layers).values.keep).toEqual([1, 2, 3]);
	});

	test("!append over a mapping is refused at the appending file", () => {
		expect(refusal(() => layered([user(), parse("a: !append [x]\n")]))).toEqual(
			[["CFG.tag", expect.any(String), { file: WORKSPACE, line: 1 }]],
		);
	});

	test.each([
		["an unknown tag", "a: !merge {}\n", "workspace", "unknown tag !merge", 1],
		["a YAML tag", "a:\n  b: !!str 1\n", "workspace", "unknown tag !!str", 2],
		[
			"!replace on a scalar",
			"a: !replace 1\n",
			"workspace",
			"!replace tags a scalar, and only a mapping merges",
			1,
		],
		[
			"!append on a mapping",
			"a: !append {}\n",
			"workspace",
			"!append tags a mapping, and only a list appends",
			1,
		],
		[
			"!delete with a value",
			"keep: !delete 1\n",
			"workspace",
			"!delete takes no value",
			1,
		],
		[
			"a tag inside a list item",
			"list:\n  - x\n  - !replace {}\n",
			"workspace",
			"the tag !replace is not allowed inside a list item",
			3,
		],
		[
			"!delete of a key nothing beneath sets",
			"zz: !delete\n",
			"merge",
			"!delete on 'zz', which nothing beneath sets",
			1,
		],
	])(
		"refuses %s, naming the file and line",
		(_, text, stage, message, line) => {
			const make = () =>
				stage === "merge" ? layered([user(), parse(text)]) : parse(text);
			expect(refusal(make)).toEqual([
				["CFG.tag", message, { file: WORKSPACE, line }],
			]);
		},
	);

	test("refuses a file holding a list, saying what it holds", () => {
		expect(refusal(() => parse("- a\n"))).toEqual([
			[
				"CFG.yaml",
				"the file holds a list, not a mapping of config keys",
				{ file: WORKSPACE, line: 1 },
			],
		]);
	});

	test.each([
		["invalid YAML", "a: [1\n", 2],
		["a YAML merge key", "base: &b\n  x: 1\nc:\n  <<: *b\n", 4],
		["a tagged YAML merge key", 'a:\n  !!merge "<<": {x: 1}\n', 2],
		["a recursive alias", "a: &a {b: *a}\n", 1],
	])("refuses %s, naming the file and line", (_, text, line) => {
		expect(refusal(() => parse(text))).toEqual([
			["CFG.yaml", expect.any(String), { file: WORKSPACE, line }],
		]);
	});

	test.each([
		["a list item's later line", "a:\n  - x: 1\n    y: [*nope]\n", 3],
		["a mapping key", "a:\n  b: 1\n  *nope : 2\n", 3],
		["a list used as a key", "a:\n  ? [*nope]\n  : 1\n", 2],
		["a mapping inside a key in a list", "a:\n  - ? {k: *nope}\n    : 1\n", 2],
	])("refuses %s with no anchor, naming the alias", (_, text, line) => {
		expect(refusal(() => parse(text))).toEqual([
			[
				"CFG.yaml",
				"the alias '*nope' has no anchor before it",
				{ file: WORKSPACE, line },
			],
		]);
	});

	test("names the -c key of an alias with no anchor", () => {
		const flag = {
			layer: "flag",
			flag: "-c a.b=*nope",
			key: "a.b",
			base: "/w",
		} as const;
		expect(refusal(() => parseLayer("a: {b: *nope}", flag))[0]?.[1]).toBe(
			"the alias '*nope' has no anchor before it (from -c a.b)",
		);
	});

	test("reads an alias as its anchor's value, as a key or a value", () => {
		const text = "a: &k name\nb: {*k : 1}\nc: [{*k : 2}]\nd: &e\ne: *e\n";
		expect(layered([parse(text)]).values).toEqual({
			a: "name",
			b: { name: 1 },
			c: [{ name: 2 }],
			d: null,
			e: null,
		});
	});

	test("names a tagged merge key as typed", () => {
		expect(
			refusal(() => parse("a: {!!merge foo: {x: 1}}\n"))[0]?.[1],
		).toContain("'foo'");
	});
});

describe("a deferred path", () => {
	const DEFERRED = [["tuned", "*"]];
	const BASE = "/p/base.yaml";
	const base = () =>
		parseLayer("list: [a]\nmap:\n  x: 1\n  y: 2\ngone: 1\nfile: f.md\n", {
			file: BASE,
			layer: "directory",
			paths: [["file"]],
		});
	const user = () =>
		parse(
			"tuned:\n  one:\n    list: !append [b]\n    map: !replace\n      z: 3\n    gone: !delete\n",
			USER,
			"user",
		);

	test("leaves a tag that finds nothing beneath pending, and still refuses one outside it", () => {
		const composed = layered([user()], DEFERRED);
		expect(composed.values).toEqual({
			tuned: { one: { list: ["b"], map: { z: 3 } } },
		});
		expect(refusal(() => layered([user()]))).toEqual([
			[
				"CFG.tag",
				`!delete on 'tuned.one.gone', which nothing beneath sets`,
				{ file: USER, line: 6 },
			],
		]);
		expect(() => layered([parse("zz: !delete\n")], DEFERRED)).toThrow(
			ConfigError,
		);
	});

	test("layered over a base, applies each tag to it, crediting the base's values to its layer", () => {
		const flag = parse("tuned:\n  one:\n    map:\n      w: 4\n", USER, "flag");
		const composed = layered([user(), parse("other: 1\n"), flag], DEFERRED);
		const over = layeredOver(composed, ["tuned", "one"], base());
		expect(over.values).toEqual({
			list: ["a", "b"],
			map: { z: 3, w: 4 },
			file: "/p/f.md",
		});
		expect(sourceOf(over, ["list", "0"])).toEqual({
			layer: "directory",
			file: BASE,
			base: "/p",
			line: 1,
		});
		expect(sourceOf(over, ["map", "z"])).toMatchObject({ layer: "user" });
		expect(sourceOf(over, ["map", "w"])).toMatchObject({ layer: "flag" });
		expect(sourceOf(over, ["file"])).toMatchObject({ layer: "directory" });
	});

	test("!append keeps a profile scalar's source and resolves each path against its own file", () => {
		const pack = parseLayer(
			"name: lens\ninstructions: ../lens/instructions.md\n",
			{
				file: "/packs/classics/profiles/deep-lens/profile.yaml",
				layer: "directory",
				paths: [["instructions"]],
			},
		);
		const workspace = parseLayer(
			"tuned:\n  one:\n    instructions: !append [reviewer.md]\n",
			{
				file: WORKSPACE,
				layer: "workspace",
				paths: [["tuned", "*", "instructions"]],
			},
		);
		const composed = layered([workspace], DEFERRED);
		const merge = () => layeredOver(composed, ["tuned", "one"], pack);
		expect(merge).not.toThrow();
		const over = merge();
		expect(over.values.instructions).toEqual([
			"/packs/classics/profiles/lens/instructions.md",
			"/w/.maestro/reviewer.md",
		]);
		expect(sourceOf(over, ["instructions", "0"])).toEqual({
			layer: "directory",
			file: "/packs/classics/profiles/deep-lens/profile.yaml",
			base: "/packs/classics/profiles/deep-lens",
			line: 2,
		});
		expect(sourceOf(over, ["instructions", "1"])).toEqual({
			layer: "workspace",
			file: WORKSPACE,
			base: "/w/.maestro",
			line: 3,
		});
	});

	test.each([
		[
			"nothing that tunes it",
			"tuned:\n  two: { x: 1 }\n",
			{ list: ["a"], map: { x: 1, y: 2 }, gone: 1, file: "/p/f.md" },
		],
		[
			"a !replace above it",
			"tuned: !replace\n  one:\n    map: { v: 5 }\n",
			{ map: { v: 5 } },
		],
		["a !delete of it", "tuned:\n  one: !delete\n", {}],
	])("layered over a base, is the base under %s", (_, text, expected) => {
		const composed = layered([parse(text)], DEFERRED);
		expect(layeredOver(composed, ["tuned", "one"], base()).values).toEqual(
			expected,
		);
	});

	test("layered over a base, refuses a tag that finds nothing there either", () => {
		const composed = layered(
			[parse("tuned:\n  one:\n    nothing: !delete\n")],
			DEFERRED,
		);
		expect(
			refusal(() => layeredOver(composed, ["tuned", "one"], base())),
		).toEqual([
			[
				"CFG.tag",
				`!delete on 'tuned.one.nothing', which nothing beneath sets`,
				{ file: WORKSPACE, line: 3 },
			],
		]);
	});
});

describe("provenance", () => {
	test("a relative path is relative to the directory of the file that sets it", () => {
		const composed = layered([
			parse("packs: [../p]\n", USER, "user"),
			parse(
				"dataRoot: data\npacks: !append [./q, /abs]\ntarget:\n  repo: ../repo\n",
			),
		]);
		expect(composed.values).toEqual({
			dataRoot: "/w/.maestro/data",
			packs: ["/home/u/.config/p", "/w/.maestro/q", "/abs"],
			target: { repo: "/w/repo" },
		});
	});

	test("expands ~/ in path keys across config layers and profile files to the host user's home directory", () => {
		const home = homedir();
		const composed = layered([
			parse("packs: [~/p]\n", USER, "user"),
			parse("packs: !append [~/q]\ntarget:\n  repo: ~/projects/app\n"),
		]);
		expect(composed.values).toEqual({
			packs: [join(home, "p"), join(home, "q")],
			target: { repo: join(home, "projects/app") },
		});
		const profile = layered([
			parseLayer(
				"instructions: ~/guide.md\nattachments:\n  kb: { path: ~/kb, hint: h }\n",
				{
					file: "/packs/p/profiles/a/profile.yaml",
					layer: "directory",
					paths: [["instructions"], ["attachments", "*", "path"]],
				},
			),
		]);
		expect(profile.values).toEqual({
			instructions: join(home, "guide.md"),
			attachments: { kb: { path: join(home, "kb"), hint: "h" } },
		});
	});

	test("expands ~ alone in a path key to the host user's home directory", () => {
		const home = homedir();
		const composed = layered([
			parse('dataRoot: "~"\npacks: ["~"]\ntarget:\n  repo: "~"\n'),
		]);
		expect(composed.values).toEqual({
			dataRoot: home,
			packs: [home],
			target: { repo: home },
		});
	});

	test("treats ~user paths in path keys as relative to the layer's base", () => {
		const composed = layered([
			parse("packs: [~alice/p]\n", USER, "user"),
			parse("packs: !append [~alice]\ntarget:\n  repo: ~bob/app\n"),
		]);
		expect(composed.values).toEqual({
			packs: ["/home/u/.config/maestro/~alice/p", "/w/.maestro/~alice"],
			target: { repo: "/w/.maestro/~bob/app" },
		});
	});

	test("a * in a path key matches any one key", () => {
		const composed = layered([
			parseLayer("t:\n  a:\n    p: x\n    q: x\n  b:\n    p: [y, /z]\n", {
				file: WORKSPACE,
				layer: "workspace",
				paths: [["t", "*", "p"]],
			}),
		]);
		expect(composed.values).toEqual({
			t: {
				a: { p: "/w/.maestro/x", q: "x" },
				b: { p: ["/w/.maestro/y", "/z"] },
			},
		});
	});

	test("a path without a value of its own takes the nearest value above it, else the first beneath it", () => {
		const composed = layered([parse("a:\n  b:\n    c: 1\n")]);
		const line = (path: string[]) => sourceOf(composed, path)?.line;
		expect([line(["a", "b", "c", "d"]), line(["a"]), line(["z"])]).toEqual([
			3,
			3,
			undefined,
		]);
	});
});

test("the command-line values are the leaves a preset or -c set, a list whole, and no file's", () => {
	const config = layered([
		parse("tools: {a: {harness: h, model: m}}\nlist: [1]\nkeep: 1"),
		parse("tools: {a: {harness: stub}}\nlist: [2, 3]", USER, "preset"),
		parse("tools: {b: {model: z}}", USER, "flag"),
	]);
	expect(commandLineOf(config).values).toEqual({
		tools: { a: { harness: "stub" }, b: { model: "z" } },
		list: [2, 3],
	});
});

describe("core config", () => {
	const defaults = coreDefaults("/data", "w");

	test("defaults to the default layer's values", () => {
		expect(coreConfig(layered([defaults]))).toEqual({
			concurrency: availableParallelism(),
			caps: {},
			dataRoot: "/data",
			workspace: "w",
			limits: {},
		});
	});

	test("refuses a value off its schema at its file and line, and a key a !delete unset", () => {
		const top = parse(
			'workspace: !delete\ncaps:\n  instances: -1\ndataRoot: ""\n',
		);
		expect(refusal(() => coreConfig(layered([defaults, top])))).toEqual([
			["CFG.required", "config key 'workspace' is unset", undefined],
			[
				"CFG.schema",
				"config 'caps.instances' must be >= 0",
				{ file: WORKSPACE, line: 3 },
			],
			[
				"CFG.schema",
				"config 'dataRoot' must NOT have fewer than 1 characters",
				{ file: WORKSPACE, line: 4 },
			],
		]);
	});

	test("reads limits.timeout as milliseconds, and refuses one that is no duration or longer than a timer holds", () => {
		const limits = (timeout: string) =>
			coreConfig(layered([defaults, parse(`limits:\n  timeout: ${timeout}\n`)]))
				.limits;
		expect(limits("2h")).toEqual({ timeout: 7_200_000 });
		expect(refusal(() => limits("2 hours"))).toEqual([
			[
				"CFG.schema",
				"config 'limits.timeout' '2 hours' is not a duration",
				{ file: WORKSPACE, line: 2 },
			],
		]);
		expect(refusal(() => limits("30d"))).toEqual([
			[
				"CFG.schema",
				"config 'limits.timeout' '30d' is longer than 2147483647ms",
				{ file: WORKSPACE, line: 2 },
			],
		]);
	});

	test("a values layer credits every value to its source", () => {
		const composed = layered([
			defaults,
			valuesLayer({ concurrency: 2 }, { layer: "flag" }),
		]);
		expect(sourceOf(composed, ["concurrency"])).toEqual({ layer: "flag" });
		expect(coreConfig(composed).concurrency).toBe(2);
	});
});

describe("a file's YAML error", () => {
	test("is located by its source alone, the message leaving out the file", () => {
		const [d] = refusal(() => parse("a: [1\n"));
		expect(d?.[1]).not.toContain(WORKSPACE);
		expect(d?.[2]).toMatchObject({ file: WORKSPACE });
	});
});

describe("configDiagnostic", () => {
	const flag = { layer: "flag", flag: { name: "-c a=1", key: "a" } } as const;
	test.each([
		["a file", { layer: "workspace", file: WORKSPACE, line: 3 }, "m"],
		["a flag", flag, "m (from -c a)"],
		[
			"a resumed flag",
			{ ...flag, concert: "7f3c2a" },
			"m (from -c a of concert 7f3c2a)",
		],
		["no source", undefined, "m"],
	] as const)("words the message for %s", (_, source, message) =>
		expect(configDiagnostic("X.y", source, "m", "h").message).toBe(message),
	);

	test("carries the source's layer and concert", () => {
		const d = configDiagnostic("X.y", { ...flag, concert: "7f3c2a" }, "m", "h");
		expect([d.layer, d.concert]).toEqual(["flag", "7f3c2a"]);
		const w = configDiagnostic("X.y", { layer: "workspace" }, "m", "h");
		expect([w.layer, w.concert]).toEqual(["workspace", undefined]);
	});
});

describe("a layer with a fix", () => {
	const fix = { value: "fix the value", text: "fix the text" };
	const recorded = (text: string) =>
		parseLayer(text, { file: WORKSPACE, layer: "workspace", fix });
	const hints = (make: () => unknown) => {
		try {
			make();
		} catch (e) {
			if (e instanceof ConfigError) return e.diagnostics.map((d) => d.hint);
			throw e;
		}
		throw new Error("expected a ConfigError");
	};

	test.each([
		["broken YAML", "a: [1"],
		["no mapping", "- a"],
		["a missing anchor", "a: *gone"],
		["an alias that holds itself", "a: &a { b: *a }"],
		["a merge key", "a: { <<: { b: 1 } }"],
		["an unknown tag", "a: !delte 2"],
		["a tag inside a list", "a: [!delete ]"],
		["a !delete that finds nothing", "a: !delete"],
		["an !append over a mapping", "a: { b: 1 }"],
	])("gives its text fix on %s", (kind, text) => {
		const beneath = kind.startsWith("an !append") ? [recorded(text)] : [];
		const top = beneath.length ? "a: !append [x]" : text;
		expect(hints(() => layered([...beneath, recorded(top)]))).toEqual([
			"fix the text",
		]);
	});

	test("gives its value fix on a value off its schema", () => {
		const layer = recorded("concurrency: 0\n");
		expect(
			hints(() => coreConfig(layered([coreDefaults("/d", "w"), layer]))),
		).toEqual(["fix the value"]);
	});

	test("is not kept with the layer's text", () => {
		expect(recorded("a: 1\n").parsed?.from).toEqual({
			file: WORKSPACE,
			layer: "workspace",
		});
	});
});

describe("a key split from its layer", () => {
	const split = (text: string) =>
		splitLayer(text, { file: USER, layer: "user" }, "rule");

	test("leaves the other keys on their lines, and its own text out", () => {
		const { layer, own } = split(
			"note: |+\n  hi\n\nrule:\n  max: 2 # why\n  # more\n  min: 1\nlast: 3\n",
		);
		expect(layered([layer]).values).toEqual({ note: "hi\n\n", last: 3 });
		expect(sourceOf(layered([layer]), ["last"])).toMatchObject({ line: 8 });
		expect(layer.parsed?.text).not.toMatch(/rule|max|why|more|min/);
		expect(own && layered([own]).values).toEqual({ rule: { max: 2, min: 1 } });
	});

	test("comes out wherever it stands, however its key is spelled", () => {
		for (const text of [
			"a: 1\n'rule': 2",
			"a: 1\nrule: 2 # why\n",
			"{rule: 2, a: 1}",
			"{a: 1,\n rule: [2]}",
			"{a: 1, !!str rule: 2}",
			"a: &k 1\n? rule\n: 2\n",
			"rule: 2\n# c\n?\n  a\n: 1\n",
		]) {
			const { layer, own } = split(text);
			expect(layered([layer]).values, text).toEqual({ a: 1 });
			expect(layer.parsed?.text, text).not.toContain("rule");
			expect(own, text).toBeDefined();
		}
		const twice = split("name: &r rule\n*r : 2\nrule: 3\nlast: 1\n").layer;
		expect(layered([twice]).values).toEqual({ name: "rule", last: 1 });
	});

	test("leaves the next key the anchor it sets", () => {
		const { layer } = split("{rule: {max: 2}, &k b: 2, a: *k}");
		expect(layered([layer]).values).toEqual({ b: 2, a: "b" });
	});

	test("a layer without it keeps its text", () => {
		const { layer, own } = split("a: 1\n");
		expect(layer.parsed?.text).toBe("a: 1\n");
		expect(own).toBeUndefined();
	});

	test("an anchor inside it that another key reads is refused", () => {
		expect(refusal(() => split("rule: &x 2\na: *x\n"))).toEqual([
			["CFG.yaml", expect.stringContaining("'rule'"), { file: USER, line: 1 }],
		]);
	});
});
