import type { Focus, Folds, Row } from "./tree";

/** `scroll` is the first event line in view; `tail` keeps the newest in view. */
export type Inspect = { key: string; scroll: number; tail: boolean };

/** `cursor` is the key of the row under it, `index` its place among the rows, `top` the first row in the viewport. */
export type Nav = Folds & {
	follow: boolean;
	cursor?: string;
	index: number;
	top: number;
	inspect?: Inspect;
};

export const NAV: Nav = {
	follow: true,
	path: [],
	index: 0,
	top: 0,
	open: new Map(),
	pins: new Map(),
};

export type Browsed = {
	lines: string[];
	nav: Nav;
	rows: readonly Row[];
	body: number;
	failure?: Focus;
	scrollMax?: number;
};

const INPUTS = [
	"up",
	"down",
	"left",
	"right",
	"toggle",
	"pageUp",
	"pageDown",
	"first",
	"last",
	"previous",
	"next",
	"failure",
	"follow",
	"enter",
	"esc",
	"quit",
	"interrupt",
] as const;
export type Input = (typeof INPUTS)[number];

export const isInput = (text: string): text is Input =>
	(INPUTS as readonly string[]).includes(text);

const ESC = "\u001b";
const KEYS: ReadonlyMap<string, Input> = new Map([
	["k", "up"],
	[`${ESC}[A`, "up"],
	[`${ESC}OA`, "up"],
	["j", "down"],
	[`${ESC}[B`, "down"],
	[`${ESC}OB`, "down"],
	["h", "left"],
	[`${ESC}[D`, "left"],
	[`${ESC}OD`, "left"],
	["l", "right"],
	[`${ESC}[C`, "right"],
	[`${ESC}OC`, "right"],
	[" ", "toggle"],
	["u", "pageUp"],
	[`${ESC}[5~`, "pageUp"],
	["d", "pageDown"],
	[`${ESC}[6~`, "pageDown"],
	["g", "first"],
	[`${ESC}[H`, "first"],
	[`${ESC}OH`, "first"],
	[`${ESC}[1~`, "first"],
	[`${ESC}[7~`, "first"],
	["G", "last"],
	[`${ESC}[F`, "last"],
	[`${ESC}OF`, "last"],
	[`${ESC}[4~`, "last"],
	[`${ESC}[8~`, "last"],
	["[", "previous"],
	["]", "next"],
	["e", "failure"],
	["f", "follow"],
	["\r", "enter"],
	[ESC, "esc"],
	["q", "quit"],
	["\u0003", "interrupt"],
]);
// One key's input: a CSI or SS3 escape sequence whole, else one character.
const KEY_INPUT = new RegExp(
	`${ESC}\\[[0-9;]*[A-Za-z~]|${ESC}O[A-Za-z]|.`,
	"gsu",
);

export const keysOf = (chunk: string): Input[] =>
	[...chunk.matchAll(KEY_INPUT)].flatMap(([input]) => KEYS.get(input) ?? []);

export const SCROLL_MARGIN = 2;

const indexOf = (rows: readonly Row[], key: string | undefined) =>
	rows.findIndex((r) => r.key === key);

function cursorIndex(nav: Nav, rows: readonly Row[]): number {
	const own = indexOf(rows, nav.cursor);
	if (own >= 0) return own;
	for (const key of [...nav.path].reverse()) {
		const at = indexOf(rows, key);
		if (at >= 0) return at;
	}
	return Math.max(0, Math.min(nav.index, rows.length - 1));
}

export function resolve(nav: Nav, rows: readonly Row[], body: number): Nav {
	const index = cursorIndex(nav, rows);
	const low = index - body + 1 + SCROLL_MARGIN;
	const high = index - SCROLL_MARGIN;
	const top = Math.max(
		0,
		Math.min(Math.max(nav.top, low), high, rows.length - body),
	);
	return { ...nav, index, top, cursor: rows[index]?.key };
}

function pathTo(rows: readonly Row[], row: Row): string[] {
	const byKey = new Map(rows.map((r) => [r.key, r]));
	const path: string[] = [];
	for (let p = row.parent; p !== undefined; p = byKey.get(p)?.parent)
		path.unshift(p);
	return path;
}

function moved(nav: Nav, f: Browsed, index: number): Nav {
	const at = Math.max(0, Math.min(f.rows.length - 1, index));
	const row = f.rows[at];
	if (row === undefined) return nav;
	return {
		...nav,
		follow: false,
		index: at,
		cursor: row.key,
		path: pathTo(f.rows, row),
	};
}

const withOpen = (nav: Nav, keys: readonly string[], open: boolean): Nav => ({
	...nav,
	open: new Map([
		...nav.open,
		...keys.map((k): [string, boolean] => [k, open]),
	]),
});

function opened(nav: Nav, f: Browsed, row: Row | undefined): Nav {
	if (row?.open === false) return withOpen(nav, [row.key], true);
	return row?.open ? moved(nav, f, nav.index + 1) : nav;
}

function closed(nav: Nav, f: Browsed, row: Row | undefined): Nav {
	if (row?.open) return withOpen(nav, [row.key], false);
	const parent = indexOf(f.rows, row?.parent);
	return parent < 0 ? nav : moved(nav, f, parent);
}

function sequentialOf(f: Browsed, row: Row | undefined): Row | undefined {
	const byKey = new Map(f.rows.map((r) => [r.key, r]));
	let at = row;
	while (at !== undefined && at.iterations === undefined)
		at = at.parent === undefined ? undefined : byKey.get(at.parent);
	return at;
}

function stepped(nav: Nav, f: Browsed, by: number): Nav {
	const group = sequentialOf(f, f.rows[nav.index]);
	if (group?.iterations === undefined) return nav;
	const { keys, shown } = group.iterations;
	const to = keys[keys.indexOf(shown) + by];
	if (to === undefined) return nav;
	const pins = new Map(nav.pins);
	if (to === keys.at(-1)) pins.delete(group.key);
	else pins.set(group.key, to);
	const at = moved(nav, f, f.rows.indexOf(group));
	return { ...withOpen(at, [group.key], true), pins };
}

function failed(nav: Nav, failure: Focus | undefined): Nav {
	if (failure === undefined) return nav;
	return {
		...withOpen(nav, failure.path, true),
		follow: false,
		cursor: failure.key,
		path: failure.path,
		pins: new Map([...nav.pins, ...failure.pins]),
	};
}

const followed = (nav: Nav): Nav =>
	nav.follow
		? { ...nav, follow: false }
		: { ...nav, follow: true, pins: new Map() };

export const ends = (input: Input, nav: Nav) =>
	input === "interrupt" || (input === "quit" && nav.inspect === undefined);

const MOVES: ReadonlyMap<Input, { lines: number; pages: number }> = new Map([
	["up", { lines: -1, pages: 0 }],
	["down", { lines: 1, pages: 0 }],
	["pageUp", { lines: 0, pages: -1 }],
	["pageDown", { lines: 0, pages: 1 }],
	["first", { lines: Number.NEGATIVE_INFINITY, pages: 0 }],
	["last", { lines: Number.POSITIVE_INFINITY, pages: 0 }],
]);
const BACK: ReadonlySet<Input> = new Set(["left", "enter", "esc", "quit"]);
const STEPS: ReadonlyMap<Input, number> = new Map([
	["previous", -1],
	["next", 1],
]);

function movedBy(input: Input, at: number, body: number): number | undefined {
	const move = MOVES.get(input);
	return move && at + move.lines + move.pages * body;
}

function inspected(input: Input, f: Browsed, at: Inspect): Nav {
	if (BACK.has(input)) return { ...f.nav, inspect: undefined };
	const to = movedBy(input, at.scroll, f.body);
	if (to === undefined) return f.nav;
	const max = f.scrollMax ?? 0;
	const scroll = Math.max(0, Math.min(max, to));
	return { ...f.nav, inspect: { ...at, scroll, tail: scroll >= max } };
}

const toggled = (nav: Nav, row: Row | undefined): Nav =>
	row?.open === undefined ? nav : withOpen(nav, [row.key], !row.open);

const inspecting = (nav: Nav, row: Row | undefined): Nav =>
	row === undefined
		? nav
		: { ...nav, inspect: { key: row.key, scroll: 0, tail: true } };

function browsed(input: Input, f: Browsed): Nav {
	const { nav } = f;
	const row = f.rows[nav.index];
	const to = movedBy(input, nav.index, f.body);
	if (to !== undefined) return moved(nav, f, to);
	const by = STEPS.get(input);
	if (by !== undefined) return stepped(nav, f, by);
	switch (input) {
		case "right":
			return opened(nav, f, row);
		case "left":
			return closed(nav, f, row);
		case "toggle":
			return toggled(nav, row);
		case "failure":
			return failed(nav, f.failure);
		case "follow":
			return followed(nav);
		case "enter":
			return inspecting(nav, row);
		default:
			return nav;
	}
}

export const press = (input: Input, f: Browsed): Nav =>
	f.nav.inspect ? inspected(input, f, f.nav.inspect) : browsed(input, f);
