import { expect, test } from "bun:test";
import type { Settled } from "@maestro/sdk";
import {
	askAlone,
	CONTRACT,
	child,
	claiming,
	failed,
	medium,
	planning,
	ready,
	spec,
	unspecified,
} from "./fixtures";
import { classify } from "./risk";
import type { Checked, Proposal, Triage } from "./schemas";
import { findingsOf, settle } from "./verdict";

// Seam: settle returns the triage verdict, its owner questions and the spec handed on.
test("a ready plan without acceptance asks no question about a proving command", () => {
	const proposal = {
		...ready,
		spec: {
			what: spec.what,
			requirements: spec.requirements,
			figures: spec.figures,
			consequences: spec.consequences,
			decisions: spec.decisions,
			excluded: spec.excluded,
			subject: spec.subject,
		},
	} as unknown as Proposal;
	expect(() => settle(planned(proposal))).not.toThrow();
	const { triage } = settle(planned(proposal));
	expect(triage).toMatchObject({ verdict: "ready-for-agent", questions: [] });
	expect<unknown>(triage.spec).toEqual({
		touches: ready.touches,
		...proposal.spec,
	});
});

const LOW = "touches only docs and tests, 3 paths or fewer";
const many = (n: number) =>
	Array.from({ length: n }, (_, i) => `packages/cli/src/f${i}.ts`);

const risks: [string, string[], string, string, string[]][] = [
	["a contract path", ["packages/ir/src/a.ts"], "", "high", [CONTRACT]],
	[
		"a contract path given as ./",
		["./packages/ir/src/a.ts"],
		"",
		"high",
		[CONTRACT],
	],
	[
		"a contract directory given bare",
		["packages/ir"],
		"",
		"high",
		["touches packages/ir, which set a contract"],
	],
	[
		"a manifest and the factory's tooling",
		[
			"packs/classics/package.json",
			"bun.lock",
			"justfile",
			".maestro/config.yaml",
		],
		"",
		"medium",
		[],
	],
	[
		"a test under a contract directory",
		["packages/ir/src/a.test.ts", "packages/cli/src/a.ts"],
		"",
		"medium",
		[],
	],
	[
		"the tour manager's code beside its labels",
		["scripts/factory/index.ts", ".maestro/slice.ts"],
		"",
		"medium",
		[],
	],
	[
		"8 paths",
		many(8),
		"",
		"high",
		["touches 8 paths besides docs and tests, 8 or more"],
	],
	[
		"7 source paths and their tests",
		[...many(7), "packages/cli/src/a.test.ts", "docs/a.md"],
		"",
		"medium",
		[],
	],
	[
		"a contract doc",
		["docs/adr/0001-a.md"],
		"",
		"high",
		["touches docs/adr/0001-a.md, which set a contract"],
	],
	[
		"the planner's contract",
		["packages/cli/src/a.ts"],
		"the --json flag",
		"high",
		["the planner names a contract: the --json flag"],
	],
	[
		"3 docs and tests",
		["docs/a.md", "docs/architecture.md", "packages/cli/src/a.test.ts"],
		"",
		"low",
		[LOW],
	],
	[
		"Markdown outside docs, under a contract directory too",
		[".claude/skills/a/SKILL.md", ".maestro/presets/README.md"],
		"",
		"low",
		[LOW],
	],
	[
		"4 docs",
		["docs/a.md", "docs/b.md", "docs/c.md", "docs/d.md"],
		"",
		"medium",
		[],
	],
	["a source file", ["packages/cli/src/a.ts"], "", "medium", []],
	["no paths", [], "", "medium", []],
];

test.each(risks)("classify rules %s", (_, touches, contract, risk, reasons) => {
	expect(classify(touches, contract)).toMatchObject({ risk, reasons });
});

const areas: [string, string[], Triage["area"]][] = [
	[
		"core, on a tie with cli",
		["packages/sdk/a.ts", "packages/cli/a.ts"],
		"core",
	],
	[
		"cli, on a tie with host",
		["packages/render-text/a.ts", "packages/harness-pi/a.ts"],
		"cli",
	],
	[
		"host, on a tie with packs",
		["packages/host-repo-sdk/a.ts", "packs/classics/a.ts"],
		"host",
	],
	["packs, on a tie with docs", ["packs/classics/a.ts", "docs/a.md"], "packs"],
	[
		"docs, holding most paths",
		["packages/core/a.ts", "docs/a.md", "docs/b.md"],
		"docs",
	],
	[
		"factory, holding most paths",
		["scripts/factory/a.ts", ".maestro/b.ts", "docs/a.md"],
		"factory",
	],
	["absent, when no path is in an area", ["README.md"], undefined],
];

test.each(areas)("classify's area is %s", (_, touches, area) => {
	expect(classify(touches, "").area).toBe(area);
});

const clean: Settled<Checked>[] = [{ outcome: "ok", value: { findings: [] } }];
const unrevised: Settled<Proposal>[] = [{ outcome: "skipped" }];
const planned = (proposal: Proposal, check = clean, revision = unrevised) => ({
	ruling: planning,
	respec: false,
	proposal: [{ outcome: "ok" as const, value: proposal }],
	check,
	revision,
});

const overrides: [string, Proposal, Triage][] = [
	[
		"no paths into needs-info",
		{ ...ready, touches: [] },
		{
			verdict: "needs-info",
			risk: "medium",
			reasons: [],
			questions: [askAlone("Which paths does the change create or edit?")],
			spec: { touches: [], ...spec },
		},
	],
	[
		"paths outside the repo into needs-info",
		{ ...ready, touches: ["../x.ts", "/etc/y"] },
		{
			verdict: "needs-info",
			risk: "medium",
			reasons: [],
			questions: [
				askAlone(
					"Which repo-relative paths does the change touch in place of ../x.ts, /etc/y?",
				),
			],
			spec: { touches: [], ...spec },
		},
	],
	[
		"a high-risk ready into needs-approval",
		{ ...ready, contract: " the --json flag " },
		{
			verdict: "needs-approval",
			risk: "high",
			area: "cli",
			reasons: ["the planner names a contract: the --json flag"],
			contract: "the --json flag",
			questions: [],
			spec: { touches: ready.touches, ...spec },
		},
	],
	[
		"a split whose child depends on a later one or itself into needs-info",
		{
			verdict: "split",
			...unspecified,
			children: [
				{ ...child, title: "a", dependsOn: [1] },
				{ ...child, title: "b", dependsOn: [1] },
			],
		},
		{
			verdict: "needs-info",
			...medium,
			children: [
				{ ...child, title: "a", dependsOn: [1] },
				{ ...child, title: "b", dependsOn: [1] },
			],
			questions: [
				askAlone(
					'Child 1 ("a") depends on 2, which is not an earlier child: which child does it need?',
				),
				askAlone(
					'Child 2 ("b") depends on 2, which is not an earlier child: which child does it need?',
				),
			],
		},
	],
];

test.each(overrides)("settle turns %s", (_, proposal, triage) => {
	expect(settle(planned(proposal))).toEqual({ triage });
});

test.each([
	["low", ["docs/a.md"], "ready-for-agent"],
	["medium", ["packages/cli/src/a.ts"], "ready-for-agent"],
	["high", ["packages/ir/src/a.ts"], "needs-approval"],
])(
	"settle builds a direct ruling at %s risk on its marked brief, as %s",
	(risk, files, verdict) => {
		const { triage } = settle({
			ruling: {
				...planning,
				verdict: "direct",
				files,
				groups: [],
				what: spec.what,
				requirements: spec.requirements,
				proof: ["P one"],
				subject: spec.subject,
			},
			respec: false,
			proposal: [{ outcome: "skipped" }],
			check: [],
			revision: [],
		});
		expect(triage).toMatchObject({ verdict, risk, questions: [] });
		expect(triage.spec).toEqual({
			touches: files,
			what: spec.what,
			requirements: spec.requirements,
			proof: ["P one"],
			decisions: [],
			excluded: [],
			subject: spec.subject,
			brief: true,
		});
	},
);

test("settle takes the planner's spec over a direct ruling's brief on a respec", () => {
	const ruling = {
		...planning,
		verdict: "direct" as const,
		files: ["packages/cli/src/a.ts"],
		groups: [],
		what: "the brief",
		requirements: spec.requirements,
		subject: spec.subject,
	};
	const { triage } = settle({ ...planned(ready), ruling, respec: true });
	expect(triage).toEqual(settle(planned(ready)).triage);
});

const straying = { ...claiming, recommend: { label: "C", why: "no reason" } };

const findings: Settled<Checked>[] = [
	{ outcome: "ok", value: { findings: [failed] } },
];

test("settle takes the planner's revision over its first plan, asking the owner its questions", () => {
	const revised = { ...ready, spec: { ...spec, what: "revised" } };
	const revision: Settled<Proposal>[] = [
		{ outcome: "ok", value: { ...revised, questions: [claiming] } },
	];
	const { triage } = settle(planned(ready, findings, revision));
	expect(triage).toMatchObject({
		verdict: "needs-info",
		questions: [claiming],
	});
	expect(triage.spec).toEqual({ touches: ready.touches, ...revised.spec });
});

test("settle asks the owner every child finding of the revised split", () => {
	const revised: Proposal = {
		...unspecified,
		verdict: "split",
		children: [
			{ ...child, title: "First", subject: "oops" },
			{ ...child, title: "Second", touches: ["../outside.ts"] },
		],
	};
	const revision: Settled<Proposal>[] = [{ outcome: "ok", value: revised }];
	const { triage } = settle(planned(ready, findings, revision));
	expect(triage.verdict).toBe("needs-info");
	expect(triage.questions.map((q) => q.ask)).toEqual([
		expect.stringContaining("`oops`"),
		expect.stringContaining("`../outside.ts`"),
	]);
	expect(triage.children).toEqual(revised.children);
});

test("settle carries a kept spec, but not one it asks the owner about", () => {
	expect(settle(planned({ ...ready, kept: true })).triage.kept).toBe(true);
	const asked = settle(planned({ ...ready, kept: true, touches: [] })).triage;
	expect(asked.verdict).toBe("needs-info");
	expect(asked.kept).toBeUndefined();
});

test("settle keeps the first plan as it is when the planner revised nothing", () => {
	const { triage } = settle(planned(ready, findings));
	expect(triage).toMatchObject({ verdict: "ready-for-agent", questions: [] });
	expect(triage.spec).toEqual({ touches: ready.touches, ...spec });
});

test.each([
	["a clean check", clean],
	["a skipped check", [{ outcome: "skipped" }] as Settled<Checked>[]],
])("settle leaves the triage as it is with %s", (_, check) => {
	expect(settle(planned(ready, check))).toEqual(settle(planned(ready, [])));
	expect(settle(planned(ready, check)).triage.verdict).toBe("ready-for-agent");
});

test.each(["failed", "rejected"] as const)(
	"settle asks the owner when the spec check or the revision %s to run",
	(outcome) => {
		const unrun = [{ outcome, reason: "pi exited 1" }];
		const { triage } = settle(planned(ready, unrun, unrun));
		expect(triage).toMatchObject({
			verdict: "needs-info",
			questions: [
				askAlone("The spec check did not run: pi exited 1."),
				askAlone("The planner's revision did not run: pi exited 1."),
			],
		});
		expect(triage.spec).toEqual({ touches: ready.touches, ...spec });
	},
);

const proposing = (requirements: string[]): Settled<Proposal>[] => [
	{ outcome: "ok", value: { ...ready, spec: { ...spec, requirements } } },
];

test.each([
	["a failing check", findings, [failed]],
	["a clean check", clean, []],
	["a skipped check", [{ outcome: "skipped" }] as Settled<Checked>[], []],
	[
		"a failed check",
		[{ outcome: "failed", reason: "x" }] as Settled<Checked>[],
		[],
	],
])("findingsOf a plain EARS spec and %s: %p", (_, check, expected) => {
	expect(findingsOf({ proposal: proposing(spec.requirements), check })).toEqual(
		expected,
	);
});

const breaks = (faults: string) =>
	`R1 breaks the EARS shape: ${faults}. Rewrite it as one behaviour per requirement.`;

test.each([
	["While the tier is small, when a round ends, the slice shall stop.", []],
	["The CLI shall accept `when` and `--if-missing` as flags.", []],
	[
		"Greet.sh shall greet the name.",
		[breaks('it opens with "Greet.sh", not The, When, While, If, Where')],
	],
	[
		"The CLI shall print the id and shall exit 0.",
		[breaks('it has 2 "shall", not one')],
	],
	[
		"The slice shall hand the fixer every finding, or none when the reviewer reports clean.",
		[breaks('it has a condition after "shall"')],
	],
	[
		`The CLI shall print ${"word ".repeat(27).trim()}.`,
		[breaks("it runs 31 words, over 30")],
	],
])(
	"findingsOf flags a requirement off the EARS shape: %p",
	(requirement, expected) => {
		expect(
			findingsOf({ proposal: proposing([requirement]), check: clean }),
		).toEqual(expected);
	},
);

test.each([
	[
		"a requirement off the EARS shape",
		{ requirements: ["Greet the name."] },
		"R1 breaks the EARS shape",
	],
	["no requirement", { requirements: [] }, "There is no Requirements list."],
	["no touch", { touches: [] }, "There is no Touches list."],
	[
		"a path outside the repo",
		{ touches: ["../x.ts"] },
		"`../x.ts`, which is outside the repo.",
	],
	["a touch with a space", { touches: ["a b.ts"] }, "is not one path"],
	[
		"a subject off its shape",
		{ subject: "greet by name" },
		"is not `type(scope): summary`",
	],
	[
		"the planner's placeholder requirement",
		{ requirements: ["When <trigger>, the <system> shall <response>."] },
		"still holds the template's placeholder",
	],
	[
		"a heading in its context",
		{ what: "Why.\n\n## Why\n\nBecause." },
		"There is no Subject line",
	],
	[
		"a line break in a requirement",
		{
			requirements: [
				"When greet.sh is given a name, greet.sh shall read it.\nIt also logs.",
			],
		},
		"Its requirements is cut",
	],
	["no fault", {}, undefined],
])("findingsOf a split's child with %s", (_, fault, expected) => {
	const proposal: Settled<Proposal>[] = [
		{
			outcome: "ok",
			value: {
				...unspecified,
				verdict: "split",
				children: [child, { ...child, title: "b", ...fault }],
			},
		},
	];
	const found = findingsOf({ proposal, check: clean });
	expect(found.filter((f) => !f.startsWith('Child 2 ("b"): '))).toEqual([]);
	expect(found.length > 0).toBe(expected !== undefined);
	expect(found.join("\n")).toContain(expected ?? "");
});

test("settle fails when the triager handed the issue on and the planner gave nothing", () => {
	expect(() =>
		settle({
			ruling: planning,
			respec: false,
			proposal: [{ outcome: "skipped" }],
			check: [],
			revision: [],
		}),
	).toThrow("planner");
});

test("settle carries what waits from a needs-info ruling", () => {
	const ruling = {
		...planning,
		verdict: "needs-info" as const,
		groups: [],
		questions: [askAlone("Who?")],
		ahead: "Next round: ask where once the owner chooses who.",
	};
	const { triage } = settle({
		ruling,
		respec: false,
		proposal: [{ outcome: "skipped" }],
		check: [],
		revision: [],
	});
	expect(triage).toMatchObject({
		verdict: "needs-info",
		questions: [askAlone("Who?")],
		ahead: "Next round: ask where once the owner chooses who.",
	});
});

const asking = [straying, claiming];

test.each([
	[
		"the triager",
		{
			ruling: {
				...planning,
				verdict: "needs-info",
				groups: [],
				questions: asking,
			},
			respec: false,
			proposal: [{ outcome: "skipped" }],
			check: [],
			revision: [],
		},
	],
	[
		"the planner's revision",
		planned(ready, findings, [
			{ outcome: "ok", value: { ...ready, questions: asking } },
		]),
	],
] as [string, Parameters<typeof settle>[0]][])(
	"settle drops a recommendation naming none of its question's options, keeping the rest, from %s",
	(_, input) => {
		const { recommend: _r, ...kept } = straying;
		expect(settle(input).triage.questions).toStrictEqual([kept, claiming]);
	},
);
