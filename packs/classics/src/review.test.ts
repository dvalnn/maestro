import { beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fresh } from "@maestro/host-repo-sdk";
import {
	code,
	composition,
	List,
	literal,
	Markdown,
	type Ref,
	Text,
	use,
} from "@maestro/sdk";
import { buildIr } from "@maestro/testkit";
import { transcript } from "@maestro/transcript";
import {
	array,
	composeEntry,
	compositionFile,
	configure,
	F1,
	field,
	type Ir,
	maestro,
	pipedSection,
	REVIEW,
	root,
	stagedOutputs,
	stubPreset,
	target,
	textField,
	useWorkspace,
} from "../acceptance/cli";
import { BASE, git } from "../acceptance/setup";
import {
	concertOf,
	heldOf,
	passedOf,
	ruledOf,
	tallyOf,
	tieredOf,
	toMarkdown,
} from "./code";
import { task } from "./prompt";
import AGAIN from "./prompts/again.md" with { type: "text" };
import CHECKLIST from "./prompts/checklist.md" with { type: "text" };
import CONSOLIDATOR_AGAIN from "./prompts/consolidator-again.md" with {
	type: "text",
};
import GATED from "./prompts/gated.md" with { type: "text" };
import LENS_SINCE from "./prompts/lens-since.md" with { type: "text" };
import TIERED_STANDARDS from "./prompts/tiered-standards.md" with {
	type: "text",
};
import { EXAMPLE_REQUEST } from "./repair";
import { panel } from "./review";
import { builder } from "./seats";
import { tieredReview } from "./tiered-review";
import {
	Brief,
	Excused,
	FixAnswers,
	Owed,
	SEAT_TIERS,
	Upheld,
	Verdict,
} from "./types";

useWorkspace();

describe("panel_review", () => {
	test("composes to an exact count for three lenses", async () => {
		const { out, code } = await maestro(["compose", ...REVIEW, "--json"]);
		expect(code).toBe(0);
		const { plan } = JSON.parse(out);
		expect(plan.bounds).toMatchObject({
			instances: { exact: 34 },
			counts: { "repo.agent": { exact: 7 } },
		});
		const profileOf = (id: string) =>
			plan.ir.nodes.find((n: { id: string }) => n.id === id)?.config.profile;
		expect(profileOf("panel/lenses/lens")).toBe("classics/lens");
		expect(profileOf("panel/lenses/skeptic")).toBe("classics/skeptic");
	});

	test("tests false seats no tests lens, even where lenses names it", async () => {
		const items = async () => {
			const { out, code } = await maestro(["compose", ...REVIEW, "--json"]);
			expect(code).toBe(0);
			return JSON.parse(out).plan.ir.nodes.find(
				(n: { id: string }) => n.id === "panel/lenses",
			).items;
		};
		expect(await items()).toEqual(["correctness", "spec", "tests"]);
		await configure({ classics: { panel_review: { tests: false } } });
		expect(await items()).toEqual(["correctness", "spec"]);
	});

	test("--revs reviews target commits through one commits node; both or neither of --change and --revs is refused", async () => {
		const revs = ["--revs", "main..feature"];
		const { out, code } = await maestro([
			"compose",
			...REVIEW.slice(0, 3),
			...revs,
			"--json",
		]);
		expect(code).toBe(0);
		const { plan } = JSON.parse(out);
		expect(plan.bounds).toMatchObject({ instances: { exact: 35 } });
		expect(
			plan.ir.nodes.filter((n: { kind: string }) => n.kind === "repo.commits"),
		).toEqual([
			expect.objectContaining({
				id: "commits",
				config: { revs: "main..feature" },
			}),
		]);
		expect(await maestro(["compose", ...REVIEW, ...revs])).toMatchObject({
			code: 2,
			err: "error: classics.panel_review takes --change or --revs, not both\n  Drop one of --change and --revs\n",
		});
		// perform takes no example set, so it alone can give neither.
		expect(await maestro(["perform", ...REVIEW.slice(0, 3)])).toMatchObject({
			code: 2,
			err: "error: classics.panel_review needs --change or --revs\n  Pass --revs main..feature, or --change <concert id>.<node instance id>\n",
		});
	});

	test("names a misspelt config key and the param it meant", async () => {
		await configure({ classics: { panel_review: { lense: ["spec"] } } });
		const { err, code } = await maestro(["compose", ...REVIEW]);
		expect(code).toBe(1);
		expect(err).toContain("error: config key 'classics.panel_review.lense'");
		expect(err).toContain("Did you mean 'classics.panel_review.lenses'?");
	});

	test("the panel holds findings without waiting directly on lens inputs", async () => {
		const { edges } = await composeEntry(REVIEW);
		const intoHeld = edges.filter(
			(edge) => field(field(edge, "to"), "node") === "panel/findings",
		);
		const lensSources = intoHeld
			.filter((edge) =>
				["lensesResults", "lensesNames"].some(
					(port) => port === field(field(edge, "to"), "port"),
				),
			)
			.map((edge) => field(field(edge, "from"), "node"));
		expect(lensSources).not.toHaveLength(0);
		expect(
			intoHeld.filter(
				(edge) => !lensSources.includes(field(field(edge, "from"), "node")),
			),
		).toEqual([]);
	});

	test("graphs the lens fan-out, the skeptic's guard and the collect into the findings step", async () => {
		const { out } = await maestro(["compose", ...REVIEW, "--graph"]);
		await transcript(
			new URL("./transcripts/panel-review-graph.txt", import.meta.url),
			[pipedSection("piped maestro compose --graph of panel_review", out)],
		);
	});
});

describe("panel", () => {
	const LENSES = { a: "task a", b: "task b" };
	const pick = () => ({ names: ["a"] });

	function panelIr(
		params: Partial<Parameters<typeof panel.build>[0]> = {},
		ports: (session: Ref<string>) => object = () => ({}),
	): Ir {
		const root = composition("probe", { examples: [{}] }, () => {
			const b = builder({ label: "b", task: "t", lane: fresh() });
			const spec = code(toMarkdown, {
				in: { text: "x" },
				out: { file: Markdown() },
			});
			return use(
				panel,
				{ change: b.out.lane, spec: spec.out.file, ...ports(b.out.session) },
				{ params: { lenses: LENSES, ...params } },
			);
		});
		return buildIr(
			root,
			{},
			{ concertOf, heldOf, passedOf, pick, ruledOf, tallyOf, toMarkdown },
		);
	}
	const ids = (ir: Ir) => ir.nodes.map((n) => n.id);
	const agents = (ir: Ir, tail: string) =>
		ir.nodes.filter((n) => n.id.endsWith(`/${tail}`));
	const relays = (ir: Ir, id: string) =>
		(
			ir.nodes.find((n) => n.id === id) as
				| { config: { relay?: { name: string }[] } }
				| undefined
		)?.config.relay?.map((r) => r.name) ?? [];
	const sessionInto = (ir: Ir, node: string) =>
		ir.edges.find(
			(e) => e.to.node === node && "port" in e.to && e.to.port === "session",
		)?.from;

	test("names narrows the lenses to those it lists", () => {
		const ir = panelIr({}, () => ({ names: ["b"] }));
		expect(ir.nodes.find((n) => n.id === "panel/lenses")).toMatchObject({
			items: ["b"],
		});
	});

	test("names fed from a node's output bound the fan-out by the lenses it can name", () => {
		const ir = panelIr({}, () => ({
			names: code(pick, { in: {}, out: { names: List(Text()) } }).out.names,
		}));
		expect(ir.nodes.find((n) => n.id === "panel/lenses")).toMatchObject({
			cardinality: { upTo: 2 },
		});
	});

	test("earlier relays upheld to every lens and opens its task with again.md, and brief relays builder to every review seat", () => {
		const bare = panelIr();
		const table = (ir: Ir) =>
			JSON.stringify(ir.nodes.find((n) => n.id === "panel/lenses/task"));
		const prompt = JSON.stringify(AGAIN).slice(1, -1);
		expect(relays(bare, "panel/lenses/lens")).toEqual([]);
		expect(table(bare)).not.toContain(prompt);
		const ir = panelIr({}, () => ({
			earlier: literal([], List(Upheld)),
			earlierRound: 1,
			brief: literal({ summary: "s", gaps: [] }, Brief),
		}));
		expect(relays(ir, "panel/lenses/lens")).toEqual(["upheld", "builder"]);
		expect(table(ir)).toContain(prompt);
		const rules = (i: Ir) =>
			(
				i.nodes.find((n) => n.id === "panel/consolidator") as unknown as {
					literals: { prompt: string };
				}
			).literals.prompt;
		expect(rules(bare)).not.toContain(CONSOLIDATOR_AGAIN);
		expect(rules(ir).startsWith(CONSOLIDATOR_AGAIN)).toBe(true);
		expect(relays(ir, "panel/lenses/skeptic")).toEqual(["findings", "builder"]);
		expect(relays(ir, "panel/consolidator")).toEqual([
			"findings",
			"sightings",
			"unreviewed",
			"upheld",
			"builder",
		]);
	});

	test("a lens with a checklist is told it by role, and its skeptic and the consolidator read it, a lens without one reads that it has none", () => {
		const tasks = (ir: Ir) =>
			JSON.stringify(ir.nodes.find((n) => n.id === "panel/lenses/task"));
		const ir = panelIr({ checklists: { a: "### s\n\nitem", z: "unused" } });
		expect(tasks(ir)).toContain(
			JSON.stringify(task("task a", "### s\n\nitem", CHECKLIST)).slice(1, -1),
		);
		expect(tasks(ir)).toContain('"task b"');
		expect(relays(ir, "panel/lenses/skeptic")).toEqual([
			"findings",
			"checklist",
		]);
		expect(
			ir.nodes.find((n) => n.id === "panel/lenses/checklist"),
		).toMatchObject({
			literals: {
				table: { a: "### s\n\nitem", b: expect.stringMatching(/\S/) },
			},
		});
		expect(relays(ir, "panel/consolidator")).toEqual([
			"findings",
			"sightings",
			"unreviewed",
			"checklist",
		]);
		expect(JSON.stringify(ir)).not.toContain("unused");
		const none = panelIr({ checklists: { z: "unused" } });
		expect(relays(none, "panel/lenses/skeptic")).toEqual(["findings"]);
		expect(relays(none, "panel/consolidator")).toEqual([
			"findings",
			"sightings",
			"unreviewed",
		]);
	});

	test("gated runs the lenses under no checks and closes their task with gated.md", () => {
		const checksOf = (ir: Ir) =>
			(
				ir.nodes.find((n) => n.id === "panel/lenses/lens") as unknown as {
					config: { checks?: string[] };
				}
			).config.checks ?? [];
		const table = (ir: Ir) =>
			JSON.stringify(ir.nodes.find((n) => n.id === "panel/lenses/task"));
		const prompt = JSON.stringify(GATED).slice(1, -1);
		const open = panelIr({ checks: ["test"] });
		expect(checksOf(open)).toEqual(["test"]);
		expect(table(open)).not.toContain(prompt);
		const gated = panelIr({ checks: ["test"], gated: true });
		expect(checksOf(gated)).toEqual([]);
		expect(table(gated)).toContain(prompt);
	});

	test("skeptics: false seats no skeptic, and consolidate: false no consolidator", () => {
		expect(agents(panelIr(), "skeptic")).toHaveLength(1);
		expect(agents(panelIr({ skeptics: false }), "skeptic")).toEqual([]);
		const bare = panelIr({ consolidate: false }, (session) => ({ session }));
		expect(ids(bare)).not.toContain("panel/consolidator");
		expect(ids(bare).at(-1)).toBe("panel/tally");
	});

	test("the consolidator is no verdict seat and writes no file: the tally renders the review", () => {
		const ir = panelIr();
		const node = ir.nodes.find((n) => n.id === "panel/consolidator");
		const lensed = ir.nodes.find((n) => n.id === "panel/lenses/lens");
		expect(lensed).toMatchObject({ config: { verdict: true } });
		expect(node).not.toMatchObject({ config: { verdict: true } });
		expect(Object.keys((node as { out: object }).out)).not.toContain("review");
		const outputs = ir.nodes.find((n) => n.id === "panel/tally")?.out;
		expect(outputs).toHaveProperty("review");
		expect(outputs).toHaveProperty("verdict", Verdict.schema);
		const bare = panelIr({ consolidate: false }, (session) => ({ session }));
		expect(
			bare.nodes.find((n) => n.id === "panel/tally")?.out,
		).not.toHaveProperty("verdict");
	});

	test("the tally carries the session given, else the consolidator's", () => {
		expect(
			sessionInto(
				panelIr({}, (session) => ({ session })),
				"panel/tally",
			),
		).toEqual({ node: "b", port: "session" });
		expect(sessionInto(panelIr(), "panel/tally")).toEqual({
			node: "panel/consolidator",
			port: "session",
		});
	});

	test("neither a session nor a consolidator is refused", () => {
		expect(() => panelIr({ consolidate: false })).toThrow(
			"classics.panel needs a session or consolidate",
		);
	});

	test("earlier fed without earlierRound, earlierRound without earlier, or owed without both, is refused", () => {
		for (const fed of [
			() => ({ earlier: literal([], List(Upheld)) }),
			() => ({ earlierRound: 1 }),
		])
			expect(() => panelIr({}, fed)).toThrow(
				expect.objectContaining({
					diagnostic: expect.objectContaining({ code: "TYPE.ports" }),
				}),
			);
		expect(() =>
			panelIr({}, () => ({ owed: literal([], List(Owed)) })),
		).toThrow(
			expect.objectContaining({
				diagnostic: expect.objectContaining({
					code: "TYPE.ports",
					message: expect.stringMatching(/\bowed\b/u),
				}),
			}),
		);
	});

	test("panel refuses excused without an earlier round and names the port", () => {
		expect(
			() => void panelIr({}, () => ({ excused: literal([], List(Excused)) })),
		).toThrow(
			expect.objectContaining({
				diagnostic: expect.objectContaining({
					code: "TYPE.ports",
					message: expect.stringMatching(/\bexcused\b/u),
				}),
			}),
		);
	});
});

type Fed = {
	change?: string;
	spec?: string;
	earlier?: string;
	names?: string;
	owed?: string;
};

async function panelPerformed(
	name: string,
	fed: Fed = {},
	scripted: Record<string, unknown> = {},
	consolidate = false,
) {
	await stubPreset();
	const outputs = stagedOutputs(scripted);
	const file = compositionFile(
		name,
		`import { builder, Owed, panel, Upheld } from "@maestro/classics";
import { check, extend, fresh } from "@maestro/host-repo-sdk";
import { composition, List, literal, Markdown, Text, code, use } from "@maestro/sdk";
import { toMarkdown } from "@maestro/classics/code";

export * from "@maestro/classics/code";
export const named = () => ({ names: [${fed.names ?? ""}] });
export const broken = () => {
	throw new Error("broken");
};
export const performed = composition("${name}", { examples: [{}] }, () => {
	const b = builder({ label: "b", task: "t", lane: fresh() });
	const change = ${fed.change ?? "b.out.lane"};
	const spec = ${fed.spec ?? SPEC};
	const earlier = ${fed.earlier ?? "undefined"};
	const names = ${fed.names ? "code(named, { in: {}, out: { names: List(Text()) } }).out.names" : "undefined"};
	return use(panel, { change, spec, session: b.out.session, ...(earlier && { earlier, earlierRound: 1 }), ...(names && { names }), ${fed.owed ? `owed: ${fed.owed}` : ""} }, { params: { consolidate: ${consolidate} } });
});
`,
	);
	const ran = await maestro(["perform", file, "--preset", "stub"], {
		MAESTRO_STUB_OUTPUTS: outputs,
	});
	const id = /^concert +(\S+)/m.exec(ran.err)?.[1] ?? "";
	return { id, code: ran.code, ls: (await maestro(["ls", id])).out };
}

const SPEC = `code(toMarkdown, { in: { text: "x" }, out: { file: Markdown() } }).out.file`;

test("a panel relays owed findings and rejects with them in its tally and review", async () => {
	const ran = await panelPerformed(
		"owed_panel",
		{
			earlier: `literal([], List(Upheld))`,
			owed: `literal([{ finding: "correctness/F9", needs: "a ruling on compatibility" }], List(Owed))`,
		},
		{},
		true,
	);
	expect(ran.code).toBe(3);
	const result = await maestro(["wait", ran.id, "--json"]);
	expect(JSON.parse(result.out)).toMatchObject({
		reason: expect.stringMatching(/\bcorrectness\/F9\b/),
		outputs: {
			owner: [
				{ finding: "correctness/F9", needs: "a ruling on compatibility" },
			],
		},
	});
	for (const seat of [
		"panel/lenses[correctness]/lens",
		"panel/lenses[spec]/lens",
		"panel/lenses[tests]/lens",
		"panel/consolidator",
	]) {
		const prompt = await maestro([
			"art",
			"show",
			ran.id,
			seat,
			"staged/prompt.md",
		]);
		expect(prompt.code).toBe(0);
		const owed = prompt.out.split(/^## /m).find((s) => s.startsWith("owed\n"));
		expect(owed).toMatch(/\bcorrectness\/F9\b/);
		expect(owed).toContain("a ruling on compatibility");
	}
	const review = await maestro([
		"art",
		"show",
		ran.id,
		"panel/tally",
		"review.md",
	]);
	expect(review.code).toBe(0);
	const owner = review.out
		.split(/^## /m)
		.find((s) => s.startsWith("Needs the owner\n"));
	expect(owner).toMatch(/\bcorrectness\/F9\b/);
});

test("a panel fed a lens name it has no task for fails, naming it and the lenses it has", async () => {
	const ran = await panelPerformed("bogus_panel", { names: `"spec", "bogus"` });
	expect(ran.code).toBe(1);
	await transcript(
		new URL("./transcripts/panel-unknown-lens.txt", import.meta.url),
		[
			pipedSection(
				"piped maestro ls of a panel fed the lens name 'bogus', its findings step's reason",
				ran.ls,
				/^panel\/findings |correctness, spec, tests/,
			),
		],
	);
});

test("a panel fed earlier findings is round 2, and its skeptic's prompt names the findings R2-F1", async () => {
	const ran = await panelPerformed(
		"round_two_panel",
		{
			earlier: `literal([{ id: "correctness/F1", lens: "correctness", where: "greet.sh:2", issue: "upheld issue", cites: "Reuse" }], List(Upheld))`,
		},
		{
			"panel/lenses[correctness]/lens/findings.json": [F1],
			"panel/lenses[correctness]/lens/verdict": "rejected F1",
			"panel/lenses[correctness]/skeptic/rulings.json": [
				{ id: "correctness/R2-F1", holds: true, why: "holds" },
			],
		},
	);
	const prompt = await maestro([
		"art",
		"show",
		ran.id,
		"panel/lenses[correctness]/skeptic",
		"staged/prompt.md",
	]);
	expect(prompt.code).toBe(0);
	expect(prompt.out).toMatch(/^(?:- | {2})id: correctness\/R2-F1$/m);
	const tally = await maestro(["ls", ran.id, "panel/tally", "--json"]);
	expect(tally.code).toBe(0);
	const instance: unknown = JSON.parse(tally.out);
	expect(field(instance, "status")).toBe("rejected");
	expect(array(field(field(instance, "outputs"), "upheld"))).toMatchObject([
		{ id: "correctness/R2-F1" },
	]);
});

test.each<[string, Fed]>([
	[
		"spec",
		{ spec: `code(broken, { in: {}, out: { file: Markdown() } }).out.file` },
	],
	[
		"patches",
		{ change: `check(extend(b.out.lane), { run: "false" }).out.lane` },
	],
	[
		"earlier",
		{
			earlier: `code(broken, { in: {}, out: { list: List(Upheld) } }).out.list`,
		},
	],
])(
	"a panel whose %s is unavailable does not settle ok, though every lens was skipped",
	async (port, fed) => {
		const ran = await panelPerformed(`no_${port}_panel`, fed);
		expect(ran.code).not.toBe(0);
		const held = await maestro(["ls", ran.id, "panel/findings", "--json"]);
		expect(held.code).toBe(0);
		const instance: unknown = JSON.parse(held.out);
		expect(field(instance, "status")).toBe("ok");
		const outputs = field(instance, "outputs");
		expect(field(outputs, "delivered")).toBe(0);
		expect(field(outputs, "held")).toEqual([]);
		const unreviewed = array(field(outputs, "unreviewed"));
		expect(unreviewed.map((entry) => textField(entry, "lens")).sort()).toEqual([
			"correctness",
			"spec",
			"tests",
		]);
	},
);

describe("tiered_review", () => {
	function tieredIr(
		params: Partial<Parameters<typeof tieredReview.build>[0]> = {},
		ports: () => object = () => ({}),
	): Ir {
		const root = composition("probe", { examples: [{}] }, () => {
			const b = builder({ label: "b", task: "t", lane: fresh() });
			const spec = code(toMarkdown, {
				in: { text: "x" },
				out: { file: Markdown() },
			});
			return use(
				tieredReview,
				{ change: b.out.lane, spec: spec.out.file, ...ports() },
				{ params },
			);
		});
		return buildIr(
			root,
			{},
			{ concertOf, heldOf, passedOf, tallyOf, tieredOf, toMarkdown },
		);
	}
	test("owed fed without earlier and earlierRound is refused", () => {
		expect(() =>
			tieredIr({}, () => ({ owed: literal([], List(Owed)) })),
		).toThrow(
			expect.objectContaining({
				diagnostic: expect.objectContaining({
					code: "TYPE.ports",
					message: expect.stringMatching(/\bowed\b/u),
				}),
			}),
		);
	});
	test("answers without an earlier round is refused by name", () => {
		expect(
			() => void tieredIr({}, () => ({ answers: literal([], FixAnswers) })),
		).toThrow(
			expect.objectContaining({
				diagnostic: expect.objectContaining({
					code: "TYPE.ports",
					message: expect.stringMatching(/\banswers\b/u),
				}),
			}),
		);
	});

	test("tiered_review refuses excused without an earlier round and names the port", () => {
		expect(
			() => void tieredIr({}, () => ({ excused: literal([], List(Excused)) })),
		).toThrow(
			expect.objectContaining({
				diagnostic: expect.objectContaining({
					code: "TYPE.ports",
					message: expect.stringMatching(/\bexcused\b/u),
				}),
			}),
		);
	});

	const node = (ir: Ir, id: string) => ir.nodes.find((n) => n.id === id);
	const profileOf = (ir: Ir, id: string) =>
		(node(ir, id) as unknown as { config: { profile: string } }).config.profile;
	const SEATS = Object.values(SEAT_TIERS).map(({ name }) => name);
	const STANDARDS_SEATS = SEATS.filter((name) => name.endsWith("-standards"));
	const leads = (ir: Ir) =>
		(
			node(ir, "tiered_review/tier") as unknown as {
				literals: { leads: { behaviour: string; standards: string } };
			}
		).literals.leads;

	test("grounds close the checklist every lens is given, and an empty one leaves it as it was", () => {
		const close = (ir: Ir) =>
			(
				node(ir, "tiered_review/tier") as unknown as {
					literals: { close: string };
				}
			).literals.close;
		expect(close(tieredIr({ grounds: "THE GROUNDS" }))).toMatch(/THE GROUNDS$/);
		expect(close(tieredIr({ grounds: "" }))).not.toContain("THE GROUNDS");
		expect(close(tieredIr({ grounds: "" }))).toBe(close(tieredIr()));
	});

	test("tests false leaves the tests section out of the selector's sections, and true keeps it", () => {
		const sectionsOf = (ir: Ir) =>
			(
				node(ir, "tiered_review/tier") as unknown as {
					literals: { sections: { behaviour: object } };
				}
			).literals.sections.behaviour;
		expect(Object.keys(sectionsOf(tieredIr()))).toContain("tests");
		expect(Object.keys(sectionsOf(tieredIr({ tests: false })))).toEqual([
			"correctness",
			"spec",
		]);
	});

	test("each standards lens rules on the standards checklist, whose lead adds the standards prompt, and is left out of the delivered count", () => {
		const ir = tieredIr();
		const taskPort = (name: string) =>
			ir.edges
				.filter(
					(e) =>
						e.to.node === `tiered_review/${name}/lens` &&
						"port" in e.to &&
						e.to.port === "prompt",
				)
				.map((e) => ("port" in e.from ? e.from.port : undefined));
		expect(SEATS.map(taskPort)).toEqual(
			SEATS.map((name) => [
				STANDARDS_SEATS.includes(name) ? "standards" : "behaviour",
			]),
		);
		const { behaviour, standards } = leads(ir);
		expect(standards).toContain(TIERED_STANDARDS.trim());
		expect(behaviour).not.toContain(TIERED_STANDARDS.trim());
		expect(
			(
				node(ir, "tiered_review/findings") as unknown as {
					literals: { groups: { name: string; counts: boolean }[] };
				}
			).literals.groups
				.filter((g) => !g.counts)
				.map((g) => g.name),
		).toEqual(["lensStandards", "deepLensStandards", "topLensStandards"]);
	});

	test("one changeset feeds the selector and every lens's patches; each seat is a parMap of at most one on its tier's profile, and no skeptic runs", () => {
		const ir = tieredIr({ grounds: "THE GROUNDS" });
		expect(ir.nodes.filter((n) => n.kind === "repo.changeset")).toHaveLength(1);
		const from = (to: string, port: string) =>
			ir.edges
				.filter((e) => e.to.node === to && "port" in e.to && e.to.port === port)
				.map((e) => e.from.node);
		expect(from("tiered_review/tier", "changeset")).toEqual([
			"tiered_review/patches",
		]);
		const seats = SEATS.map((name) => {
			const member = `tiered_review/${name}/lens`;
			return {
				seat: node(ir, `tiered_review/${name}`),
				patches: from(member, "patches"),
				prompt: from(member, "prompt"),
				profile: profileOf(ir, member),
			};
		});
		expect(seats).toMatchObject(
			SEATS.map((name) => ({
				seat: {
					kind: "parMap",
					cardinality: { upTo: 1 },
					onError: "continue",
				},
				patches: ["tiered_review/patches"],
				prompt: ["tiered_review/tier"],
				profile: `classics/${name.replace(/-standards$/, "")}`,
			})),
		);
		expect(
			ir.nodes.map((n) => n.id).filter((id) => /skeptic/.test(id)),
		).toEqual([]);
		expect(
			(
				node(ir, "tiered_review/consolidate/consolidator") as unknown as {
					literals: { prompt: string };
				}
			).literals.prompt,
		).toContain("THE GROUNDS");
		// The consolidator sits through a parMap of at most one, over the selector's list that is empty in tier tiny.
		expect(node(ir, "tiered_review/consolidate")).toMatchObject({
			kind: "parMap",
			cardinality: { upTo: 1 },
			onError: "stop",
		});
	});

	test("a later review receives the earlier upheld findings, and fix-only instructions when a fix range is given", () => {
		const relays = (ir: Ir) =>
			SEATS.map((name) =>
				(
					node(ir, `tiered_review/${name}/lens`) as unknown as {
						config: { relay?: { name: string }[] };
					}
				).config.relay?.map((r) => r.name),
			);
		const bare = tieredIr();
		expect(leads(bare).behaviour).not.toContain(AGAIN.slice(0, 40));
		expect(relays(bare)).toEqual(SEATS.map(() => undefined));
		const again = tieredIr({}, () => ({
			earlier: literal([], List(Upheld)),
			earlierRound: 1,
		}));
		const { behaviour, standards } = leads(again);
		expect(
			[behaviour, standards].filter((lead) => !lead?.startsWith(AGAIN)),
		).toEqual([]);
		expect(relays(again)).toEqual(SEATS.map(() => ["upheld"]));
		const prompt = (ir: Ir) =>
			(
				node(ir, "tiered_review/consolidate/consolidator") as unknown as {
					literals: { prompt: string };
				}
			).literals.prompt;
		expect(prompt(bare)).not.toContain(CONSOLIDATOR_AGAIN);
		expect(prompt(again).startsWith(CONSOLIDATOR_AGAIN)).toBe(true);
		const sinced = tieredIr({}, () => ({
			earlier: literal([], List(Upheld)),
			earlierRound: 1,
			since: builder({ label: "s", task: "t", lane: fresh() }).out.lane,
		}));
		const afterAgain = `${AGAIN.trimEnd()}\n\n${LENS_SINCE.trimEnd()}`;
		const sincedLeads = leads(sinced);
		expect(
			[sincedLeads.behaviour, sincedLeads.standards].filter(
				(lead) => !lead?.startsWith(afterAgain),
			),
		).toEqual([]);
		expect(leads(again).behaviour).not.toContain(LENS_SINCE.slice(0, 40));
	});

	test("gated runs every lens under no checks and ends the selector's behaviour lead with gated.md", () => {
		const lensChecks = (ir: Ir) =>
			SEATS.map(
				(name) =>
					(
						node(ir, `tiered_review/${name}/lens`) as unknown as {
							config: { checks?: string[] };
						}
					).config.checks ?? [],
			);
		const open = tieredIr({ checks: ["test"] });
		expect(lensChecks(open)).toEqual(SEATS.map(() => ["test"]));
		expect(leads(open).behaviour).not.toContain(GATED);
		const gated = tieredIr({ checks: ["test"], gated: true });
		expect(lensChecks(gated)).toEqual(SEATS.map(() => []));
		expect(leads(gated).behaviour.endsWith(GATED)).toBe(true);
	});
});

describe("review_change", () => {
	const REVIEW_CHANGE = [
		"classics.review_change",
		"--request",
		EXAMPLE_REQUEST,
		"--revs",
		"main..feature",
	];
	beforeAll(() => {
		git(target, "checkout", "-q", "-b", "feature");
		writeFileSync(join(target, "feature.txt"), "line\n".repeat(10));
		git(target, "add", ".");
		git(target, "commit", "-q", "-m", "feature");
		git(target, "checkout", "-q", BASE);
	});
	const XLARGE = [
		"-c",
		"classics.tiered_review.tiny=1",
		"-c",
		"classics.tiered_review.small=2",
		"-c",
		"classics.tiered_review.medium=3",
		"-c",
		"classics.tiered_review.large=4",
	];

	function consolidatorVerdict(criteria: readonly unknown[]) {
		const outputs = mkdtempSync(join(root, "outputs-"));
		const seat = join(outputs, "tiered_review/consolidate/consolidator");
		mkdirSync(seat, { recursive: true });
		writeFileSync(
			join(seat, "verdict.json"),
			JSON.stringify({ criteria, upholds: [], duplicates: [], declines: [] }),
		);
		return outputs;
	}

	async function performed(flags: string[], outputs?: string) {
		await stubPreset();
		const { err, code } = await maestro(
			["perform", ...REVIEW_CHANGE, ...flags, "--preset", "stub"],
			outputs ? { MAESTRO_STUB_OUTPUTS: outputs } : {},
		);
		const id = /^concert +(\S+)/m.exec(err)?.[1] ?? "";
		return { code, id, ls: (await maestro(["ls", id])).out };
	}

	test("--revs builds one commits node feeding the selector; both or neither of --change and --revs is refused by name", async () => {
		const { out, code } = await maestro([
			"compose",
			...REVIEW_CHANGE,
			"--json",
		]);
		expect(code).toBe(0);
		const { ir } = JSON.parse(out).plan;
		expect(
			ir.nodes.filter((n: { kind: string }) => n.kind === "repo.commits"),
		).toHaveLength(1);
		expect(
			ir.edges.filter(
				(e: { from: { node: string }; to: { node: string } }) =>
					e.from.node === "commits" && e.to.node === "tiered_review/patches",
			),
		).toHaveLength(1);
		expect(
			await maestro(["compose", ...REVIEW_CHANGE, "--change", "c.x"]),
		).toMatchObject({
			code: 2,
			err: "error: classics.review_change takes --change or --revs, not both\n  Drop one of --change and --revs\n",
		});
		expect(
			await maestro(["perform", ...REVIEW_CHANGE.slice(0, 3)]),
		).toMatchObject({
			code: 2,
			err: "error: classics.review_change needs --change or --revs\n  Pass --revs main..feature, or --change <concert id>.<node instance id>\n",
		});
	});

	test.each(["medium=100", "tiny=200"])(
		"thresholds that do not rise are refused: %s",
		async (flag) => {
			const { code } = await maestro([
				"compose",
				...REVIEW_CHANGE,
				"-c",
				`classics.tiered_review.${flag}`,
			]);
			expect(code).toBe(2);
		},
	);

	test("a tiny commit runs the lens alone and no consolidator: its findings stand as held, and a review no lens delivered settles rejected", async () => {
		const ran = await performed([]);
		expect(ran.code).toBe(0);
		expect(ran.ls).toMatch(/^tiered_review\/lens\[lens\]\/lens +ok/m);
		expect(ran.ls).not.toMatch(/\[(deep|top|cross)-lens\]|consolidator/);
		const outputs = mkdtempSync(join(root, "outputs-"));
		mkdirSync(join(outputs, "tiered_review/lens/lens"), { recursive: true });
		writeFileSync(
			join(outputs, "tiered_review/lens/lens/findings.json"),
			JSON.stringify([F1]),
		);
		writeFileSync(
			join(outputs, "tiered_review/lens/lens/verdict"),
			"rejected F1",
		);
		const held = await performed([], outputs);
		expect(held.code).toBe(3);
		const tally = JSON.parse(
			(await maestro(["ls", held.id, "tiered_review/tally", "--json"])).out,
		);
		expect(tally.outputs.session).toMatch(/tiered_review\/lens\[lens\]\/lens$/);
		expect(tally.outputs).toMatchObject({
			verdict: { criteria: [] },
			unchecked: [],
			upheld: [{ id: "lens/F1" }],
		});

		const garbled = mkdtempSync(join(root, "outputs-"));
		mkdirSync(join(garbled, "tiered_review/lens/lens"), { recursive: true });
		writeFileSync(join(garbled, "tiered_review/lens/lens/verdict"), "garbage");
		const undelivered = await performed([], garbled);
		expect(undelivered.code).toBe(3);

		const repertoire = await maestro(["repertoire", "classics.tiered_review"]);
		expect(repertoire.code).toBe(0);
		const rows = /^tiered_review\/(?:lens|consolidate|tally)\b/;
		await transcript(
			new URL("./transcripts/tiered-review.txt", import.meta.url),
			[
				pipedSection(
					"piped maestro repertoire classics.tiered_review",
					repertoire.out,
				),
				pipedSection(
					"piped maestro ls of a tiny review whose lens raised a finding, its lens and tally rows",
					held.ls,
					rows,
				),
				pipedSection(
					"piped maestro ls of a tiny review whose lens delivered nothing, its lens and tally rows",
					undelivered.ls,
					rows,
				),
			],
		);
	});

	test("an xlarge commit runs top-lens and cross-lens on the same task", async () => {
		const ran = await performed(XLARGE);
		expect(ran.code).toBe(0);
		expect(ran.ls).toMatch(/^tiered_review\/top-lens\[top-lens\]\/lens +ok/m);
		expect(ran.ls).toMatch(
			/^tiered_review\/cross-lens\[cross-lens\]\/lens +ok/m,
		);
		expect(ran.ls).not.toMatch(/^tiered_review\/lens\[lens\]/m);
		expect(ran.ls).toMatch(
			/^tiered_review\/consolidate\[consolidator\]\/consolidator +ok/m,
		);
		const prompt = async (name: string) =>
			(
				await maestro([
					"art",
					"show",
					ran.id,
					`tiered_review/${name}[${name}]/lens`,
					"staged/prompt.md",
				])
			).out;
		const top = await prompt("top-lens");
		expect(top).toContain("### correctness");
		expect(await prompt("cross-lens")).toBe(top);
	});

	test("a review carries unchecked criteria without rejecting or listing them as met", async () => {
		const criteria = [
			{ id: "C1", state: "met", evidence: "tests pass", shownBy: [] },
			{
				id: "C2",
				state: "not checked",
				evidence: "The deployment log was unavailable",
				shownBy: [],
			},
		];
		const clean = await performed(XLARGE, consolidatorVerdict(criteria));
		expect(clean.code).toBe(0);
		const instance = "tiered_review/tally";
		const tally = await maestro(["ls", clean.id, instance, "--json"]);
		expect(tally.code).toBe(0);
		expect(JSON.parse(tally.out).outputs).toMatchObject({
			upheld: [],
			verdict: { criteria },
			unchecked: [{ id: "C2", evidence: "The deployment log was unavailable" }],
		});
		const review = await maestro([
			"art",
			"show",
			clean.id,
			instance,
			"review.md",
		]);
		expect(review.code).toBe(0);
		const sections = review.out.split(/^#{1,6} +(.+)$/m);
		const unchecked = sections.indexOf("Not checked");
		const met = sections.indexOf("Met");
		expect(unchecked).toBeGreaterThan(0);
		expect(met).toBeGreaterThan(unchecked);
		expect(sections[unchecked + 1]).toMatch(/\bC2\b/);
		expect(sections[met + 1]).toMatch(/\bC1\b/);
		expect(sections[met + 1]).not.toMatch(/\bC2\b/);
	});

	test("a review refuses boolean met and unknown criterion states", async () => {
		const criterion = { id: "C1", evidence: "ok", shownBy: [] };
		const invalid = [
			{ met: true },
			{ state: "unknown" },
			{ state: "met", met: true },
		];
		const refused = [];
		for (const fields of invalid) {
			const ran = await performed(
				XLARGE,
				consolidatorVerdict([{ ...criterion, ...fields }]),
			);
			refused.push({
				fields,
				code: ran.code,
				failed:
					/^tiered_review\/consolidate\[consolidator\]\/consolidator +failed/m.test(
						ran.ls,
					),
			});
		}
		expect(refused).toEqual([
			{ fields: { met: true }, code: 1, failed: true },
			{ fields: { state: "unknown" }, code: 1, failed: true },
			{ fields: { state: "met", met: true }, code: 1, failed: true },
		]);
	});

	test("a consolidator verdict whose criterion lacks shownBy is refused at the boundary", async () => {
		const ran = await performed(
			XLARGE,
			consolidatorVerdict([{ id: "C1", met: true, evidence: "ok" }]),
		);
		expect(ran.code).toBe(1);
		expect(ran.ls).toMatch(
			/^tiered_review\/consolidate\[consolidator\]\/consolidator +failed/m,
		);
		expect(ran.ls).toContain("shownBy");
	});
});
