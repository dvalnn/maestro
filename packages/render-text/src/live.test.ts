import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { styleText } from "node:util";
import type { ConcertEvent, EventBody, Ir } from "@maestro/ir";
import { transcript } from "@maestro/transcript";
import { END_S, MID_S, PANEL_IR, panelEvents } from "./fixtures/panel";
import {
	agentsOf,
	agentText,
	closingBlock,
	cutTo,
	eventLine,
	frame,
	headBlock,
	inGraphOrder,
	painted,
	seen,
	shortId,
	shortIds,
	stateWord,
	timeCell,
	type View,
	wrapText,
} from "./live";
import { WIDE_GAP } from "./tree";

const GOLDEN = "fanout-fanin-loop";
const ir: Ir = structuredClone(
	(await import(`@maestro/ir/plans/${GOLDEN}`)).default.ir,
);

const START = 1_792_285_440_000;
const CONCERT = "01a154df-b99f-72ca-8f73-b1fc195571b6";
const ESC = "\u001b";
const SGR = {
	green: `${ESC}[32m`,
	red: `${ESC}[31m`,
	dim: `${ESC}[2m`,
	bold: `${ESC}[1m`,
	plain: `${ESC}[22m`,
};

const eventsOf = (
	list: readonly [
		node: string,
		expansion: string,
		ms: number,
		body: EventBody,
	][],
): ConcertEvent[] =>
	list.map(([node, expansion, ms, body], i) => ({
		seq: i + 1,
		at: START + ms,
		node,
		expansion,
		...body,
	}));

const TOOL = { kind: "tool", name: "bash", input: { command: "ls" } };

const EVENTS = eventsOf([
	["topics", "", 0, { type: "running" }],
	["topics/draft", "[c]", 100, { type: "running" }],
	["topics/draft", "[a]", 200, { type: "running" }],
	["topics/draft", "[b]", 300, { type: "running" }],
	[
		"topics/draft",
		"[b]",
		400,
		{ type: "settled", outcome: "failed", reason: "early" },
	],
	[
		"topics/draft",
		"[c]",
		500,
		{ type: "settled", outcome: "failed", reason: "flaky" },
	],
	["topics/draft", "[a]", 3_300, { type: "settled", outcome: "ok" }],
	["topics/draft", "[b]", 2_000, { type: "running" }],
	["topics/draft", "[b]", 2_100, { type: "progress", event: TOOL }],
	["topics/draft", "[b]", 2_200, { type: "log", line: "noise" }],
	["topics", "", 12_000, { type: "settled", outcome: "ok" }],
	["best", "", 12_100, { type: "reused" }],
]);

const VIEW: View = {
	concert: {
		id: CONCERT,
		label: "fixtures.fanout-fanin-loop",
		title: "greeting",
		status: "running",
		unique: 3,
		startedAt: START,
		times: { elapsedMs: 64_000 },
	},
	tokens: 0,
	now: START + 64_000,
	color: false,
	columns: 200,
	rows: 50,
};

const drawn = (view: Partial<View> = {}) =>
	frame(ir, seen(new Map(), EVENTS), { ...VIEW, ...view }, new Map());

describe("headBlock", () => {
	test("colors its lines when color is on", () => {
		const view = { ...VIEW, color: true };
		const head = headBlock(ir, seen(new Map(), EVENTS), view);
		expect(head).not.toBe(headBlock(ir, seen(new Map(), EVENTS), VIEW));
		expect(head).toContain("\u001b[");
	});

	test("draws the first three lines of the frame, each cut to the columns", () => {
		const view = { ...VIEW, columns: 30 };
		const whole = frame(ir, seen(new Map(), EVENTS), view, new Map());
		const head = headBlock(ir, seen(new Map(), EVENTS), view);
		expect(head.split("\n")).toHaveLength(3);
		expect(head).toBe(whole.split("\n").slice(0, 3).join("\n"));
	});
});

const CUT = "Full outputs: maestro wait kswoykny --json | jq .outputs";

describe("wrapText", () => {
	test("keeps a joined emoji whole at its exact width", () => {
		expect(wrapText("👩‍💻", 2)).toEqual(["👩‍💻"]);
		expect(wrapText("a👩‍💻b", 3)).toEqual(["a👩‍💻", "b"]);
	});

	test("returns rows at widths one and zero, overrunning for a wide cluster and dropping break spaces", () => {
		const module = new URL("./live.ts", import.meta.url).href;
		const result = spawnSync(
			process.execPath,
			[
				"-e",
				`import { wrapText } from ${JSON.stringify(module)};
console.log(JSON.stringify([wrapText("漢字 abc", 1), wrapText("a b", 0)]));`,
			],
			{ encoding: "utf8", timeout: 5000 },
		);
		expect(result.status).toBe(0);
		expect(result.stdout).toBe('[["漢","字","a","b","c"],["a","b"]]\n');
	});
});

describe("cutTo", () => {
	test("cuts beside a joined emoji without splitting it", () => {
		expect(cutTo("👩‍💻yz", 3)).toBe("👩‍💻…");
		expect(cutTo("👩‍💻yz", 2)).toBe("…");
	});
});

describe("painted", () => {
	test("keeps a line with a joined emoji whole at its terminal width", () => {
		expect(painted([["/home/🧑‍💻/config.yaml"]], false, 20)).toBe(
			"/home/🧑‍💻/config.yaml",
		);
	});

	test("counts a joined emoji as two cells when cutting a styled segment", () => {
		expect(painted([["👩‍💻yz", "yellow"]], true, 3)).toBe(
			styleText("yellow", "👩‍💻y", { validateStream: false }),
		);
	});
});

describe("cutting styled text", () => {
	test("cutTo counts visible cells and keeps whole SGR codes only before kept characters", () => {
		const text = `${ESC}[2mab${ESC}[31mcd${ESC}[39m${ESC}[1mef${ESC}[22m`;
		expect(cutTo(text, 4)).toBe(`${ESC}[2mab${ESC}[31mc…${ESC}[0m`);
		expect(cutTo(`${ESC}[2mabc${ESC}[31mdef`, 4)).toBe(
			`${ESC}[2mabc…${ESC}[0m`,
		);
		expect(cutTo(`${ESC}[1mAB${ESC}[0m`, 1)).toBe(`…${ESC}[0m`);
		expect(cutTo(`${ESC}[31m👩‍💻${ESC}[39myz`, 3)).toBe(
			`${ESC}[31m👩‍💻…${ESC}[0m`,
		);
		expect(cutTo(`${ESC}[2mabcdefgh${ESC}[22m tail`, 6)).toBe(
			`${ESC}[2mabcde…${ESC}[0m`,
		);
	});

	test("cutTo resets after the ellipsis even when the style closed before the cut", () => {
		expect(cutTo(`${ESC}[2mab${ESC}[22mcdef`, 5)).toBe(
			`${ESC}[2mab${ESC}[22mcd…${ESC}[0m`,
		);
		expect(cutTo(`abcdef${ESC}[31mgh`, 4)).toBe(`abc…${ESC}[0m`);
	});

	test("cutTo keeps a colon-form SGR code whole", () => {
		const code = `${ESC}[38:2::255:0:0m`;
		expect(cutTo(`${code}abcdef${ESC}[39m`, 4)).toBe(`${code}abc…${ESC}[0m`);
	});

	test("painted closes a style an earlier segment opened when a later plain segment is cut", () => {
		expect(painted([[`${ESC}[31mabc`], ["def"]], false, 4)).toBe(
			`${ESC}[31mabcd${ESC}[0m`,
		);
	});

	test("painted closes a cut segment that holds SGR codes", () => {
		expect(painted([[`${ESC}[2mabcdef${ESC}[22m`]], false, 3)).toBe(
			`${ESC}[2mabc${ESC}[0m`,
		);
	});

	test("painted drops later segments after a cut", () => {
		expect(painted([["abcdef"], [`${ESC}[31m`], ["later"]], false, 3)).toBe(
			"abc",
		);
	});
});

describe("frame", () => {
	test("fits every line to its terminal at any width, a wide footer of tokens too", () => {
		const concert = { ...VIEW.concert, title: "a very long concert title" };
		const overwide: { columns: number; line: string }[] = [];
		for (let columns = 2; columns <= 120; columns++)
			for (const line of drawn({ columns, concert, tokens: 39_300 }).split(
				"\n",
			))
				if (Bun.stringWidth(line) >= columns) overwide.push({ columns, line });
		expect(overwide).toEqual([]);
	});

	test("draws a header, `now` and `last`, the authored rows with a parMap body aggregated, and a footer of counts", async () => {
		const long = { ...VIEW.concert, title: "a very long concert title" };
		const waited = {
			...VIEW.concert,
			times: {
				elapsedMs: 44_520_000,
				split: { heldMs: 32_400_000, stoppedMs: 8_400_000 },
			},
		};
		const views: [name: string, view: Partial<View> & { columns: number }][] = [
			["100 columns", { columns: 100 }],
			[
				"100 columns, a newline in the label",
				{
					columns: 100,
					concert: { ...VIEW.concert, label: "first\nsecond" },
				},
			],
			["68 columns", { columns: 68 }],
			["40 columns, a long title", { columns: 40, concert: long }],
			["33 columns", { columns: 33 }],
			["32 columns", { columns: 32 }],
			["30 columns", { columns: 30 }],
			["29 columns", { columns: 29 }],
			["19 columns", { columns: 19 }],
			["100 columns, held and stopped", { columns: 100, concert: waited }],
			["40 columns, held and stopped", { columns: 40, concert: waited }],
			["21 columns and 3 rows", { columns: 21, rows: 3 }],
			[
				"100 columns, failed, with tokens",
				{
					columns: 100,
					concert: {
						...VIEW.concert,
						status: "failed",
						times: { elapsedMs: 4_500 },
					},
					tokens: 39_300,
				},
			],
		];
		await transcript(
			new URL("./transcripts/watch-frame.txt", import.meta.url),
			views.map(([name, view]) => ({
				name: `watch, ${name}`,
				columns: view.columns,
				shown: drawn({ ...view, color: true }),
			})),
		);
		expect(drawn()).not.toContain(ESC);
	});

	test("draws a container row's token total weighed once from its summed metrics", async () => {
		const record = (expansion: string, stale = false) => ({
			node: "topics/draft",
			expansion,
			metrics: { tokens_cache_read: 4 },
			stale,
		});
		const agents = agentsOf([
			record("[a]"),
			record("[b]"),
			{ ...record("[c]", true), metrics: { tokens_in: 9_000 } },
		]);
		await transcript(
			new URL("./transcripts/watch-group-tokens.txt", import.meta.url),
			[
				{
					name: "watch, two instances of 4 cache-read tokens each",
					columns: 100,
					shown: frame(
						ir,
						seen(new Map(), EVENTS),
						{ ...VIEW, columns: 100, color: true },
						agents,
					),
				},
			],
		);
	});

	test("shows the short id at least 8 letters, its unique part bold and the rest dim", () => {
		const header = drawn({ color: true }).split("\n")[0];
		expect(header).toContain(
			`${SGR.bold}ksw${SGR.plain}${SGR.dim}oykny${SGR.plain}`,
		);
		expect(header).not.toContain("quus");
		const long = drawn({ concert: { ...VIEW.concert, unique: 10 } });
		expect(long.split("\n")[0]).toContain("  kswoyknyqu   running");
	});

	test("draws a loop once at its latest round with its round strip and tokens, a step not started in it pending, and not reached once the concert settled", () => {
		const step = { node: "refine/loop/step", expansion: "[0]" };
		const loop = eventsOf([
			["refine/loop", "", 0, { type: "running" }],
			["refine/loop/done", "[0]", 10, { type: "running" }],
			["refine/loop/done", "[0]", 20, { type: "settled", outcome: "ok" }],
			[step.node, step.expansion, 30, { type: "running" }],
			[step.node, step.expansion, 40, { type: "settled", outcome: "ok" }],
			["refine/loop/done", "[1]", 50, { type: "running" }],
			[
				"refine/loop/done",
				"[1]",
				60,
				{ type: "settled", outcome: "failed", reason: "boom" },
			],
			["refine/loop", "", 60, { type: "settled", outcome: "failed" }],
		]);
		const record = {
			...step,
			actor: "pi · haiku · medium",
			metrics: { tokens_in: 12_000, tokens_out: 3_500, tokens_reasoning: 900 },
			stale: false,
		};
		const agents = agentsOf([
			record,
			{ ...record, node: "refine/loop/done", stale: true },
		]);
		const show = (events: readonly ConcertEvent[], view: Partial<View>) =>
			frame(ir, seen(new Map(), events), { ...VIEW, ...view }, agents)
				.split("\n")
				.slice(3, -1);
		expect(show(loop.slice(0, 6), {})).toEqual([
			"▸ ○ topics    parMap     pending                    0/3 items",
			"▾ ● refine    scope      running  1m04s  29.5k tok  refine-until-done · 1 running · 2 ok",
			"  ▾ ● loop    loop       running  1m04s  29.5k tok  ⟲ 2/2   1✓ 2●",
			"      ○ step  fake.task  pending",
			"      ● done  code       running  1m03s",
		]);
		expect(
			show(loop, {
				concert: {
					...VIEW.concert,
					status: "failed",
					times: { elapsedMs: 60 },
				},
			}).slice(2),
		).toEqual([
			"  ▾ ! loop    loop       failed       0.0s  29.5k tok  ⟲ 2/2   1✓ 2!",
			"      – step  fake.task  not reached",
			"      ! done  code       failed       0.0s             boom",
		]);
	});

	test("shows the agent a running instance announced, before any tokens, then its note", () => {
		const announced = eventsOf([
			["best", "", 0, { type: "running" }],
			["best", "", 10, { type: "progress", event: { kind: "agent" } }],
			["best", "", 20, { type: "progress", event: { kind: "settled" } }],
		]).map((e) => (e.seq === 2 ? { ...e, actor: "pi · b · low" } : e));
		const line = frame(ir, seen(new Map(), announced), VIEW, new Map()).split(
			"\n",
		)[4];
		expect(line).toBe(
			"  ● best    code    running  1m04s  pi · b · low  settled",
		);
	});

	test("shows a host's line as a running instance's note, on one line, never a result, usage or context line", () => {
		const noted = (extra: object) => {
			const events = eventsOf([
				["best", "", 0, { type: "running" }],
				["best", "", 5, { type: "progress", event: { kind: "tool" } }],
				[
					"best",
					"",
					10,
					{ type: "progress", event: { kind: "text", text: "hi" } },
				],
			]).map((e) => (e.seq === 3 ? { ...e, ...extra } : e));
			return frame(ir, seen(new Map(), events), VIEW, new Map())
				.split("\n")[4]
				?.split("  ")
				.at(-1);
		};
		expect(noted({})).toBe("text hi");
		expect(
			noted({ wording: { word: "step", detail: "1/2:\nbun install" } }),
		).toBe("step 1/2: bun install");
		for (const [word, detail] of [
			["result", "42 · error"],
			["usage", "in 1 · out 0 · cache 0"],
			["context", "19416"],
		])
			expect(noted({ wording: { word, detail } })).toBe("tool");
	});

	test("keeps the last three events of an instance's current attempt, never a result, usage or context line", () => {
		const step = (at: number, body: EventBody) =>
			["best", "", at, body] as [string, string, number, EventBody];
		const events = eventsOf([
			step(0, { type: "running" }),
			step(10, { type: "log", line: "before\nthe rest" }),
			step(20, { type: "progress", event: { kind: "text", text: "one" } }),
			step(30, { type: "progress", event: { kind: "result", text: "42" } }),
			step(40, { type: "progress", event: { kind: "text", text: "two" } }),
			step(50, { type: "running" }),
		]).map((e) =>
			e.seq === 4 ? { ...e, wording: { word: "result", detail: "42" } } : e,
		);
		const recent = (count: number) =>
			[...seen(new Map(), events.slice(0, count)).values()][0]?.recent;
		expect(recent(1)).toEqual([{ at: START, kind: "running", text: "" }]);
		expect(recent(5)).toEqual([
			{ at: START + 10, kind: "log", text: "before …" },
			{ at: START + 20, kind: "text", text: "one" },
			{ at: START + 40, kind: "text", text: "two" },
		]);
		expect(recent(6)).toEqual([{ at: START + 50, kind: "running", text: "" }]);
	});

	test("names the latest failed instance as `last`, and nothing yet before one", () => {
		const panel = (s: number, status: View["concert"]["status"]) =>
			frame(
				PANEL_IR,
				seen(new Map(), panelEvents(s)),
				{
					...VIEW,
					concert: { ...VIEW.concert, status },
					now: START + s * 1_000,
				},
				new Map(),
			).split("\n");
		expect(panel(MID_S, "running").slice(1, 3)).toEqual([
			"now   ● test-loop ⟲2 › repair   10s   tool",
			"last  no failure yet",
		]);
		expect(panel(END_S, "ok").slice(1, 3)).toEqual([
			"now   nothing, the concert settled",
			"last  ! panel › lenses[spec] › lens   failed   harness exited 137: killed, out of memory",
		]);
	});

	test("with color, an ok row carries green, the last failure red, a pending row dim", () => {
		const lines = drawn({ color: true }).split("\n");
		expect(lines[3]).toContain(`${SGR.green}✓`);
		expect(lines[2]).toContain(`${SGR.red}! `);
		expect(lines[2]).toContain(`${SGR.red}${WIDE_GAP}flaky`);
		expect(lines[5]).toStartWith(SGR.dim);
	});

	test("cuts lines at columns - 1, and fits the rows to rows - 1 lines, hidden ones counted", () => {
		const narrow = drawn({ columns: 21 }).split("\n");
		expect(narrow[3]).toBe("▾ ✓ topics      parM");
		expect(Math.max(...narrow.map((l) => Bun.stringWidth(l)))).toBe(20);
		const view = (rows: number): View => ({
			...VIEW,
			concert: { ...VIEW.concert, status: "running" },
			now: START + MID_S * 1_000,
			columns: 100,
			rows,
		});
		const fitting = (rows: number) =>
			frame(
				PANEL_IR,
				seen(new Map(), panelEvents(MID_S)),
				view(rows),
				new Map(),
			).split("\n");
		const full = fitting(50);
		for (let rows = 6; rows <= full.length + 1; rows++)
			expect(fitting(rows).length).toBeLessThanOrEqual(rows - 1);
		expect(fitting(3).slice(3, -1)).toEqual([
			"  … 2 running · 3 ok · 1 rejected · 3 pending",
		]);
		expect(fitting(12).slice(3, -1)).toEqual([
			"  … 3 ok",
			"  ✗ test       code        rejected  9.0s  3 of 41 tests fail",
			"▾ ● test-loop  loop        running   50s   ⟲ 2/3   1✗ 2●",
			"    ● repair   fake.agent  running   10s   tool",
			"    ○ test     code        pending",
			"▸ ○ panel      scope       pending         verification-panel",
			"  ○ ruling     code        pending",
		]);
	});

	test("cuts by terminal cells, a wide glyph or an emoji whole or not at all", () => {
		const [wide] = eventsOf([
			[
				"topics/draft",
				"[b]",
				2_300,
				{ type: "progress", event: { kind: "text", text: "漢字😀ok" } },
			],
		]);
		const lineAt = (columns: number) =>
			frame(
				ir,
				seen(new Map(), [...EVENTS, ...(wide ? [wide] : [])]),
				{
					...VIEW,
					columns,
				},
				new Map(),
			).split("\n")[1] ?? "";
		const full = lineAt(VIEW.columns);
		const before = Bun.stringWidth(full.slice(0, full.indexOf("漢")));
		for (const [cells, shown] of [
			[4, "漢字"] as const,
			[5, "漢字"] as const,
			[6, "漢字😀"] as const,
		]) {
			const cut = lineAt(before + cells + 1);
			expect(cut).toEndWith(` ${shown}`);
			expect(cut.isWellFormed()).toBe(true);
			expect(Bun.stringWidth(cut)).toBeLessThanOrEqual(before + cells);
		}
	});
});

describe("eventLine", () => {
	const line = (event: ConcertEvent | undefined, view: Partial<View> = {}) =>
		event ? eventLine(ir, event, { ...VIEW, ...view }) : "";
	const progress = (event: Record<string, unknown>, extra: object = {}) =>
		({
			...eventsOf([["best", "", 0, { type: "progress", event }]])[0],
			...extra,
		}) as ConcertEvent;
	const TIME = 7;
	// Where the detail column starts: time 7, node 20 (`refine/loop/step` and a round), word 8, each then a gap of 2.
	const DETAIL = 41;

	test("aligns the time, the instance, the word and the detail across nodes of every path length, a loop's round on its segment", () => {
		const [round] = eventsOf([
			["refine/loop/step", "[1]", 13_000, { type: "running" }],
		]);
		const lines = [
			EVENTS[0],
			EVENTS[5],
			EVENTS[8],
			EVENTS[9],
			EVENTS[11],
			round,
		].map((e) => line(e));
		expect(lines).toEqual([
			"  +0.0s  topics                running",
			"  +0.5s  topics[c]/draft       failed    flaky",
			'  +2.1s  topics[b]/draft       tool      bash {"command":"ls"}',
			"  +2.2s  topics[b]/draft       log       noise",
			" +12.1s  best                  ok        reused",
			" +13.0s  refine/loop[1]/step   running",
		]);
	});

	test("an awaiting event keeps its instance running with awaiting as its latest line, and shows as its word", () => {
		const held = eventsOf([
			["best", "", 0, { type: "running" }],
			["best", "", 100, { type: "awaiting" }],
		]);
		const [state] = seen(new Map(), held).values();
		expect(state).toMatchObject({ state: "running", latest: "awaiting" });
		expect(line(held[1])).toBe("  +0.1s  best                  awaiting");
	});

	test("a ruling leaves the approval's settled state as it was", () => {
		const ruled = {
			type: "ruled",
			prompt: "Go?",
			inputs: {},
			outcome: "rejected",
			reason: "not yet",
		} as const;
		const events = eventsOf([
			["best", "", 0, { type: "running" }],
			["best", "", 100, { type: "settled", outcome: "failed", reason: "lost" }],
			["best", "", 200, ruled],
		]);
		const [state] = seen(new Map(), events).values();
		expect(state).toMatchObject({
			state: "failed",
			reason: "lost",
			settledAt: events[1]?.at,
		});
	});

	test("pads the instance to at most 24 cells, however long the graph's longest path, and shows a longer one whole", () => {
		const long = `${"deep/".repeat(6)}node`;
		const wide: Ir = {
			...ir,
			nodes: [...ir.nodes, { ...ir.nodes[0], id: long } as Ir["nodes"][0]],
		};
		const [short, deep] = eventsOf([
			["best", "", 0, { type: "running" }],
			[long, "", 0, { type: "running" }],
		]).map((e) => eventLine(wide, e, VIEW));
		expect([short, deep]).toEqual([
			`  +0.0s  ${"best".padEnd(24)}  running`,
			`  +0.0s  ${long}  running`,
		]);
	});

	test("shows a host's word and detail, a kind without one as the word, an announced actor as an agent's detail", () => {
		const worded = (word: string, detail: string) => ({
			wording: { word, detail },
		});
		expect(
			line(progress({ kind: "step", n: 1 }, worded("step", "1/2: b"))),
		).toBe("  +0.0s  best                  step      1/2: b");
		expect(
			line(progress({ kind: "step" }, worded("tool", "step it"))),
		).toEndWith("tool      step it");
		expect(line(progress({ kind: "step", n: 1 }))).toEndWith("step      1");
		expect(line(progress({ kind: `${ESC}[2Jx` }))).toEndWith(
			"best                  \\u001b[2Jx",
		);
		expect(
			line(progress({ kind: "agent", harness: "pi" }, { actor: "pi · b" })),
		).toEndWith("agent     pi · b");
	});

	test("shows a multi-line detail's first line, marked when more text follows", () => {
		const [failed] = eventsOf([
			["best", "", 0, { type: "settled", outcome: "failed", reason: "a\nb" }],
		]);
		expect(line(failed)).toEndWith("failed    a …");
		const [blank] = eventsOf([
			[
				"best",
				"",
				0,
				{
					type: "settled",
					outcome: "failed",
					reason: "\n \nTypeError boom\nat x",
				},
			],
		]);
		expect(line(blank)).toEndWith("failed    TypeError boom …");
		expect(line(progress({ kind: "thinking", text: "one\ntwo" }))).toEndWith(
			"thinking  one …",
		);
		expect(line(progress({ kind: "text", text: "one\n\n" }))).toEndWith(
			"text      one",
		);
		expect(
			line(
				progress(
					{ kind: "prepare" },
					{ wording: { word: "prepare", detail: "1: a\nb" } },
				),
			),
		).toEndWith("prepare   1: a …");
	});

	test("on a terminal wraps a long detail at a space, under the detail column; off one keeps it on one line", () => {
		const long = progress({
			kind: "text",
			text: "aaaa bbbb cccc dddddd eeee",
		});
		expect(line(long, { columns: DETAIL + 20 }).split("\n")).toEqual([
			"  +0.0s  best                  text      aaaa bbbb cccc",
			`${" ".repeat(DETAIL)}dddddd eeee`,
		]);
		expect(line(long, { columns: DETAIL + 5 })).toBe(
			line(long, { columns: DETAIL + 20 }),
		);
		expect(line(long, { columns: 0 })).toEndWith("cccc dddddd eeee");
	});

	test("shows the time in seconds under a minute, minutes and seconds under an hour, else hours and minutes, in 7 columns", () => {
		const at = (ms: number) =>
			line(eventsOf([["best", "", ms, { type: "running" }]])[0]).slice(0, TIME);
		expect([59_999, 60_000, 3_599_999, 3_600_000, 7_500_000].map(at)).toEqual([
			" +59.9s",
			" +1m00s",
			"+59m59s",
			" +1h00m",
			" +2h05m",
		]);
	});

	test("shows a control character as its escape, so no text moves the cursor", () => {
		const [log] = eventsOf([
			["best", "", 0, { type: "log", line: `a${ESC}[2Jb` }],
		]);
		expect(line(log)).toEndWith("log       a\\u001b[2Jb");
	});

	describe("with color", () => {
		const p = (style: Parameters<typeof styleText>[0], text: string) =>
			styleText(style, text, { validateStream: false });
		const grey = (text: string) => `${ESC}[38;5;250m${text}${ESC}[39m`;
		const painted = (event: ConcertEvent | undefined) =>
			line(event, { color: true });
		const detailOf = (event: ConcertEvent | undefined) =>
			painted(event).slice(p("dim", "  +0.0s").length + DETAIL - TIME);

		test("dims the time, and styles each word and its detail", () => {
			expect(painted(EVENTS[0])).toStartWith(p("dim", "  +0.0s"));
			expect(painted(EVENTS[5])).toEndWith(
				`${p(["red", "bold"], "failed")}    ${p("yellow", "flaky")}`,
			);
			expect(painted(EVENTS[6])).toContain(p(["green", "bold"], "ok"));
			expect(painted(progress({ kind: "thinking", text: "hm" }))).toEndWith(
				`${p(["dim", "italic"], "thinking")}  ${p(["dim", "italic"], "hm")}`,
			);
			expect(
				painted(
					progress(
						{ kind: "context", used: 1 },
						{ wording: { word: "context", detail: "1" } },
					),
				),
			).toEndWith(`${p("dim", "context")}   ${p("dim", "1")}`);
			expect(painted(EVENTS[9])).toEndWith(`log       ${grey("noise")}`);
			expect(painted(progress({ kind: "agent" }, { actor: "pi" }))).toContain(
				p("cyan", "agent"),
			);
		});

		test("shows a word outside its style table unstyled, an inherited key among them", () => {
			expect(painted(progress({ kind: "constructor", n: 1 }))).toEndWith(
				`  best                  constructor  ${grey("1")}`,
			);
			expect(painted(progress({ kind: "step" }))).toEndWith(
				"  best                  step",
			);
		});

		test("highlights a JSON detail: keys, strings, numbers, literals and punctuation; other text in soft grey", () => {
			const input = { a: "s", n: -150, t: true, z: null };
			expect(detailOf(progress({ kind: "tool", name: "bash", input }))).toBe(
				[
					p("bold", "bash"),
					" ",
					p("dim", "{"),
					p("blue", '"a"'),
					p("dim", ":"),
					p("green", '"s"'),
					p("dim", ","),
					p("blue", '"n"'),
					p("dim", ":"),
					p("yellow", "-150"),
					p("dim", ","),
					p("blue", '"t"'),
					p("dim", ":"),
					p("cyan", "true"),
					p("dim", ","),
					p("blue", '"z"'),
					p("dim", ":"),
					p("cyan", "null"),
					p("dim", "}"),
				].join(""),
			);
			expect(detailOf(progress({ kind: "text", text: '{"a":' }))).toBe(
				grey('{"a":'),
			);
			expect(detailOf(progress({ kind: "text", text: "42" }))).toBe(grey("42"));
		});
	});
});

describe("agentText", () => {
	const ACTOR = "pi · claude-haiku-5.5 · medium";

	test.each([
		[ACTOR, { tokens_in: 12_000, tokens_out: 3_500 }, `${ACTOR}  29.5k tok`],
		[ACTOR, { tokens_in: 1_200_000, cost: 5 }, `${ACTOR}  1.2M tok`],
		[ACTOR, { tokens_in: 999_990 }, `${ACTOR}  1.0M tok`],
		[ACTOR, {}, ACTOR],
		[
			ACTOR,
			{
				tokens_in: 100,
				tokens_out: 50,
				tokens_cache_read: 25,
				tokens_reasoning: 40,
			},
			`${ACTOR}  353 tok`,
		],
		[undefined, { tokens_in: 5 }, ""],
	])("shows %j with %j as %j", (actor, metrics, text) => {
		expect(agentText(actor, metrics)).toBe(text);
	});
});

test.each([
	[3_780_000, 999, 60_000, "1h02m (+1m00s stopped)", "1m00s"],
	[3_721_000, 1_000, 59_999, "1h02m (+1.0s held)", "1.0s"],
	[61_000, 999, 59_999, "1m01s", ""],
])(
	"a concert of %d ms, held %d ms and stopped %d ms, shows %s, having waited '%s'",
	(elapsedMs, heldMs, stoppedMs, shown, sum) => {
		const { first, beside, waited } = timeCell({
			elapsedMs,
			split: { heldMs, stoppedMs },
		});
		expect(first + beside).toBe(shown);
		expect(waited).toBe(sum);
	},
);

describe("closingBlock", () => {
	const p = (style: Parameters<typeof styleText>[0], text: string) =>
		styleText(style, text, { validateStream: false });
	const settled = (
		status: View["concert"]["status"],
		view: Partial<View> = {},
	) => ({
		...VIEW,
		concert: { ...VIEW.concert, status, times: { elapsedMs: 8_200 } },
		columns: 0,
		...view,
	});
	const REASON =
		"check 'test' line 1 exited 1, and the spec says nothing of it";

	test.each([
		["ok", 27_800, {}, ["concert    kswoykny  ok  8.2s · 27.8k tok"]],
		[
			"rejected",
			0,
			{ at: "repair/recheck", reason: "not today" },
			[
				"concert    kswoykny  rejected  8.2s",
				"at         repair/recheck",
				"reason     not today",
			],
		],
		[
			"failed",
			0,
			{ at: "repair", reason: "flaky\nnow\u001b[2J" },
			[
				"concert    kswoykny  failed  8.2s",
				"at         repair",
				"reason     flaky now\\u001b[2J",
			],
		],
	] as const)(
		"leads a %s concert's block with its row, then where and why, all escaped, the tokens only when counted",
		(status, tokens, ending, head) => {
			const block = closingBlock(settled(status, { tokens }), {
				...ending,
				outputs: [],
			});
			expect(block).toEqual({ head: head.join("\n") });
		},
	);

	test("lines its outputs up under the label column, widened for a longer port, and ends with the row alone without an ending", () => {
		const outputs = [
			["changeset", "/data/changeset"],
			["text", "done"],
		] as const;
		expect(closingBlock(settled("ok"), { outputs }).outputs).toBe(
			"changeset  /data/changeset\ntext       done",
		);
		const wide = closingBlock(settled("ok"), {
			outputs: [...outputs, ["description", '{"a":1}']],
		});
		expect(wide.outputs?.split("\n")).toEqual([
			"changeset    /data/changeset",
			"text         done",
			'description  {"a":1}',
		]);
		expect(wide.head).toStartWith("concert      kswoykny");
		expect(closingBlock(settled("failed"))).toEqual({
			head: "concert    kswoykny  failed  8.2s",
		});
	});

	test("colors the outcome as the events do, dims the labels and the time, a reason yellow and a path soft grey", () => {
		const view = settled("failed", { color: true });
		const { head, outputs } = closingBlock(view, {
			reason: "flaky",
			outputs: [["logs", "/data/check.log"]],
		});
		const [row, reason] = head.split("\n");
		expect(row).toBe(
			`${p("dim", "concert    ")}${p("bold", "ksw")}${p("dim", "oykny")}  ${p(["red", "bold"], "failed")}${p("dim", "  8.2s")}`,
		);
		expect(reason).toBe(`${p("dim", "reason     ")}${p("yellow", "flaky")}`);
		expect(outputs).toBe(
			`${p("dim", "logs       ")}${ESC}[38;5;250m/data/check.log${ESC}[39m`,
		);
		expect(closingBlock(settled("ok", { color: true })).head).toContain(
			p(["green", "bold"], "ok"),
		);
	});

	test("shows a value piped as it is, wide and joined characters and trailing spaces kept, and wraps one whole", () => {
		const family = "family 👨‍👩‍👧 done  ";
		const piped = closingBlock(settled("failed"), {
			reason: family,
			outputs: [["text", family]],
		});
		expect(piped.head).toEndWith(`reason     ${family}`);
		expect(piped.outputs).toBe(`text       ${family}`);
		const long = `${family}and words enough to wrap it`;
		const rows = closingBlock(settled("failed", { columns: 31 }), {
			reason: long,
			outputs: [],
		})
			.head.split("\n")
			.slice(1);
		expect(rows.length).toBeGreaterThan(1);
		expect(rows.filter((row) => Bun.stringWidth(row) > 31)).toEqual([]);
		expect(rows.map((row) => row.slice(11)).join(" ")).toBe(long);
	});

	test("with a summary, a value that is not one line or does not fit shows as its shape, and a path, short value or number stays", () => {
		const long = "word ".repeat(20).trim();
		const keys = Object.fromEntries(
			Array.from({ length: 7 }, (_, i) => [`key${i}`, "x".repeat(9)]),
		);
		const { outputs } = closingBlock(settled("ok"), {
			outputs: [
				["report", "a\nb\nc"],
				["words", long],
				["verdict", keys],
				["list", Array.from({ length: 12 }, (_, i) => `item ${i}`)],
				["small", { a: 1 }],
				["note", "done"],
				["ready", "ready\n"],
				["emoji", "👨‍👩‍👧".repeat(30)],
				["count", 42],
				["file", `/data/${"d/".repeat(40)}file`, true],
			],
			summary: {
				columns: 60,
				changes: { files: 3, added: 120, removed: 14 },
				hint: "maestro ls kswoykny --json",
				cutHint: CUT,
			},
		});
		expect(outputs?.split("\n")).toEqual([
			"report     text, 3 lines",
			"words      text, 99 chars",
			"verdict    object, 7 keys",
			"list       list, 12 items",
			'small      {"a":1}',
			"note       done",
			'ready      "ready\\n"',
			"emoji      text, 150 chars",
			"count      42",
			`file       /data/${"d/".repeat(40)}file`,
			"changes    3 files  +120 \u221214",
			CUT,
		]);
	});

	test("with a summary, a value shaped by width alone swaps in the cut hint, dim when colored", () => {
		const summary = { columns: 60, hint: "h", cutHint: CUT };
		const { outputs } = closingBlock(settled("ok"), {
			outputs: [["words", "x".repeat(99)]],
			summary,
		});
		expect(outputs?.split("\n")).toEqual(["words      text, 99 chars", CUT]);
		const colored = closingBlock(
			settled("ok", { color: true }),
			{ outputs: [["words", "x".repeat(99)]], summary },
			true,
		);
		expect(colored.outputs?.split("\n").at(-1)).toBe(p("dim", CUT));
	});

	test("with a summary, a hint stays as it is when every value fits", () => {
		const { outputs } = closingBlock(settled("ok"), {
			outputs: [["note", "done"]],
			summary: { columns: 60, hint: "h", cutHint: CUT },
		});
		expect(outputs?.split("\n")).toEqual(["note       done", "h"]);
	});

	test("with a summary, the hint is dim and the changes colored, and a changeless concert has no changes row", () => {
		const { outputs } = closingBlock(
			settled("ok", { color: true }),
			{
				outputs: [],
				summary: {
					columns: 60,
					changes: { files: 1, added: 2, removed: 0 },
					hint: "maestro ls kswoykny --json",
					cutHint: CUT,
				},
			},
			true,
		);
		expect(outputs?.split("\n")).toEqual([
			`${p("dim", "changes    ")}1 file  ${p("green", "+2")} ${p("red", "\u22120")}`,
			p("dim", "maestro ls kswoykny --json"),
		]);
		expect(
			closingBlock(settled("ok"), {
				outputs: [],
				summary: { columns: 60, hint: "h", cutHint: CUT },
			}).outputs,
		).toBe("h");
	});

	test("colors the head and the outputs each as its own stream allows", () => {
		const { head, outputs } = closingBlock(
			settled("ok", { color: true }),
			{ outputs: [["text", "done"]] },
			false,
		);
		expect(head).toContain(ESC);
		expect(outputs).toBe("text       done");
		expect(
			closingBlock(settled("ok"), { outputs: [["text", "done"]] }, true)
				.outputs,
		).toContain(ESC);
	});

	test("wraps a reason under the value column at the view's width, and keeps it on one line at width 0", () => {
		const outputs = [
			["logs", "/a/very/long/path/to/the/check/log/of/this/concert"],
		] as const;
		const narrow = closingBlock(settled("failed", { columns: 40 }), {
			reason: REASON,
			outputs,
		});
		const [, first, ...more] = narrow.head.split("\n");
		expect(first).toBe("reason     check 'test' line 1 exited 1,");
		expect(more.length).toBeGreaterThan(0);
		expect(more.filter((row) => !/^ {11}\S/.test(row))).toEqual([]);
		expect(narrow.outputs).toBe(`logs       ${outputs[0][1]}`);
		expect(
			closingBlock(settled("failed"), { reason: REASON, outputs }).head,
		).toEndWith(`reason     ${REASON}`);
	});
});

describe("short ids", () => {
	test("spell a UUID's last 15 hex digits in reverse-hex letters", () => {
		expect(shortId(CONCERT)).toBe("kswoyknyquusyot");
		expect(shortId("01a154df-0000-7000-8000-0123456789ab")).toBe(
			"zzzzyxwvutsrqpo",
		);
	});

	test("are told apart by the shortest prefix no other concert's short id starts with", () => {
		const ids = [
			"01a154df-0000-7000-8000-0000000000ab",
			"01a154df-0000-7000-8000-0000000000ac",
			"01a154df-0000-7000-8000-1000000000ab",
		];
		const [aa = "", ab = "", other = ""] = ids;
		const short = shortIds(ids);
		expect([aa, ab, other].map(short.unique)).toEqual([15, 15, 4]);
		expect(shortIds([ab]).unique(ab)).toBe(1);
		expect(short.label(other, false)).toBe("zzzyzzzz");
		expect(short.label(aa, false)).toBe("zzzzzzzzzzzzzpo");
		expect(short.label(other, true)).toBe(
			`${SGR.bold}zzzy${SGR.plain}${SGR.dim}zzzz${SGR.plain}`,
		);
	});
});

describe("a loop in graph order", () => {
	test("lists a loop's instances round by round, each round's in node order", () => {
		const at = (node: string, expansion: string) => ({ node, expansion });
		const started = [
			at("refine/loop/done", "[0]"),
			at("refine/loop/done", "[1]"),
			at("refine/loop/step", "[1]"),
			at("refine/loop/step", "[0]"),
			at("refine/loop", ""),
		];
		expect(inGraphOrder(ir, started, new Map())).toEqual([
			at("refine/loop", ""),
			at("refine/loop/step", "[0]"),
			at("refine/loop/done", "[0]"),
			at("refine/loop/step", "[1]"),
			at("refine/loop/done", "[1]"),
		]);
	});
});

describe("inGraphOrder", () => {
	test("lists the instances as the graph nests them, one node's expansions by first event whatever order they come in", () => {
		const at = (node: string, expansion: string) => ({ node, expansion });
		const stored = [
			at("best", ""),
			at("topics/draft", "[b]"),
			at("topics", ""),
			at("topics/draft", "[a]"),
			at("topics/draft", "[c]"),
		];
		expect(inGraphOrder(ir, stored, seen(new Map(), EVENTS))).toEqual([
			at("topics", ""),
			at("topics/draft", "[c]"),
			at("topics/draft", "[a]"),
			at("topics/draft", "[b]"),
			at("best", ""),
		]);
	});
});

describe("stateWord", () => {
	test("styles a state as the views do with color, and leaves it plain without or when it is no state", () => {
		expect(stateWord("ok", true)).toBe(`${SGR.green}ok${ESC}[39m`);
		expect(stateWord("failed", true)).toBe(`${SGR.red}failed${ESC}[39m`);
		expect(stateWord("ok", false)).toBe("ok");
		expect(stateWord("toString", true)).toBe("toString");
	});
});
