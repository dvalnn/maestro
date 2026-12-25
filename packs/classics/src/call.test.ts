import { expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ArtifactRef, CodeContext, ValueOf } from "@maestro/sdk";
import { readJson } from "@maestro/sdk/stdlib";
import { Call, callMarkdown, callText } from "./call";

const KEEP = {
	label: "keep",
	text: "Keep the old flag",
	effect: "Both flags work",
	reversible: true,
};
const DROP = {
	label: "drop",
	text: "Remove the old flag",
	effect: "Old scripts fail",
	reversible: false,
};
const CALL: ValueOf<typeof Call> = {
	ask: "Drop the old flag?",
	options: [KEEP, DROP],
	recommend: { label: "keep", why: "two scripts use it" },
	context: [{ topic: "Usage", text: "ci.sh:4 passes it" }],
};

const five = ["a", "b", "c", "d", "e"].map((label) => ({ ...KEEP, label }));
const only = (over: object) => ({ ...CALL, options: [{ ...KEEP, ...over }] });

test.each<[string, unknown, boolean]>([
	["four options", { ...CALL, options: five.slice(1) }, true],
	["no recommendation", { ...CALL, recommend: undefined }, true],
	["a question of 100 characters", { ...CALL, ask: "x".repeat(100) }, true],
	["a label of 20 characters", only({ label: "x".repeat(20) }), true],
	["no option", { ...CALL, options: [] }, false],
	["five options", { ...CALL, options: five }, false],
	["a question over 100", { ...CALL, ask: "x".repeat(101) }, false],
	["an option text over 100", only({ text: "x".repeat(101) }), false],
	["an effect over 100", only({ effect: "x".repeat(101) }), false],
	[
		"a reason over 100",
		{ ...CALL, recommend: { label: "keep", why: "x".repeat(101) } },
		false,
	],
	["a label with a space", only({ label: "keep it" }), false],
	["a label over 20", only({ label: "x".repeat(21) }), false],
	[
		"a recommended label with a space",
		{ ...CALL, recommend: { label: "keep it", why: "" } },
		false,
	],
])("a call with %s is checked against the limits", async (_, value, taken) => {
	const file = join(mkdtempSync(join(tmpdir(), "call-")), "call.json");
	writeFileSync(file, JSON.stringify(value));
	const ctx = { path: (ref: ArtifactRef) => ref.path } as CodeContext;
	const read = await readJson(
		{ file: { path: file, contentHash: "sha256:0" }, schema: Call.schema },
		ctx,
	);
	expect("value" in read).toBe(taken);
});

test("the terminal form shows the question, the options, the recommendation, then the context", () => {
	expect(callText({ call: CALL })).toEqual({
		text: `Drop the old flag?

- keep: Keep the old flag
  - Effect: Both flags work
- drop: Remove the old flag
  - Effect, not reversible: Old scripts fail
Recommended: keep, two scripts use it

Context
- Usage: ci.sh:4 passes it`,
		labels: ["keep", "drop"],
	});
});

test("the Markdown form shows the same decision, with the context in a closed fold", () => {
	expect(callMarkdown({ call: CALL }).markdown).toBe(`**Drop the old flag?**

- **keep**: Keep the old flag
  - Effect: Both flags work
- **drop**: Remove the old flag
  - Effect, not reversible: Old scripts fail

Recommended: **keep**, two scripts use it

<details><summary>Context</summary>

- **Usage**: ci.sh:4 passes it

</details>`);
});

test("a call with no recommendation and no context shows neither in both forms", () => {
	const { recommend: _, ...call } = { ...CALL, options: [KEEP], context: [] };
	expect(callText({ call }).text).toBe(`Drop the old flag?

- keep: Keep the old flag
  - Effect: Both flags work`);
	expect(callMarkdown({ call }).markdown).toBe(`**Drop the old flag?**

- **keep**: Keep the old flag
  - Effect: Both flags work`);
});

test("a recommendation that names no option is shown and said to name none in both forms", () => {
	const call = { ...CALL, recommend: { label: "wait", why: "it is late" } };
	expect(callText({ call }).text).toContain(
		"\nRecommended: wait (names no option), it is late\n",
	);
	expect(callMarkdown({ call }).markdown).toContain(
		"\nRecommended: **wait** (names no option), it is late\n",
	);
});

test("a line break in any field of a call shows as a space in both forms", () => {
	const broken = (at: string) => `${at}1\r\n${at}2\n${at}3\u2028${at}4`;
	const call = {
		ask: broken("q"),
		options: [{ ...KEEP, text: broken("t"), effect: broken("e") }],
		recommend: { label: "keep", why: broken("w") },
		context: [{ topic: broken("c"), text: broken("x") }],
	};
	const { text } = callText({ call });
	const { markdown } = callMarkdown({ call });
	for (const at of ["q", "t", "e", "w", "c", "x"]) {
		const whole = `${at}1 ${at}2 ${at}3 ${at}4`;
		expect(text).toContain(whole);
		expect(markdown).toContain(whole);
	}
});

const htmlOf = (ask: string) =>
	Bun.markdown.html(
		callMarkdown({ call: { ...CALL, ask, context: [] } }).markdown,
	);

test.each([
	["a comment", "Drop <!-- it -->?", "Drop &lt;!-- it --&gt;?"],
	["a tag after a backslash", "Drop \\<b>?", "Drop \\&lt;b&gt;?"],
	["a tag in a code span", "Drop `<b>`?", "Drop <code>&lt;b&gt;</code>?"],
	["a tag after a lone backtick", "Drop ` <b>?", "Drop ` &lt;b&gt;?"],
])("the Markdown form shows %s as text", (_, ask, shown) => {
	expect(htmlOf(ask)).toContain(`<strong>${shown}</strong>`);
});

test("a backtick in a label does not open a code span that frees a tag in the text", () => {
	const call = { ...only({ label: "`", text: "`<b>`" }), context: [] };
	expect(Bun.markdown.html(callMarkdown({ call }).markdown)).not.toContain(
		"<b>",
	);
});

test("no field of a call opens a tag in the Markdown form", () => {
	const tag = "<i>";
	const call = {
		ask: tag,
		options: [{ label: tag, text: tag, effect: tag, reversible: true }],
		recommend: { label: tag, why: tag },
		context: [{ topic: tag, text: tag }],
	};
	expect(Bun.markdown.html(callMarkdown({ call }).markdown)).not.toContain(tag);
});
