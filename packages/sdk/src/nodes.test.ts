import { describe, expect, test } from "bun:test";
import { MAESTRO_TYPE, MAX_TIMEOUT } from "@maestro/ir";
import { carrying } from "@maestro/ir/fixtures/matchers";
import { buildOf, buildValid, diagnose, nodeOf } from "./fixtures/context";
import {
	copyOut,
	fetchText,
	lint,
	merge,
	miscount,
	renderOk,
	stamp,
	verdict,
	wantsOtherContext,
} from "./fixtures/workers";
import { hostNode } from "./host";
import {
	approval,
	assert,
	Bool,
	BuildError,
	code,
	composition,
	Enum,
	File,
	Int,
	Json,
	JsonFile,
	List,
	literal,
	Markdown,
	Optional,
	type Ref,
	type Rejection,
	Text,
	use,
} from "./index";

const WORKER = {
	runtime: "ts",
	module: "workers.ts",
	export: "merge",
	codeHash: `sha256:${"0".repeat(64)}`,
};

const task = (label?: string) =>
	hostNode("fake.task", {
		label,
		out: { text: Text(), done: Bool(), parts: List(Text()) },
	});

describe("code", () => {
	test("emits the resolved worker, ports and literals as written", () => {
		const ir = buildOf(() => {
			const t = task();
			return code(merge, {
				in: { parts: t.out.parts, sep: "\n" },
				out: { text: Text() },
				timeout: 5000,
			});
		});
		expect(nodeOf(ir, "merge")).toMatchObject({
			kind: "code",
			worker: WORKER,
			timeout: 5000,
			in: {
				parts: { type: "array", items: { type: "string" } },
				sep: { type: "string" },
			},
			literals: { sep: "\n" },
			out: { text: { type: "string" } },
		});
		expect(ir.edges).toContainEqual({
			kind: "data",
			from: { node: "task", port: "parts" },
			to: { node: "merge", port: "parts" },
		});
	});

	test("leaves an input given undefined unfed, with no port or literal", () => {
		const node = nodeOf(
			buildOf(() =>
				code(merge, {
					in: { parts: ["a"], sep: "\n", prefix: undefined },
					out: { text: Text() },
				}),
			),
			"merge",
		);
		expect(node.in).not.toHaveProperty("prefix");
		expect(node.literals).not.toHaveProperty("prefix");
	});

	test("accepts an input fed by a literal declared with Optional", () => {
		const ir = buildOf(() =>
			code(merge, {
				in: { parts: ["a"], sep: ",", prefix: literal(">", Optional(Text())) },
				out: { text: Text() },
			}),
		);
		expect(nodeOf(ir, "merge").literals?.prefix).toBe(">");
	});

	test("refuses an Optional output at compile time and names it at compose", () => {
		const opts = {
			in: { plans: [] },
			out: { text: Text(), nonEmpty: Optional(Bool()) },
		};
		let refusal: unknown;
		try {
			buildOf(() => {
				// @ts-expect-error a code node's output cannot be Optional.
				return code(renderOk, opts);
			});
		} catch (error) {
			refusal = error;
		}
		expect(refusal).toBeInstanceOf(BuildError);
		expect(refusal).toMatchObject({
			diagnostic: {
				code: "TYPE.ports",
				message: expect.stringMatching(/\bnonEmpty\b/u),
			},
		});
	});

	test("has no timeout by default", () => {
		const node = nodeOf(
			buildOf(() => code(stamp)),
			"stamp",
		);
		expect(node).not.toHaveProperty("timeout");
	});

	test.each([
		["90s", 90_000],
		["2m", 120_000],
		[1500, 1500],
	])("a timeout of %p is %p milliseconds", (timeout, ms) => {
		const node = nodeOf(
			buildOf(() => code(stamp, { timeout })),
			"stamp",
		);
		expect(node).toMatchObject({ timeout: ms });
	});

	test.each([0, 1.5, -1, MAX_TIMEOUT + 1, "90", "1.5s", "30d"])(
		"a timeout of %p fails with BOUND.timeout",
		(timeout) => {
			const carried = carrying(
				"'stamp'",
				String(MAX_TIMEOUT),
				JSON.stringify(timeout),
			);
			expect(
				diagnose(() => buildOf(() => code(stamp, { timeout }))),
			).toMatchObject({ code: "BOUND.timeout", message: carried });
		},
	);

	test("checks the function against in and out at compile time", () => {
		buildOf(() => {
			const t = task();
			// @ts-expect-error: merge returns no output 'count'.
			code(merge, {
				in: { parts: t.out.parts, sep: "," },
				out: { text: Text(), count: Int() },
			});
			code(merge, {
				// @ts-expect-error: merge takes no input 'extra'.
				in: { parts: t.out.parts, sep: ",", extra: 1 },
				label: "merge_2",
			});
			// @ts-expect-error: merge's 'parts' is a list, and 'text' is Text.
			code(merge, { in: { parts: t.out.text, sep: "," }, label: "merge_3" });
			code(lint, { in: { text: t.out.text }, out: { findings: List(Text()) } });
			// @ts-expect-error: miscount rejects with 'findings' that are no list of Text.
			code(miscount, {
				in: { text: t.out.text },
				out: { findings: List(Text()) },
			});
			return code(verdict, { in: { text: t.out.text }, out: { text: Text() } });
		});
		const canReject: Rejection<never> extends ReturnType<typeof verdict>
			? true
			: false = true;
		expect(canReject).toBe(true);
	});

	test("hands the function a CodeContext and accepts an async function", () => {
		const ir = buildOf(() => {
			const doc = hostNode("fake.doc", { out: { doc: File() } }).out.doc;
			code(copyOut, { in: { doc }, out: { copy: File() } });
			code(fetchText, { in: { url: "u" }, out: { text: Text() } });
			// @ts-expect-error: a code function's context is a CodeContext.
			return code(wantsOtherContext, { out: { at: Int() } });
		});
		expect(ir.nodes.map((n) => n.id)).toEqual([
			"doc",
			"copyOut",
			"fetchText",
			"wantsOtherContext",
		]);
	});

	test.each([
		["a lambda", () => ({})],
		[
			"an unexported function",
			function local() {
				return {};
			},
		],
	])("fails with SCOPE.export at the call site for %s", (_name, fn) => {
		const error = diagnose(() =>
			buildOf(() => {
				code(fn);
			}),
		);
		expect(error.code).toBe("SCOPE.export");
		expect(error.hint).toContain("composition file");
		expect(error.source?.file).toBe(import.meta.path);
	});
});

describe("hostNode", () => {
	test("emits the kind, an id from it and a plain config", () => {
		const ir = buildOf(() =>
			hostNode("fake.check", { config: { strict: true } }),
		);
		expect(nodeOf(ir, "check")).toMatchObject({
			kind: "fake.check",
			config: { strict: true },
		});
	});

	test("a Ref in config fails with REF.value", () => {
		const error = diagnose(() =>
			buildOf(() => hostNode("fake.check", { config: { x: task().out.text } })),
		);
		expect(error.code).toBe("REF.value");
	});

	test("a literal input carries its declared type, and a bare value only its JSON type", () => {
		const Handle = {
			schema: { type: "string", "x-maestro-type": "fake.handle" },
		};
		const ir = buildOf(() =>
			hostNode("fake.check", {
				in: { typed: literal("h1", Handle), bare: "h1" },
			}),
		);
		expect(nodeOf(ir, "check")).toMatchObject({
			in: { typed: Handle.schema, bare: { type: "string" } },
			literals: { typed: "h1", bare: "h1" },
		});
	});
});

describe("common options", () => {
	test("when is a control edge from the guard's port", () => {
		const ir = buildOf(() => {
			const t = task();
			return hostNode("fake.check", { when: t.out.done });
		});
		expect(ir.edges).toContainEqual({
			kind: "control",
			from: { node: "task", port: "done" },
			to: { node: "check" },
		});
	});

	test("tolerate is a control edge from each upstream, the guard included", () => {
		const ir = buildOf(() => {
			const a = task("a");
			const b = task("b");
			return hostNode("fake.check", {
				in: { text: a.out.text },
				when: b.out.done,
				tolerate: "rejected",
			});
		});
		const tolerant = ir.edges.filter((e) => e.kind === "control" && e.tolerate);
		expect(tolerant.map((e) => e.from.node).toSorted()).toEqual(["a", "b"]);
	});

	test.each([
		["a plain boolean", () => true],
		["a non-Bool Ref", () => task().out.text],
	])("when given %s fails with REF.bool", (_name, guard) => {
		const error = diagnose(() =>
			buildOf(() => hostNode("fake.check", { when: guard() as never })),
		);
		expect(error.code).toBe("REF.bool");
	});
});

describe("node ids", () => {
	test.each([
		["derived", undefined],
		["explicit", "x"],
	])("a duplicate %s id fails with SCOPE.duplicate", (_name, label) => {
		const error = diagnose(() =>
			buildOf(() => {
				task(label);
				task(label);
			}),
		);
		const id = label ?? "task";
		expect(error).toMatchObject({ code: "SCOPE.duplicate", node: id });
		expect(error.hint).toContain(id);
	});

	test("a label an id cannot hold fails with SCOPE.name", () => {
		expect(diagnose(() => buildOf(() => task("a/b"))).code).toBe("SCOPE.name");
	});
});

describe("assert", () => {
	test("a true plain condition emits nothing", () => {
		const ir = buildOf(() => {
			assert(true, "holds");
			return task();
		});
		expect(ir.nodes.map((n) => n.kind)).toEqual(["fake.task"]);
	});

	test("a false plain condition fails with ASSERT.failed", () => {
		const error = diagnose(() => buildOf(() => assert(false, "too many")));
		expect(error.code).toBe("ASSERT.failed");
	});

	test.each([
		["a plain string", () => "yes"],
		["a non-Bool Ref", () => task().out.text],
	])("a condition that is %s fails with REF.bool", (_name, cond) => {
		const error = diagnose(() =>
			buildOf(() => assert(cond() as never, "x", { onFail: "failed" })),
		);
		expect(error.code).toBe("REF.bool");
	});

	test("a plain condition takes no onFail, and a Ref condition needs one", () => {
		const unbuilt = () => {
			// @ts-expect-error a plain condition is checked at build, so it settles no node.
			assert(true, "holds", { onFail: "failed" });
			// @ts-expect-error an assert node settles onFail when its condition is false.
			assert(task().out.done, "done");
		};
		expect(unbuilt).toBeFunction();
	});

	test("a Ref condition is an assert node fed by an edge, and returns its result", () => {
		const ir = buildOf(() => {
			const t = task();
			return assert(t.out.done, "done", { onFail: "rejected" });
		});
		expect(ir.result).toEqual({ node: "assert" });
		expect(nodeOf(ir, "assert")).toMatchObject({
			kind: "assert",
			message: "done",
			onFail: "rejected",
			in: { cond: { type: "boolean" } },
		});
		expect(ir.edges).toContainEqual({
			kind: "data",
			from: { node: "task", port: "done" },
			to: { node: "assert", port: "cond" },
		});
	});
});

test("an approval emits its prompt and input edges, no outputs, and returns its result", () => {
	const ir = buildOf(() => {
		const t = task();
		return approval("Publish this draft?", { in: { draft: t.out.text } });
	});
	expect(ir.result).toEqual({ node: "approval" });
	expect(nodeOf(ir, "approval")).toEqual({
		id: "approval",
		kind: "approval",
		prompt: "Publish this draft?",
		in: { draft: { type: "string" } },
	});
	expect(ir.edges).toContainEqual({
		kind: "data",
		from: { node: "task", port: "text" },
		to: { node: "approval", port: "draft" },
	});
});

test("an approval's answer is typed as the union of a written list, and as a string otherwise", () => {
	const ir = buildOf(() => {
		const { out } = hostNode("fake.task", { out: { names: List(Text()) } });
		const written = approval("Which?", {
			label: "written",
			answer: ["plain", "bold"],
		});
		const upstream = approval("Which?", {
			label: "upstream",
			answer: out.names,
		});
		const text = approval("Which?", {
			label: "text",
			answer: Text({ description: "a name" }),
		});
		approval("Which?", {
			label: "wrapped",
			answer: literal(["plain", "bold"], List(Text())),
		});
		approval("Which?", { label: "any", answer: Json<string>({}) });
		const union: Ref<"plain" | "bold"> = written.out.answer;
		// @ts-expect-error the union holds only the written options.
		const narrower: Ref<"plain"> = written.out.answer;
		const strings: Ref<string>[] = [upstream.out.answer, text.out.answer];
		// @ts-expect-error an upstream option is known only when the concert performs.
		const known: Ref<"plain"> = upstream.out.answer;
		// @ts-expect-error a text answer is any string.
		const anyText: Ref<"plain"> = text.out.answer;
		// @ts-expect-error an approval with no answer type has no answer.
		expect(approval("Go?").out.answer).toBeUndefined();
		return hostNode("fake.check", {
			in: { all: strings[0], union, narrower, known, anyText },
		});
	});
	expect(nodeOf(ir, "written")).toMatchObject({
		answerType: { kind: "option", options: ["plain", "bold"] },
		out: { answer: { type: "string", enum: ["plain", "bold"] } },
	});
	expect(nodeOf(ir, "wrapped")).toMatchObject({
		answerType: { kind: "option", options: ["plain", "bold"] },
	});
	expect(nodeOf(ir, "any")).toMatchObject({ answerType: { kind: "text" } });
	expect(nodeOf(ir, "upstream")).toMatchObject({
		answerType: { kind: "option" },
		in: { options: { type: "array" } },
		out: { answer: { type: "string" } },
	});
	expect(nodeOf(ir, "text")).toMatchObject({ answerType: { kind: "text" } });
});

test("compose refuses an upstream list of other values, and an input that takes its name", () => {
	for (const [names, options] of [
		[List(Int()), undefined],
		[Json({ items: { type: "string" } }), undefined],
		[List(File()), undefined],
		[JsonFile(List(Text())), undefined],
		[List(Text()), "mine"],
	] as const) {
		const refusal = () =>
			buildOf(() => {
				const { out } = hostNode("fake.task", { out: { names } });
				const opts = { in: { options }, answer: out.names };
				return Reflect.apply(approval, undefined, ["Which?", opts]);
			});
		expect(diagnose(refusal).code).toBe("TYPE.answer");
	}
});

test("an approval keeps an input named options unless a node gives its options", () => {
	for (const answer of [undefined, ["plain", "bold"]]) {
		const ir = buildOf(() => {
			const opts = { label: "pick", in: { options: "mine" }, answer };
			return Reflect.apply(approval, undefined, ["Which?", opts]);
		});
		expect(nodeOf(ir, "pick")).toMatchObject({ literals: { options: "mine" } });
	}
});

test("compose refuses answer types other than unlimited text and option lists", () => {
	for (const answer of [
		Int(),
		Enum(["plain", "bold"]),
		() => literal("plain", Text()),
	]) {
		const refusal = () =>
			buildOf(() => {
				const options = {
					label: "pick",
					answer: typeof answer === "function" ? answer() : answer,
				};
				return Reflect.apply(approval, undefined, ["Which design?", options]);
			});
		expect(refusal).toThrow(BuildError);
		expect(diagnose(refusal).code).toBe("TYPE.answer");
	}
});

test("compose refuses empty, repeated and untypable written options", () => {
	for (const answer of [
		[],
		["plain", "plain"],
		[""],
		[" plain"],
		["plain\u001bshade"],
	]) {
		const options = { label: "pick", answer };
		const refusal = () => buildOf(() => approval("Which design?", options));
		expect(refusal).toThrow(BuildError);
		expect(diagnose(refusal).code).toBe("TYPE.answer");
	}
});

test("compose refuses a placeholder for a missing input or an artifact input", () => {
	for (const source of [undefined, File(), List(File())]) {
		const refusal = () =>
			buildOf(() => {
				const draft =
					source && hostNode("fake.task", { out: { draft: source } }).out.draft;
				return approval("Publish {draft}?", { in: { draft } });
			});
		expect(refusal).toThrow(BuildError);
		expect(diagnose(refusal).code).toBe("TYPE.prompt");
	}
	const inherited = () => buildOf(() => approval("Publish {constructor}?"));
	expect(diagnose(inherited).code).toBe("TYPE.prompt");
});

const notesRef = {
	path: "notes.md",
	contentHash: `sha256:${"0".repeat(64)}`,
};

test.each([
	["directly", "file"],
	["in a list", "list"],
	["in a list after a plain value", "mixed"],
	["in an object", "object"],
	["in a list of objects", "nested"],
] as const)(
	"compose refuses a placeholder for a file param fed %s",
	(_description, form) => {
		const root = composition(
			"publish",
			{
				params: { notes: Markdown(), drafts: List(File()) },
				examples: [{}],
			},
			({ notes, drafts }) => {
				const inputs = {
					file: notes,
					list: drafts,
					mixed: ["cover", notes],
					object: { notes, drafts },
					nested: [{ title: "cover", file: notes }],
				};
				return approval("Publish {draft}?", { in: { draft: inputs[form] } });
			},
		);
		const refusal = () =>
			buildValid(root, {
				notes: notesRef,
				drafts: [
					{ path: "draft.txt", contentHash: `sha256:${"1".repeat(64)}` },
				],
			});
		expect(refusal).toThrow(BuildError);
		expect(diagnose(refusal).code).toBe("TYPE.prompt");
	},
);

test("a host-typed param feeds an input as a plain value", () => {
	const handle = Json<object>({ [MAESTRO_TYPE]: "fake.handle" });
	const root = composition(
		"show",
		{ params: { handle }, examples: [{}] },
		({ handle }) => approval("Use {handle}?", { in: { handle } }),
	);
	const ir = buildValid(root, { handle: { id: "h1" } });
	expect(nodeOf(ir, "approval").in).toEqual({ handle: { type: "object" } });
});

test("a subcomposition refuses an artifact placeholder but keeps a Json param plain", () => {
	const ask = composition(
		"ask",
		{
			params: { notes: Markdown(), plain: Json({}), prompt: Text() },
			examples: [{}],
		},
		({ notes, plain, prompt }) => approval(prompt, { in: { notes, plain } }),
	);
	const compose = (prompt: string) =>
		buildOf(() =>
			use(ask, {}, { params: { notes: notesRef, plain: notesRef, prompt } }),
		);

	const ir = compose("Publish {plain}?");
	expect(nodeOf(ir, "ask/approval").in?.plain).toEqual({ type: "object" });
	const refusal = () => compose("Publish {notes}?");
	expect(refusal).toThrow(BuildError);
	expect(diagnose(refusal).code).toBe("TYPE.prompt");
});

test("a constructor outside a build fails with SCOPE.build", () => {
	expect(diagnose(() => code(stamp)).code).toBe("SCOPE.build");
});
