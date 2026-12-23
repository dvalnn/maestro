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

	expect(violations(validator(), schema, "b", () => "value")).toEqual([
		"value must be a word that starts with a",
		'value must match pattern "z$"',
	]);
	const typed = { type: "string", "x-maestro-rule": "a word" };
	expect(violations(validator(), typed, 7, () => "value")).toEqual([
		"value must be string",
	]);
});
