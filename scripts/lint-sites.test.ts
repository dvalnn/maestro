import { expect, test } from "bun:test";
import { parseSites, ruleMessages } from "./lint-sites";

const json = (diagnostics: unknown[]) =>
	`The \`json\` reporter is experimental\n\n{"summary":{},"diagnostics":${JSON.stringify(diagnostics)}}`;
const plugin = (message: string, path: string, line: number) => ({
	category: "plugin",
	message,
	location: { path, start: { line, column: 1 } },
});

test("parseSites keeps only plugin diagnostics carrying the rule's message", () => {
	const out = json([
		plugin("Avoid A", "packages/a.ts", 5),
		plugin("Avoid B", "packages/b.ts", 2),
		{
			category: "lint/style/noVar",
			message: "Avoid A",
			location: { path: "c.ts" },
		},
	]);
	expect(parseSites(out, ["Avoid A"])).toEqual(["packages/a.ts:5"]);
});

test("parseSites reports no site for a clean run and skips a diagnostic with no location", () => {
	expect(parseSites(json([]), ["Avoid A"])).toEqual([]);
	expect(
		parseSites(json([{ category: "plugin", message: "Avoid A" }]), ["Avoid A"]),
	).toEqual([]);
});

test("ruleMessages reads each register_diagnostic message of a grit file", () => {
	const grit = 'register_diagnostic(span=$x, message="Say \\"no\\"")';
	expect(ruleMessages(grit)).toEqual(['Say "no"']);
});

test("ruleMessages reads every register_diagnostic message of a multi-branch rule", () => {
	const grit = [
		'register_diagnostic(span=$a, message="First")',
		'register_diagnostic(span=$b, message="Second")',
	].join("\n");
	expect(ruleMessages(grit)).toEqual(["First", "Second"]);
});

test("parseSites gives line 1 to a diagnostic with a path and no start line", () => {
	const out = json([
		{ category: "plugin", message: "Avoid A", location: { path: "a.ts" } },
	]);
	expect(parseSites(out, ["Avoid A"])).toEqual(["a.ts:1"]);
});

test("parseSites reads bare JSON and skips entries that are no diagnostic", () => {
	expect(parseSites('{"diagnostics":[null,3,"x"]}', ["Avoid A"])).toEqual([]);
	expect(parseSites("[]", ["Avoid A"])).toEqual([]);
	expect(parseSites('{"diagnostics":{}}', ["Avoid A"])).toEqual([]);
});

test("parseSites reads diagnostics from bare JSON with no notice before it", () => {
	const bare = JSON.stringify({
		diagnostics: [plugin("Avoid A", "a.ts", 3)],
	});
	expect(parseSites(bare, ["Avoid A"])).toEqual(["a.ts:3"]);
});

test("parseSites throws on output that is no JSON", () => {
	expect(() => parseSites("", ["Avoid A"])).toThrow();
});
