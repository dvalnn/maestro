import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import { child } from "../../.maestro/triage/fixtures";
import { childBody } from "../../.maestro/triage/spec-body";
import { specOfBody } from "./spec-body";

const REQUIREMENT = "When greet.sh is given a name, greet.sh shall greet it.";
const body = (
	over: {
		context?: string;
		subject?: string;
		reqs?: string;
		touches?: string;
		extra?: string;
	} = {},
) =>
	[
		over.context ?? "Greet the first argument.",
		over.subject ?? "Subject: `feat(cli): greet by name`",
		over.reqs ?? `## Requirements\n\n- ${REQUIREMENT}`,
		over.touches ?? "## Touches\n\n- `greet.sh`",
		over.extra ?? "",
	].join("\n\n");

const faultsOf = (text: string) => {
	const found = specOfBody(text);
	return "faults" in found ? found.faults : [];
};

describe("a spec body", () => {
	test("accepts a split child's rendered body, whose fields it reads back", () => {
		const found = specOfBody(`Part of #9\n\n${childBody(child)}`);
		expect(found).toMatchObject({
			result: {
				spec: {
					what: child.what,
					subject: child.subject,
					requirements: child.requirements,
					touches: child.touches,
				},
			},
		});
	});

	test("parses every section into the spec, at any heading level, and rates its risk from Touches", () => {
		const extra = [
			"#### Proof\n\n- **P1** greet.sh greets Ada\n  by name.",
			"### By hand\n\n- **H1** Run `sh greet.sh Ada`. It shows: Hello, Ada",
			"## Decisions\n\n- **Name source**\n  - The first argument\n    supplied by the caller\n  - In greet.sh",
			"# Left out\n\n- **Flags**\n  - No --loud flag",
		].join("\n\n");
		const found = specOfBody(
			`Part of #9\n\n${body({ extra, touches: "## Touches\n\n- `docs/a.md`\n- ./greet.sh" })}`,
		);
		expect(found).toEqual({
			result: {
				verdict: "ready-for-agent",
				questions: [],
				risk: "medium",
				reasons: [],
				area: "docs",
				spec: {
					touches: ["docs/a.md", "greet.sh"],
					what: "Greet the first argument.",
					subject: "feat(cli): greet by name",
					requirements: [REQUIREMENT],
					proof: ["greet.sh greets Ada by name."],
					byHand: [{ run: "Run `sh greet.sh Ada`", shows: "Hello, Ada" }],
					decisions: [
						{
							lead: "Name source",
							points: [
								"The first argument supplied by the caller",
								"In greet.sh",
							],
						},
					],
					excluded: [{ lead: "Flags", points: ["No --loud flag"] }],
				},
			},
		});
	});

	test.each([
		["its marker with text after it", "```sh\n``` still code\n## Touches\n```"],
		["its marker four spaces in", "```md\n    ```\n## Touches\n```"],
		["a bullet that opens it", "- ```sh\n  just test\n  ```"],
	])("reads its sections past a code block with %s", (_, block) => {
		const context = `Greet.\n\n${block}`;
		expect(specOfBody(body({ context }))).toMatchObject({
			result: { spec: { requirements: [REQUIREMENT], touches: ["greet.sh"] } },
		});
	});

	test.each([
		["no Subject line", body({ subject: "" }), "There is no Subject line"],
		["no Requirements", body({ reqs: "" }), "There is no Requirements list."],
		["no Touches", body({ touches: "" }), "There is no Touches list."],
		[
			"a repeated Requirements heading",
			body({ extra: `## Requirements\n\n- ${REQUIREMENT}` }),
			"Requirements",
		],
		[
			"a requirement off the EARS shape",
			body({ reqs: "## Requirements\n\n- Greeting is nice." }),
			"R1 breaks the EARS shape",
		],
		[
			"a path outside the repo",
			body({ touches: "## Touches\n\n- `../x.sh`\n- `/etc/y`" }),
			"Touches names `../x.sh`",
		],
		[
			"a hand run with no shows",
			body({ extra: "## By hand\n\n- run it" }),
			'H1 has no "It shows:" part',
		],
		[
			"more proof than a spec holds",
			body({ extra: `## Proof\n\n${"- a\n".repeat(4)}` }),
			"breaks its schema",
		],
	])("faults on %s", (_, text, fault) => {
		expect(faultsOf(text).join("\n")).toContain(fault);
	});

	test("a <...> inside a code span is no placeholder", () => {
		const reqs =
			"## Requirements\n\n- When greet.sh is given a name, greet.sh shall return `Array<string>`.";
		expect(faultsOf(body({ reqs }))).toEqual([]);
	});

	test("names each fault of a body", () => {
		expect(faultsOf("nothing here")).toHaveLength(3);
	});

	test.each([
		["CRLF line ends", (t: string) => t.replaceAll("\n", "\r\n")],
		[
			"a fenced heading and Subject line, kept as text",
			(t: string) =>
				`${t}\n\n## Decisions\n\n\`\`\`\n## Touches\nSubject: \`x\`\n\`\`\`\n`,
		],
	])("reads a body with %s as it does without", (_, edit) => {
		expect(faultsOf(edit(body()))).toEqual([]);
	});

	test("a leading Part of line is not context", () => {
		const found = specOfBody(`Part of #9\n\n${body()}`);
		expect("result" in found && found.result.spec?.what).toBe(
			"Greet the first argument.",
		);
	});

	test("the issue template faults while unfilled and parses with no fault once filled", async () => {
		const template = await Bun.file(
			resolve(import.meta.dir, "../../.forgejo/ISSUE_TEMPLATE/spec.md"),
		).text();
		const unfilled = template.replace(/^---\n[\s\S]*?\n---\n/, "");
		expect(faultsOf(unfilled).join("\n")).toContain("placeholder");
		const filled = unfilled
			.replace("<what and why, before the first heading>", "Greet.")
			.replace("<type>(<scope>): <summary>", "feat(cli): greet")
			.replace("When <trigger>, the <system> shall <response>.", REQUIREMENT)
			.replace("<repo/path>", "greet.sh");
		expect(faultsOf(filled)).toEqual([]);
	});
});
