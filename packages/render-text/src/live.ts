import { styleText } from "node:util";
import {
	type ConcertEvent,
	compact,
	type GraphIndex,
	type HostEvent,
	type Ir,
	indexGraph,
	MS_PER_UNIT,
	type NodeInstance,
	type Outcome,
	tokensOf,
} from "@maestro/ir";
import { type Fitted, fitted } from "./fit";
import { arranged, shapeOf } from "./layout";

export { layout } from "./layout";

import { type Browsed, type Nav, resolve } from "./press";
import {
	countGlyphs,
	countsText,
	followOf,
	GAP,
	GLYPH,
	keyOf,
	labelOf,
	lastFailureOf,
	lastFocusOf,
	leavesOf,
	type Row,
	rowsOf,
	runningOf,
	type Shown,
	UNSTARTED,
	WIDE_GAP,
} from "./tree";

/** `first` is the seq of its first event, which orders a node's instances. */
export type InstanceState = NodeInstance & {
	state: "running" | Outcome;
	reused: boolean;
	reason?: string;
	startedAt?: number;
	settledAt?: number;
	/**
	 * Its latest progress event's word and detail, on one line, a `NOT_LATEST` word's event aside, or `awaiting` once it
	 * holds for a ruling.
	 */
	latest?: string;
	agent?: string;
	/**
	 * The last events of its current attempt, its start included, oldest first and worded as `eventLine` does, a
	 * `NOT_LATEST` word's aside.
	 */
	recent: readonly { at: number; kind: string; text: string }[];
	first: number;
};

/**
 * An event with the text its host gives it: `wording`, the word and detail of a progress event the host words, and
 * `actor` for one that names who executes the instance, which the agent column shows instead of a note.
 */
export type Annotated = ConcertEvent & {
	wording?: { word: string; detail: string };
	actor?: string;
};

export type Seen = ReadonlyMap<string, InstanceState>;

// What `split` leaves of `elapsedMs` is working time. It is left out where the record cannot tell it.
type Times = {
	elapsedMs: number;
	split?: { heldMs: number; stoppedMs: number };
};

/** Times are epoch ms. */
export type View = {
	concert: {
		id: string;
		label: string;
		title?: string;
		status: "running" | Outcome;
		/** How many leading letters of `id`'s short id tell it from every other concert's, from `ShortIds.unique`. */
		unique: number;
		startedAt: number;
		times: Times;
	};
	tokens: number;
	now: number;
	color: boolean;
	columns: number;
	rows: number;
};

// A 256-colour grey, which `styleText` has no name for.
const SOFT_GREY = { open: "\u001b[38;5;250m", close: "\u001b[39m" } as const;
type Named = Parameters<typeof styleText>[0];
type Style = Named | typeof SOFT_GREY;

const isGrey = (style: Style): style is typeof SOFT_GREY => style === SOFT_GREY;

export const styled = (style: Style, text: string) =>
	text === ""
		? ""
		: isGrey(style)
			? `${style.open}${text}${style.close}`
			: styleText(style, text, { validateStream: false });
type Look = { style: Style; styleLine?: boolean; styleNote?: boolean };

const LOOK: Readonly<Record<Shown, Look>> = {
	pending: { style: "dim", styleLine: true },
	[UNSTARTED]: { style: "dim", styleLine: true },
	running: { style: "cyan" },
	ok: { style: "green" },
	rejected: { style: "yellow", styleNote: true },
	failed: { style: "red", styleNote: true },
	skipped: { style: "dim", styleLine: true },
};
const RULE = "─";
type Metrics = Readonly<Record<string, number>>;
const INDENT = "  ";
const NEWLINE = /\r?\n/;
// A control character other than a newline.
const CONTROL = /[^\P{Cc}\n]/gu;
const TENTHS_BELOW_MS = 10 * MS_PER_UNIT.s;
const TENTH_MS = 100;

// Shows each control character but a newline as its JSON escape, so no text moves the terminal's cursor.
const safe = (text: string) =>
	text.replace(CONTROL, (c) => JSON.stringify(c).slice(1, -1));

export const flat = (text: string) => safe(text.split(NEWLINE).join(" "));

const twoDigits = (n: number) => String(n).padStart(2, "0");

/** `ms` as `3.1s` under `tenthsBelow` ms, `42s` under a minute, `4m05s` under an hour, else `1h02m`. */
export function duration(ms: number, tenthsBelow = TENTHS_BELOW_MS): string {
	const { s, m, h } = MS_PER_UNIT;
	const t = Math.max(0, ms);
	if (t < tenthsBelow)
		return `${(Math.floor(t / TENTH_MS) / (s / TENTH_MS)).toFixed(1)}s`;
	if (t < m) return `${Math.floor(t / s)}s`;
	if (t < h)
		return `${Math.floor(t / m)}m${twoDigits(Math.floor((t % m) / s))}s`;
	return `${Math.floor(t / h)}h${twoDigits(Math.floor((t % h) / m))}m`;
}

const HELD_SHOWN_FROM_MS = MS_PER_UNIT.s;
const STOPPED_SHOWN_FROM_MS = MS_PER_UNIT.m;

/**
 * `beside` names the waits shown, as in ` (+11h20m held)`, and `waited` is their sum, empty when none shows. `first` is
 * the elapsed time less them.
 */
export function timeCell({ elapsedMs, split }: Times): {
	first: string;
	beside: string;
	waited: string;
} {
	const { heldMs = 0, stoppedMs = 0 } = split ?? {};
	const held = heldMs >= HELD_SHOWN_FROM_MS ? heldMs : 0;
	const stopped = stoppedMs >= STOPPED_SHOWN_FROM_MS ? stoppedMs : 0;
	const beside = [
		...(held > 0 ? [`+${duration(held)} held`] : []),
		...(stopped > 0 ? [`+${duration(stopped)} stopped`] : []),
	].join(", ");
	return {
		first: duration(elapsedMs - held - stopped),
		beside: beside && ` (${beside})`,
		waited: beside && duration(held + stopped),
	};
}

function progressParts(event: HostEvent) {
	const kind = typeof event.kind === "string" ? event.kind : undefined;
	const fields = Object.entries(event)
		.filter(
			([key, value]) =>
				!(kind !== undefined && key === "kind") && value !== undefined,
		)
		.map(([, value]) =>
			typeof value === "string" ? value : JSON.stringify(value),
		);
	return { kind, fields };
}

function genericLine(event: HostEvent): string {
	const { kind, fields } = progressParts(event);
	return (kind === undefined ? fields : [kind, ...fields]).join(" ");
}

// The words of the progress lines that follow a tool call and never stand as an instance's latest line.
const NOT_LATEST: ReadonlySet<string> = new Set(["result", "usage", "context"]);

const RECENT = 3;

function recentOf(
	prior: InstanceState["recent"],
	event: Annotated,
): InstanceState["recent"] {
	const [word, detail] = wordOf(event);
	if (event.type === "progress" && event.wording && NOT_LATEST.has(word))
		return prior;
	const shown = { at: event.at, kind: flat(word), text: firstLine(detail) };
	return event.type === "running" ? [shown] : [...prior, shown].slice(-RECENT);
}

type Folded = Omit<InstanceState, "recent">;

function progressed(
	base: Folded,
	event: Annotated & { type: "progress" },
): Folded {
	const named =
		event.actor === undefined ? base : { ...base, agent: event.actor };
	if (event.actor !== undefined && event.wording === undefined) return named;
	if (event.wording && NOT_LATEST.has(event.wording.word)) return named;
	const line = event.wording
		? `${event.wording.word} ${event.wording.detail}`.trimEnd()
		: genericLine(event.event);
	return { ...named, latest: flat(line) };
}

function folded(
	prior: Folded | undefined,
	event: Annotated,
): Folded | undefined {
	const { node, expansion, seq, at } = event;
	const base: Folded = prior ?? {
		node,
		expansion,
		state: "running",
		reused: false,
		first: seq,
	};
	switch (event.type) {
		case "running":
			return {
				node,
				expansion,
				state: "running",
				reused: false,
				first: base.first,
				startedAt: at,
			};
		case "settled":
			return {
				...base,
				state: event.outcome,
				settledAt: at,
				reason: event.reason,
			};
		case "reused":
			return { ...base, state: "ok", reused: true };
		case "awaiting":
			return { ...base, latest: "awaiting" };
		case "progress":
			return progressed(base, event);
		case "ruled":
		case "log":
			return prior;
	}
}

export function seen(prior: Seen, events: readonly Annotated[]): Seen {
	const next = new Map(prior);
	for (const event of events) {
		const before = next.get(keyOf(event));
		const state = folded(before, event);
		if (state)
			next.set(keyOf(event), {
				...state,
				recent: recentOf(before?.recent ?? [], event),
			});
	}
	return next;
}

type Texts = {
	name: string;
	kind: string;
	time: string;
	agent: string;
	note: string;
};
export type Seg = readonly [text: string, style?: Style];
type Widths = {
	lead: number;
	kind: number;
	state: number;
	time: number;
	agent: number;
};

export type Agents = ReadonlyMap<string, { actor?: string; metrics: Metrics }>;

/** `stale` marks a record an earlier attempt left. */
export type Recorded = NodeInstance & {
	actor?: string;
	summary?: string;
	metrics: Metrics;
	stale: boolean;
};

export function agentText(actor: string | undefined, metrics: Metrics): string {
	const tokens = tokensOf(metrics);
	if (actor === undefined) return "";
	return tokens > 0 ? `${actor}${GAP}${compact(tokens)} tok` : actor;
}

export function agentsOf(records: readonly Recorded[]): Agents {
	const agents = new Map<string, { actor?: string; metrics: Metrics }>();
	for (const r of records)
		if (!r.stale) agents.set(keyOf(r), { actor: r.actor, metrics: r.metrics });
	return agents;
}

export function inGraphOrder<T extends NodeInstance>(
	ir: Ir,
	instances: readonly T[],
	seen: Seen,
): T[] {
	const first = (i: T) => seen.get(keyOf(i))?.first ?? Number.MAX_SAFE_INTEGER;
	return arranged(
		ir,
		[...instances].sort((a, b) => first(a) - first(b)),
	);
}

export const padCells = (text: string, cells: number) =>
	text + " ".repeat(Math.max(0, cells - Bun.stringWidth(text)));

const indentOf = (depth: number) => INDENT.repeat(depth);
const MARKER = { open: "▾ ", closed: "▸ ", none: "  " } as const;
const LEAD_CELLS = MARKER.none.length + 2;
const ELLIPSIS = "…";

const markerOf = ({ open }: Row) => {
	if (open === undefined) return MARKER.none;
	return open ? MARKER.open : MARKER.closed;
};

function textsOf(row: Row): Texts {
	const tokens = row.tokens > 0 ? `${compact(row.tokens)} tok` : "";
	return {
		name: flat(row.name),
		kind: safe(row.kind),
		time: row.span ? duration(row.span[1] - row.span[0]) : "",
		agent: [row.actor === undefined ? "" : safe(row.actor), tokens]
			.filter(Boolean)
			.join(GAP),
		note: flat(row.note),
	};
}

type Texted = Row & { t: Texts };

function widthsOf(rows: readonly Texted[]): Widths {
	const most = (cells: (row: Texted) => number) =>
		Math.max(0, ...rows.map(cells));
	return {
		lead: most(
			({ depth, t }) =>
				indentOf(depth).length + LEAD_CELLS + Bun.stringWidth(t.name),
		),
		kind: most(({ t }) => t.kind.length),
		state: most(({ shown }) => shown.length),
		time: most(({ t }) => t.time.length),
		agent: most(({ t }) => Bun.stringWidth(t.agent)),
	};
}

function noteStyleOf(shown: Shown): Style | undefined {
	const look = LOOK[shown];
	if (look.styleNote) return look.style;
	return shown === "running" ? "dim" : undefined;
}

function rowSegs(row: Row, t: Texts, w: Widths): Seg[] {
	const look = LOOK[row.shown];
	const indent = indentOf(row.depth);
	const agent: Seg[] =
		w.agent === 0 ? [] : [[padCells(t.agent, w.agent) + GAP, "dim"]];
	const segs: Seg[] = [
		[indent + markerOf(row), "dim"],
		[GLYPH[row.shown], look.style],
		[padCells(` ${t.name}`, w.lead - indent.length - LEAD_CELLS + 1) + GAP],
		[t.kind.padEnd(w.kind) + GAP, "dim"],
		[row.shown.padEnd(w.state) + GAP, look.style],
		[t.time.padEnd(w.time) + GAP, "dim"],
		...agent,
		[t.note, noteStyleOf(row.shown)],
	];
	return look.styleLine ? segs.map(([text]) => [text, look.style]) : segs;
}

const hiddenSegs = (depth: number, states: readonly Shown[]): Seg[] => [
	[`${indentOf(depth)}${MARKER.none}${ELLIPSIS} ${countsText(states)}`, "dim"],
];

const lineSegs = (line: Fitted<Texted>, w: Widths): Seg[] =>
	line.type === "row"
		? rowSegs(line.row, line.row.t, w)
		: hiddenSegs(line.depth, line.states);

const GRAPHEMES = new Intl.Segmenter(undefined, { granularity: "grapheme" });

function* clusters(text: string): Generator<[string, number]> {
	for (const { segment } of GRAPHEMES.segment(text))
		yield [segment, Bun.stringWidth(segment)];
}

const ESC = "\u001b";
const RESET = `${ESC}[0m`;

const SGR_SPLIT = new RegExp(`(${ESC}\\[[0-9;:]*m)`);

const holdsSgr = (text: string) => new RegExp(`${ESC}\\[[0-9;:]*m`).test(text);

function* cells(text: string): Generator<[string, number | undefined]> {
	for (const [i, part] of text.split(SGR_SPLIT).entries()) {
		// split puts each captured code at an odd index, between the plain text around it.
		if (i % 2 === 1) yield [part, undefined];
		else yield* clusters(part);
	}
}

// An SGR code counts no cell and is kept whole only before a kept cluster; a cut text that holds one ends in a reset.
function fit(text: string, room: number): { text: string; cut: boolean } {
	let kept = "";
	let pending = "";
	let left = room;
	for (const [cell, width] of cells(text)) {
		if (width === undefined) {
			pending += cell;
			continue;
		}
		left -= width;
		if (left < 0)
			return { text: holdsSgr(text) ? kept + RESET : kept, cut: true };
		kept += pending + cell;
		pending = "";
	}
	return { text, cut: false };
}

export function painted(
	segs: readonly Seg[],
	color: boolean,
	limit: number,
): string {
	const plain = segs.map(([text]) => text).join("");
	let room = Math.min(Bun.stringWidth(plain.trimEnd()), limit);
	let out = "";
	let kept = "";
	for (const [text, style] of segs) {
		const part = fit(text, room);
		kept += part.text;
		out += color && style ? styled(style, part.text) : part.text;
		if (part.cut) {
			// A code an earlier segment's own text opened would stay open past the cut; a style `styled` adds is closed.
			return part.text.endsWith(RESET) || !holdsSgr(kept) ? out : out + RESET;
		}
		room -= Bun.stringWidth(part.text);
	}
	return out;
}

const line = (segs: readonly Seg[], color: boolean) =>
	segs
		.map(([text, style]) => (color && style ? styled(style, text) : text))
		.join("");

export const lookOf = (state: string): Look | undefined =>
	Object.entries(LOOK).find(([shown]) => shown === state)?.[1];

export const stateWord = (state: string, color: boolean, text = state) => {
	const look = lookOf(state);
	return color && look ? styled(look.style, text) : text;
};

const SHORT_ID_MIN = 8;
// The random tail of a UUIDv7.
const SHORT_ID_DIGITS = 15;
// jj's reverse hex: hex digit `d` is the letter at index `d`, so a short id never reads as hex.
const REVERSE_HEX = "zyxwvutsrqponmlk";
const HEX_DIGIT = /[0-9a-f]/gi;
const HEX_RADIX = 16;

export const shortId = (id: string) =>
	id
		.replaceAll("-", "")
		.slice(-SHORT_ID_DIGITS)
		.replace(HEX_DIGIT, (d) =>
			REVERSE_HEX.charAt(Number.parseInt(d, HEX_RADIX)),
		);

function shared(a: string, b: string): number {
	let n = 0;
	while (n < a.length && a[n] === b[n]) n++;
	return n;
}

const SHELL_SAFE = /^[A-Za-z0-9_./:@%+=,-]+$/;

export const shellArg = (arg: string) =>
	SHELL_SAFE.test(arg) ? arg : `'${arg.replaceAll("'", `'\\''`)}'`;

export const shownId = (id: string, unique: number) =>
	shortId(id).slice(0, Math.max(SHORT_ID_MIN, unique));

function idSegs(id: string, unique: number): Seg[] {
	const shown = shownId(id, unique);
	return [
		[shown.slice(0, unique), "bold"],
		[shown.slice(unique), "dim"],
	];
}

export type ShortIds = {
	unique(id: string): number;
	label(id: string, color: boolean): string;
};

/** Each unique length is one past what the short id shares with its sorted neighbours. */
export function shortIds(ids: readonly string[]): ShortIds {
	const sorted = ids.map(shortId).sort();
	const lengths = new Map(
		sorted.map((short, i) => [
			short,
			Math.min(
				short.length,
				1 +
					Math.max(
						shared(short, sorted[i - 1] ?? ""),
						shared(short, sorted[i + 1] ?? ""),
					),
			),
		]),
	);
	const unique = (id: string) => lengths.get(shortId(id)) ?? 1;
	return {
		unique,
		label: (id, color) => line(idSegs(id, unique(id)), color),
	};
}

function ranFor({ concert }: View): string {
	const { first, beside } = timeCell(concert.times);
	return first + beside;
}

function headerSegs(view: View): Seg[] {
	const { concert } = view;
	const look = lookOf(concert.status);
	const title =
		concert.title === undefined ? "" : `${GAP}"${flat(concert.title)}"`;
	const lead = `${GLYPH[concert.status]} ${flat(concert.label)}${title}`;
	const fixed: Seg[] = [
		...idSegs(concert.id, concert.unique),
		[`${GAP} `],
		[safe(concert.status), look?.style],
		[`${GAP}${ranFor(view)}`],
	];
	const fixedCells = Bun.stringWidth(fixed.map(([text]) => text).join(""));
	const room = view.columns - 1 - fixedCells - GAP.length;
	if (room < ELLIPSIS.length + 1) return fixed;
	return [[`${cutTo(lead, room)}${GAP}`, "bold"], ...fixed];
}

const LABEL_CELLS = "last".length + GAP.length;
const label = (text: string): Seg => [text.padEnd(LABEL_CELLS), "dim"];

function nowSegs(graph: GraphIndex, seen: Seen, view: View): Seg[] {
	const [first, ...rest] = runningOf(graph, seen);
	if (!first) {
		const idle =
			view.concert.status === "running"
				? "between nodes"
				: "nothing, the concert settled";
		return [label("now"), [idle, "dim"]];
	}
	const time =
		first.startedAt === undefined ? "" : duration(view.now - first.startedAt);
	const more: Seg[] =
		rest.length > 0 ? [[`${WIDE_GAP}+${rest.length} running`, "cyan"]] : [];
	return [
		label("now"),
		[`${GLYPH.running} `, LOOK.running.style],
		[flat(labelOf(graph, first)), "bold"],
		[`${WIDE_GAP}${time}`],
		...more,
		[first.latest ? `${WIDE_GAP}${first.latest}` : "", "dim"],
	];
}

function lastSegs(graph: GraphIndex, seen: Seen, settled: boolean): Seg[] {
	const failure = lastFailureOf(graph, seen);
	if (!failure)
		return [label("last"), [settled ? "no failure" : "no failure yet", "dim"]];
	const { style } = LOOK.failed;
	return [
		label("last"),
		[`${GLYPH.failed} `, style],
		[flat(labelOf(graph, failure)), "bold"],
		[`${WIDE_GAP}${failure.state}`, style],
		[`${WIDE_GAP}${flat(failure.reason ?? "")}`, style],
	];
}

// The counts go by glyph where their words do not fit, and lose the leading rule before a count is cut.
function footerSegs(states: readonly Shown[], view: View, hint = ""): Seg[] {
	const after = hint ? `${RULE}${RULE} ${hint} ` : "";
	const tail =
		view.tokens > 0 ? ` ${compact(view.tokens)} tok ${RULE}${RULE}` : "";
	const limit = view.columns - 1;
	const headOf = (counts: string) => `${RULE}${RULE} ${counts} ${after}`;
	const cells = (head: string) => Bun.stringWidth(head) + tail.length;
	const glyphs = countGlyphs(states);
	const bare = `${glyphs} ${after}`;
	const head =
		[headOf(countsText(states)), headOf(glyphs)].find(
			(h) => cells(h) < limit,
		) ?? bare;
	const fill = Math.max(1, limit - cells(head));
	return [[`${head}${RULE.repeat(fill)}${tail}`, "dim"]];
}

export const headSegs = (
	graph: GraphIndex,
	seen: Seen,
	view: View,
): Seg[][] => [
	headerSegs(view),
	nowSegs(graph, seen, view),
	lastSegs(graph, seen, view.concert.status !== "running"),
];

export function headBlock(ir: Ir, seen: Seen, view: View): string {
	return headSegs(indexGraph(ir), seen, view)
		.map((segs) => painted(segs, view.color, view.columns - 1))
		.join("\n");
}

const CHROME_LINES = 4;
// The line the terminal keeps free below the frame.
const FREE_LINES = 1;

export function frame(ir: Ir, seen: Seen, view: View, agents: Agents): string {
	const graph = indexGraph(ir);
	const settled = view.concert.status !== "running";
	const rows = rowsOf(shapeOf(ir, graph), {
		graph,
		seen,
		agents,
		settled,
		now: view.now,
	}).map((row) => ({ ...row, t: textsOf(row) }));
	const widths = widthsOf(rows);
	const lines = fitted(rows, view.rows - FREE_LINES - CHROME_LINES);
	const states = leavesOf(graph, seen).map((s) => s.state);
	return [
		...headSegs(graph, seen, view),
		...lines.map((l) => lineSegs(l, widths)),
		footerSegs(states, view),
	]
		.map((segs) => painted(segs, view.color, view.columns - 1))
		.join("\n");
}

const ABOVE_LINES = 3;
const BELOW_LINES = 4;
export const MIN_BODY = 3;
const REVERSE = { open: "\u001b[7m", close: "\u001b[27m" } as const;
const LEAD = { cursor: ">", other: " " } as const;
const KEY_HINTS = ["j/k move", "h/l fold", "⏎ inspect", "u/d page"];
const MORE_HINTS = ["[ ] round", "e last failure"];
const FOLLOW_HINT = "f follow";
const QUIT_HINT = "q quit";

function cursorLine(segs: readonly Seg[], color: boolean, limit: number) {
	const plain = `${LEAD.cursor}${painted(segs, false, limit - LEAD.cursor.length)}`;
	return color
		? `${REVERSE.open}${padCells(plain, limit)}${REVERSE.close}`
		: plain;
}

function viewportLines(
	rows: readonly Texted[],
	nav: Nav,
	body: number,
	view: View,
): string[] {
	const widths = widthsOf(rows);
	const limit = view.columns - 1;
	const shown = rows.slice(nav.top, nav.top + body).map((row, i) => {
		const segs = rowSegs(row, row.t, widths);
		return nav.top + i === nav.index
			? cursorLine(segs, view.color, limit)
			: `${LEAD.other}${painted(segs, view.color, limit - LEAD.other.length)}`;
	});
	return [...shown, ...Array(body - shown.length).fill("")];
}

function detailSegs(row: Texted | undefined): Seg[][] {
	if (row === undefined) return [[], []];
	const { t } = row;
	const look = LOOK[row.shown];
	return [
		[
			["› "],
			[
				[row.id, t.kind, row.shown, t.time, t.agent].filter(Boolean).join(GAP),
				"bold",
			],
		],
		[[INDENT], [t.note, look.styleNote ? look.style : "dim"]],
	];
}

/** Hints before the last are dropped from the end until the line fits `limit`. */
export function keyLine(
	mode: Seg,
	hints: readonly string[],
	limit: number,
): Seg[] {
	const kept = [...hints];
	const text = () => `${WIDE_GAP}${kept.join(GAP)}`;
	while (kept.length > 1 && Bun.stringWidth(`${mode[0]}${text()}`) > limit)
		kept.splice(-2, 1);
	return [mode, [text(), "dim"]];
}

function keySegs(nav: Nav, settled: boolean, limit: number): Seg[] {
	const mode: Seg = settled
		? ["■ settled", "green"]
		: nav.follow
			? ["● follow", "cyan"]
			: ["○ browse", "yellow"];
	const follow = settled ? [] : [FOLLOW_HINT];
	return keyLine(
		mode,
		[...KEY_HINTS, ...follow, ...MORE_HINTS, QUIT_HINT],
		limit,
	);
}

/** A row opened or closed by hand stays so and the rows above the cursor open; a pinned round shows in place of the latest, marked `(history)`. */
export function browse(
	ir: Ir,
	seen: Seen,
	view: View,
	agents: Agents,
	prior: Nav,
): Browsed {
	const graph = indexGraph(ir);
	const settled = view.concert.status !== "running";
	const target = prior.follow ? followOf(graph, seen, settled) : undefined;
	const wanted = target
		? { ...prior, cursor: target.key, path: target.path }
		: prior;
	const rows = rowsOf(shapeOf(ir, graph), {
		graph,
		seen,
		agents,
		settled,
		now: view.now,
		folds: wanted,
	}).map((row) => ({ ...row, t: textsOf(row) }));
	const body = Math.max(MIN_BODY, view.rows - ABOVE_LINES - BELOW_LINES);
	const nav = resolve(wanted, rows, body);
	const states = leavesOf(graph, seen).map((s) => s.state);
	const range = `rows ${nav.top + 1}–${Math.min(rows.length, nav.top + body)} of ${rows.length}`;
	const paint = (segs: readonly Seg[]) =>
		painted(segs, view.color, view.columns - 1);
	const lines = [
		...headSegs(graph, seen, view).map(paint),
		...viewportLines(rows, nav, body, view),
		paint(footerSegs(states, view, rows.length > body ? range : "")),
		...detailSegs(rows[nav.index]).map(paint),
		paint(keySegs(nav, settled, view.columns - 1)),
	];
	return { lines, nav, rows, body, failure: lastFocusOf(graph, seen) };
}

const WORD_STYLE: ReadonlyMap<string, Style> = new Map<string, Style>([
	["running", []],
	["ok", ["green", "bold"]],
	["rejected", ["red", "bold"]],
	["failed", ["red", "bold"]],
	["skipped", "dim"],
	["log", []],
	["agent", "cyan"],
	["tool", []],
	["thinking", ["dim", "italic"]],
	["text", []],
	["result", "dim"],
	["usage", "dim"],
	["context", "dim"],
	["settled", "dim"],
	["fault", []],
]);
const WORD_WIDTH = Math.max(...[...WORD_STYLE.keys()].map((w) => w.length));
const PROGRESS_WORD = "progress";
const TIME_WIDTH = 7;
const KEY_ROOM = "[nn]".length;
// A longer name pushes its own line's later columns right.
const NODE_CAP = 24;
const MIN_DETAIL_WIDTH = 20;
const MORE = " …";
// One JSON token per match: a string with the colon after a key, a number, a literal, punctuation or whitespace.
const JSON_TOKEN =
	/("(?:[^"\\]|\\.)*")(\s*:)?|(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)|(true|false|null)|([{}[\],:])|(\s+)/gy;
const JSON_START = /^\s*[[{]/;

const elapsed = (ms: number) =>
	`+${duration(ms, MS_PER_UNIT.m)}`.padStart(TIME_WIDTH);

function firstLine(text: string): string {
	const lines = text.split(NEWLINE);
	const [first = "", ...rest] = lines.slice(
		Math.max(
			0,
			lines.findIndex((l) => l.trim()),
		),
	);
	return safe(first) + (rest.some((l) => l.trim()) ? MORE : "");
}

function progressWord(
	event: Annotated & { type: "progress" },
): [word: string, detail: string] {
	if (event.wording) return [event.wording.word, event.wording.detail];
	const { kind = PROGRESS_WORD, fields } = progressParts(event.event);
	return [kind, event.actor ?? fields.join(" ")];
}

function ruledDetail(event: Annotated & { type: "ruled" }): string {
	const said = event.outcome === "ok" ? event.answer : event.reason;
	return said === undefined ? event.outcome : `${event.outcome} ${said}`;
}

function wordOf(event: Annotated): [word: string, detail: string] {
	switch (event.type) {
		case "running":
			return ["running", ""];
		case "settled":
			return [event.outcome, event.reason ?? ""];
		case "reused":
			return ["ok", "reused"];
		case "awaiting":
			return ["awaiting", ""];
		case "ruled":
			return ["ruled", ruledDetail(event)];
		case "log":
			return ["log", event.line];
		case "progress":
			return progressWord(event);
	}
}

function tokenSegs([
	,
	string,
	colon,
	num,
	literal,
	punct,
	space = "",
]: RegExpMatchArray): Seg[] {
	if (string !== undefined)
		return colon === undefined
			? [[string, "green"]]
			: [
					[string, "blue"],
					[colon, "dim"],
				];
	if (num !== undefined) return [[num, "yellow"]];
	if (literal !== undefined) return [[literal, "cyan"]];
	if (punct !== undefined) return [[punct, "dim"]];
	return [[space]];
}

const parses = (text: string) => {
	try {
		JSON.parse(text);
		return true;
	} catch {
		return false;
	}
};

function valueSegs(text: string): Seg[] {
	if (!JSON_START.test(text) || !parses(text)) return [[text, SOFT_GREY]];
	return [...text.matchAll(JSON_TOKEN)].flatMap(tokenSegs);
}

function headedSegs(detail: string): Seg[] {
	const space = detail.indexOf(" ");
	if (space < 0) return [[detail, "bold"]];
	return [
		[detail.slice(0, space), "bold"],
		[" "],
		...valueSegs(detail.slice(space + 1)),
	];
}

const plainly =
	(style: Style) =>
	(detail: string): Seg[] => [[detail, style]];

const DETAIL_SEGS: ReadonlyMap<string, (detail: string) => Seg[]> = new Map([
	["rejected", plainly("yellow")],
	["failed", plainly("yellow")],
	["skipped", plainly("dim")],
	["thinking", plainly(["dim", "italic"])],
	["result", plainly("dim")],
	["usage", plainly("dim")],
	["context", plainly("dim")],
	["tool", headedSegs],
]);

type Cell = [string, number, Style?];

function breakOf(cells: readonly Cell[], start: number, width: number): number {
	let end = start;
	for (let used = 0; end < cells.length; end++) {
		used += cells[end]?.[1] ?? 0;
		if (used > width) break;
	}
	// A row takes at least one cluster, so the wrap ends at any width.
	if (end === start) end++;
	if (end === cells.length) return end;
	for (let space = end; space > start; space--)
		if (cells[space]?.[0] === " ") return space;
	return end;
}

function joined(cells: readonly Seg[]): Seg[] {
	const segs: [string, Style?][] = [];
	for (const [text, style] of cells) {
		const last = segs.at(-1);
		if (last && last[1] === style) last[0] += text;
		else segs.push([text, style]);
	}
	return segs;
}

function wrapped(segs: readonly Seg[], width: number): Seg[][] {
	const cells = segs.flatMap(([text, style]) =>
		[...clusters(text)].map(([c, w]): Cell => [c, w, style]),
	);
	const rows: Seg[][] = [];
	let at = 0;
	while (at < cells.length) {
		const end = breakOf(cells, at, width);
		rows.push(
			joined(cells.slice(at, end).map(([c, , style]): Seg => [c, style])),
		);
		at = end;
		while (cells[at]?.[0] === " ") at++;
	}
	return rows;
}

const nodeWidthOf = (ir: Ir, graph: GraphIndex) =>
	Math.min(
		NODE_CAP,
		Math.max(
			0,
			...ir.nodes.map(
				(n) => n.id.length + graph.groupsOf(n.id).length * KEY_ROOM,
			),
		),
	);

const nameSegs = (ir: Ir, graph: GraphIndex, event: Annotated): Seg[] => {
	const name = flat(graph.instanceName(event));
	return [[`${GAP}${padCells(name, nodeWidthOf(ir, graph))}`]];
};

/** With `view.columns` above 0 the detail wraps at that width; at 0 it stays on one line. A batch passes one `graph` to index `ir` once. */
export function eventLine(
	ir: Ir,
	event: Annotated,
	view: View,
	named = true,
	graph: GraphIndex = indexGraph(ir),
): string {
	const [raw, detail] = wordOf(event);
	const word = flat(raw);
	const head: Seg[] = [
		[elapsed(event.at - view.concert.startedAt), "dim"],
		...(named ? nameSegs(ir, graph, event) : []),
		[GAP],
		[word, WORD_STYLE.get(word)],
		[`${" ".repeat(Math.max(0, WORD_WIDTH - Bun.stringWidth(word)))}${GAP}`],
	];
	const segs = (DETAIL_SEGS.get(word) ?? valueSegs)(firstLine(detail));
	return hanging(head, segs, view.columns, view.color);
}

export type Ending = {
	at?: string;
	reason?: string;
	/** Each output's port and value; `whole` keeps the value as it is, however long, as a path is. */
	outputs: readonly (readonly [
		port: string,
		value: unknown,
		whole?: boolean,
	])[];
	summary?: Summary;
};

export type Changes = { files: number; added: number; removed: number };

type Summary = {
	columns: number;
	changes?: Changes;
	hint: string;
	cutHint: string;
};

const LABEL_WIDTH = "changeset".length + GAP.length;

function concertSegs(view: View, label: Seg): Seg[] {
	const { id, unique, status } = view.concert;
	const tokens = view.tokens > 0 ? ` · ${compact(view.tokens)} tok` : "";
	return [
		label,
		...idSegs(id, unique),
		[GAP],
		[status, WORD_STYLE.get(status)],
		[`${GAP}${ranFor(view)}${tokens}`, "dim"],
	];
}

const sized = (n: number, noun: string) => `${n} ${noun}${n === 1 ? "" : "s"}`;

// A trailing newline ends a line, as `wc -l` counts.
const withoutFinalNewline = (text: string) => text.replace(/\r?\n$/, "");

function shapeText(value: string | object): string {
	if (typeof value === "string") {
		const lines = withoutFinalNewline(value).split(NEWLINE).length;
		return `text, ${lines > 1 ? sized(lines, "line") : sized([...value].length, "char")}`;
	}
	return Array.isArray(value)
		? `list, ${sized(value.length, "item")}`
		: `object, ${sized(Object.keys(value).length, "key")}`;
}

// A control character, or a line or paragraph separator: anything that would break a string's line.
const BREAKING = /[\p{Cc}\u2028\u2029]/u;
// The separators `JSON.stringify` leaves as they are.
const SEPARATORS = /[\u2028\u2029]/g;

const oneLine = (value: unknown) =>
	(typeof value === "string" && !BREAKING.test(value)) ||
	typeof value === "number" ||
	typeof value === "boolean" ||
	value === null
		? String(value)
		: JSON.stringify(value).replace(
				SEPARATORS,
				(c) => `\\u${c.charCodeAt(0).toString(16)}`,
			);

function outputText(value: unknown, whole: boolean, room?: number): string {
	const text = oneLine(value);
	const shaped =
		typeof value === "string" || (typeof value === "object" && value !== null);
	if (whole || room === undefined || !shaped) return text;
	const multiline =
		typeof value === "string" && NEWLINE.test(withoutFinalNewline(value));
	return multiline || Bun.stringWidth(text) > room ? shapeText(value) : text;
}

const changesSegs = ({ files, added, removed }: Changes): Seg[] => [
	[sized(files, "file")],
	[GAP],
	[`+${added}`, "green"],
	[" "],
	[`\u2212${removed}`, "red"],
];

export function cutTo(text: string, columns: number): string {
	if (Bun.stringWidth(text) <= columns) return text;
	const body = painted([[text]], false, columns - Bun.stringWidth(ELLIPSIS));
	return body.endsWith(RESET)
		? `${body.slice(0, -RESET.length)}${ELLIPSIS}${RESET}`
		: `${body}${ELLIPSIS}`;
}

export const wrapText = (text: string, width: number): string[] =>
	text === ""
		? [""]
		: wrapped([[text]], width).map((row) => row.map(([part]) => part).join(""));

export const hintLine = (text: string, color: boolean) =>
	line([[text, "dim"]], color);

/** With `view.columns` above 0 the reason wraps under the value column; with `ending.summary` a value too long for its row shows as its shape. */
export function closingBlock(
	view: View,
	{ at, reason, outputs, summary }: Ending = { outputs: [] },
	outputsColor = view.color,
): { head: string; outputs?: string } {
	const width = Math.max(
		LABEL_WIDTH,
		...outputs.map(([port]) => Bun.stringWidth(flat(port)) + GAP.length),
	);
	const label = (text: string): Seg => [padCells(flat(text), width), "dim"];
	const row = (name: string, value: readonly Seg[], columns = 0) =>
		hanging([label(name)], value, columns, view.color);
	const head = [
		line(concertSegs(view, label("concert")), view.color),
		...(at === undefined ? [] : [row("at", [[flat(at)]])]),
		...(reason === undefined
			? []
			: [row("reason", [[flat(reason), "yellow"]], view.columns)]),
	];
	const room = summary && summary.columns - width;
	const out = (name: string, value: readonly Seg[]) =>
		hanging([label(name)], value, 0, outputsColor);
	let shaped = false;
	const valueRows = outputs.map(([port, value, whole = false]) => {
		const text = outputText(value, whole, room);
		shaped ||= text !== oneLine(value);
		return out(port, valueSegs(text));
	});
	const rows = [
		...valueRows,
		...(summary?.changes ? [out("changes", changesSegs(summary.changes))] : []),
		...(summary
			? [hintLine(shaped ? summary.cutHint : summary.hint, outputsColor)]
			: []),
	];
	return {
		head: head.join("\n"),
		...(rows.length > 0 && { outputs: rows.join("\n") }),
	};
}

function trimmed(segs: readonly Seg[]): Seg[] {
	const kept = [...segs];
	while (kept.length > 0 && !kept.at(-1)?.[0].trim()) kept.pop();
	const [text = "", style] = kept.pop() ?? [];
	return text ? [...kept, [text.trimEnd(), style]] : kept;
}

function hanging(
	head: readonly Seg[],
	detail: readonly Seg[],
	columns: number,
	color: boolean,
): string {
	const lead = head.map(([text]) => text).join("");
	if (!detail.some(([text]) => text)) return line(trimmed(head), color);
	const indent = Bun.stringWidth(lead);
	const [first = [], ...more] =
		columns > 0
			? wrapped(detail, Math.max(MIN_DETAIL_WIDTH, columns - indent))
			: [detail];
	return [
		[...head, ...first],
		...more.map((row): Seg[] => [[" ".repeat(indent)], ...row]),
	]
		.map((row) => line(row, color))
		.join("\n");
}
