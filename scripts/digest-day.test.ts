import { afterAll, beforeAll, expect, test } from "bun:test";
import { join } from "node:path";
import type { Day } from "@maestro/classics";
import { checkDay } from "@maestro/classics/code";
import { shapeOf, transcript } from "@maestro/transcript";
import type { Commit, Merged, Posted, Pull } from "../.maestro/forge";
import { call, classics, scratch } from "../.maestro/testing/stub";
import { digestDay } from "./digest-day";
import {
	batchBody,
	commentOf,
	type Data,
	noticeOf,
	parseTriage,
	proposalIssue,
	questionOf,
} from "./factory/route";
import {
	fakeForge,
	fakeMaestro,
	MILESTONE,
	MILESTONE_ID,
	type Recorded,
	type Stored,
} from "./factory/test-support";

const zone = process.env.TZ;
const milestoneKey = "MAESTRO_TM_MILESTONE";
const savedMilestone = process.env[milestoneKey];
beforeAll(() => {
	process.env.TZ = "Asia/Kolkata";
	process.env[milestoneKey] = MILESTONE;
});
afterAll(() => {
	process.env.TZ = zone;
	process.env[milestoneKey] = savedMilestone;
});

const TM = "maestro-tm";
// A time of 2030-01-<day> where the machine is.
const at = (day: number, time = "12:00") =>
	Date.parse(`2030-01-${String(day).padStart(2, "0")}T${time}:00+05:30`);

const ticket = (
	number: number,
	labels: string[] = [],
	over: Partial<Stored> = {},
): Stored => ({
	number,
	title: `Ticket ${number}`,
	body: "",
	labels,
	open: true,
	milestone: MILESTONE_ID,
	comments: [],
	url: `https://f/issues/${number}`,
	...over,
});

const posted = (
	id: number,
	issue: number,
	body: string,
	over: Partial<Posted> = {},
): Posted => ({
	id,
	issue,
	body,
	author: TM,
	at: at(10),
	url: `https://f/comment/${id}`,
	pull: false,
	...over,
});

const commit = (sha: string, message: string, when = at(10)): Commit => ({
	sha,
	message,
	at: when,
	url: `https://f/commit/${sha}`,
});

const merged = (number: number, body: string, commits: Commit[]): Merged => ({
	number,
	body,
	commits,
	at: at(10, "15:00"),
	url: `https://f/pulls/${number}`,
});

const openPull = (number: number, head: string, body: string): Pull => ({
	number,
	head,
	body,
	sha: "a",
	base: "main",
	title: `PR ${number}`,
	additions: 1,
	deletions: 0,
	files: 1,
});

type World = {
	issues?: Stored[];
	comments?: Posted[];
	commits?: Commit[];
	pulls?: Merged[];
	openPulls?: Pull[];
	milestone?: string;
	concerts?: Recorded[];
	results?: Record<string, unknown>;
	argv?: string[];
	now?: number;
};

async function gather({
	issues = [],
	comments = [],
	commits = [],
	pulls = [],
	openPulls = [],
	milestone = MILESTONE,
	concerts = [],
	results = {},
	argv = ["--date", "2030-01-10"],
	now = at(11, "06:00"),
}: World) {
	const { forge } = fakeForge(issues, undefined, [], milestone);
	const outputs = Object.fromEntries(
		Object.entries(results).map(([id, triage]) => [
			id,
			{ status: "ok", outputs: { triage } },
		]),
	);
	const printed: string[] = [];
	const errors: string[] = [];
	const code = await digestDay(argv, {
		forge: {
			...forge,
			login: async () => TM,
			open: async (query) => {
				const open = await forge.open(query);
				return query.milestone === undefined
					? open
					: open.filter(
							(issue) =>
								query.milestone === milestone &&
								issue.milestone === MILESTONE_ID,
						);
			},
			commitsSince: async () => commits,
			mergedSince: async () => pulls,
			pulls: async () => openPulls,
			commentsSince: async (since, issue) =>
				comments.filter(
					(c) => c.at >= since && (issue === undefined || c.issue === issue),
				),
		},
		maestro: fakeMaestro(concerts, outputs, {}).maestro,
		now: () => now,
		out: (line) => printed.push(line),
		err: (line) => errors.push(line),
	});
	const text = printed.join("\n");
	const day: Day | undefined = text ? JSON.parse(text) : undefined;
	const items = <K extends Day["items"][number]["kind"]>(kind: K) =>
		(day?.items ?? []).filter(
			(i): i is Extract<Day["items"][number], { kind: K }> => i.kind === kind,
		);
	return { code, day, items, text, errors };
}

const concert = (
	id: string,
	kind: string,
	issue: number,
	over: Partial<Recorded> = {},
): Recorded => ({
	id,
	status: "ok",
	pack: kind,
	composition: kind,
	tour: `v1.i${issue}`,
	startedAt: at(10),
	settledAt: at(10, "13:00"),
	...over,
});

const triageOf = (over: object = {}) =>
	parseTriage({
		verdict: "ready-for-agent",
		risk: "low",
		reasons: [],
		questions: [],
		spec: {
			what: "w",
			touches: [],
			subject: "s",
			decisions: [{ lead: "One page", points: ["no tabs", "no scroll"] }],
			excluded: [],
		},
		...over,
	});

const asking = questionOf(
	[
		{
			ask: "Which shelf?",
			options: [
				{ label: "A", text: "the high one", effect: "the sill stays clear" },
				{ label: "B", text: "the low one" },
			],
			recommend: { label: "A", why: "out of reach" },
			context: [],
		},
		{ ask: "Which day?", options: [], context: [] },
	],
	"Reply by comment.",
);

const spec = (data: Data, state: "needs-info" | "needs-approval") =>
	commentOf(data, state, TM);

async function accepted(text: string, day: Day) {
	const path = join(scratch, "day.json");
	await Bun.write(path, text);
	const composed = await call([
		"compose",
		"classics.digest",
		"--day",
		path,
		"-c",
		`packs=[${await classics}]`,
		"-c",
		"profiles.classics/agent.runtime={harness: stub, model: m}",
	]);
	return { composed, faults: checkDay({ day }) };
}

test("a day holds what landed, moved, was decided and waits, in a file classics.digest accepts", async () => {
	const body = batchBody(
		new Map(
			[4, 5].map((n) => [
				n,
				{
					draft: false,
					text: `**Before:** ${n} failed.\n**After:** ${n} holds.\n\nCloses #${n}`,
				},
			]),
		),
		[4, 5],
	);
	const held = [
		commit("b".repeat(40), "feat: five\n\nRefs: #5\nCloses #5", at(9, "11:00")),
		commit("a".repeat(40), "feat: four\n\nRefs: #4", at(9, "10:00")),
	];
	const { code, day, items, text, errors } = await gather({
		issues: [
			ticket(4, ["area/cli", "area/sdk"]),
			ticket(5, ["state/in-review"]),
			ticket(6, ["state/needs-approval"], {
				comments: [],
			}),
			ticket(7, ["state/needs-info", "area/factory"]),
			ticket(8, ["state/done"], { open: false, closed: at(10) }),
		],
		commits: [
			...held,
			commit("c".repeat(40), "fix: by hand", at(10, "09:00")),
			commit("d".repeat(40), "fix: older", at(9)),
		],
		pulls: [merged(30, body.replaceAll("\n", "\r\n"), held)],
		comments: [
			posted(9, 4, spec({ result: triageOf(), version: 1 }, "needs-approval"), {
				at: at(9),
			}),
			posted(
				10,
				4,
				"<!-- maestro-decision -->\n**Decided:** older\n**Undo:** none",
				{ author: "forge-bot", at: at(11) },
			),
			posted(1, 6, spec({ result: triageOf(), version: 1 }, "needs-approval")),
			posted(2, 7, asking),
			posted(
				3,
				4,
				"<!-- maestro-decision -->\n**Decided:** keep it\n**Undo:** a revert",
				{ author: "forge-bot" },
			),
			posted(
				4,
				30,
				"<!-- maestro-decision -->\n**Decided:** on a PR\n**Undo:** none",
				{ author: "forge-bot", pull: true },
			),
		],
		concerts: [
			concert("s1", "slice", 5, { workMs: 5_400_000 }),
			concert("t1", "triage", 4, { workMs: 1_800_000 }),
			concert("s2", "slice", 8),
			concert("m1", "masterclass", 0, { tour: "v1.masterclass" }),
			concert("t0", "triage", 5, { startedAt: at(9) }),
			concert("t2", "triage", 9, { settledAt: at(11) }),
			concert("t3", "triage", 7, { startedAt: at(9), status: "failed" }),
		],
		results: {
			t1: triageOf(),
			t0: triageOf({ verdict: "needs-approval" }),
			t2: triageOf(),
			t3: triageOf(),
		},
	});
	expect({ code, errors }).toEqual({ code: 0, errors: [] });
	expect(day).toMatchObject({
		project: "maestro",
		date: "2030-01-10",
		asOf: "2030-01-11T06:00:00+05:30",
		mention: "@maestro-tm",
		foot: "5 factory concerts started, 2.0 hours of work",
	});
	expect(items("shipped")).toMatchObject([
		{
			title: "fix: by hand",
			at: "2030-01-10T09:00:00+05:30",
			about: [],
			sources: [
				{ label: "cccccccccccc", url: `https://f/commit/${"c".repeat(40)}` },
			],
		},
		{
			title: "feat: four",
			at: "2030-01-10T15:00:00+05:30",
			about: ["#4"],
			group: "cli",
			was: "4 failed.",
			now: "4 holds.",
			sources: [
				{ label: "PR #30", url: "https://f/pulls/30" },
				{ label: "#4", url: "https://f/issues/4" },
			],
		},
		{ title: "feat: five", about: ["#5"], was: "5 failed.", now: "5 holds." },
	]);
	expect(items("moved")).toMatchObject([
		{ title: "Ticket 5", about: ["#5"], state: "in-review" },
		{
			title: "Ticket 7",
			about: ["#7"],
			state: "needs-info",
			at: "2030-01-09T12:00:00+05:30",
		},
	]);
	expect(items("decided")).toMatchObject([
		{
			title: "keep it",
			undo: "a revert",
			about: ["#4"],
			sources: [{ url: "https://f/comment/3" }],
		},
		{
			title: "on a PR",
			about: [],
			sources: [{ label: "PR #30 comment" }],
		},
		{
			title: "One page",
			body: "no tabs\nno scroll",
			about: ["#4"],
			sources: [{ label: "#4 spec", url: "https://f/comment/9" }],
		},
	]);
	expect(items("decided")[2]).not.toHaveProperty("undo");
	expect(items("waits")).toMatchObject([
		{
			about: ["#7"],
			name: "Q1",
			title: "Which shelf?",
			group: "factory",
			options: [
				{ label: "A", text: "the high one", effect: "the sill stays clear" },
				{ label: "B", text: "the low one" },
			],
			recommend: { label: "A", why: "out of reach" },
			sources: [{ url: "https://f/comment/2" }],
		},
		{ name: "Q2", title: "Which day?", options: [] },
		{
			about: ["#6"],
			title: "Ticket 6",
			at: "2030-01-10T12:00:00+05:30",
			sources: [{ url: "https://f/comment/1" }],
			options: [
				{ label: "ready-for-agent" },
				{ label: "needs-triage" },
				{ label: "ready-for-human" },
				{ label: "wontfix" },
			],
		},
	]);
	// No open PR holds #5.
	expect(items("pending")).toMatchObject([
		{ about: ["#5"], sources: [{ url: "https://f/issues/5" }] },
	]);
	const { composed, faults } = await accepted(text, day as Day);
	expect(composed.code, composed.err).toBe(0);
	expect(faults).toMatchObject({ busy: true });
});

test("a direct push still cites its changeset when its referenced ticket is missing", async () => {
	const { code, items } = await gather({
		commits: [commit("a1b2c3", "fix: repair the dome\n\nRefs: #999")],
	});
	expect(code).toBe(0);
	expect(items("shipped")).toEqual(
		expect.arrayContaining([
			expect.objectContaining({
				title: "fix: repair the dome",
				sources: expect.arrayContaining([
					expect.objectContaining({ url: "https://f/commit/a1b2c3" }),
				]),
			}),
		]),
	);
});

test("a commit that names no ticket is about those its PR closes", async () => {
	const pulls = [
		merged(30, "Closes #4 · relates to #9\nRefs: #8", [commit("a", "feat: x")]),
		merged(31, "No ticket.", [commit("b", "feat: y")]),
	];
	const { items } = await gather({ pulls });
	expect(items("shipped")).toMatchObject([
		{ about: ["#4"] },
		{ about: [], sources: [{ label: "PR #31" }] },
	]);
	expect(items("shipped")[1]).not.toHaveProperty("was");
	expect(items("shipped")[1]?.sources).toHaveLength(1);
});

test("a commit two PRs hold landed at the first merge, and one in a batch that names no ticket has no wording", async () => {
	const twice = commit("a", "feat: x");
	const section = (n: number) => ({
		draft: false,
		text: `**Before:** ${n} failed.\n**After:** ${n} holds.\n\nCloses #${n}`,
	});
	const body = batchBody(
		new Map([
			[4, section(4)],
			[5, section(5)],
		]),
		[4, 5],
	);
	const { items } = await gather({
		issues: [ticket(4), ticket(5, ["area/sdk"])],
		pulls: [
			{ ...merged(31, "", [twice]), at: at(10, "16:00") },
			merged(30, body, [twice, commit("b", "feat: y\n\nRefs: #9")]),
		],
	});
	expect(items("shipped")[0]).toMatchObject({
		at: "2030-01-10T15:00:00+05:30",
		about: ["#4", "#5"],
		group: "sdk",
	});
	expect(items("shipped")[0]).not.toHaveProperty("was");
});

test("several pairs give one line each", async () => {
	const pair = (n: number) =>
		`**Before:** ${n} failed.\n**After:** ${n} holds.`;
	const pulls = [merged(30, `${pair(1)}\n\n${pair(2)}`, [commit("a", "x")])];
	const { items } = await gather({ pulls });
	expect(items("shipped")).toMatchObject([
		{ was: "1 failed.\n2 failed.", now: "1 holds.\n2 holds." },
	]);
});

test("a forge question saved with CRLF still waits with its recommendation", async () => {
	const { items } = await gather({
		issues: [ticket(7, ["state/needs-info"])],
		comments: [posted(2, 7, asking.replaceAll("\n", "\r\n"))],
	});
	expect(items("waits")).toEqual(
		expect.arrayContaining([
			expect.objectContaining({
				title: "Which shelf?",
				recommend: { label: "A", why: "out of reach" },
			}),
		]),
	);
});

const by = (id: number, body: string, author = "ann") =>
	posted(id, 7, body, { author, at: at(10, `13:0${id}`) });

test("questions stay open after comments the tour manager has not read past", async () => {
	const { items } = await gather({
		issues: [ticket(7, ["state/needs-info"])],
		comments: [posted(2, 7, asking), by(3, `@${TM} Q2: Monday`)],
	});
	expect(items("waits")).toMatchObject([
		{ name: "Q1", title: "Which shelf?" },
		{ name: "Q2", title: "Which day?" },
	]);
	expect(items("waits").filter((item) => "replied" in item)).toEqual([]);
});

test.each<[string, Posted[]]>([
	["has no question comment", []],
	[
		"has only a notice",
		[posted(2, 7, noticeOf("The spec is stale.", "the next tick builds it."))],
	],
	[
		"has a question the tour manager read past",
		[posted(1, 7, spec({ read: 5 }, "needs-info")), posted(2, 7, asking)],
	],
])("a needs-info ticket that %s waits under its title", async (_, comments) => {
	const { day, items } = await gather({
		issues: [ticket(7, ["state/needs-info"])],
		comments,
	});
	expect(items("waits")).toEqual([]);
	expect(day?.items).toContainEqual(
		expect.objectContaining({ kind: "pending", title: "Ticket 7" }),
	);
});

test("the newest question comment of the tour manager waits, a later notice aside", async () => {
	const order = questionOf(
		[
			{
				ask: "Which order?",
				options: [],
				recommend: { label: "A", why: "w" },
				context: [],
			},
		],
		"Reply by comment.",
	);
	const { items } = await gather({
		issues: [ticket(7, ["state/needs-info"])],
		comments: [
			posted(2, 7, asking),
			posted(3, 7, order),
			posted(4, 7, noticeOf("The spec is stale.", "the next tick builds it.")),
			posted(5, 7, asking, { author: "ann" }),
		],
	});
	expect(items("waits").map((w) => w.title)).toEqual(["Which order?"]);
	expect(items("waits")[0]).not.toHaveProperty("recommend");
});

test("a proposal waits with the moves its issue shows, and one concert is counted as one", async () => {
	const { body } = proposalIssue({
		title: "t",
		target: "x",
		body: "b",
		concerts: [],
		lessons: [],
		after: [],
	});
	const { day, items } = await gather({
		issues: [ticket(6, ["state/needs-approval"], { body })],
		concerts: [concert("s1", "slice", 6)],
	});
	expect(items("waits")).toMatchObject([
		{
			at: null,
			options: [{ label: "needs-triage" }, { label: "wontfix" }],
			sources: [{ url: "https://f/issues/6" }],
		},
	]);
	expect(day?.foot).toBe("1 factory concert started, 0.0 hours of work");
});

test("a question the tick marked as read up to itself still waits", async () => {
	const { items } = await gather({
		issues: [ticket(7, ["state/needs-info"])],
		comments: [
			posted(1, 7, spec({ read: 2 }, "needs-info")),
			posted(2, 7, asking),
		],
	});
	expect(items("waits").map((w) => w.name)).toEqual(["Q1", "Q2"]);
});

test.each<[string, object, Partial<Recorded>]>([
	["waits for approval", { verdict: "needs-approval" }, {}],
	["keeps an earlier spec", { kept: true }, {}],
])(
	"a ready spec's decision still shows when a newer triage %s",
	async (_, newer) => {
		const { items } = await gather({
			issues: [ticket(4)],
			concerts: [
				concert("t2", "triage", 4, { settledAt: at(10, "14:00") }),
				concert("t1", "triage", 4),
			],
			results: { t1: triageOf(), t2: triageOf(newer) },
		});
		expect(items("decided")).toMatchObject([
			{ title: "One page", body: "no tabs\nno scroll", about: ["#4"] },
		]);
	},
);

const rewritten = triageOf({
	spec: {
		...triageOf().spec,
		decisions: [{ lead: "One page", points: ["tabs"] }],
	},
});
test.each<[string, Posted[]]>([
	["is not written yet", []],
	[
		"has since been rewritten",
		[posted(9, 4, spec({ result: rewritten, version: 2 }, "needs-approval"))],
	],
])(
	"a decision whose spec comment %s links its ticket and names its concert",
	async (_, comments) => {
		const { items } = await gather({
			issues: [ticket(4)],
			comments,
			concerts: [concert("t1", "triage", 4)],
			results: { t1: triageOf() },
		});
		expect(items("decided").map((d) => d.sources)).toEqual([
			[
				{ label: "#4", url: "https://f/issues/4" },
				{ label: "triage concert `t1`" },
			],
		]);
	},
);

test("a decision with neither a spec comment nor a ticket is left out", async () => {
	const { code, items } = await gather({
		concerts: [concert("t1", "triage", 4)],
		results: { t1: triageOf() },
	});
	expect({ code, decided: items("decided") }).toEqual({ code: 0, decided: [] });
});

test("a marker that lacks a line gives no item and names its comment, and another account's marks nothing", async () => {
	const marker = "<!-- maestro-decision -->\n**Decided:** keep it";
	const { items, errors } = await gather({
		comments: [
			posted(3, 4, marker, { author: "forge-bot" }),
			posted(4, 4, `${marker}\n**Undo:** none`),
		],
	});
	expect(items("decided")).toEqual([]);
	expect(errors).toEqual([expect.stringContaining("https://f/comment/3")]);
});

test("a day runs from midnight to midnight where the machine is, whatever its clock does", async () => {
	process.env.TZ = "America/New_York";
	try {
		const { items } = await gather({
			argv: ["--date", "2030-11-03"],
			commits: [
				commit("a", "first", Date.parse("2030-11-03T00:00:00-04:00")),
				commit("b", "last hour", Date.parse("2030-11-03T23:30:00-05:00")),
				commit("c", "next day", Date.parse("2030-11-04T00:00:00-05:00")),
			],
		});
		expect(items("shipped").map((i) => i.at)).toEqual([
			"2030-11-03T00:00:00-04:00",
			"2030-11-03T23:30:00-05:00",
		]);
	} finally {
		process.env.TZ = "Asia/Kolkata";
	}
});

test("with no date the gatherer takes the day before today", async () => {
	const { day } = await gather({ argv: [], now: at(11, "00:30") });
	expect(day?.date).toBe("2030-01-10");
});

test.each(["2030-02-30", "tomorrow"])(
	"%s is no date: exit 2, naming it",
	async (bad) => {
		const { code, text, errors } = await gather({ argv: ["--date", bad] });
		expect({ code, text }).toEqual({ code: 2, text: "" });
		expect(errors.join()).toContain(bad);
	},
);

// Triage wrote such a split before its children had specs.
const outdated = {
	...triageOf(),
	children: [{ title: "Rig", body: "Mend it" }],
};

test("a ticket whose spec comment cannot be read waits under its title, and the rest of the day stands", async () => {
	const broken = `<!-- maestro-tm-data ${JSON.stringify({ result: outdated })} -->`;
	const { code, day, items, errors } = await gather({
		issues: [ticket(4, ["state/needs-info"]), ticket(7, ["state/needs-info"])],
		comments: [
			posted(1, 4, `<!-- maestro-tm -->\n\n${broken}`),
			posted(2, 7, asking),
		],
	});
	expect(code).toBe(0);
	expect(
		items("waits")
			.map((w) => w.about[0])
			.sort(),
	).toEqual(["#7", "#7"]);
	expect(day?.items).toContainEqual(
		expect.objectContaining({ kind: "pending", about: ["#4"] }),
	);
	expect(errors.join()).toContain("#4");
});

test("a triage whose result cannot be read costs only its own decisions", async () => {
	const { code, items, errors } = await gather({
		issues: [ticket(4), ticket(5)],
		concerts: [concert("t1", "triage", 4), concert("t2", "triage", 5)],
		results: { t1: outdated, t2: triageOf() },
	});
	expect(code).toBe(0);
	expect(new Set(items("decided").map((d) => d.about[0]))).toEqual(
		new Set(["#5"]),
	);
	expect(errors.join()).toContain("t1");
});

test("the gatherer prints a day file, or says why it cannot", async () => {
	const command = "bun scripts/digest-day.ts";
	const { day } = await gather({
		issues: [ticket(7, ["state/needs-info", "area/factory"])],
		comments: [posted(2, 7, asking)],
		commits: [commit("a1b2c3", "fix: repair the dome\n\nRefs: #7")],
	});
	const refused = async (date: string) => ({
		name: `${command} --date ${date}`,
		columns: 120,
		shown: (await gather({ argv: ["--date", date] })).errors.join("\n"),
	});
	const unknown = await gather({ argv: ["--day", "2030-01-10"] });
	await transcript(new URL("./transcripts/digest-day.txt", import.meta.url), [
		{
			name: `the shape of ${command} --date 2030-01-10`,
			columns: 120,
			shown: shapeOf(day).join("\n"),
		},
		await refused("2030-02-30"),
		{
			name: `${command} --day 2030-01-10`,
			columns: 120,
			shown: unknown.errors.join("\n"),
		},
	]);
});

test("the flag overrides the milestone setting and only its open tickets wait", async () => {
	const { code, items } = await gather({
		argv: ["--date", "2030-01-10", "--milestone", "chosen"],
		milestone: "chosen",
		issues: [
			ticket(4, ["state/needs-approval"]),
			ticket(5, ["state/needs-approval"], { milestone: 99 }),
			ticket(6, ["state/needs-approval"], { open: false }),
		],
		concerts: [concert("s5", "slice", 5)],
	});
	expect(code).toBe(0);
	expect(items("waits").map((item) => item.about)).toEqual([["#4"]]);
	expect(items("moved").map((item) => item.about)).toEqual([["#5"]]);
});

test("an unset or unknown milestone refuses the day and names the fault", async () => {
	const unknown = await gather({ argv: ["--milestone", "does-not-exist"] });
	delete process.env[milestoneKey];
	try {
		const unset = await gather({});
		expect({ code: unset.code, text: unset.text }).toEqual({
			code: 1,
			text: "",
		});
		expect(unset.errors.join("\n")).toContain(milestoneKey);
	} finally {
		process.env[milestoneKey] = MILESTONE;
	}
	expect({ code: unknown.code, text: unknown.text }).toEqual({
		code: 1,
		text: "",
	});
	expect(unknown.errors.join("\n")).toContain("does-not-exist");
});

test("a concert that settles after midnight moves its open ticket on both days", async () => {
	const world = {
		issues: [
			ticket(5, ["state/in-progress"]),
			ticket(6, ["state/in-progress"], { open: false, closed: at(11) }),
		],
		concerts: [
			concert("s6", "slice", 6, { settledAt: at(11) }),
			concert("s5", "slice", 5, {
				startedAt: at(10, "23:58"),
				settledAt: at(11, "01:00"),
			}),
		],
	};
	for (const date of ["2030-01-10", "2030-01-11"]) {
		const { items } = await gather({
			...world,
			argv: ["--date", date],
			now: at(12),
		});
		expect(items("moved")).toMatchObject([
			{ about: ["#5"], at: "2030-01-10T23:58:00+05:30" },
		]);
	}
});

test("two new ready specs keep distinct decisions without repeating a shared decision", async () => {
	const spec = triageOf().spec;
	const shared = { lead: "One page", points: ["no tabs", "no scroll"] };
	const { items } = await gather({
		issues: [ticket(4)],
		concerts: [
			concert("t2", "triage", 4, { settledAt: at(10, "14:00") }),
			concert("t1", "triage", 4),
		],
		results: {
			t1: triageOf({
				spec: {
					...spec,
					decisions: [shared, { lead: "Keep the map", points: ["one legend"] }],
				},
			}),
			t2: triageOf({
				spec: {
					...spec,
					decisions: [shared, { lead: "Keep the index", points: ["one link"] }],
				},
			}),
		},
	});
	expect(items("decided")).toMatchObject([
		{
			title: "One page",
			at: "2030-01-10T14:00:00+05:30",
			sources: [{ label: "#4" }, { label: "triage concert `t2`" }],
		},
		{ title: "Keep the map", at: "2030-01-10T13:00:00+05:30" },
		{ title: "Keep the index", at: "2030-01-10T14:00:00+05:30" },
	]);
});

test("the same words on another ticket, or other points under one title, are decisions of their own", async () => {
	const { items } = await gather({
		issues: [ticket(4), ticket(5)],
		concerts: [
			concert("t1", "triage", 4),
			concert("t2", "triage", 4, { settledAt: at(10, "14:00") }),
			concert("t3", "triage", 5, { settledAt: at(10, "15:00") }),
		],
		results: { t1: triageOf(), t2: rewritten, t3: triageOf() },
	});
	expect(items("decided")).toMatchObject([
		{ about: ["#4"], body: "no tabs\nno scroll" },
		{ about: ["#4"], body: "tabs" },
		{ about: ["#5"], body: "no tabs\nno scroll" },
	]);
});

test.each<[string, object, Partial<Recorded>]>([
	["keeps the spec of an earlier day", { kept: true }, {}],
	["settles on the next day", {}, { settledAt: at(11) }],
])("a triage that %s decides nothing on the date", async (_, ruling, over) => {
	const { items } = await gather({
		issues: [ticket(4)],
		concerts: [concert("t1", "triage", 4, over)],
		results: { t1: triageOf(ruling) },
	});
	expect(items("decided")).toEqual([]);
});

test("a PR that does not merge itself leaves its in-review ticket pending", async () => {
	for (const risk of ["medium", "high", "low"]) {
		const body = spec(
			{ result: triageOf({ risk }), version: 1 },
			"needs-approval",
		);
		const record = posted(1, 6, body);
		const { day, items } = await gather({
			issues: [
				ticket(6, ["state/in-review", `risk/${risk}`], { comments: [record] }),
			],
			comments: [record],
			openPulls: [openPull(20, "maestro-tm/i6", "Closes #6")],
		});
		expect(items("waits")).toEqual([]);
		const pending = day?.items.filter((item) =>
			Object.is(item.kind, "pending"),
		);
		expect(pending).toMatchObject(
			risk === "low"
				? []
				: [{ about: ["#6"], body: expect.stringContaining("#20") }],
		);
	}
});

test.each<[string, string, string]>([
	[
		"another change of its PR is of medium risk",
		spec({ result: triageOf(), version: 1 }, "needs-approval"),
		spec(
			{ result: triageOf({ risk: "medium" }), version: 1 },
			"needs-approval",
		),
	],
	[
		"its record cannot be read",
		'<!-- maestro-tm -->\n\n<!-- maestro-tm-data {"result":7} -->',
		spec({ result: triageOf(), version: 1 }, "needs-approval"),
	],
])(
	"an in-review ticket of low risk is pending when %s",
	async (_, own, other) => {
		const section = (n: number) => ({ draft: false, text: `Closes #${n}` });
		const { code, items } = await gather({
			issues: [
				ticket(4, ["state/in-review", "risk/low"], {
					comments: [posted(1, 4, own)],
				}),
				ticket(5, [], { comments: [posted(2, 5, other)] }),
			],
			openPulls: [
				openPull(
					31,
					"maestro-tm/i3",
					batchBody(
						new Map([
							[4, section(4)],
							[5, section(5)],
						]),
						[4, 5],
					),
				),
			],
		});
		expect(code).toBe(0);
		expect(items("pending")).toMatchObject([
			{ about: ["#4"], body: expect.stringContaining("#31") },
		]);
	},
);

test("a read that fails prints no day file and exits 1", async () => {
	const { code, text, errors } = await gather({
		concerts: [concert("t1", "triage", 4)],
	});
	expect({ code, text }).toEqual({ code: 1, text: "" });
	expect(errors).toHaveLength(1);
});
