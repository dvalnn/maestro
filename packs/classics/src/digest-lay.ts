import type {
	Day,
	Decided,
	DecidedLine,
	Item,
	Moved,
	Reply,
	Shipped,
	Source,
} from "./digest";

export type Change = Shipped | Moved;
export type Tagged<T> = { tag: string; item: T };
type Words = Omit<DecidedLine, "of">;
/** One row of the page: the items it covers, the sources of the notes it cites, and the agent's words. */
export type Row<T> = { items: T[]; cited: Source[]; words: Words };
export type Topic = {
	name: string;
	/** Set where the agent worded the topic. */
	said?: { title: string; text: string };
	rows: Row<Change>[];
};
export type Laid = {
	topics: Topic[];
	decisions: Row<Tagged<Decided>>[];
	/** The decisions the agent marked as small. */
	small: Row<Tagged<Decided>>[];
	/** The agent's lines left out, as each names an item it cannot word, or one an earlier line took. */
	refused: number;
};

const OTHER = "Other";

const isChange = (item: Item): item is Change =>
	item.kind === "shipped" || item.kind === "moved";
const isDecided = (item: Item): item is Decided => item.kind === "decided";

/** Whether the day holds an item an agent may word. */
export const isWordable = ({ items }: Day) =>
	items.some((item) => isChange(item) || isDecided(item));

/** Whether the day has nothing to draw. */
export const isQuiet = ({ items }: Day) =>
	items.every((item) => item.kind === "note");

export const tagged = <T>(letter: string, items: T[]): Tagged<T>[] =>
	items.map((item, i) => ({ tag: `${letter}${i + 1}`, item }));

const shareTicket = (a: Change, b: Change) =>
	a.about.some((ticket) => b.about.includes(ticket));

type Linked = (a: Change, b: Change) => boolean;

// The changes linked to this one, directly or through others, in the day file's order.
function chainOf(change: Change, changes: Change[], linked: Linked): Change[] {
	let chain = [change];
	let size = 0;
	while (chain.length > size) {
		size = chain.length;
		const known = chain;
		chain = changes.filter((c) => known.some((k) => k === c || linked(k, c)));
	}
	return chain;
}

const factsName = (change: Change, changes: Change[]) =>
	chainOf(change, changes, shareTicket).find((c) => c.group)?.group ?? OTHER;

// `undefined` when the line names an unknown item, one of another kind, or notes alone.
function rowOf<T extends Item>(
	entry: string | DecidedLine,
	byId: Map<string, Item>,
	wanted: (item: Item) => item is T,
): Row<T> | undefined {
	const { of, ...words } = typeof entry === "string" ? { of: entry } : entry;
	const named = [...new Set([of].flat())].map((id) => byId.get(id));
	const items: T[] = [];
	const cited: Source[] = [];
	for (const item of named) {
		if (item && wanted(item)) items.push(item);
		else if (item?.kind === "note") cited.push(...item.sources);
		else return undefined;
	}
	return items.length ? { items, cited, words } : undefined;
}

// Each item goes to the first row that names it. A row's words speak of all its items, so a row that lost any is
// replaced by bare rows of the rest.
function firstNaming<T, R extends Row<T>>(named: R[]) {
	const taken = new Set<T>();
	let left = 0;
	const rows = named.flatMap((row) => {
		const free = row.items.filter((item) => !taken.has(item));
		for (const item of free) taken.add(item);
		if (free.length === row.items.length) return [row];
		if (free.length) left++;
		return free.map((item) => ({ ...row, ...bare(item) }));
	});
	return { rows, left };
}

const bare = <T>(item: T): Row<T> => ({ items: [item], cited: [], words: {} });

function topicsOf(
	changes: Change[],
	said: Reply["topics"],
	named: (Row<Change> & { topic: number })[],
): Topic[] {
	const topics: Topic[] = said.map(({ name, title, text }) => ({
		name,
		said: { title, text },
		rows: [],
	}));
	// Changes that one line covers stay together, as those that share a ticket do.
	const linked: Linked = (a, b) =>
		shareTicket(a, b) ||
		named.some(({ items }) => items.includes(a) && items.includes(b));
	const homeOf = (change: Change) => {
		const chain = chainOf(change, changes, linked);
		const first = named.find((row) => row.items.some((c) => chain.includes(c)));
		return first && topics[first.topic];
	};
	for (const row of named) {
		const [change] = row.items;
		if (change) homeOf(change)?.rows.push(row);
	}
	const covered = new Set(named.flatMap((row) => row.items));
	const factual = (name: string) => {
		const found = topics.find((t) => t.name === name && t.rows.length);
		if (found) return found;
		const made: Topic = { name, rows: [] };
		topics.push(made);
		return made;
	};
	for (const change of changes.filter((c) => !covered.has(c))) {
		const home = homeOf(change) ?? factual(factsName(change, changes));
		home.rows.push(bare(change));
	}
	return topics.filter((t) => t.rows.length);
}

function decisionsOf(
	decided: Tagged<Decided>[],
	named: Row<Decided>[],
): Row<Tagged<Decided>>[] {
	const orderOf = (item: Decided) => decided.findIndex((d) => d.item === item);
	const ordered = named.map((row) => ({
		...row,
		items: decided.filter((d) => row.items.includes(d.item)),
	}));
	const covered = new Set(named.flatMap((row) => row.items));
	const rest = decided.filter((d) => !covered.has(d.item)).map(bare);
	const first = ({ items: [d] }: Row<Tagged<Decided>>) =>
		d ? orderOf(d.item) : 0;
	return [...ordered, ...rest].sort((a, b) => first(a) - first(b));
}

/** Lays the agent's reply, when there is one, over the day's facts: the reply costs words, never a fact. */
export function layOut({ items }: Day, reply?: Reply): Laid {
	const byId = new Map(items.map((item) => [item.id, item]));
	const said = reply?.topics ?? [];
	const changeLines = said.flatMap(({ has }, topic) =>
		has.map((entry) => ({ topic, row: rowOf(entry, byId, isChange) })),
	);
	const decidedLines = (reply?.decided ?? []).map((entry) =>
		rowOf(entry, byId, isDecided),
	);
	const changeRows = changeLines.flatMap(({ topic, row }) =>
		row ? [{ ...row, topic }] : [],
	);
	const decidedRows = decidedLines.flatMap((row) => (row ? [row] : []));
	const lines = changeLines.length + decidedLines.length;
	const named = firstNaming(changeRows);
	const ruled = firstNaming(decidedRows);
	const unknown = lines - changeRows.length - decidedRows.length;
	const changes = items.filter(isChange);
	const topics = topicsOf(changes, said, named.rows);
	const decided = tagged("D", items.filter(isDecided));
	const rows = decisionsOf(decided, ruled.rows);
	return {
		topics,
		decisions: rows.filter(({ words }) => !words.small),
		small: rows.filter(({ words }) => words.small),
		refused: unknown + named.left + ruled.left,
	};
}
