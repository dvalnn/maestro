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
