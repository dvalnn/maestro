import { expect, test } from "bun:test";
import {
	cpSync,
	mkdtempSync,
	readFileSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { basename, join } from "node:path";
import type { Answers } from "@maestro/classics";
import type { ArtifactRef, CodeContext, Type, ValueOf } from "@maestro/sdk";
import { readJson } from "@maestro/sdk/stdlib";
import {
	call,
	classics,
	detailed,
	maestro,
	root,
	scratch,
	stubbed,
	stubOutputs,
	targetRepo,
} from "./testing/stub";
import { answersOf } from "./triage";
import {
	askAlone,
	bugIssue,
	CONTRACT,
	child,
	claiming,
	diagnosing,
	effectless,
	failed,
	grounded,
	groups,
	medium,
	planning,
	premiseFinding,
	ready,
	spec,
	unspecified,
	unsure,
	yagniFinding,
} from "./triage/fixtures";
import DIAGNOSE from "./triage/prompts/diagnose.md" with { type: "text" };
import SCOUT from "./triage/prompts/scout.md" with { type: "text" };
import {
	AskedQuestion,
	Checked,
	Proposal,
	Ruling,
	Triage,
} from "./triage/schemas";

function rejectsExtraField(file: string) {
	const dir = mkdtempSync(join(scratch, "fixture-types-"));
	cpSync(join(root, ".maestro"), join(dir, ".maestro"), {
		recursive: true,
		verbatimSymlinks: true,
	});
	for (const entry of [
		"node_modules",
		"packages",
		"packs",
		"scripts",
		"tsconfig.json",
		"md.d.ts",
	])
		symlinkSync(join(root, entry), join(dir, entry));

	const path = join(dir, file);
	const source = readFileSync(path, "utf8");
	const grounded = [
		...source.matchAll(
			/\{[^{}]*\bstate\s*:\s*["']grounded["'](?:\s+as\s+const)?\s*,[^{}]*\}/g,
		),
	];
	expect(grounded).toHaveLength(1);
	const object = grounded[0];
	if (!object || object.index === undefined)
		throw new Error("grounded fixture not found");
	const missing = /\bmissing\s*:/.exec(object[0]);
	const position = object.index + (missing?.index ?? 1);
	const changed = missing
		? source
		: `${source.slice(0, position)}\nmissing: "",${source.slice(position)}`;
	writeFileSync(path, changed);
	const line =
		changed.slice(0, position).split("\n").length + (missing ? 0 : 1);
	const run = Bun.spawnSync(
		[
			process.execPath,
			join(root, "node_modules/typescript/bin/tsc"),
			"--noEmit",
			"--pretty",
			"false",
		],
		{ cwd: dir },
	);
	expect(run.exitCode).not.toBe(0);
	expect(
		run.stdout
			.toString()
			.split("\n")
			.some(
				(diagnostic) =>
					diagnostic.startsWith(`${file}(${line},`) &&
					diagnostic.includes("error TS2353:"),
			),
	).toBe(true);
}

test("the compiler rejects a grounded fixture carrying missing", () => {
	for (const file of [".maestro/triage.test.ts", ".maestro/triage/fixtures.ts"])
		rejectsExtraField(file);
}, 60_000);

test("answersOf merges each group's answers in order, marking an unsure answer and a group whose scout failed", () => {
	const dir = mkdtempSync(join(scratch, "answers-"));
	const ctx = { scratch: dir } as CodeContext;
	const answers: ValueOf<typeof Answers> = [
		{
			question: "Where are flags parsed?",
			state: "grounded",
			answer: "In flags.ts:12.",
		},
		{
			question: "Who calls it?",
			state: "unsure",
			missing: "the caller outside src/",
			answer: "Probably cli.ts.",
		},
	];
	const merged = answersOf(
		{
			groups,
			scouts: [
				{ outcome: "ok", value: { answers } },
				{ outcome: "failed", reason: "timed out" },
			],
		},
		ctx,
	);
	expect(readFileSync(merged.answers, "utf8")).toBe(
		[
			"# The scouts' answers",
			"",
			"## G1: the flag",
			"",
			"1. Where are flags parsed?",
			"",
			"### Where are flags parsed?",
			"",
			"In flags.ts:12.",
			"",
			"### Who calls it?",
			"",
			"Probably cli.ts.",
			"",
			"Unsure, missing: the caller outside src/",
			"",
			"## G2: the tests",
			"",
			"1. Which test covers greet?",
			"",
			"Unanswered: the scout failed: timed out.",
			"",
		].join("\n"),
	);
});

const children = [
	{ ...child, title: "a" },
	{ ...child, title: "b", dependsOn: [0] },
];

const backlog = join(scratch, "backlog.md");
writeFileSync(backlog, "# Backlog\n\n- #7 Greet\n");

const triage = async (verb: string, ...flags: string[]) => [
	verb,
	".maestro/triage.ts",
	"--preset",
	"triage",
	"--issue",
	"#1 Greet by name",
	...flags,
	"--json",
	"-c",
	`packs=[${await classics}]`,
];

const withIssue = (args: string[], issue: string) =>
	args.map((a, i) => (args[i - 1] === "--issue" ? issue : a));

// An artifact is its path in the concert's artifact area.
type Instance = {
	node: string;
	expansion: string;
	status: string;
	outputs?: Record<string, unknown>;
};

async function performed(
	ruling: Ruling,
	proposal?: Proposal,
	check: Checked = { findings: [] },
	revision?: Proposal,
	extra: Record<string, unknown> = {},
	issue = "#1 Greet by name",
) {
	const outputs = stubOutputs({
		"triager/ruling.json": ruling,
		"triager/backlog.md": "- #7 Greet: it greets too\n",
		...(proposal && {
			"planner/plan.json": proposal,
			"checker/check.json": check,
		}),
		...(revision && { "revise/plan.json": revision }),
		...extra,
	});
	const data = mkdtempSync(join(scratch, "data-"));
	const concert = JSON.parse(
		await maestro(
			[
				...withIssue(await triage("perform", "--backlog", backlog), issue),
				"-c",
				`target.repo=${targetRepo()}`,
				"-c",
				'target.prepare="true"',
				...stubbed([
					"triager",
					"classics/scout",
					"classics/planner",
					"checker",
				]),
			],
			data,
			{ MAESTRO_STUB_OUTPUTS: outputs },
		),
	);
	const instances = await detailed<Instance>(concert.id, data);
	const statuses = (node: string) =>
		instances.filter((i) => i.node === node).map((i) => i.status);
	const artifact = (node: string, port: string) => {
		const path = instances.find((i) => i.node === node)?.outputs?.[port];
		const area = join(data, "maestro/concerts", concert.id, "artifacts");
		return readFileSync(join(area, String(path)), "utf8");
	};
	const staged = (seat: string) =>
		maestro(["art", "show", concert.id, seat, "staged/prompt.md"], data);
	return { concert, statuses, artifact, staged };
}

const direct: Ruling = {
	...planning,
	verdict: "direct",
	groups: [],
	what: spec.what,
	requirements: spec.requirements,
	subject: spec.subject,
};

const verdicts: [string, Ruling, Proposal | undefined, Triage][] = [
	[
		"ready-for-agent",
		planning,
		{ ...ready, related: [7] },
		{
			verdict: "ready-for-agent",
			...medium,
			questions: [],
			spec: { touches: ready.touches, ...spec },
			related: [7],
		},
	],
	[
		"needs-approval",
		planning,
		{ ...ready, touches: ["packages/ir/src/a.ts"] },
		{
			verdict: "needs-approval",
			risk: "high",
			area: "core",
			reasons: [CONTRACT],
			questions: [],
			spec: { touches: ["packages/ir/src/a.ts"], ...spec },
		},
	],
	[
		"ready-for-agent from a direct ruling",
		direct,
		undefined,
		{
			verdict: "ready-for-agent",
			...medium,
			questions: [],
			spec: {
				touches: direct.files,
				what: spec.what,
				requirements: spec.requirements,
				decisions: [],
				excluded: [],
				subject: spec.subject,
				brief: true,
			},
		},
	],
	[
		"split",
		planning,
		{ verdict: "split", ...unspecified, children },
		{ verdict: "split", ...medium, questions: [], children },
	],
	[
		"an early duplicate",
		{ ...planning, verdict: "duplicate", groups: [], duplicateOf: 7 },
		undefined,
		{ verdict: "duplicate", ...medium, questions: [], duplicateOf: 7 },
	],
	[
		"needs-info from an early duplicate that asks a question",
		{
			...planning,
			verdict: "duplicate",
			groups: [],
			questions: [askAlone("Is #7 the same?")],
			duplicateOf: 7,
		},
		undefined,
		{
			verdict: "needs-info",
			...medium,
			questions: [askAlone("Is #7 the same?")],
		},
	],
	[
		"an early needs-info",
		{
			...planning,
			verdict: "needs-info",
			groups: [],
			questions: [askAlone("Greet whom?")],
			related: [7],
		},
		undefined,
		{
			verdict: "needs-info",
			...medium,
			questions: [askAlone("Greet whom?")],
			related: [7],
		},
	],
];

test.each(verdicts)(
	"a stub perform settles ok as %s, with a triage output of that shape, a planner and a scout per group only when the triager plans, and the checker on every proposal",
	async (_, ruling, proposal, expected) => {
		const { concert, statuses, artifact } = await performed(ruling, proposal);
		expect(concert.status).toBe("ok");
		expect(concert.outputs.triage).toEqual(expected);
		const ran = proposal ? "ok" : "skipped";
		expect([statuses("scouts"), statuses("planner")]).toEqual([[ran], [ran]]);
		expect(statuses("checker")).toEqual([ran]);
		expect(statuses("revise")).toEqual(["skipped"]);
		if (!proposal) return;
		expect(statuses("scouts/scout")).toEqual(["ok", "ok"]);
		const answers = artifact("answers", "answers");
		expect(answers).toContain("## G1: the flag");
		expect(answers.indexOf("## G1")).toBeLessThan(answers.indexOf("## G2"));
	},
);

test("a stub perform gives the reproduction instructions to the scout of a diagnose group only", async () => {
	const [diagnose] = diagnosing.groups;
	const [, feature] = planning.groups;
	if (!diagnose || !feature) throw new Error("fixture groups not found");
	const { staged } = await performed(
		{ ...diagnosing, groups: [diagnose, feature] },
		ready,
	);
	const diagnosed = await staged("scouts[G1]/scout");
	expect(diagnosed).toContain(SCOUT.trim());
	expect(diagnosed).toContain(DIAGNOSE.trim());
	const read = await staged("scouts[G2]/scout");
	expect(read).toContain(SCOUT.trim());
	expect(read).not.toContain(DIAGNOSE.trim());
});

const offShape = "Greet.sh shall greet the name.";

test.each([
	["a failing check's findings", ready, [failed], failed],
	[
		"a requirement off the EARS shape",
		{ ...ready, spec: { ...spec, requirements: [offShape] } },
		[],
		"R1 breaks the EARS shape",
	],
])(
	"a stub perform has the planner revise a ready spec by %s, asking its questions",
	async (_, proposal, findings, finding) => {
		const revised = { ...ready, spec: { ...spec, what: "revised" } };
		const { concert, statuses, artifact } = await performed(
			planning,
			proposal,
			{ findings },
			{ ...revised, questions: [claiming] },
		);
		expect(concert.status).toBe("ok");
		expect(statuses("revise")).toEqual(["ok"]);
		expect(artifact("revisable", "findings")).toContain(finding);
		expect(concert.outputs.triage).toMatchObject({
			verdict: "needs-info",
			questions: [claiming],
		});
		expect(concert.outputs.triage.spec.what).toBe("revised");
	},
);

test.each([
	[
		"a premise finding, with the false claim corrected",
		premiseFinding,
		{ ...spec, what: "Greet.sh greets by name already; keep it so." },
	],
	[
		"a YAGNI finding, with the deferred item moved to excluded",
		yagniFinding,
		{
			...spec,
			excluded: [{ lead: "Flags", points: ["Not asked for"] }],
		},
	],
])(
	"a stub perform proposes the revised spec for %s",
	async (_, finding, revisedSpec) => {
		const { concert, artifact } = await performed(
			planning,
			ready,
			{ findings: [finding] },
			{ ...ready, spec: revisedSpec },
		);
		expect(concert.status).toBe("ok");
		expect(artifact("revisable", "findings")).toContain(finding);
		expect(concert.outputs.triage.spec).toMatchObject(revisedSpec);
	},
);

const bugProposal: Proposal = {
	...ready,
	spec: {
		...spec,
		what: "greet.sh crashes without a name; `sh greet.sh` fails at greet.sh:3.",
	},
};
const askingCause = { ...ready, questions: [claiming] };

test("a stub perform of a bug runs its diagnose group's scout and hands the answers to the planner", async () => {
	const { concert, statuses, artifact } = await performed(
		diagnosing,
		bugProposal,
		{ findings: [] },
		undefined,
		{ "scouts/scout/answers.json": [grounded] },
		bugIssue,
	);
	expect(concert.status).toBe("ok");
	expect(statuses("scouts/scout")).toEqual(["ok"]);
	const answers = artifact("answers", "answers");
	expect(answers).toContain("## G1: greet.sh crashes without a name");
	expect(answers).toContain("unbound variable");
	expect(concert.outputs.triage).toMatchObject({ verdict: "ready-for-agent" });
});

test.each([
	[
		"an unsure diagnose answer",
		{ "scouts/scout/answers.json": [unsure] },
		"the reproduction: greet.sh does not exist in the lane",
	],
	[
		"a diagnose scout that failed",
		{ "scouts/scout/answers.json": "not json" },
		"Unanswered: the scout failed",
	],
])(
	"a stub perform settles needs-info with the planner's question for %s",
	async (_, extra, shown) => {
		const { concert, artifact } = await performed(
			diagnosing,
			askingCause,
			{ findings: [] },
			undefined,
			extra,
			bugIssue,
		);
		expect(concert.status).toBe("ok");
		expect(artifact("answers", "answers")).toContain(shown);
		expect(concert.outputs.triage).toMatchObject({
			verdict: "needs-info",
			questions: [claiming],
		});
	},
);

test("a stub perform settles needs-info when the revision keeps the diagnose question", async () => {
	const { concert, statuses } = await performed(
		diagnosing,
		ready,
		{ findings: [failed] },
		askingCause,
		{ "scouts/scout/answers.json": [unsure] },
		bugIssue,
	);
	expect(statuses("revise")).toEqual(["ok"]);
	expect(concert.outputs.triage).toMatchObject({
		verdict: "needs-info",
		questions: [claiming],
	});
});

test("triage accepts --sightings and attaches the file to the planner only", async () => {
	const sightings = join(
		mkdtempSync(join(scratch, "sightings-")),
		"sightings.md",
	);
	writeFileSync(sightings, "- a.ts · R1 · Drops a name.\n");
	const result = await call(
		await triage("compose", "--backlog", backlog, "--sightings", sightings),
	);
	expect(result.code).toBe(0);
	const { plan } = JSON.parse(result.out);
	const nodes = plan.ir.nodes as TriageNode[];
	const planner = nodes.find((node) => node.id === "planner");
	expect(planner?.config.attachments?.sightings?.type).toBe("core.markdown");
	for (const id of ["triager", "checker"])
		expect(
			nodes.find((node) => node.id === id)?.config.attachments?.sightings,
		).toBeUndefined();
});

test("triage feeds parameter-file attachments from code nodes", async () => {
	const sightings = join(
		mkdtempSync(join(scratch, "sightings-")),
		"sightings.md",
	);
	writeFileSync(sightings, "- a sighting\n");
	const { plan } = JSON.parse(
		await maestro(
			await triage("compose", "--backlog", backlog, "--sightings", sightings),
		),
	);
	const nodes = plan.ir.nodes as (TriageNode & { kind: string })[];
	const edges = plan.ir.edges as TriageEdge[];
	for (const [id, port, hint] of [
		[
			"triager",
			"backlog",
			"for the open and recently closed issues, to cut down to those that matter",
		],
		[
			"planner",
			"sightings",
			"for the known defects and smells no masterclass has read yet, to see the debt around the change",
		],
	] as const) {
		const attachment = nodes.find((node) => node.id === id)?.config
			.attachments?.[port];
		expect(attachment).toEqual({ type: "core.markdown", hint });
		const sources = edges.filter(
			(edge) => edge.to.node === id && edge.to.port === port,
		);
		expect(sources).toHaveLength(1);
		expect(nodes.find((node) => node.id === sources[0]?.from.node)?.kind).toBe(
			"code",
		);
	}
});

test("an encore records the triager's current backlog snapshot", async () => {
	const dir = mkdtempSync(join(scratch, "encore-backlog-"));
	const snapshot = join(dir, "snapshot.md");
	const data = join(dir, "data");
	writeFileSync(snapshot, "# Backlog\n\n- first snapshot\n");
	const env = {
		MAESTRO_STUB_OUTPUTS: stubOutputs({
			"triager/ruling.json": planning,
			"triager/backlog.md": "- #7 Greet: it greets too\n",
			"planner/plan.json": ready,
			"checker/check.json": { findings: [] },
		}),
	};
	const first = await call(
		[
			...(await triage("perform", "--backlog", snapshot)),
			"-c",
			`target.repo=${targetRepo()}`,
			"-c",
			'target.prepare="true"',
			...stubbed(["triager", "classics/scout", "classics/planner", "checker"]),
		],
		data,
		env,
	);
	expect(first.code).toBe(0);
	const firstConcert = JSON.parse(first.out);
	expect(firstConcert.status).toBe("ok");
	const recorded = async (id: string) => {
		const instances = await detailed<
			Instance & { inputs?: Record<string, string> }
		>(id, data);
		const path = instances.find((instance) => instance.node === "triager")
			?.inputs?.backlog;
		expect(path).toBeDefined();
		expect(basename(path ?? "")).toBe("snapshot.md");
		return readFileSync(
			join(data, "maestro/concerts", id, "artifacts", path ?? ""),
			"utf8",
		);
	};
	expect(await recorded(firstConcert.id)).toBe(
		"# Backlog\n\n- first snapshot\n",
	);
	writeFileSync(snapshot, "# Backlog\n\n- second snapshot\n");
	const encore = await call(
		["encore", firstConcert.id, "Read it anew", "--json"],
		data,
		env,
	);
	expect(encore.code).toBe(0);
	const nextConcert = JSON.parse(encore.out);
	expect(nextConcert.status).toBe("ok");
	expect(await recorded(nextConcert.id)).toBe(
		"# Backlog\n\n- second snapshot\n",
	);
	expect(await recorded(firstConcert.id)).toBe(
		"# Backlog\n\n- first snapshot\n",
	);
}, 60_000);

test("an encore rereads the sightings file recorded by its first triage", async () => {
	const dir = mkdtempSync(join(scratch, "encore-sightings-"));
	const sightings = join(dir, "sightings.md");
	const data = join(dir, "data");
	writeFileSync(sightings, "- a.ts · R1 · Drops a name.\n");
	const env = {
		MAESTRO_STUB_OUTPUTS: stubOutputs({
			"triager/ruling.json": planning,
			"triager/backlog.md": "- #7 Greet: it greets too\n",
			"planner/plan.json": ready,
			"checker/check.json": { findings: [] },
		}),
	};
	const first = await call(
		[
			...(await triage(
				"perform",
				"--backlog",
				backlog,
				"--sightings",
				sightings,
			)),
			"-c",
			`target.repo=${targetRepo()}`,
			"-c",
			'target.prepare="true"',
			...stubbed(["triager", "classics/scout", "classics/planner", "checker"]),
		],
		data,
		env,
	);
	expect(first.code).toBe(0);
	const firstConcert = JSON.parse(first.out);
	expect(firstConcert.status).toBe("ok");
	const attached = async (id: string) => {
		const instances = await detailed<
			Instance & { inputs?: Record<string, string> }
		>(id, data);
		const path = instances.find((instance) => instance.node === "planner")
			?.inputs?.sightings;
		expect(path).toBeDefined();
		return readFileSync(
			join(data, "maestro/concerts", id, "artifacts", path ?? ""),
			"utf8",
		);
	};
	expect(await attached(firstConcert.id)).toBe("- a.ts · R1 · Drops a name.\n");
	writeFileSync(sightings, "- b.ts · R2 · Drops the result.\n");
	const encore = await call(
		[
			"encore",
			firstConcert.id,
			"Read it anew",
			"--issue",
			"#1 Greet by name\n\nKeep the greeting plain.",
			"--json",
		],
		data,
		env,
	);
	expect(encore.code).toBe(0);
	const nextConcert = JSON.parse(encore.out);
	expect(nextConcert.status).toBe("ok");
	expect(await attached(nextConcert.id)).toBe(
		"- b.ts · R2 · Drops the result.\n",
	);
}, 60_000);

test("triage without --sightings keeps the planner's issue, answers and backlog attachments only", async () => {
	const { node } = await handoffs();
	expect(Object.keys(node("planner")?.config.attachments ?? {}).sort()).toEqual(
		["answers", "backlog", "issue"],
	);
});

const composed = async () =>
	JSON.parse(await maestro(await triage("compose", "--backlog", backlog)));

type TriageNode = {
	id: string;
	config: {
		reply?: Record<string, unknown>;
		out?: Record<string, { file: string; format: string }>;
		relay?: { name: string }[];
		attachments?: Record<string, { type?: string; hint?: string }>;
	};
	literals?: { prompt?: string };
};
type TriageEdge = {
	from: { node: string; port: string };
	to: { node: string; port: string };
};

async function handoffs() {
	const { plan } = await composed();
	const nodes = plan.ir.nodes as TriageNode[];
	const edges = plan.ir.edges as TriageEdge[];
	const node = (id: string) => nodes.find((n) => n.id === id);
	const from = (id: string, port: string) =>
		edges
			.filter((e) => e.to.node === id && e.to.port === port)
			.map((e) => e.from);
	return { node, from };
}

test("the triage seats return typed reply fields instead of JSON outbox files", async () => {
	const { node } = await handoffs();
	for (const [id, field, schema] of [
		["triager", "ruling", Ruling(4).schema],
		["planner", "plan", Proposal.schema],
		["revise", "plan", Proposal.schema],
		["checker", "check", Checked.schema],
	] as const) {
		expect(node(id)?.config.reply?.[field]).toEqual(schema);
		expect(
			Object.values(node(id)?.config.out ?? {}).filter(
				(out) => out.format === "json",
			),
		).toEqual([]);
	}
});

test("the planner and checker receive the scouts' answers as a file attachment", async () => {
	const { node, from } = await handoffs();
	for (const id of ["planner", "checker"]) {
		expect(node(id)?.config.attachments?.answers?.type).toBe("core.markdown");
		expect(from(id, "answers")).toEqual([{ node: "answers", port: "answers" }]);
	}
});

test("the AskedQuestion schema describes itself and each of its fields, nested ones too", () => {
	const missing = (schema: unknown, path: string): string[] => {
		const s = schema as {
			description?: string;
			properties?: Record<string, unknown>;
			items?: unknown;
		};
		return [
			...(s.description ? [] : [path]),
			...Object.entries(s.properties ?? {}).flatMap(([k, v]) =>
				missing(v, `${path}.${k}`),
			),
			...(s.items ? missing(s.items, `${path}[]`) : []),
		];
	};
	expect(missing(AskedQuestion.schema, "Question")).toEqual([]);
});

test("the scouts and the planner are attached the triager's cut of the backlog, never the snapshot", async () => {
	const { plan } = await composed();
	type Node = { id: string; literals?: Record<string, unknown> };
	type Edge = {
		from: { node: string; port: string };
		to: { node: string; port: string };
	};
	const node = (id: string) =>
		(plan.ir.nodes as Node[]).find((n) => n.id === id);
	const source = (plan.ir.edges as Edge[]).find(
		(e) => e.to.node === "triager" && e.to.port === "backlog",
	)?.from.node;
	const snapshot = Object.values(node(source ?? "")?.literals ?? {}).find(
		(v) => typeof v === "object",
	);
	expect(snapshot).toBeDefined();
	for (const id of ["scouts/scout", "planner"]) {
		expect(JSON.stringify(node(id))).not.toContain(JSON.stringify(snapshot));
		const fed = (plan.ir.edges as Edge[]).find(
			(e) => e.to.node === id && e.to.port === "backlog",
		);
		expect(fed?.from).toEqual({ node: "triager", port: "backlog" });
	}
});

test("an encore starts the planner and the checker fresh, and continues the triager and scouts", async () => {
	const { plan } = await composed();
	const encoreOf = (id: string) =>
		(plan.ir.nodes as { id: string; config?: { encore?: boolean } }[]).find(
			(n) => n.id === id,
		)?.config?.encore;
	expect(encoreOf("planner")).toBe(false);
	expect(encoreOf("checker")).toBe(false);
	expect(encoreOf("triager")).toBeUndefined();
	expect(encoreOf("scouts/scout")).toBeUndefined();
});

const duplicateRuling = {
	...planning,
	verdict: "duplicate",
	groups: [],
	duplicateOf: 7,
};
const rulingsOffDuplicate = [
	planning,
	direct,
	{ ...planning, verdict: "needs-info", questions: [askAlone("Who?")] },
];
const rulingsOffDirect = [
	planning,
	duplicateRuling,
	{ ...planning, verdict: "needs-info", questions: [askAlone("Who?")] },
];
const directFields = [
	["what", spec.what],
	["requirements", spec.requirements],
	["proof", ["P one"]],
	["subject", spec.subject],
] as const;

const triages = [
	{
		verdict: "ready-for-agent",
		...medium,
		questions: [],
		spec: { touches: [], ...spec },
	},
	{
		verdict: "needs-approval",
		...medium,
		questions: [],
		spec: { touches: [], ...spec },
	},
	{
		verdict: "needs-info",
		...medium,
		questions: [askAlone("Who?")],
		spec: { touches: [], ...spec },
	},
	{
		verdict: "split",
		...medium,
		questions: [],
		children,
		spec: { touches: [], ...spec },
	},
	{
		verdict: "duplicate",
		...medium,
		questions: [],
		duplicateOf: 7,
		spec: { touches: [], ...spec },
	},
];

const outputs: [string, Type<unknown>, object, boolean][] = [
	["a ready proposal", Proposal, ready, true],
	[
		"a ready proposal whose spec has no decisions",
		Proposal,
		{ ...ready, spec: { ...spec, decisions: undefined } },
		false,
	],
	[
		"a ready proposal whose decision has no points",
		Proposal,
		{ ...ready, spec: { ...spec, decisions: [{ lead: "Name source" }] } },
		false,
	],
	[
		"a split proposal with a spec",
		Proposal,
		{
			...unspecified,
			verdict: "split",
			children: [child],
			spec,
		},
		false,
	],
	[
		"a ready proposal with children",
		Proposal,
		{ ...ready, children: [child] },
		false,
	],
	[
		"a split proposal whose child has a free-text body, not fields",
		Proposal,
		{
			...unspecified,
			verdict: "split",
			children: [{ title: "a", body: "b", dependsOn: [] }],
		},
		false,
	],
	["a planning ruling", Ruling(4), planning, true],
	[
		"a needs-info ruling with ahead",
		Ruling(4),
		{
			...planning,
			verdict: "needs-info",
			questions: [askAlone("Who?")],
			ahead: "Next round: ask where.",
		},
		true,
	],
	...[planning, direct, duplicateRuling].map(
		(ruling): [string, Type<unknown>, object, boolean] => [
			`a ${ruling.verdict} ruling with ahead`,
			Ruling(4),
			{ ...ruling, ahead: "Next round: ask where." },
			false,
		],
	),
	[
		"a needs-info ruling asking with options, a recommendation and context",
		Ruling(4),
		{
			...planning,
			verdict: "needs-info",
			questions: [claiming, askAlone("Who?")],
		},
		true,
	],
	[
		"a needs-info ruling asking an option with no effect",
		Ruling(4),
		{ ...planning, verdict: "needs-info", questions: [effectless] },
		false,
	],
	[
		"a proposal asking an option with no effect",
		Proposal,
		{ ...ready, questions: [effectless] },
		false,
	],
	[
		"a needs-info ruling asking a string",
		Ruling(4),
		{ ...planning, verdict: "needs-info", questions: ["Who?"] },
		false,
	],
	["a duplicate ruling", Ruling(4), duplicateRuling, true],
	...rulingsOffDuplicate.map(
		(ruling): [string, Type<unknown>, object, boolean] => [
			`a ${ruling.verdict} ruling with duplicateOf`,
			Ruling(4),
			{ ...ruling, duplicateOf: 7 },
			false,
		],
	),
	["a direct ruling", Ruling(4), direct, true],
	[
		"a direct ruling with acceptance",
		Ruling(4),
		{ ...direct, acceptance: ["bun test"] },
		false,
	],
	...rulingsOffDirect.flatMap((ruling) =>
		directFields.map(
			([field, value]): [string, Type<unknown>, object, boolean] => [
				`a ${ruling.verdict} ruling with ${field}`,
				Ruling(4),
				{ ...ruling, [field]: value },
				false,
			],
		),
	),
	[
		"a direct ruling with no subject",
		Ruling(4),
		{ ...direct, subject: undefined },
		false,
	],
	[
		"a direct ruling with no requirements",
		Ruling(4),
		{ ...direct, requirements: [] },
		false,
	],
	[
		"a direct ruling with more requirements than a brief holds",
		Ruling(4),
		{ ...direct, requirements: ["R1", "R2", "R3", "R4"] },
		false,
	],
	["a direct ruling with no files", Ruling(4), { ...direct, files: [] }, false],
	[
		"a direct ruling with more files than a direct build takes",
		Ruling(4),
		{ ...direct, files: ["a.ts", "b.ts", "c.ts", "d.ts"] },
		false,
	],
	[
		"a needs-info ruling whose recommendation has no why",
		Ruling(4),
		{
			...planning,
			verdict: "needs-info",
			questions: [{ ...claiming, recommend: { label: "B" } }],
		},
		false,
	],
	[
		"a ready proposal whose spec carries acceptance",
		Proposal,
		{ ...ready, spec: { ...spec, acceptance: ["bun test"] } },
		false,
	],
	[
		"a ready proposal whose spec carries steps",
		Proposal,
		{ ...ready, spec: { ...spec, steps: ["Print it"] } },
		false,
	],
	[
		"a ready proposal with no spec",
		Proposal,
		{ ...unspecified, verdict: "ready-for-agent" },
		false,
	],
	[
		"a split proposal with no children",
		Proposal,
		{ ...unspecified, verdict: "split" },
		false,
	],
	[
		"a split proposal with empty children",
		Proposal,
		{ ...unspecified, verdict: "split", children: [] },
		false,
	],
	[
		"a needs-info proposal",
		Proposal,
		{ ...unspecified, verdict: "needs-info" },
		false,
	],
	[
		"a duplicate ruling with no duplicateOf",
		Ruling(4),
		{ ...planning, verdict: "duplicate" },
		false,
	],
	[
		"a needs-info ruling with no question",
		Ruling(4),
		{ ...planning, verdict: "needs-info" },
		false,
	],
	["a ruling with more groups than maxGroups", Ruling(1), planning, false],
	...[undefined, "run"].map(
		(kind): [string, Type<unknown>, object, boolean] => [
			`a ruling with a group of kind ${kind}`,
			Ruling(4),
			{ ...planning, groups: [{ ...groups[0], kind }] },
			false,
		],
	),
	...triages.map((triage): [string, Type<unknown>, object, boolean] => [
		`a ${triage.verdict} triage`,
		Triage,
		triage,
		true,
	]),
	...triages.map((triage): [string, Type<unknown>, object, boolean] => [
		`a ${triage.verdict} triage with ahead`,
		Triage,
		{ ...triage, ahead: "Next round: ask where." },
		triage.verdict === "needs-info",
	]),
	...triages
		.filter((triage) => triage.verdict !== "duplicate")
		.map((triage): [string, Type<unknown>, object, boolean] => [
			`a ${triage.verdict} triage with duplicateOf`,
			Triage,
			{ ...triage, duplicateOf: 7 },
			false,
		]),
	...triages
		.filter((triage) => triage.verdict !== "split")
		.map((triage): [string, Type<unknown>, object, boolean] => [
			`a ${triage.verdict} triage with children`,
			Triage,
			{ ...triage, children },
			triage.verdict === "needs-info",
		]),
];

test.each(outputs)(
	"readJson of %s takes it: %p",
	async (_, type, value, ok) => {
		const file = join(mkdtempSync(join(scratch, "off-")), "off.json");
		writeFileSync(file, JSON.stringify(value));
		const ctx = { path: (ref: ArtifactRef) => ref.path } as CodeContext;
		const read = await readJson(
			{ file: { path: file, contentHash: "sha256:0" }, schema: type.schema },
			ctx,
		);
		expect("value" in read).toBe(ok);
	},
);

test("compose needs no --backlog from another directory: the example set names a sample beside the composition", async () => {
	const args = (await triage("compose")).map((a) =>
		a === ".maestro/triage.ts" ? join(import.meta.dir, "triage.ts") : a,
	);
	const { code, err } = await call(
		args,
		undefined,
		{},
		join(import.meta.dir, "../packages"),
	);
	expect(err).toBe("");
	expect(code).toBe(0);
});
