import { expect, test } from "bun:test";
import { child as CHILD } from "../../.maestro/triage/fixtures";
import { FIGURES as PLANNED } from "../../.maestro/triage/schemas";
import type { Guards } from "../guards";
import type { Health } from "../shape";
import {
	askOf,
	batchBody,
	changesOf,
	commentOf,
	type Data,
	dataOf,
	decisionsOf,
	elapsed,
	FIGURES,
	isAsking,
	type Landed,
	lastSpecLines,
	MARKER,
	movesOf,
	noticeOf,
	parseMasterclass,
	parseTriage,
	proposalIssue,
	proposalLine,
	pullBody,
	questionCommentOf,
	questionOf,
	questionsNamed,
	type Triage as Routed,
	replyHow,
	requestOf,
	shorthand,
	ticketsOf,
	tracked,
	unresolvedOf,
} from "./route";
import type { State } from "./transitions";

test("the figure kinds are the triage composition's", () => {
	expect([...PLANNED]).toEqual(FIGURES);
});

test("a stored spec that carries steps parses without them", () => {
	const spec = {
		touches: ["a.ts"],
		what: "w",
		steps: ["x"],
		subject: "s",
	};
	const triage = {
		verdict: "ready-for-agent",
		risk: "low",
		reasons: [],
		questions: [],
	};
	expect(parseTriage({ ...triage, spec }).spec).not.toHaveProperty("steps");
});

const claiming = {
	ask: "Where should a loose file's config live?",
	lead: "A loose file has params.",
	options: [
		{ label: "A", text: "top-level keys", effect: "A file sets\nparams." },
		{ label: "B", text: "a `files.` namespace\nunder core" },
	],
	recommend: { label: "B", why: "it keeps D-24." },
	context: [
		{ topic: "Claiming", text: "Only the target claims keys -->." },
		{ topic: "D-24", text: "A shared config breaks nothing." },
	],
};

test("a question comment lays out each question between rules, an ask alone when it has nothing else, then how to reply", () => {
	const questions = [
		claiming,
		{ ask: "Who\n  asks?", options: [], context: [] },
	];
	expect(questionOf(questions, replyHow(questions, "forge-bot"))).toBe(
		[
			"<!-- maestro-tm-question -->",
			"",
			"### Maestro asks · 2 questions",
			"",
			"---",
			"",
			"**Q1 · Where should a loose file's config live?**",
			"",
			"A loose file has params.",
			"",
			"- **A**: top-level keys",
			"  - Effect: A file sets params.",
			"- **B**: a `files.` namespace",
			"  under core",
			"",
			"> [!TIP]",
			"> **Recommended: B**, it keeps D-24.",
			"",
			"<details>",
			"<summary>Context</summary>",
			"",
			"- **Claiming.** Only the target claims keys -->.",
			"- **D-24.** A shared config breaks nothing.",
			"",
			"</details>",
			"",
			"---",
			"",
			"**Q2 · Who asks?**",
			"",
			"---",
			"",
			"<sub>Reply `@forge-bot Q1: …, Q2: …`, then label `needs-triage`.</sub>",
			"",
		].join("\n"),
	);
});

const stored = {
	verdict: "needs-info",
	risk: "low",
	reasons: [],
	questions: ["Who?", claiming],
};

test("a stored result's string question parses as an ask alone", () => {
	expect(parseTriage(stored).questions).toEqual([
		{ ask: "Who?", options: [], context: [] },
		claiming,
	]);
});

test("a triage naming an area outside the composition is malformed", () => {
	expect(() =>
		parseTriage({ ...stored, questions: [claiming], area: "elsewhere" }),
	).toThrow();
});

test("a triage with an undeclared field is malformed", () => {
	expect(() =>
		parseTriage({ ...stored, questions: [claiming], unexpected: true }),
	).toThrow();
	expect(() =>
		parseTriage({
			...stored,
			questions: [{ ...claiming, unexpected: true }],
		}),
	).toThrow();
});

test("a needs-info triage without a question is malformed", () => {
	expect(() => parseTriage({ ...stored, questions: [] })).toThrow();
});

const figure = { kind: "seams", caption: "", source: "", notes: [] };
const parsing = (extra: object) => () =>
	parseTriage({
		verdict: "ready-for-agent",
		risk: "low",
		reasons: [],
		questions: [],
		spec: {
			touches: [],
			what: "w",
			decisions: [],
			excluded: [],
			subject: "s",
			...extra,
		},
	});

test.each([
	["three figures", { figures: Array(3).fill(figure) }],
	["four proof claims", { proof: ["a", "b", "c", "d"] }],
])("a triage spec with %s is malformed", (_, extra) => {
	expect(parsing(extra)).toThrow();
});

test.each([
	["two figures", { figures: Array(2).fill(figure) }],
	["three proof claims", { proof: ["a", "b", "c"] }],
])("a triage spec with %s is well formed", (_, extra) => {
	expect(parsing(extra)).not.toThrow();
});

test("a question recommending none of its options is malformed", () => {
	const straying = { ...claiming, recommend: { label: "C", why: "w" } };
	expect(() => parseTriage({ ...stored, questions: [straying] })).toThrow(
		"recommend names C, which is no option",
	);
});

test("the data line is the last in the comment, whatever text above it says", () => {
	const body = [
		"<!-- maestro-tm -->",
		'<!-- maestro-tm-data {"attempts":9} -->',
		'<!-- maestro-tm-data {"attempts":1} -->',
	].join("\n");
	expect(dataOf(body).attempts).toBe(1);
});

test("the body keeps the ask byte for byte, then the marker and the closing line", () => {
	const ask = "Greet by name.\r\n\n- keep `this`\n";
	const line = (v: number) =>
		`\n\n<!-- maestro-tm -->\nTracked by Maestro Tour Manager · [spec v${v}](#issuecomment-9)`;
	const first = tracked(ask, 9, {});
	expect(first).toBe(`${ask}${line(1)}`);
	expect(tracked(first, 9, { version: 2 })).toBe(`${ask}${line(2)}`);
	expect(tracked(first, 9, { version: 1 })).toBe(first);
	expect(askOf(first)).toBe(ask.trimEnd());
});

const spec = {
	touches: [],
	what: "w",
	decisions: [],
	excluded: [],
	subject: "s",
};
const result = (verdict: Routed["verdict"], more = {}): Routed => ({
	verdict,
	risk: "low",
	reasons: [],
	questions: [],
	...more,
});
const ready = result("ready-for-agent", { spec });
const specced = result("ready-for-agent", {
	spec: { ...spec, requirements: ["The script shall greet."] },
});
const AFTER_REPLY =
	"Label the issue with the choice. Where it follows a reply, first reply `@forge-bot …` with the answer or a redirect.";
const ON_FORGE = "Take the choice on the forge.";
const RETRIAGE =
	"- **`needs-triage`**: re-triage it, after a reply with the answer.";
const BUILD_AGAIN =
	"- **`ready-for-agent`**: build it again, after a reply with the answer.";
const maintainers = (waits: string, how: string, ...moves: string[]) =>
	[
		"---",
		"",
		`**Maintainer's turn · ${waits}**`,
		"",
		...moves,
		"",
		"---",
		"",
		`<sub>${how}</sub>`,
		"",
	].join("\n");
const tours = (move: string) => `**Tour manager's turn · ${move}**\n`;

test.each([
	["needs-triage", {}, tours("triage queued")],
	[
		"needs-approval",
		{ result: ready },
		maintainers(
			"brief v1 awaits approval",
			AFTER_REPLY,
			"- **`ready-for-agent`**: approve it, and the tour manager builds the spec or files the split.",
			"- **`needs-triage`**: re-triage it, after a reply with an answer or a redirect.",
			"- **`ready-for-human`**: build it by hand.",
			"- **`wontfix`**: drop it.",
		),
	],
	[
		"needs-approval",
		{ result: specced },
		maintainers(
			"spec v1 awaits approval",
			AFTER_REPLY,
			"- **`ready-for-agent`**: approve it, and the tour manager builds the spec or files the split.",
			"- **`needs-triage`**: re-triage it, after a reply with an answer or a redirect.",
			"- **`ready-for-human`**: build it by hand.",
			"- **`wontfix`**: drop it.",
		),
	],
	[
		"needs-approval",
		{ result: result("split", { children: [] }) },
		maintainers(
			"the split awaits approval",
			AFTER_REPLY,
			"- **`ready-for-agent`**: approve it, and the tour manager builds the spec or files the split.",
			"- **`needs-triage`**: re-triage it, after a reply with an answer or a redirect.",
			"- **`ready-for-human`**: build it by hand.",
			"- **`wontfix`**: drop it.",
		),
	],
	["ready-for-agent", { result: ready }, tours("build queued")],
	[
		"ready-for-agent",
		{ result: result("split", { children: [] }) },
		tours("filing the split's children"),
	],
	[
		"in-progress",
		{ slice: "s1", attempts: 1 },
		tours("slice `s1` running, attempt 2 of 2"),
	],
	["in-progress", { filed: [5, 6] }, tours("building the children #5, #6")],
	[
		"in-review",
		{},
		maintainers(
			"the PR awaits review",
			ON_FORGE,
			"- **`merge`**: land the PR.",
			"- **`request changes`**: send the PR back for an encore, in an official review.",
		),
	],
	[
		"needs-info",
		{ result: result("needs-info", { spec }) },
		maintainers("the question awaits an answer", AFTER_REPLY, RETRIAGE),
	],
	[
		"needs-info",
		{ result: ready },
		maintainers(
			"the question awaits an answer",
			AFTER_REPLY,
			BUILD_AGAIN,
			RETRIAGE,
		),
	],
	[
		"needs-info",
		{ result: ready, parked: "s1" },
		maintainers(
			"the question awaits an answer",
			AFTER_REPLY,
			BUILD_AGAIN,
			RETRIAGE,
			"- **`in-progress`**: apply the parked result.",
		),
	],
	[
		"ready-for-human",
		{},
		maintainers(
			"the build by hand awaits",
			ON_FORGE,
			"- **`close`**: close it once built.",
		),
	],
	[
		"wontfix",
		{},
		maintainers("closing awaits", ON_FORGE, "- **`close`**: close it."),
	],
	["duplicate", {}, tours("closing it")],
] as [State, Data, string][])(
	"the turn of %s for %j is %s",
	(state, data, turn) => {
		expect(commentOf(data, state, "forge-bot")).toContain(
			`${turn}\n<!-- maestro-tm-data `,
		);
	},
);

const reviewed = {
	touches: ["a.ts", "b.ts"],
	what: "Greet by name.",
	requirements: ["When given a name, greet.sh shall greet it.", "Bare\nstays."],
	proof: ["greet.sh prints a name.", "A bare run\nstill works."],
	byHand: [{ run: "Run greet.sh", shows: "a greeting" }],
	figures: [
		{
			kind: "seams" as const,
			caption: "Green: an edge it adds.",
			source: 'flowchart LR\n  a["greet.sh"] -->|"name ¹"| b["args"]',
			notes: ["The first argument", "In greet.sh"],
		},
		{
			kind: "pseudocode" as const,
			caption: "",
			source: "+ greet(name)",
			notes: [],
		},
	],
	consequences: "Callers may pass a name.",
	decisions: [
		{ lead: "Source", points: ["The first argument", "In greet.sh"] },
		{ lead: "Bare", points: [] },
	],
	excluded: [
		{ lead: "Others", points: ["No greeting by title", "In greet.sh"] },
	],
	subject: "feat: greet",
};

// Seams: the spec comment, build and re-triage requests, PR body, and stored comment data.
test("a spec comment reads in order without an Acceptance section", () => {
	const data: Data = {
		concert: "c1",
		version: 2,
		result: result("needs-approval", {
			risk: "high",
			area: "cli",
			spec: {
				...reviewed,
				exports: [{ package: "packs/p", added: ["greet"], removed: ["old"] }],
			},
			reasons: ["touches a contract"],
			related: [4],
		}),
	};
	const shown = commentOf(data, "needs-approval", "forge-bot");
	expect(shown.split("\n<!-- maestro-tm-data")[0]).toBe(
		[
			"<!-- maestro-tm -->",
			"",
			"### Spec v2 · risk high · area cli",
			"",
			"#### Context",
			"",
			"Greet by name.",
			"",
			"Subject: `feat: greet`",
			"",
			"#### Requirements",
			"",
			"- **R1** When given a name, greet.sh shall greet it.",
			"- **R2** Bare",
			"  stays.",
			"",
			"#### Proof",
			"",
			"- **P1** greet.sh prints a name.",
			"- **P2** A bare run",
			"  still works.",
			"",
			"#### By hand",
			"",
			"- **H1** Run greet.sh. It shows: a greeting",
			"",
			"#### Shape",
			"",
			"Green: an edge it adds.",
			"",
			"```mermaid",
			'flowchart LR\n  a["greet.sh"] -->|"name ¹"| b["args"]',
			"```",
			"",
			"1. The first argument",
			"2. In greet.sh",
			"",
			"```diff",
			"+ greet(name)",
			"```",
			"",
			"#### Target",
			"",
			"- Files: only those under Touches.",
			"- Exports of `packs/p`: + `greet`, - `old`",
			"",
			"#### Decisions",
			"",
			"- **Source**",
			"  - The first argument",
			"  - In greet.sh",
			"- **Bare**",
			"",
			"#### Consequences",
			"",
			"Callers may pass a name.",
			"",
			"#### Left out",
			"",
			"- **Others**",
			"  - No greeting by title",
			"  - In greet.sh",
			"",
			"<details><summary><b>Touches</b> · 2 files</summary>",
			"",
			"- `a.ts`",
			"- `b.ts`",
			"",
			"</details>",
			"",
			"Reasons: touches a contract · Relates to #4 · Last concert: `c1`",
			"",
			maintainers(
				"spec v2 awaits approval",
				AFTER_REPLY,
				"- **`ready-for-agent`**: approve it, and the tour manager builds the spec or files the split.",
				"- **`needs-triage`**: re-triage it, after a reply with an answer or a redirect.",
				"- **`ready-for-human`**: build it by hand.",
				"- **`wontfix`**: drop it.",
			),
		].join("\n"),
	);
	expect(dataOf(shown)).toEqual(data);
});

test("a stored spec comment drops acceptance and keeps the rest of the spec", () => {
	const legacy = { ...reviewed, acceptance: ["bun test"] };
	const stored = {
		version: 1,
		result: result("ready-for-agent", { spec: legacy }),
	};
	const body = `<!-- maestro-tm -->\n<!-- maestro-tm-data ${JSON.stringify(stored)} -->`;
	const parsed = dataOf(body);
	const { acceptance: _acceptance, ...kept } = legacy;
	expect<unknown>(parsed.result?.spec).toEqual(kept);
});

test("build and re-triage requests leave out the stored spec's Acceptance section", () => {
	const legacy = { ...reviewed, acceptance: ["bun test"] };
	const parsed = parseTriage(result("ready-for-agent", { spec: legacy }));
	if (!parsed.spec) throw new Error("no spec");
	const request = requestOf(
		{ number: 7, title: "Greet", body: "The ask." },
		parsed.spec,
	);
	const last = lastSpecLines(parsed).join("\n");
	for (const text of [request, last]) {
		expect(text).toContain("#### Requirements\n\n- **R1**");
		expect(text).toContain("- `a.ts`\n- `b.ts`");
		expect(text).not.toContain("#### Acceptance");
	}
	expect(request).not.toContain("#### By hand");
	expect(last).toContain("#### By hand\n\n- **H1** Run greet.sh.");
});

test("a build request for a spec without a Target says that Touches is a forecast, and one with a Target does not", () => {
	const ticket = { number: 7, title: "Greet", body: "The ask." };
	const untargeted = { ...reviewed, exports: undefined };
	expect(requestOf(ticket, untargeted)).toContain(
		"#### Touches\n\nThe files the planner expects this change to edit. Edit any other file that a requirement, a finding or a coding standard needs.\n\n- `a.ts`\n- `b.ts`\n",
	);
	expect(requestOf(ticket, { ...untargeted, touches: [] })).not.toContain(
		"#### Touches",
	);
	expect(requestOf(ticket, { ...reviewed, exports: [] })).toContain(
		"#### Touches\n\n- `a.ts`",
	);
});

test("a build request leaves the By hand section out of the ask, and keeps the rest as written", () => {
	const kept = "Ask.\r\n\r\n```md\r\n## By hand\r\n```\r\n\r\n";
	const request = requestOf(
		{
			number: 7,
			title: "Greet",
			body: `${kept}#### By hand\r\n\r\n\`\`\`sh\r\n# Run a\r\n\`\`\`\r\n\r\n##### Details\r\n\r\n- Run c\r\n\r\n#### Left out\r\n\r\n- b\r\n\r\n#### By hand\r\n\r\n- Run d\r\n\r\n### Summary\r\n\r\n- e\r\n`,
		},
		spec,
	);
	expect(request).toEndWith(
		`\n${kept}#### Left out\r\n\r\n- b\r\n\r\n### Summary\r\n\r\n- e\n`,
	);
});

const briefed = result("ready-for-agent", {
	spec: { ...specced.spec, brief: true },
});

test.each([
	["a marked direct ruling's", briefed, "Brief", "Brief", "brief"],
	["an unmarked direct ruling's", ready, "Brief", "Brief", "brief"],
	["a planner's", specced, "Spec", "Context", "spec"],
])(
	"%s spec heads its comment, its first section and its link by its kind",
	(_, result, heading, first, link) => {
		const shown = commentOf({ result }, "needs-approval", "forge-bot");
		expect(shown).toContain(`### ${heading} v1 · risk low\n\n#### ${first}`);
		expect(tracked("Greet.", 9, { result })).toContain(`[${link} v1]`);
	},
);

test("a spec stored without decisions or exclusions reads them as empty, renders and round-trips", () => {
	const { decisions, excluded, ...old } = reviewed;
	const stored = {
		version: 1,
		result: result("needs-approval", { spec: old }),
	};
	const body = `<!-- maestro-tm -->\n<!-- maestro-tm-data ${JSON.stringify(stored)} -->`;
	const data = dataOf(body);
	expect(data.result?.spec).toEqual({ ...old, decisions: [], excluded: [] });
	const shown = commentOf(data, "needs-approval", "forge-bot");
	expect(shown).toContain("### Spec v1 · risk low\n\n#### Context");
	expect(shown).not.toContain("#### Decisions");
	expect(shown).not.toContain("#### Left out");
	expect(dataOf(shown)).toEqual(data);
});

const fold = [
	"   <details><summary>Spec</summary>",
	"",
	"   greet.sh reads no name yet.",
	"",
	"   Subject: `feat(cli): parse the name`",
	"",
	"   #### Requirements",
	"",
	"   - When greet.sh is given a name, greet.sh shall read it.",
	"",
	"   #### Touches",
	"",
	"   - `packages/cli/src/a.ts`",
	"",
	"   </details>",
];

test("a split's spec comment draws its children's order, quotes in a title as entities", () => {
	const children = [
		{ ...CHILD, title: 'Say "hi"' },
		{ ...CHILD, title: "Two", dependsOn: [0] },
	];
	const data: Data = { result: result("split", { children }) };
	expect(commentOf(data, "needs-approval", "forge-bot")).toContain(
		[
			"#### Children",
			"",
			'1. Say "hi"',
			"",
			...fold,
			"2. Two (after 1)",
			"",
			...fold,
			"",
			"```mermaid",
			"flowchart LR",
			'  c1["1 · Say #quot;hi#quot;"]',
			'  c2["2 · Two"]',
			"  c1 --> c2",
			"```",
			"",
		].join("\n"),
	);
	const apart = {
		result: result("split", {
			children: [children[0], { ...children[1], dependsOn: [] }],
		}),
	};
	expect(commentOf(apart, "needs-approval", "forge-bot")).not.toContain(
		"mermaid",
	);
});

test("a spec comment leaves out a Touches with no items, fold and all", () => {
	const bare = { ...reviewed, touches: [] };
	const data: Data = { result: result("needs-approval", { spec: bare }) };
	const shown = commentOf(data, "needs-approval", "forge-bot");
	expect(shown).not.toContain("<details>");
	expect(shown).not.toContain("<summary>");
	expect(shown).toContain("  - In greet.sh\n\n---");
});

test.each([
	[0, "0"],
	[999, "999"],
	[1_000, "1k"],
	[1_500, "1.5k"],
	[957_100, "957k"],
	[999_499, "999k"],
	[999_500, "1M"],
	[1_370_000, "1.37M"],
	[12_345_678, "12.3M"],
])("shows %d tokens as %s", (n, shown) => {
	expect(shorthand(n)).toBe(shown);
});

test.each([
	[0, "0s"],
	[45_000, "45s"],
	[59_600, "1m"],
	[720_000, "12m"],
	[3_900_000, "1h5m"],
])("shows %d ms as %s", (ms, shown) => {
	expect(elapsed(ms)).toBe(shown);
});

const SPENT = {
	short: "01a1",
	elapsedMs: 60_000,
	input: 1,
	output: 2,
	cacheRead: 3,
	cacheWrite: 4,
	fixes: 0,
	encore: false,
};

test("a PR body the tick builds with nothing to add asks the subject, holds no relates-to or door, and closes last", () => {
	const body = pullBody({
		issue: 5,
		spend: [SPENT],
		risk: "medium",
		result: ready,
	});
	expect(body).toStartWith(
		"## Verdict\n\n**Asked:** s\n\n**Risk:** medium\n\n<details><summary>Spend:",
	);
	expect(body).toEndWith("</details>\n\nCloses #5");
	expect(body).not.toContain("Gaps");
	expect(body).not.toContain("Unresolved");
});

test("a tiny change's body the tick builds asks the issue's title and shows the change in full in place of its proof", () => {
	const body = pullBody({
		issue: 5,
		spend: [SPENT],
		risk: "low",
		result: result("ready-for-agent", { spec: { ...spec, proof: ["a"] } }),
		title: "Greet the user",
		diff: "-hi\n+hello",
	});
	expect(body).toStartWith(
		"## Verdict\n\n**Asked:** Greet the user\n\n```diff\n-hi\n+hello\n```\n\nA tiny change runs no proof.\n\n**Risk:** low",
	);
	expect(body).not.toContain("## Proof");
	expect(body).not.toContain("P1");
});

const LEFT = "- F1, a.ts:3: too wide\n  skeptic: held";

test("both PR bodies fold the upheld findings under their count, each leaving them out when none is upheld", () => {
	const upheld = `${LEFT}\n- F2, b.ts:1: bare`;
	const landed = {
		issue: 5,
		spend: [SPENT],
		risk: "low",
		result: ready,
		upheld,
	} as const;
	const fold = `<details><summary>Findings: 2 upheld</summary>\n\n${upheld}\n\n<br>\n\n</details>`;
	const built = pullBody(landed);
	expect(built).not.toContain("Gaps");
	const written = pullBody({ ...landed, pr: "## Verdict\n\nx" });
	for (const body of [built, written])
		expect(body).toContain(`**Risk:** low\n\n${fold}`);
	const planned = pullBody({
		...landed,
		pr: "## Verdict\n\nx",
		touched: ["a.ts"],
		result: result("ready-for-agent", { spec: { ...spec, touches: ["a.ts"] } }),
	});
	expect(planned.indexOf("Findings:")).toBeLessThan(planned.indexOf("Plan:"));
	expect(pullBody({ ...landed, upheld: undefined })).not.toContain("Findings:");
	const drafted = pullBody({ ...landed, notice: "Draft: x." });
	expect(drafted).toStartWith("Draft: x.\n\n## Verdict");
	expect(
		pullBody({ ...landed, pr: "## Summary", notice: "Draft: x." }),
	).toStartWith("Draft: x.\n\n## Summary");
});

test.each([[undefined], [""], ["None."]])(
	"a review whose upheld output is %j left nothing unresolved",
	(upheld) => {
		expect(unresolvedOf(upheld)).toBeUndefined();
	},
);

test("a PR body labels a spend row an encore only when its concert was one", () => {
	const body = pullBody({
		issue: 5,
		spend: [
			SPENT,
			{ ...SPENT, short: "02b2" },
			{ ...SPENT, short: "03c3", encore: true },
		],
		risk: "low",
		result: ready,
	});
	expect(body).toContain("`01a1` build");
	expect(body).toContain("`02b2` build");
	expect(body).toContain("`03c3` encore");
	// Each row weighs 16.3 tokens: 49 rounded once, 48 if each row is rounded first.
	expect(body).toContain("| **Total** | 3m | 49 |");
});

test("a PR body names the planner's contract as the one-way door", () => {
	const body = pullBody({
		issue: 5,
		spend: [SPENT],
		risk: "high",
		result: { ...ready, contract: "the --json flag" },
	});
	expect(body).toContain("**Risk:** high\n\n**One-way door:** the --json flag");
	const landed = {
		issue: 5,
		spend: [SPENT],
		risk: "high",
		result: { ...ready, contract: "the --json flag" },
	} as const;
	// A writer that calls the door one-way has said it; one that does not leaves the plan's line to say it. Either Merge
	// line carries the risk after its blast radius, in place of the tick's Risk line.
	const oneWay = pullBody({
		...landed,
		pr: "**Merge:** one-way door · cli. Scripts break.",
	});
	expect(oneWay).toStartWith(
		"**Merge:** one-way door · cli · high risk. Scripts break.\n\n<details>",
	);
	const twoWay = pullBody({
		...landed,
		pr: "No one-way door here.\n\n**Merge:** two-way door · cli. Nothing.",
	});
	expect(twoWay).toContain(
		"**Merge:** two-way door · cli · high risk. Nothing.\n\n**One-way door:** the --json flag",
	);
	// The Merge line that shows decides: not one inside a fence, and the radius may hold a full stop.
	const fenced = pullBody({
		...landed,
		pr: "```md\n**Merge:** one-way door · <radius>. x\n```\n\n**Merge:** two-way door · docs/a.md. Nothing.",
	});
	expect(fenced).toContain("```md\n**Merge:** one-way door · <radius>. x\n```");
	expect(fenced).toContain(
		"**Merge:** two-way door · docs/a.md · high risk. Nothing.\n\n**One-way door:**",
	);
});

test("a PR body from the writer keeps its sections up to 40 visible lines and folds the rest, then the risk, the spend folded, and closes last", () => {
	const body = pullBody({
		issue: 5,
		spend: [SPENT],
		risk: "low",
		result: { ...ready, related: [7] },
		pr: "## Summary\n\nx",
	});
	expect(body).toStartWith("## Summary\n\nx\n\n**Risk:** low");
	expect(body).toContain(
		"**Risk:** low\n\n<details><summary>Spend: 1m, 16 tokens</summary>",
	);
	expect(body).toEndWith("<br>\n\n</details>\n\nCloses #5 · relates to #7");
	expect(body).not.toContain("## Evidence");
	expect(body).not.toContain("Review:");
	// Past 40 visible lines, whole trailing sections fold; the first stays; details blocks do not count.
	const lines = (n: number) => Array.from({ length: n }, () => "l").join("\n");
	const section = (name: string, n: number) => `## ${name}\n\n${lines(n)}`;
	const hidden = `<details><summary>d</summary>\n\n${lines(60)}\n\n</details>`;
	const within = `${section("A", 18)}\n\n${section("B", 18)}\n\n${hidden}`;
	const landed = {
		issue: 5,
		spend: [SPENT],
		risk: "low",
		result: ready,
	} as const;
	expect(pullBody({ ...landed, pr: within })).toStartWith(within);
	const over = pullBody({
		...landed,
		pr: `${section("A", 30)}\n\n${section("B", 20)}\n\n${section("C", 1)}`,
	});
	expect(over).toStartWith(
		`${section("A", 30)}\n\n<details><summary>More from the writer</summary>\n\n${section("B", 20)}\n\n${section("C", 1)}\n\n<br>`,
	);
	expect(pullBody({ ...landed, pr: section("A", 50) })).toStartWith(
		`${section("A", 50)}\n\n**Risk:**`,
	);
	// A Merge line folded away leaves the risk on a line of its own, where it shows.
	const merge = "## Shape\n\n**Merge:** two-way door · cli. Nothing.";
	expect(
		pullBody({ ...landed, pr: `${section("A", 50)}\n\n${merge}` }),
	).toContain(`${merge}\n\n<br>\n\n</details>\n\n**Risk:** low`);
	// Exactly 40 visible lines is within the cap.
	const exact = `${section("A", 19)}\n\n${section("B", 19)}`;
	expect(pullBody({ ...landed, pr: exact })).toStartWith(
		`${exact}\n\n**Risk:**`,
	);
	// A heading inside a fence splits nothing, so the fenced section folds whole; a tag inside one hides nothing.
	const fenced = `\`\`\`md\n## inner\n<details>\n${lines(30)}\n\`\`\``;
	const unsplit = pullBody({
		...landed,
		pr: `${section("A", 20)}\n\n## B\n\n${fenced}`,
	});
	expect(unsplit).toStartWith(
		`${section("A", 20)}\n\n<details><summary>More from the writer</summary>\n\n## B\n\n${fenced}\n\n<br>`,
	);
});

test("a PR body folds that round's review agents above the spend, and a body with no agents shows no review fold", () => {
	const landed = {
		issue: 5,
		spend: [SPENT],
		risk: "low" as const,
		result: ready,
		upheld: "- F1, a.ts:3: too wide",
		pr: "## Summary\n\nx",
		reviewers: [
			{
				name: "lens",
				runtime: "pi · m",
				status: "rejected",
				reason: "a | b\nstands",
			},
			{ name: "consolidator", runtime: "claude · m", status: "ok" },
		],
	};
	const record = [
		"<details><summary>Review: findings upheld</summary>",
		"",
		"The agents of the last review round. A lens that raises findings settles `rejected`; the consolidator, when one sat, rules on them.",
		"",
		"| Agent | Runtime | Settled |",
		"| --- | --- | --- |",
		"| lens | pi · m | rejected: a \\| b stands |",
		"| consolidator | claude · m | ok |",
		"",
		"<br>",
		"",
		"</details>",
		"",
		"",
	].join("\n");
	expect(pullBody(landed)).toContain(`${record}<details><summary>Spend:`);
	expect(pullBody({ ...landed, reviewers: [] })).not.toContain(
		"<details><summary>Review:",
	);
});

test("a written PR body says which new or edited tests fail on the base, past the writer's cap, and folds them by group above the findings", () => {
	const t = (name: string) => ({ file: "a.test.ts", name });
	const landed = {
		issue: 5,
		spend: [SPENT],
		risk: "low",
		result: ready,
		upheld: LEFT,
	} as const;
	const body = (guards: Guards | undefined, pr = "## Verdict\n\nx") =>
		pullBody({ ...landed, pr, guards });
	const all = body({
		red: [t("r1"), t("r2")],
		unloaded: [t("u1"), t("u2")],
		green: ["g1", "g2", "g3", "g4", "g5"].map(t),
	});
	const line = (text: string) => /^\*\*Tests:\*\*.*$/m.exec(text)?.[0] ?? "";
	// The counts and no names, in the line between the writer's body and the risk line.
	expect(line(all)).toMatch(/\b2 new or edited/);
	expect(line(all)).toMatch(/\b2 do not load/);
	expect(line(all)).toMatch(/\b5 new tests pass on both\.$/);
	for (const hidden of ["g1", "r1", "u1"])
		expect(line(all)).not.toContain(hidden);
	expect(all.indexOf("x\n")).toBeLessThan(all.indexOf("**Tests:**"));
	expect(all.indexOf("**Tests:**")).toBeLessThan(all.indexOf("**Risk:**"));
	// The fold names every test, and comes before the findings.
	expect(all).toContain(
		"<details><summary>Tests: 2 fail on the base</summary>",
	);
	for (const listed of ["r1", "r2", "u1", "u2", "g1", "g5"])
		expect(all).toContain(`a.test.ts: ${listed}\``);
	expect(all.indexOf("Tests: 2 fail")).toBeLessThan(all.indexOf("Findings:"));
	// The tick's line is outside the writer's 40 lines: a body at the cap folds nothing of its own.
	const full = `## A\n\n${"line\n\n".repeat(38)}`;
	expect(body({ red: [t("r1")], unloaded: [], green: [] }, full)).not.toContain(
		"More from the writer",
	);
	const single = body({ red: [t("r1")], unloaded: [], green: [] });
	expect(line(single)).toContain(
		"1 new or edited test fails on the base and passes here.",
	);
	expect(single).toContain("<summary>Tests: 1 fails on the base</summary>");
	const greenOnly = line(body({ red: [], unloaded: [], green: [t("g1")] }));
	expect(greenOnly).toContain("1 new test passes on both.");
	expect(greenOnly).not.toMatch(/\d+ new or edited/);
	for (const none of [undefined, { red: [], unloaded: [], green: [] }])
		expect(body(none)).not.toContain("Tests:");
});

test("a PR body folds the change held against the plan above the review's record: planned paths left alone, and touched ones not planned, tests apart", () => {
	const planned = (touches: string[], touched?: string[]) =>
		pullBody({
			issue: 5,
			spend: [SPENT],
			risk: "low",
			result: result("ready-for-agent", { spec: { ...spec, touches } }),
			pr: "## Summary\n\nx",
			reviewers: [{ name: "lens", runtime: "stub", status: "ok" }],
			touched,
		});
	// A test and the transcript it writes are the tester's to choose: no spec plans them.
	expect(
		planned(
			["a.ts", "b.ts"],
			[
				"b.ts",
				"b.test.ts",
				"c.ts",
				"d.ts",
				"src/transcripts/b.txt",
				"transcripts/b.txt",
			],
		),
	).toContain(
		[
			"**Risk:** low",
			"",
			"<details><summary>Plan: touches 1 of 2 planned paths, 2 unplanned</summary>",
			"",
			"- Planned, not touched: `a.ts`",
			"- Touched, not planned: `c.ts`, `d.ts`",
			"",
			"<br>",
			"",
			"</details>",
			"",
			"<details><summary>Review:",
		].join("\n"),
	);
	expect(planned(["a.ts"], ["a.ts"])).toContain(
		[
			"<details><summary>Plan: touches 1 of 1 planned path, 0 unplanned</summary>",
			"",
			"- Planned, not touched: none",
			"- Touched, not planned: none",
		].join("\n"),
	);
	// Test support and fixtures are the tester's to choose too, while testkit remains planned source.
	expect(
		planned(
			["a.ts"],
			[
				"a.ts",
				"test-support.ts",
				"scripts/factory/test-support.ts",
				"fixtures/a.ts",
				"packages/cli/src/fixtures/hello.ts",
				"packages/testkit/src/a.ts",
			],
		),
	).toContain(
		[
			"<details><summary>Plan: touches 1 of 1 planned path, 1 unplanned</summary>",
			"",
			"- Planned, not touched: none",
			"- Touched, not planned: `packages/testkit/src/a.ts`",
		].join("\n"),
	);
	// A spec that planned no path, or a concert from before `touched`, holds nothing to compare.
	expect(planned([], ["a.ts"])).not.toContain("Plan:");
	expect(planned(["a.ts"])).not.toContain("Plan:");
});

test("a PR body holds the spec's target against the views the tick drew: one line when they match, a table of the views that differ, and a view it could not draw never held", () => {
	const classics = {
		package: "packs/classics",
		added: ["fixUntilCleanWith"],
		removed: [],
	};
	const target = (
		stated:
			| { package: string; added: string[]; removed: string[] }[]
			| undefined,
		touched?: string[],
		exports?: { package: string; added: string[]; removed: string[] }[],
	) =>
		pullBody({
			issue: 5,
			spend: [SPENT],
			risk: "low",
			result: result("ready-for-agent", {
				spec: {
					...spec,
					touches: ["a.ts"],
					...(stated && { exports: stated }),
				},
			}),
			pr: "## Summary\n\nx",
			touched,
			exports,
		});
	expect(target([classics], ["a.ts", "a.test.ts"], [classics])).toContain(
		"**Risk:** low\n\n**Target held:** files and exports match the spec.\n\n",
	);
	// Names match in any order, and a type matches with or without its prefix.
	const stated = { package: "packs/p", added: ["Tests", "b"], removed: [] };
	const found = { package: "packs/p", added: ["a", "b"], removed: [] };
	expect(
		target([stated], ["a.ts"], [{ ...found, added: ["b", "type Tests"] }]),
	).toContain("**Target held:**");
	expect(target([stated], ["a.ts"], [found])).toContain(
		"| Exports of `packs/p` | + `Tests`, + `b` | + `a`, + `b` |",
	);
	expect(
		target(
			[classics],
			["a.ts", "types.ts"],
			[
				{ package: "packs/classics", added: ["type Tests"], removed: ["old"] },
				{ package: "packages/ir", added: [], removed: [] },
			],
		),
	).toContain(
		[
			"**Target:** 2 of 2 views differ from the spec, the owner's call.",
			"",
			"| View | Expected | Found |",
			"| --- | --- | --- |",
			"| Files | only the files under Touches | + `types.ts` |",
			"| Exports of `packs/classics` | + `fixUntilCleanWith` | + `type Tests`, - `old` |",
			"",
		].join("\n"),
	);
	expect(target([])).toContain("**Target:** not checked.");
	// A spec that states no target, as one from before it, takes no line.
	expect(target(undefined, ["b.ts"], [])).not.toContain("Target");
});

test("a PR body's Health line lists each suppression added outside tests, and a baseline that grew is the owner's call", () => {
	const health = (h: Health) =>
		pullBody({
			issue: 5,
			spend: [SPENT],
			risk: "low",
			result: result("ready-for-agent", { spec }),
			pr: "## Summary\n\nx",
			health: h,
		});
	const plain = { name: "Plain English baseline", before: 9, after: 9 };
	expect(health({ added: [], removed: [], baselines: [plain] })).toContain(
		"**Risk:** low\n\n**Health:** no suppression added; baselines unchanged.\n\n",
	);
	expect(
		health({
			added: [
				{ path: "a.ts", line: 3, kind: "@ts-expect-error" },
				{ path: "a.test.ts", line: 4, kind: "@ts-ignore" },
			],
			removed: [
				{ path: "b.ts", line: 1, kind: "@ts-ignore" },
				{ path: "b.test.ts", line: 1, kind: "@ts-ignore" },
			],
			baselines: [{ ...plain, after: 7 }],
		}),
	).toContain(
		"**Health:** 1 suppression added, the owner's call; 1 removed; Plain English baseline 9 → 7.\n- `a.ts:3` `@ts-expect-error`\n\n",
	);
	// Under a Merge line, the line joins the Verdict, above the writer's folds.
	expect(
		pullBody({
			issue: 5,
			spend: [SPENT],
			risk: "low",
			result: result("ready-for-agent", { spec }),
			pr: "## Verdict\n\n**Merge:** two-way door · factory.\n\n<details><summary>Requirements</summary>\n\n</details>",
			health: { added: [], removed: [], baselines: [plain] },
		}),
	).toContain(
		"**Merge:** two-way door · factory · low risk.\n\n**Health:** no suppression added; baselines unchanged.\n\n<details><summary>Requirements</summary>",
	);
	expect(
		pullBody({
			issue: 5,
			spend: [SPENT],
			risk: "low",
			result: result("ready-for-agent", { spec }),
			pr: "## Verdict\n\n**Merge:** two-way door · factory.\nBecause x.",
			health: { added: [], removed: [], baselines: [plain] },
		}),
	).toContain("baselines unchanged.\n\nBecause x.");
	expect(
		health({
			added: [],
			removed: [],
			baselines: [{ name: "doc comment exceptions", after: 1 }],
		}),
	).toContain(
		"**Health:** no suppression added; doc comment exceptions none → 1, the owner's call.",
	);
});

const PROPOSAL = {
	target: "docs/agents/factory.md",
	title: "Say to run just fmt first",
	body: "Add a line to the Rules.\n",
	lessons: ["run just fmt first", "format before the checks"],
	concerts: ["c1", "c2"],
	after: [],
};

test("an older masterclass proposal defaults to an enhancement with no reports", () => {
	for (const proposal of [
		PROPOSAL,
		{ ...PROPOSAL, kind: "enhancement" },
		{ ...PROPOSAL, reports: [] },
	]) {
		const expected = { ...PROPOSAL, kind: "enhancement" as const, reports: [] };
		expect(parseMasterclass({ proposals: [proposal] })).toEqual({
			proposals: [expected],
		});
	}
	expect(parseMasterclass({ proposals: [] })).toEqual({ proposals: [] });
});

test("a proposal without after parses as building on no issue", () => {
	const { after: _, ...old } = PROPOSAL;
	expect(parseMasterclass({ proposals: [old] }).proposals[0]?.after).toEqual(
		[],
	);
});

test("a masterclass output that is not an object is malformed", () => {
	expect(() => parseMasterclass("proposals")).toThrow(
		"the masterclass output is not an object",
	);
});

test("a proposal without concerts parses as citing none", () => {
	const { concerts: _, after: __, ...old } = PROPOSAL;
	const expected = {
		...old,
		concerts: [],
		after: [],
		kind: "enhancement" as const,
		reports: [],
	};
	expect(parseMasterclass({ proposals: [old] })).toEqual({
		proposals: [expected],
	});
});

test.each([
	["with concerts that are no list", { ...PROPOSAL, concerts: "c1" }],
	["with concerts that are no strings", { ...PROPOSAL, concerts: [1] }],
	["missing its lessons", { ...PROPOSAL, lessons: undefined }],
	["with a target that is no string", { ...PROPOSAL, target: 3 }],
	["of a kind it has no label for", { ...PROPOSAL, kind: "feature" }],
	["with an after that holds no integer", { ...PROPOSAL, after: [1.5] }],
	["with reports that are no list", { ...PROPOSAL, reports: "No rg" }],
])("a masterclass with a proposal %s is malformed", (_, proposal) => {
	expect(() => parseMasterclass({ proposals: [proposal] })).toThrow(
		"proposals",
	);
});

test("a proposal's issue asks its target, body, lessons and fingerprint, then gives the maintainer's turn", () => {
	const proposal = {
		...PROPOSAL,
		title: "Format <!-- first",
		body: "Add <!-- this --> to the Rules.",
	};
	const { title, body } = proposalIssue(proposal);
	expect(title).toBe("Format <! -- first");
	const ask = askOf(body);
	expect(ask).toStartWith(
		"Target: `docs/agents/factory.md`\n\nAdd <! -- this --> to the Rules.",
	);
	expect(ask).toContain("Concerts: 2 (c1, c2)\n\n## Lessons");
	expect(proposalIssue({ ...proposal, concerts: [] }).body).toContain(
		"Concerts: 0\n\n## Lessons",
	);
	expect(ask).toContain("- run just fmt first\n- format before the checks");
	expect(ask).toEndWith(proposalLine(proposal));
	expect(body).toEndWith(
		[
			MARKER,
			"",
			"---",
			"",
			"**Maintainer's turn · the proposal awaits approval**",
			"",
			"- **`needs-triage`**: specify and build it.",
			"- **`wontfix`**: drop it.",
			"",
			"---",
			"",
			"<sub>Label the issue with the choice.</sub>",
		].join("\n"),
	);
});

test("a proposal issue lists merged obstacles and sightings under their own heading", () => {
	const proposal = {
		...PROPOSAL,
		kind: "bug",
		reports: [
			"No rg on PATH",
			"packages/host-repo/src/report.ts · Reports retain sightings · The reader drops sightings.",
		],
	};
	const { body } = proposalIssue(proposal);
	const sections = body
		.split(/^## /m)
		.slice(1)
		.map((s) => s.split("\n"));
	const reports = sections.filter((s) => s.includes("- No rg on PATH"));
	expect(reports).toHaveLength(1);
	expect(reports[0]?.[0]).not.toBe("Lessons");
	expect(reports[0]).toContain(
		"- packages/host-repo/src/report.ts · Reports retain sightings · The reader drops sightings.",
	);
	const lessons = sections.find((s) => s[0] === "Lessons");
	expect(lessons).toContain("- run just fmt first");
	expect(lessons).not.toContain("- No rg on PATH");
});

test("a proposal with no lessons or reports has no Lessons heading", () => {
	const { body } = proposalIssue({ ...PROPOSAL, lessons: [], reports: [] });
	expect(body.split("\n")).not.toContain("## Lessons");
});

test("a reports-only proposal puts Obstacles and sightings directly after its Concerts line", () => {
	const { body } = proposalIssue({
		...PROPOSAL,
		lessons: [],
		reports: ["No rg on PATH", "The reader drops sightings."],
	});
	expect(body.split("\n")).not.toContain("## Lessons");
	expect(body).toContain(
		"Concerts: 2 (c1, c2)\n\n## Obstacles and sightings\n\n- No rg on PATH\n- The reader drops sightings.",
	);
});

test("a proposal's fingerprint ignores its concerts", () => {
	expect(proposalLine({ ...PROPOSAL, concerts: [] })).toBe(
		proposalLine(PROPOSAL),
	);
});

test("a proposal's fingerprint changes with its title and ignores case and folded whitespace", () => {
	expect(proposalLine({ ...PROPOSAL, title: "Other" })).not.toBe(
		proposalLine(PROPOSAL),
	);
	expect(
		proposalLine({
			...PROPOSAL,
			title: "say  to RUN just fmt first",
			body: "Add a line   to the Rules.",
		}),
	).toBe(proposalLine(PROPOSAL));
});

test("a child that depends on itself or a later child makes a triage malformed", () => {
	const child = (dependsOn: number[]) => ({
		...CHILD,
		dependsOn,
	});
	const split = (children: ReturnType<typeof child>[]) => ({
		verdict: "split",
		risk: "low",
		reasons: [],
		questions: [],
		children,
	});
	expect(() => parseTriage(split([child([0])]))).toThrow();
	expect(() => parseTriage(split([child([]), child([2])]))).toThrow();
	expect(parseTriage(split([child([]), child([0])])).children).toHaveLength(2);
});

test("a question comment sets ahead between blank lines after the last question and before the closing rule", () => {
	const questions = [{ ask: "Who?", options: [], context: [] }];
	expect(questionOf(questions, "How.", "Next round: where.")).toBe(
		[
			"<!-- maestro-tm-question -->",
			"",
			"### Maestro asks · 1 question",
			"",
			"---",
			"",
			"**Q1 · Who?**",
			"",
			"<!-- maestro-tm-ahead -->",
			"Next round: where.",
			"",
			"---",
			"",
			"<sub>How.</sub>",
			"",
		].join("\n"),
	);
});

test("the what-the-user-sees section holds a picture and a diff per transcript by name, a diff alone when none was drawn, a pointer for a long diff, and nothing when nothing moved", () => {
	const long = Array.from({ length: 201 }, (_, i) => `+ ${i}`).join("\n");
	const landed = { issue: 5, spend: [], risk: "low", result: ready } as const;
	const body = pullBody({
		...landed,
		moved: [
			{ name: "b", diff: "- old\n+ ``` new\n" },
			{ name: "a", picture: "https://x/a.png", diff: long },
			{ name: "c", picture: "https://x/c.png", diff: "" },
		],
	});
	expect(body).toContain("<details><summary>What the user sees</summary>\n");
	// By name, a picture before its text, a long diff as a pointer, and a fence longer than the diff's own.
	expect(body).toMatch(
		/!\[a\]\(https:\/\/x\/a\.png\)\n\na as text: over 200 lines[^\n]*\n\n<details><summary>b[^\n]*<\/summary>\n\n````diff\n- old\n\+ ``` new\n````\n\n<\/details>\n\n!\[c\]\(https:\/\/x\/c\.png\)\n\n/,
	);
	expect(pullBody({ ...landed, moved: [] })).not.toContain(
		"What the user sees",
	);
	const atLimit = Array.from({ length: 200 }, (_, i) => `+ ${i}`).join("\n");
	expect(
		pullBody({ ...landed, moved: [{ name: "a", diff: atLimit }] }),
	).toContain("+ 199\n```");
});

test("a PR body folds the transcripts the writer left unplaced under the risk line, the body under the draft notice, written or built", () => {
	const landed = {
		issue: 5,
		spend: [SPENT],
		risk: "low",
		result: ready,
		notice: "Draft: x.",
		moved: [{ name: "help", picture: "https://x/help.png" }],
	} as const;
	const inOrder = (body: string, bodyStart: string) => {
		expect(body).toStartWith(`Draft: x.\n\n${bodyStart}`);
		expect(body).toMatch(
			/\*\*Risk:\*\* low\n\n<details><summary>What the user sees<\/summary>\n\n[^\n]*\n\n!\[help\]\(https:\/\/x\/help\.png\)\n\n<br>\n\n<\/details>/,
		);
	};
	inOrder(pullBody({ ...landed, pr: "## Summary" }), "## Summary");
	inOrder(pullBody(landed), "## Verdict");
});

test("a PR body folds the claims the writer left unplaced under the risk line, one block per claim with its first line in bold, over what the user sees, and folds the script, written or built", () => {
	const proofed = result("ready-for-agent", {
		spec: { ...spec, proof: ["a", "b", "c"] },
	});
	const landed = {
		issue: 5,
		spend: [SPENT],
		risk: "low",
		result: proofed,
		notice: "Draft: x.",
		moved: [{ name: "help", picture: "https://x/help.png" }],
		proof: {
			results: {
				1: {
					result: "Output is 51% smaller.",
					// Rows 2, 4 and 8 carry notes; row 8 is past the six shown. Long labels: row 2's is cut with
					// room for its mark, row 3's between words, row 5's, with one early space, hard.
					rows: Array.from({ length: 8 }, (_, i) => ({
						what:
							[
								undefined,
								"w".repeat(80),
								"the source broken as the claim says it must break, in every test file",
								undefined,
								`a ${"w".repeat(80)}`,
							][i] ?? `case ${i + 1}`,
						before: "2 | 3\nlines",
						after: "x".repeat(100),
						...({
							1: { note: "why\ntwo" },
							3: { note: "y".repeat(300) },
							7: { note: "unseen" },
						}[i] ?? {}),
					})),
					ignored: Array.of("2 headers differ", "1 id differs"),
					notCovered: Array.of("packs of other repositories"),
				},
				3: { notMeasured: "no pack to build" },
				9: { notMeasured: "no such claim" },
			},
			scripts: [
				{ name: "prove.sh", text: "echo ```" },
				{ name: "notes.md", text: "x" },
			],
		},
	} as const;
	const cut = `${"x".repeat(59)}…`;
	const proof = [
		"## Proof",
		"",
		"**P1: Output is 51% smaller.**",
		"",
		"| | Before | After |",
		"| --- | --- | --- |",
		...Array.from({ length: 6 }, (_, i) => {
			const what =
				[
					`case 1`,
					`${"w".repeat(58)}…¹`,
					"the source broken as the claim says it must break, in…",
					"case 4²",
					`a ${"w".repeat(57)}…`,
				][i] ?? `case ${i + 1}`;
			return `| ${what} | 2 \\| 3 lines | ${cut} |`;
		}),
		"",
		"1. why two",
		`2. ${"y".repeat(199)}…`,
		"",
		"Ignored, as the change intends: 2 headers differ; 1 id differs.",
		"",
		"Not covered: packs of other repositories.",
		"",
		"**P2:** not measured",
		"",
		"**P3:** not measured",
		"",
		"no pack to build",
	].join("\n");
	for (const body of [
		pullBody({ ...landed, pr: "## Summary\n\nx" }),
		pullBody(landed),
	]) {
		expect(body).toStartWith("Draft: x.\n\n## ");
		expect(body).toContain(
			`**Risk:** low\n\n${proof.replace("## Proof", "<details><summary>Proof</summary>")}\n\n<br>\n\n</details>\n\n<details><summary>What the user sees</summary>`,
		);
		expect(body).not.toContain("no such claim");
		expect(body).toContain(
			"<details><summary>How it was measured</summary>\n\n`prove.sh`\n\n````sh\necho ```\n````\n\n`notes.md`\n\n```text\nx\n```",
		);
	}
	// The section is the tick's: a writer's body at the cap folds nothing of it.
	expect(
		pullBody({ ...landed, pr: `## A\n\n${"line\n\n".repeat(38)}` }),
	).not.toContain("More from the writer");
	// No claim in the spec, no section and no fold, whatever the proof holds.
	const none = pullBody({ ...landed, result: ready, pr: "## Summary\n\nx" });
	expect(none).not.toContain("Proof");
	expect(none).not.toContain("How it was measured");
});

test("a writer places evidence by marker, each piece once and past its cap; the tick folds what it did not place under the risk line, and leaves an unknown or repeated marker hidden", () => {
	const landed: Landed = {
		issue: 5,
		spend: [SPENT],
		risk: "low",
		guards: {
			red: [{ file: "a.test.ts", name: "r1" }],
			unloaded: [],
			green: [],
		},
		result: result("ready-for-agent", {
			spec: {
				...spec,
				proof: ["a", "b", "c"],
				byHand: [
					{ run: "run one.", shows: "it ends ok" },
					{ run: "run two", shows: "it names Gemini" },
				],
			},
		}),
		moved: [
			{ name: "help", picture: "https://x/help.png" },
			{ name: "watch", picture: "https://x/watch.png" },
		],
		proof: {
			results: {
				1: { result: "One.", rows: [], ignored: [], notCovered: [] },
				2: { result: "Two.", rows: [], ignored: [], notCovered: [] },
				3: { result: "Three.", rows: [], ignored: ["x"], notCovered: ["y"] },
			},
			scripts: [],
		},
	};
	const body = pullBody({
		...landed,
		pr: [
			// 33 visible lines, then 6: the writer's own 39 fit the cap; with P3's three lines placed they would not.
			"## Verdict",
			"",
			...Array.from({ length: 28 }, (_, i) => `line ${i}`),
			"",
			"<!-- evidence: tests -->",
			"",
			"<!-- evidence: seen help -->",
			"",
			"<!-- evidence: P3 -->",
			"<!-- evidence: H1 -->",
			"",
			"## Shape",
			"",
			...Array.from({ length: 5 }, (_, i) => `shape ${i}`),
			"",
			// Past the cap: folded, its markers still placed.
			"## Requirements",
			"",
			"req 0",
			"req 1",
			"",
			"<details><summary>Requirements</summary>",
			"<!-- evidence: P2 -->",
			"",
			"<!-- evidence: P2 -->",
			"",
			"<!-- evidence: P9 -->",
			"",
			"</details>",
		].join("\n"),
	});
	const at = (text: string) => body.indexOf(text);
	// Placed where the writer put them, in the order it chose.
	expect(at("line 27")).toBeLessThan(at("**Tests:**"));
	expect(at("**Tests:**")).toBeLessThan(at("![help]"));
	expect(at("![help]")).toBeLessThan(at("**P3: Three.**"));
	// Set apart by one blank line, so a block right under the writer's text still renders.
	expect(body).toContain("<summary>Requirements</summary>\n\n**P2: Two.**\n");
	expect(body).not.toContain("\n\n\n");
	// Each once: the tick adds no tests line of its own, and the Proof and seen sections hold only what was left.
	expect(body.split("**Tests:**").length).toBe(2);
	expect(body.split("**P2: Two.**").length).toBe(2);
	expect(body).toStartWith("## Verdict");
	expect(body).toContain(
		"**Risk:** low\n\n<details><summary>Proof</summary>\n\n**P1: One.**\n\n<br>\n\n</details>\n\n<details><summary>By hand: 1 to run</summary>\n\n- [ ] **H2** run two. It shows: it names Gemini\n\n<br>\n\n</details>\n\n<details><summary>What the user sees</summary>",
	);
	// A hand run is a task item where the writer put it, and once.
	expect(at("**P3: Three.**")).toBeLessThan(
		at("- [ ] **H1** run one. It shows: it ends ok"),
	);
	expect(body.split("**H1**").length).toBe(2);
	expect(at("![watch]")).toBeGreaterThan(at("**Risk:**"));
	expect(body.split("![help]").length).toBe(2);
	expect(body).toContain("<!-- evidence: P2 -->");
	expect(body).toContain("<!-- evidence: P9 -->");
	// The cap counts the writer's own lines, not the evidence it placed: Shape stays, Requirements folds.
	expect(at("shape 4")).toBeLessThan(at("More from the writer"));
	expect(at("More from the writer")).toBeLessThan(at("## Requirements"));
	expect(at("More from the writer")).toBeLessThan(at("**P2: Two.**"));
});

test("a batch body heads its sections with each one's subject, draft mark and danger, only when it has more than one", () => {
	const merged = [
		"# #5 feat: greet",
		"",
		"```",
		"**Merge:** fenced, not shown",
		"```",
		"**Merge:** one-way door · cli · high risk. A revert is not enough.",
	].join("\n");
	const sections = new Map([
		[5, { draft: false, text: merged }],
		[
			7,
			{
				draft: true,
				text: "# #7 fix: wave\n\n```\n**Risk:** fake\n```\n\n**Risk:** low",
			},
		],
	]);
	expect(batchBody(sections, [5, 6, 7])).toStartWith(
		[
			"**Batch:** 2 changes, merged as one. Each has its Verdict below.",
			"",
			"- #5 feat: greet · one-way door · cli · high risk",
			"- #7 fix: wave (draft) · low risk",
			"",
			`<!-- batch #5 -->\n${merged}`,
			"",
			"<!-- batch #7 draft -->",
		].join("\n"),
	);
	expect(batchBody(sections, [7])).toBe(
		"<!-- batch #7 draft -->\n# #7 fix: wave\n\n```\n**Risk:** fake\n```\n\n**Risk:** low",
	);
});

test("the tickets of a commit or PR are those its Refs and Closes lines name, once each", () => {
	const message = [
		"feat: x (#9)",
		"",
		"Refs: #4, #5",
		"Closes #6 and #4",
		"Closes #7 · relates to #8",
		"Closes: #10",
		"```",
		"Refs: #1",
		"```",
	].join("\n");
	expect(ticketsOf(message)).toEqual([4, 5, 6, 7, 10]);
});

const pairs = (...of: [string, string][]) =>
	of.map(([was, now]) => `**Before:** ${was}\n**After:** ${now}`).join("\n\n");

test("a one-commit PR's body gives each complete Before and After pair in order, quoted and half pairs aside", () => {
	const body = [
		"## Verdict",
		"",
		pairs(["a fails\nat dawn.", "a holds."], ["b fails.", "b holds."]),
		"",
		"Unrelated.",
		"",
		pairs(["", "d holds."]),
		"",
		"**Before:** e has an aside.",
		"",
		"Aside.",
		"**After:** e holds.",
		"",
		"**Before:** c has no after.",
		"",
		"```text",
		pairs(["quoted.", "quoted."]),
		"```",
	].join("\n");
	const found = [
		{ was: "a fails at dawn.", now: "a holds." },
		{ was: "b fails.", now: "b holds." },
	];
	expect(changesOf(body, [], 1)).toEqual(found);
	expect(changesOf(body, [], 2)).toEqual([]);
});

test("a batch PR gives a commit the pairs of its ticket's section alone", () => {
	const body = batchBody(
		new Map([
			[4, { draft: false, text: pairs(["four was.", "four is."]) }],
			[5, { draft: false, text: pairs(["five was.", "five is."]) }],
		]),
		[4, 5],
	);
	expect(changesOf(body, [5], 2)).toEqual([
		{ was: "five was.", now: "five is." },
	]);
	expect(changesOf(body, [6], 2)).toEqual([]);
	expect(changesOf(body, [4], 1)).toEqual([
		{ was: "four was.", now: "four is." },
	]);
});

test("a question comment reads back as it was written", () => {
	const written = questionOf(
		[
			{ ask: "And the order?", options: [], context: [] },
			{
				...claiming,
				lead: "Two kinds:\n\n- **loose**: one file.\n\n**Q9 · old**",
				recommend: { label: "B", why: "it keeps D-24.\nAnd D-25." },
			},
			{ ask: "When?", options: [], context: claiming.context },
		],
		replyHow([claiming], "maestro-tm"),
		"Next round: where.",
	);
	expect(questionCommentOf(written)).toEqual({
		needsReply: true,
		questions: [
			{ n: 1, ask: "And the order?", options: [] },
			{
				n: 2,
				ask: claiming.ask,
				lead: "Two kinds:\n\n- **loose**: one file.\n\n**Q9 · old**",
				options: [
					{ label: "A", text: "top-level keys", effect: "A file sets params." },
					{ label: "B", text: "a `files.` namespace\nunder core" },
				],
				recommend: { label: "B", why: "it keeps D-24.\nAnd D-25." },
			},
			{ n: 3, ask: "When?", options: [] },
		],
	});
	const open = [{ ask: "When?", options: [], context: [] }];
	for (const ahead of [undefined, "Next round: where."])
		expect(
			questionCommentOf(questionOf(open, "Reply", ahead))?.questions,
		).toEqual([{ n: 1, ask: "When?", options: [] }]);
	expect(
		questionCommentOf(
			noticeOf("The spec is stale.", "the next tick builds it."),
		)?.needsReply,
	).toBe(false);
	expect(questionCommentOf("Q1: yes")).toBeUndefined();
});

test("no text of a question opens an HTML comment", () => {
	const opener = "<!-- maestro-tm-no-options -->";
	const written = questionOf(
		[
			{
				ask: `Ask ${opener}`,
				lead: opener,
				options: [{ label: "A", text: opener }],
				context: [],
			},
		],
		"Reply",
	);
	expect(written.match(/<!--.*/g)).toEqual(["<!-- maestro-tm-question -->"]);
});

test("a list in the lead of a question with no options is no option", () => {
	const lead =
		"Kinds:\n\n- **loose**: one file.\n- **packed**: many.\n\nBoth are read today.";
	const open = { ask: "How should old files move?", lead, options: [] };
	const written = questionOf(
		[
			{ ...open, context: [] },
			{ ...open, context: claiming.context },
			claiming,
		],
		"Reply",
	);
	expect(questionCommentOf(written)?.questions).toMatchObject([
		{ lead, options: [] },
		{ lead, options: [] },
		{ lead: claiming.lead, options: [{ label: "A" }, { label: "B" }] },
	]);
});

test("the owner's moves read back from a proposal's issue and from a spec comment", () => {
	const { body } = proposalIssue({
		title: "t",
		target: "x",
		body: "**Maintainer's turn · once**\n\n- **`old`**: gone.",
		concerts: [],
		lessons: [],
		after: [],
	});
	expect(movesOf(body)).toEqual([
		{ label: "needs-triage", text: "specify and build it." },
		{ label: "wontfix", text: "drop it." },
	]);
	// A spec comment ends with its data line, whose JSON can quote the heading.
	const comment = commentOf(
		{ failure: "Reword **Maintainer's turn · spec v1**." },
		"needs-approval",
		"maestro-tm",
	);
	expect(movesOf(comment).map((m) => m.label)).toContain("wontfix");
});

test.each([
	["a question mark ends its own text", "Which one?", true],
	["emphasis follows the question mark", "**Which one?**", true],
	[
		"it holds a question in the tour manager's layout",
		"**Q1 · Which?**\n\nok.",
		true,
	],
	["a code block follows its question", "Which one?\n\n```\ncode\n```", true],
	["only a quote asks", "> Which one?\n\nThe first.", false],
	["only code asks", "The first.\n\n```\nwhich?\n```", false],
	[
		"the closing sub line follows the question",
		"Which one?\n\n<sub>sent</sub>",
		true,
	],
	["a question is answered further on", "Which? This one.", false],
])("a comment asks when %s", (_, body, asks) => {
	expect(isAsking(body)).toBe(asks);
});

test("a comment names the questions it writes as Q<n>:, outside quotes and code", () => {
	const reply =
		"Q1: yes, unlike `Q2:`\n    Q4: wrapped\n\n> Q3: no\n\n    Q5: code\n    Q6: code";
	expect(questionsNamed(reply)).toEqual([1, 4]);
	// A fence that opens on a list item's line closes at the item's indent, or where the item ends.
	for (const item of [
		"- ```sh\n  just test\n  ```\n\n",
		"10. ```\n    a\n\n    Q2: code\n    ```\n    ",
		"- ```\n  a\n\n  Q2: code\n  ```\n",
		"- ```\n\tQ2: code\n  ```\n",
		"- ```\n  never closed\n",
		"-\t```sh\n\techo 'Q2: skipped'\n\t```\n\n",
		" - ```sh\n   just test\n   ```\n\n",
		"- - ```\n    a\n\n    Q2: code\n    ```\n    ",
	])
		expect(questionsNamed(`${item}Q1: yes`), item).toEqual([1]);
	// Backticks after a backtick run make it an inline span, not a fence.
	expect(questionsNamed("```maestro ls``` fails.\nQ2: Monday")).toEqual([2]);
	// Only a run of the opener's own length closes a span.
	expect(questionsNamed("```run ```` ` Q1: hidden```\nQ2: Monday")).toEqual([
		2,
	]);
	for (const unclosed of ["``` Q1: yes ``", "`` Q1: yes ```"])
		expect(questionsNamed(unclosed)).toEqual([1]);
	// An escaped backtick opens nothing; the run left after it does.
	expect(questionsNamed("Q2: Monday \\``` Q1: hidden ``")).toEqual([2]);
	// Inside a span a backslash escapes nothing, and an escaped backslash leaves its backtick.
	expect(questionsNamed("`a\\` Q1: yes `b`")).toEqual([1]);
	expect(questionsNamed("\\\\`Q1: hidden` Q2: yes")).toEqual([2]);
	// No span crosses a paragraph, a list item or a heading.
	for (const next of ["\n\n", "\n \n", "\n- ", "\n2. ", "\n## "])
		expect(questionsNamed(`Q2: a \`${next}Q1: b \``)).toEqual([2, 1]);
	// An empty heading is one too, and a heading is a block of one line. A hashtag is neither.
	for (const block of ["a `\n##\n", "a `\n## \n", "\n## a `\n"])
		expect(questionsNamed(`Q2: ${block}Q1: b \``)).toEqual([2, 1]);
	expect(questionsNamed("#12 Q2: a `\nQ1: b `")).toEqual([2]);
	expect(
		questionsNamed("> Q3: theirs\nQ1: no. Q2: yes, as the row of Q4"),
	).toEqual([1, 2]);
});

test("a decision marker counts only in a comment's own lines, with its title and its undo line", () => {
	const marked = (title: string, undo = "**Undo:** none") =>
		["<!-- maestro-decision -->", title, undo].join("\n");
	const body = [
		marked("**Decided:** one"),
		"",
		"```md",
		"```text",
		marked("**Decided:** fenced"),
		"```",
		"",
		...marked("**Decided:** indented")
			.split("\n")
			.map((l) => `    ${l}`),
		"",
		"Mark it with <!-- maestro-decision -->",
		"**Decided:** inline",
		"**Undo:** none",
		"",
		marked("no title"),
		"",
		marked("**Decided:** two", "no cost"),
	].join("\n");
	expect(decisionsOf(body)).toEqual([
		{ title: "one", undo: "none" },
		{ lacks: true },
		{ lacks: true },
	]);
});

test("a text with CRLF line endings reads as one with LF", () => {
	const crlf = (...lines: string[]) => lines.join("\r\n");
	for (const end of ["", "##"])
		expect(questionsNamed(crlf("Q2: a `", end, "Q1: b `"))).toEqual([2, 1]);
	const marker = crlf(
		"<!-- maestro-decision -->",
		"**Decided:** one",
		"**Undo:** none",
	);
	expect(decisionsOf(marker)).toEqual([{ title: "one", undo: "none" }]);
	const body = crlf("**Before:** it failed.", "**After:** it holds.", "");
	expect(changesOf(body, [], 1)).toEqual([
		{ was: "it failed.", now: "it holds." },
	]);
	const turn = crlf(
		"**Maintainer's turn · a proposal**",
		"",
		"- **`wontfix`**: drop it.",
		"",
		"---",
	);
	expect(movesOf(`Body.\r\n${turn}`)).toEqual([
		{ label: "wontfix", text: "drop it." },
	]);
});
