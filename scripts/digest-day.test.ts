import { afterAll, beforeAll, expect, test } from "bun:test";
import { join } from "node:path";
import type { Day } from "@maestro/classics";
import { checkDay } from "@maestro/classics/code";
import { shapeOf, transcript } from "@maestro/transcript";
import type { Commit, Merged, Posted } from "../.maestro/forge";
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
	type Recorded,
	type Stored,
} from "./factory/test-support";

const zone = process.env.TZ;
beforeAll(() => {
	process.env.TZ = "Asia/Kolkata";
});
afterAll(() => {
	process.env.TZ = zone;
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

type World = {
	issues?: Stored[];
	comments?: Posted[];
	commits?: Commit[];
	pulls?: Merged[];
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
	concerts = [],
	results = {},
	argv = ["--date", "2030-01-10"],
	now = at(11, "06:00"),
}: World) {
	const { forge } = fakeForge(issues);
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
			commitsSince: async () => commits,
			mergedSince: async () => pulls,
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
		pulls: [merged(30, body, held)],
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
			replied: null,
			sources: [{ url: "https://f/comment/2" }],
		},
		{ name: "Q2", title: "Which day?", options: [], replied: null },
		{
			about: ["#6"],
			title: "Ticket 6",
			at: "2030-01-10T12:00:00+05:30",
			sources: [{ url: "https://f/comment/1" }],
			replied: null,
			options: [
				{ label: "ready-for-agent" },
				{ label: "needs-triage" },
				{ label: "ready-for-human" },
				{ label: "wontfix" },
			],
		},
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
				replied: null,
			}),
		]),
	);
});

const by = (id: number, body: string, author = "ann") =>
	posted(id, 7, body, { author, at: at(10, `13:0${id}`) });

test.each<[string, Posted[], (string | null)[]]>([
	[
		"names one question",
		[by(3, `@${TM} Q2: Monday`)],
		[null, "ann, 2030-01-10T13:03:00+05:30"],
	],
	[
		"names none, without a mention",
		[by(3, "Take the high one.")],
		[null, null],
	],
	[
		"asks something itself",
		[by(3, `@${TM} Q1: what does A cost?`)],
		[null, null],
	],
	[
		"follows an earlier reply",
		[by(3, `@${TM} high`), by(4, `@${TM} low`)],
		Array(2).fill("ann, 2030-01-10T13:04:00+05:30"),
	],
	[
		"has a comment without a mention after it",
		[by(3, `@${TM} high`), by(4, "Thanks.")],
		Array(2).fill("ann, 2030-01-10T13:03:00+05:30"),
	],
	["is older than the question", [by(1, `@${TM} high`)], [null, null]],
	["is the tour manager's", [by(3, "Noted.", TM)], [null, null]],
])(
	"a later comment that %s marks the replied questions",
	async (_, replies, expected) => {
		const { items } = await gather({
			issues: [ticket(7, ["state/needs-info"])],
			comments: [posted(2, 7, asking), ...replies],
		});
		expect(items("waits").map((w) => w.replied)).toEqual(expected);
	},
);

test("a question with a comment that lacks the mention says who commented", async () => {
	const { items } = await gather({
		issues: [ticket(7, ["state/needs-info"])],
		comments: [
			posted(2, 7, asking),
			by(3, "Q1: high"),
			by(4, "Q1: the low one"),
		],
	});
	const [first, second] = items("waits");
	expect(first?.body).toContain("ann, 2030-01-10T13:04:00+05:30");
	expect(first?.body).toContain("@maestro-tm");
	expect(second).not.toHaveProperty("body");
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
	const { items } = await gather({
		issues: [ticket(7, ["state/needs-info"])],
		comments,
	});
	expect(items("waits")).toMatchObject([
		{ title: "Ticket 7", options: [], replied: null },
	]);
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
	"a newer triage whose spec %s leaves the ticket no decision",
	async (_, newer) => {
		const { items } = await gather({
			issues: [ticket(4)],
			concerts: [
				concert("t2", "triage", 4, { settledAt: at(10, "14:00") }),
				concert("t1", "triage", 4),
			],
			results: { t1: triageOf(), t2: triageOf(newer) },
		});
		expect(items("decided")).toEqual([]);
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
	const { code, items, errors } = await gather({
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
	).toEqual(["#4", "#7", "#7"]);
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

test("a read that fails prints no day file and exits 1", async () => {
	const { code, text, errors } = await gather({
		concerts: [concert("t1", "triage", 4)],
	});
	expect({ code, text }).toEqual({ code: 1, text: "" });
	expect(errors).toHaveLength(1);
});
