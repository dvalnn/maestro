import {
	type ConcertRecord,
	hostTextOf,
	type Records,
} from "@maestro/core/perform";
import { type ConcertEvent, indexGraph, tokensOf } from "@maestro/ir";
import { navigated, selectedUnder } from "@maestro/render-text/inspect";
import {
	type Annotated,
	agentsOf,
	eventLine,
	frame,
	headBlock,
	type Seen,
	seen,
	shortIds,
} from "@maestro/render-text/live";
import {
	type Browsed,
	ends,
	type Input,
	isInput,
	keysOf,
	NAV,
	type Nav,
	press,
} from "@maestro/render-text/press";
import { changesOf } from "./changeset";
import {
	type Colors,
	type Command,
	colorOf,
	type Deps,
	isSet,
	type Options,
	only,
	RECORDED,
	type Screen,
	textOf,
	type Values,
} from "./command";
import { actorOf, annotated, summaryOf } from "./host-text";
import {
	concertDoc,
	EXIT,
	exitOf,
	NAME_CONCERT,
	printClosing,
	resolveInstanceName,
	UNFRAMED,
	usageError,
	viewOf,
} from "./output";
import { withPager } from "./pager";
import {
	artifactsOf,
	concertOf,
	type Located,
	type Stored,
	withStore,
} from "./session";

const WATCH_POLL_MS = 100;
const ESC = "\u001b";
const CLEAR_BELOW = `${ESC}[J`;
const cursorUp = (lines: number) => `${ESC}[${lines}F`;
const STATE_CHANGES = new Set(["running", "settled", "reused"]);
// A height no frame reaches, so the final frame of a browsed watch shows every row.
const EVERY_ROW = Number.POSITIVE_INFINITY;
const FRAMES_TERMINAL = { columns: 120, rows: 40 };
const FRAMES_RULE = "──";
const KEY_TOKENS = /\s+/;

const WATCH_OPTIONS = {
	...RECORDED,
	json: {
		type: "boolean",
		desc: "Print a JSON Lines stream of events, ending with the concert document",
	},
	events: {
		type: "boolean",
		desc: "Show every event, tool calls and thinking among them, not the graph",
	},
	instance: {
		type: "string",
		arg: "id",
		desc: "Show only this instance's events, or a unique ending of its id; a group or scope id takes all under it; sets --events",
	},
	frames: {
		type: "string",
		arg: "keys",
		desc: "Print the browsed graph, then again after each of the space-separated keys",
		hidden: true,
	},
} as const satisfies Options;

type Terminal = NonNullable<Deps["terminal"]>;
type Show = (events: readonly ConcertEvent[], row: ConcertRecord) => void;

const jsonLines =
	(deps: Deps, all: boolean): Show =>
	(events) => {
		for (const e of events)
			if (all || STATE_CHANGES.has(e.type)) deps.stdout(JSON.stringify(e));
	};

const eventLines =
	(deps: Deps, store: Records, color: boolean, terminal?: Terminal): Show =>
	(events, row) => {
		const size = terminal && { ...UNFRAMED, ...terminal() };
		const view = viewOf(store, row, color, size);
		const graph = indexGraph(row.ir);
		for (const e of annotated(events, hostTextOf(deps.hosts, row.ir)))
			deps.stdout(eventLine(row.ir, e, view, true, graph));
	};

function drawingOf(
	deps: Deps,
	store: Records,
	terminal: Terminal,
	color: boolean,
) {
	let state: Seen = new Map();
	const short = shortIds(store.ids());
	return {
		fold(
			events: readonly ConcertEvent[],
			row: ConcertRecord,
			sink?: Annotated[],
		): Seen {
			const read = annotated(events, hostTextOf(deps.hosts, row.ir));
			if (sink) sink.push(...read);
			state = seen(state, read);
			return state;
		},
		read(row: ConcertRecord) {
			const hostText = hostTextOf(deps.hosts, row.ir);
			const view = viewOf(store, row, color, {
				...terminal(),
				tokens: tokensOf(store.metrics(row.id)),
				unique: short.unique(row.id),
			});
			const instances = store.instances(row.id).map((i) => ({
				...i,
				actor: actorOf(i.enrichment, i.node, hostText),
				summary: summaryOf(i.enrichment, i.node, hostText),
			}));
			return { view, agents: agentsOf(instances), instances };
		},
	};
}

type Redraw = {
	draw(text: string): void;
	erase(): void;
	/** `fresh`'s text is drawn again after `output` when it gives one, none when it throws, else the text as it was. */
	around<T>(output: () => T, fresh: () => string | undefined): T;
};

const freshOr = (fresh: () => string | undefined, text: string | undefined) => {
	try {
		return fresh() ?? text;
	} catch {
		// The block stays away until the next poll draws it at the width then.
		return undefined;
	}
};

// `columns` is the terminal's current width, so a line that wrapped counts as the lines it took.
function redrawn(write: (text: string) => void, columns: () => number): Redraw {
	let last: string | undefined;
	let shown = false;
	let printing = false;
	const height = (text: string) => {
		const width = columns();
		return text
			.split("\n")
			.reduce(
				(sum, line) =>
					sum + Math.max(1, Math.ceil(Bun.stringWidth(line) / width)),
				0,
			);
	};
	const take = (text: string) => `${cursorUp(height(text))}${CLEAR_BELOW}`;
	const self: Redraw = {
		draw(text) {
			if (text === last && shown) return;
			const erase = last === undefined || !shown ? "" : take(last);
			write(`${erase}${text}`);
			last = text;
			shown = true;
		},
		erase() {
			if (last === undefined || !shown) return;
			// `write` ends its text with a newline, so the cursor goes one line further up to land on the first line.
			write(`${take(last)}${cursorUp(1)}`);
			shown = false;
		},
		around(output, fresh) {
			// One print can reach the terminal through several wrapped writers; only the outermost moves the block.
			if (printing) return output();
			printing = true;
			const text = last;
			self.erase();
			try {
				return output();
			} finally {
				// Cleared after the redraw, so a print the host's text hook makes meanwhile does not redraw again.
				try {
					const again = freshOr(fresh, text);
					if (again !== undefined) self.draw(again);
				} finally {
					printing = false;
				}
			}
		},
	};
	return self;
}

function frames(
	deps: Deps,
	store: Records,
	terminal: Terminal,
	color: boolean,
): Show {
	const drawing = drawingOf(deps, store, terminal, color);
	const screen = redrawn(deps.stdout, () => terminal().columns);
	return (events, row) => {
		const state = drawing.fold(events, row);
		const { view, agents } = drawing.read(row);
		screen.draw(frame(row.ir, state, view, agents));
	};
}

const PRINTERS = ["log", "info", "debug", "warn", "error"] as const;

// `process.stdout` is read only when `shared`: reading it makes fd 1 non-blocking, which loses a large write to a
// slow pipe.
function guarded(
	around: <T>(output: () => T) => T,
	shared: boolean,
): () => void {
	const originals = PRINTERS.map((name) => [name, console[name]] as const);
	for (const [name, print] of originals)
		console[name] = (...args: unknown[]) =>
			around(() => print.apply(console, args));
	const stream = shared ? process.stdout : undefined;
	const write = stream?.write;
	if (stream && write)
		stream.write = ((...args: unknown[]) =>
			around(() => Reflect.apply(write, stream, args))) as typeof stream.write;
	return () => {
		for (const [name, print] of originals) console[name] = print;
		if (stream && write) stream.write = write;
	};
}

export function drawLiveBlock(
	deps: Deps,
	store: Records,
	first: ConcertRecord,
	{ terminal, color }: { terminal: () => { columns: number }; color: boolean },
): () => Promise<void> {
	const columns = () => terminal().columns;
	const drawing = drawingOf(
		deps,
		store,
		() => ({ columns: columns(), rows: 0 }),
		color,
	);
	const screen = redrawn(deps.stderr, columns);
	let latest: (() => string) | undefined;
	const restore = guarded(
		(output) => screen.around(output, () => latest?.()),
		deps.terminal !== undefined,
	);
	const quit = Promise.withResolvers<void>();
	const polling = polled(
		store,
		first,
		(events, row) => {
			try {
				const state = drawing.fold(events, row);
				latest = () => headBlock(row.ir, state, drawing.read(row).view);
				screen.draw(latest());
			} catch {
				// A host's text hook threw: the block keeps its last text, and the next tick draws again.
			}
		},
		quit.promise,
	).catch(() => undefined);
	return async () => {
		quit.resolve();
		await polling;
		restore();
		screen.erase();
	};
}

type WatchEnd = "json" | "block" | "row";

function showOf(
	deps: Deps,
	store: Records,
	values: Values,
	json: boolean,
): { show: Show; live: boolean; ending: WatchEnd } {
	const all =
		isSet(values, "events") || textOf(values, "instance") !== undefined;
	const terminal = json ? undefined : deps.terminal;
	const live = terminal !== undefined;
	const color = live && colorOf(deps, values).out;
	if (!terminal && (json || !all))
		return { show: jsonLines(deps, all), live, ending: "json" };
	return !all && terminal
		? { show: frames(deps, store, terminal, color), live, ending: "block" }
		: { show: eventLines(deps, store, color, terminal), live, ending: "row" };
}

async function polled(
	store: Records,
	first: ConcertRecord,
	show: Show,
	quit?: Promise<void>,
): Promise<ConcertRecord> {
	let row = first;
	let cursor = 0;
	let quitting = false;
	const quits = (quit ?? new Promise<never>(() => {})).then(() => {
		quitting = true;
	});
	for (;;) {
		// The row is read before the events: every event of a settled concert but a
		// later ruling is committed before its row settles.
		const events = store.events(row.id, cursor);
		cursor = events.at(-1)?.seq ?? cursor;
		show(events, row);
		if (row.status !== "running") return row;
		// A quit ends the wait at once, so a settled concert's closing block does not wait out the poll.
		await Promise.race([Bun.sleep(WATCH_POLL_MS), quits]);
		if (quitting) return row;
		row = store.find(row.id) ?? row;
	}
}

type Render = (nav: Nav) => Browsed;

function pressed(
	render: Render,
	rendered: Browsed,
	inputs: readonly Input[],
): Browsed | undefined {
	let next = rendered;
	for (const input of inputs) {
		if (ends(input, next.nav)) return undefined;
		next = render(press(input, next));
	}
	return next;
}

async function browsed(
	{ session, store, values }: Stored,
	screen: Screen,
	first: ConcertRecord,
	terminal: Terminal,
): Promise<number> {
	const color = colorOf(session.deps, values);
	const drawing = drawingOf(session.deps, store, terminal, color.out);
	const quit = Promise.withResolvers<void>();
	let row = first;
	let state: Seen = new Map();
	let shown: Browsed | undefined;
	let drawn: string | undefined;
	const kept: Annotated[] = [];
	const render: Render = (nav) => {
		const { view, agents, instances } = drawing.read(row);
		return navigated(row.ir, state, view, agents, nav, {
			events: kept,
			instances,
		});
	};
	const paint = (next: Browsed, force: boolean) => {
		shown = next;
		const text = next.lines.join("\n");
		if (force || text !== drawn) screen.draw(next.lines);
		drawn = text;
	};
	const onKey = (chunk: string) => {
		const next = pressed(render, render(shown?.nav ?? NAV), keysOf(chunk));
		if (next === undefined) quit.resolve();
		else paint(next, chunk === "");
	};
	try {
		screen.enter(onKey);
		row = await polled(
			store,
			row,
			(events, read) => {
				row = read;
				state = drawing.fold(events, read, kept);
				paint(render(shown?.nav ?? NAV), false);
			},
			quit.promise,
		);
		await quit.promise;
	} finally {
		screen.leave();
	}
	const { view, agents } = drawing.read(row);
	session.deps.stdout(
		frame(row.ir, state, { ...view, rows: EVERY_ROW }, agents),
	);
	if (row.status === "running") return EXIT.interrupted;
	return closed(session, store, row, { color, ending: "block" });
}

function inputsOf(keys: string): Input[] {
	return keys
		.split(KEY_TOKENS)
		.filter(Boolean)
		.flatMap((token) => {
			const inputs = isInput(token) ? [token] : keysOf(token);
			if (inputs.length > 0) return inputs;
			throw usageError(
				`--frames names no key: '${token}'`,
				"Name keys as typed, such as j or [, or as down, enter or esc",
			);
		});
}

function framed(
	{ session, store, values }: Stored,
	row: ConcertRecord,
	inputs: readonly Input[],
): number {
	const { deps } = session;
	const terminal = deps.terminal ?? (() => FRAMES_TERMINAL);
	const drawing = drawingOf(deps, store, terminal, colorOf(deps, values).out);
	const kept: Annotated[] = [];
	const state = drawing.fold(store.events(row.id, 0), row, kept);
	const { view, agents, instances } = drawing.read(row);
	const render: Render = (nav) =>
		navigated(row.ir, state, view, agents, nav, { events: kept, instances });
	let shown = render(NAV);
	deps.stdout(shown.lines.join("\n"));
	for (const input of inputs) {
		const next = pressed(render, shown, [input]);
		if (next === undefined) break;
		shown = next;
		deps.stdout(`${FRAMES_RULE} ${input}`);
		deps.stdout(shown.lines.join("\n"));
	}
	return row.status === "running" ? EXIT.ok : exitOf(row.status);
}

function narrowed(show: Show, row: ConcertRecord, id: string): Show {
	const graph = indexGraph(row.ir);
	const has = (node: string) => graph.nodes.has(node) || graph.scopes.has(node);
	const exact = graph.parseSelector(id);
	const { node, keys } =
		exact !== undefined && has(exact.node)
			? exact
			: {
					node: resolveInstanceName(
						id,
						[...graph.nodes.keys(), ...graph.scopes.keys()],
						row.id,
					),
					keys: [],
				};
	return (events, read) => show(selectedUnder(graph, node, keys, events), read);
}

function watchChecked(values: Values, positionals: readonly string[]) {
	const prefix = only(positionals, "concert", NAME_CONCERT);
	const keys = textOf(values, "frames");
	return { prefix, inputs: keys === undefined ? undefined : inputsOf(keys) };
}

async function watched(
	stored: Stored,
	{ prefix, inputs }: ReturnType<typeof watchChecked>,
) {
	const { session, store, values, json } = stored;
	const { deps } = session;
	const instance = textOf(values, "instance");
	const row = concertOf(store, prefix);
	if (inputs !== undefined) return framed(stored, row, inputs);
	const { show: all, live, ending } = showOf(deps, store, values, json);
	const narrow = (show: Show) =>
		instance === undefined ? show : narrowed(show, row, instance);
	if (live && row.status === "running")
		deps.stderr(
			`watching concert ${row.id}; ctrl-c stops watching, not the concert`,
		);
	if (deps.screen && deps.terminal && ending === "block")
		return browsed(stored, deps.screen, row, deps.terminal);
	// Only the record says the concert has settled, which `pages` cannot see: its event lines are paged here, and the
	// closing row is printed after the pager closes.
	const settled =
		live && ending === "row" && row.status !== "running"
			? await withPager(deps, true, (paged) =>
					polled(store, row, narrow(showOf(paged, store, values, json).show)),
				)
			: await polled(store, row, narrow(all));
	return closed(session, store, settled, {
		color: colorOf(deps, values),
		ending,
	});
}

async function closed(
	session: Located,
	store: Records,
	row: ConcertRecord,
	{ color, ending }: { color: Colors; ending: WatchEnd },
) {
	const result = store.result(row.id);
	const doc = concertDoc(store, row.id, result, artifactsOf(session, row.id));
	if (ending === "json")
		session.deps.stdout(JSON.stringify({ type: "concert", ...doc }));
	else if (result)
		printClosing(session.deps, store, row, result, {
			color,
			artifacts: ending === "block" ? artifactsOf(session, row.id) : undefined,
			changes:
				ending === "block"
					? await changesOf({ session, store }, row.id)
					: undefined,
		});
	return exitOf(doc.status);
}

export const watch: Command = {
	usage: "watch <concert> [flags]  (alias: w)",
	arguments: [["<concert>", "A concert, as 'maestro ls' lists it"]],
	options: WATCH_OPTIONS,
	execute: (args, deps) =>
		withStore(
			{
				options: WATCH_OPTIONS,
				fix: "Flags are listed in 'maestro watch --help'",
				check: watchChecked,
			},
			args,
			deps,
			watched,
		),
};
