import { expect, test } from "bun:test";
import { validator, violations } from "./index";

test("violations name a key containing tilde and slash as written", () => {
	const schema = {
		type: "object",
		properties: { "a~1b/c": { type: "string" } },
	};
	const paths: string[][] = [];
	const report = violations(
		validator(),
		schema,
		{ "a~1b/c": 7 },
		(segments) => {
			paths.push(segments);
			return JSON.stringify(segments);
		},
	);

	expect(report).toHaveLength(1);
	expect(paths).toEqual([["a~1b/c"]]);
});

test("violations name refused keys and give their rule when present", () => {
	const schema = {
		type: "object",
		properties: {
			worded: {
				propertyNames: {
					pattern: "^a",
					"x-maestro-rule": "a name starting with a",
				},
			},
			bare: { propertyNames: { pattern: "^a" } },
		},
	};
	const report = violations(
		validator(),
		schema,
		{ worded: { "b~/": 1 }, bare: { bee: 1 } },
		(segments) => segments.join("."),
	);

	expect(report).toHaveLength(2);
	expect(report).toContain(
		"worded.b~/ is not an allowed name: it must be a name starting with a",
	);
	expect(report).toContain("bare.bee is not an allowed name");
});

test("violations put a pattern's rule in words and drop the `if` echo", () => {
	const schema = {
		if: { type: "string" },
		// biome-ignore lint/suspicious/noThenProperty: a JSON Schema keyword
		then: {
			allOf: [
				{ pattern: "^a", "x-maestro-rule": "a word that starts with a" },
				{ pattern: "z$" },
			],
		},
	};

	const report = violations(validator(), schema, "b", () => "value");
	expect(report).toHaveLength(2);
	const worded = report.find((entry) =>
		entry.includes("a word that starts with a"),
	);
	const bare = report.find((entry) => entry !== worded);
	expect(worded ?? "").toContain("value");
	expect(bare ?? "").toContain("value");
	expect(bare ?? "").toContain("z$");

	const typed = { type: "string", "x-maestro-rule": "a word" };
	const typeReport = violations(validator(), typed, 7, () => "value");
	expect(typeReport).toHaveLength(1);
	expect(typeReport[0]).toContain("value");
	expect(typeReport[0]).toContain("string");
	expect(typeReport[0]).not.toContain("a word");
});

test("violations report the written shapes and retain a summary when all shapes match the type", () => {
	const schema = {
		type: "object",
		properties: {
			prepare: {
				anyOf: [
					{ type: "string" },
					{
						type: "object",
						properties: { env: { propertyNames: { pattern: "^[A-Z_]+$" } } },
					},
					{ const: false },
					{ type: "object", properties: { script: { type: "string" } } },
				],
			},
			proposal: {
				anyOf: [
					{ type: "object", properties: { lessons: { minItems: 1 } } },
					{ type: "object", properties: { reports: { minItems: 1 } } },
					{ const: { accepted: true } },
				],
			},
			outside: { type: "string" },
		},
	};
	const subjects: string[] = [];
	const report = violations(
		validator(),
		schema,
		{
			prepare: { env: { "A-B": "x" }, script: 7 },
			proposal: { lessons: [], reports: [] },
			outside: 7,
		},
		(segments) => {
			const label = `@${segments.join(".")};`;
			subjects.push(label);
			return label;
		},
	);

	const printedSubjects = report.map((entry) => entry.match(/@[\w.-]+;/u)?.[0]);
	expect(printedSubjects).toEqual(subjects);
	expect(subjects.toSorted()).toEqual([
		"@outside;",
		"@prepare.env.A-B;",
		"@prepare.script;",
		"@proposal.lessons;",
		"@proposal.reports;",
		"@proposal;",
		"@proposal;",
	]);
	expect(report.find((entry) => entry.startsWith("@outside;"))).toContain(
		"string",
	);
});

test("violations give one error listing the accepted types even for nested alternatives", () => {
	const schema = {
		anyOf: [
			{ type: "string" },
			{ anyOf: [{ type: "array" }, { type: "object" }] },
		],
	};

	const report = violations(validator(), schema, 7, () => "value");

	expect(report).toHaveLength(1);
	const words = report[0]?.toLowerCase().match(/\b[a-z]+\b/gu) ?? [];
	for (const type of ["string", "array", "object"]) {
		expect(words).toContain(type);
	}
});

test("violations tell the shapes apart through references, and from a failed sibling of the anyOf", () => {
	const schema = {
		$defs: {
			word: { type: "string", enum: ["a", "b"] },
			tree: {
				type: "object",
				properties: { next: { $ref: "#/$defs/node" } },
				additionalProperties: false,
			},
			node: {
				allOf: [{ $ref: "#/$defs/closed" }],
				anyOf: [{ $ref: "#/$defs/word" }, { $ref: "#/$defs/tree" }],
			},
			closed: { maxProperties: 0 },
		},
		properties: { first: { type: "string" }, root: { $ref: "#/$defs/node" } },
	};
	const report = violations(
		validator(),
		schema,
		{ first: 1, root: { next: { bad: 1 } } },
		(segments) => segments.join("."),
	);

	expect(report.map((entry) => entry.split(" ")[0]).toSorted()).toEqual([
		"first",
		"root",
		"root.next",
		"root.next",
	]);
	expect(report.filter((entry) => entry.includes("'bad'"))).toHaveLength(1);
});

test("violations name each accepted type once, those of constants included", () => {
	const text = { type: "string" };
	const schema = { anyOf: [{ const: null }, { const: [1] }, text, text] };

	const report = violations(validator(), schema, {}, () => "value");

	expect(report).toHaveLength(1);
	expect(report[0]?.match(/null|array|object|string/gu)?.toSorted()).toEqual([
		"array",
		"null",
		"string",
	]);
});

test("violations take only a type error at the anyOf's own path for a shape of another type", () => {
	const word = { $ref: "#/$defs/word" };
	const schema = {
		$defs: { word: { type: "string" } },
		properties: {
			ab: word,
			a: { anyOf: [word, { type: "array" }] },
			either: { anyOf: [{ properties: { x: word } }, { required: ["y"] }] },
			tree: { anyOf: [word, { type: "object", properties: { next: word } }] },
		},
	};
	const subjects: string[] = [];
	violations(
		validator(),
		schema,
		{ ab: 7, a: 7, either: { x: 7 }, tree: { next: 7 } },
		(segments) => {
			subjects.push(segments.join("."));
			return "value";
		},
	);

	expect(subjects.toSorted()).toEqual([
		"a",
		"ab",
		"either",
		"either",
		"either.x",
		"tree.next",
	]);
});
