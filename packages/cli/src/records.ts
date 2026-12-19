import { join } from "node:path";
import { tildeOf } from "@maestro/core";
import {
	type ApprovalRequest,
	type ConcertFilter,
	type ConcertRecord,
	openRecord,
	type Records,
	type Ruling,
	Unrulable,
	unrulable,
} from "@maestro/core/perform";
import {
	type ArtifactRef,
	compact,
	DURATION_EXAMPLE,
	type Ir,
	indexGraph,
	MS_PER_UNIT,
	tokensOf,
} from "@maestro/ir";
import {
	agentText,
	cutTo,
	duration,
	flat,
	hintLine,
	layout,
	type ShortIds,
	shellArg,
	shortIds,
	stateWord,
	wrapText,
} from "@maestro/render-text/live";
import { portedArtifacts } from "./artifact";
import { changesetPointer, changesOf } from "./changeset";
import {
	COMMON,
	type Command,
	colorOf,
	columnsOf,
	type Deps,
	FILTER_OPTIONS,
	filterOf,
	isSet,
	type Options,
	only,
	peek,
	RECORDED,
	splitFirst,
	textOf,
	type Values,
} from "./command";
import {
	actorFieldsOf,
	actorOf,
	detailsOf,
	hostTextOf,
	notesOf,
	reportOf,
	valuesOf,
} from "./host-text";
import {
	ArgumentError,
	absent,
	CliError,
	concertDoc,
	EXIT,
	elapsedOf,
	exitOf,
	failure,
	fittedTable,
	formatBytes,
	giving,
	jsonAgain,
	jsonOf,
	laidOut,
	listedOf,
	NAME_CONCERT,
	orAbsent,
	paint,
	parseCount,
	parseDuration,
	parseTour,
	printClosing,
	resolveInstanceName,
	resultDoc,
	staleCell,
	table,
	usageError,
	withArtifactPaths,
	wrapping,
} from "./output";
import {
	artifactsOf,
	concertOf,
	concertsOf,
	instancesInOrder,
	isMaestro,
	type Located,
	type Stored,
	withStore,
} from "./session";

const LIST_LIMIT = 20;
/** How long `kill` waits for a concert to settle after it signals its process. */
const KILL_GRACE_S = 10;
const KILL_GRACE_MS = KILL_GRACE_S * MS_PER_UNIT.s;

/** `ls` reads the record alone, so it takes no `--preset` or `-c` (ADR 0019). */
const LS_OPTIONS = {
	...RECORDED,
	...FILTER_OPTIONS,
	limit: {
		type: "string",
		arg: "count",
		desc: `Show at most this many, newest first (default ${LIST_LIMIT})`,
	},
	all: {
		type: "boolean",
		desc: "Show every concert that matches, newest first",
	},
	report: {
		type: "string",
		arg: "field",
		desc: "One row per entry of this report field in the listed concerts",
	},
} as const satisfies Options;

/**
 * What a listing row holds of a concert's record: what places it, including the `facts` its hosts gave, and tells how
 * it fared, and `elapsedMs`, its run time, up to now while it runs. A listing composes no snapshot.
 */
const rowColumns = (concert: ConcertRecord) => {
	const {
		id,
		pack,
		composition,
		status,
		workspace,
		tour,
		title,
		encoreOf,
		startedAt,
		settledAt,
		diskUse,
		facts,
	} = concert;
	return {
		id,
		pack,
		composition,
		status,
		workspace,
		tour,
		title,
		encoreOf,
		startedAt,
		settledAt,
		diskUse,
		facts,
		elapsedMs: elapsedOf(concert),
	};
};

/** A concert's `ls --json` row: its `rowColumns`, `short` id, token total, the count of its notes by heading and its verdict, `reason` and `resultNode`, null where it has none. */
const listRow = (
	store: Stored["store"],
	concert: ConcertRecord,
	short: string,
	notes: Record<string, number>,
) => ({
	...rowColumns(concert),
	short,
	tokens: tokensOf(store.metrics(concert.id)),
	notes,
	reason: concert.reason ?? null,
	// An ok concert keeps its result node in the record, but has no verdict to name it for.
	resultNode:
		concert.reason === undefined ? null : (concert.resultNode ?? null),
});

const tokenCell = (tokens: number, color: boolean) =>
	tokens > 0 ? compact(tokens) : absent(color);

/** What follows a concert's status in `ls` when its instances have notes. */
const NOTED_MARK = "•";

/** What `ls --help` says of the mark. */
const NOTED_HELP = `${NOTED_MARK} after a status: its instances left notes ('maestro ls <concert>' shows them)`;

/** An instance's name and its notes, by heading. */
type Noted = { name: string; notes: Record<string, string[]> };

/** The notes of `noted` under each heading, in the order first met, as `[instance, entry]` rows. */
function noteSections(noted: readonly Noted[]): Map<string, string[][]> {
	const sections = new Map<string, string[][]>();
	for (const { name, notes } of noted)
		for (const [heading, entries] of Object.entries(notes))
			sections.set(heading, [
				...(sections.get(heading) ?? []),
				...entries.map((entry) => [name, flat(entry)]),
			]);
	return sections;
}

/**
 * The lines of `noted`'s sections, each a blank line, its heading, then one `<instance>  <entry>` line each. A line
 * wider than `columns` cells is cut with `…`, followed by a dim hint line giving `command`, which reads the full notes.
 */
function notesLines(
	noted: readonly Noted[],
	command: string,
	color: boolean,
	columns: number,
): string[] {
	const fit = giving(columns, [{ column: 1, floor: 1 }]);
	let cut = false;
	const lines = [...noteSections(noted)].flatMap(([heading, rows]) => {
		const laid = laidOut(rows, false, fit);
		const head = columns === 0 ? heading : cutTo(heading, columns);
		cut ||= laid.cut || head !== heading;
		return ["", paint("bold", head, color), ...laid.text.split("\n")];
	});
	if (!cut) return lines;
	return [...lines, hintLine(`Full notes: ${command}`, color)];
}

/** How many entries the notes of each of `concerts`' current instances hold, by concert id, then by heading. */
function noteCounts(
	{ store, session }: Stored,
	concerts: readonly ConcertRecord[],
): Map<string, Record<string, number>> {
	const texts = new Map(
		concerts.map((c) => [c.id, hostTextOf(session.deps.hosts, c.ir)]),
	);
	const counts = new Map(
		concerts.map((c): [string, Record<string, number>] => [c.id, {}]),
	);
	for (const { concert, node, enrichment } of store.enrichments([
		...texts.keys(),
	])) {
		const count = counts.get(concert) ?? {};
		const hostText = texts.get(concert);
		const notes = hostText ? notesOf(enrichment, node, hostText) : {};
		for (const [heading, entries] of Object.entries(notes))
			count[heading] = (count[heading] ?? 0) + entries.length;
	}
	return counts;
}

/** The report fields the loaded hosts declare, each once. */
const reportFieldsOf = (hosts: Deps["hosts"]) => [
	...new Set(hosts.flatMap((h) => Object.keys(h.text?.reportFields ?? {}))),
];

/**
 * The report field `--report` names, if given.
 * @throws CliError, a usage error, beside a concert, or for a field no loaded host declares.
 */
function reportFieldOf(
	values: Values,
	id: string | undefined,
	hosts: Deps["hosts"],
): string | undefined {
	const field = textOf(values, "report");
	if (field === undefined) return undefined;
	if (id !== undefined)
		throw usageError(
			"--report lists entries across concerts, and takes no <concert>",
			"Read one instance's report with 'maestro ls <concert> <instance> --json'",
		);
	const fields = reportFieldsOf(hosts);
	if (!fields.includes(field))
		throw usageError(
			`--report ${shellArg(field)} is no report field a loaded host declares`,
			fields.length > 0
				? `Use one of: ${fields.join(", ")}`
				: "No loaded host declares a report field",
		);
	return field;
}

/**
 * The concert `ls` is to show, if any, the report field to list, and the filter and limit of the list.
 * @throws ArgumentError for more than one concert, and CliError, a usage error, for a bad filter, limit or report field.
 */
function lsChecked(
	values: Values,
	positionals: readonly string[],
	hosts: Deps["hosts"],
) {
	const [id, instance, ...rest] = positionals;
	if (rest.length > 0)
		throw new ArgumentError(
			`takes at most a concert and an instance, got ${positionals.length}`,
			"Name one concert, and one of its instances, or none to list the concerts",
		);
	if (id === undefined && instance !== undefined)
		throw new ArgumentError("takes an instance after a concert", NAME_CONCERT);
	const report = reportFieldOf(values, id, hosts);
	const query = { ...filterOf(values), limit: limitOf(values) };
	return { id, instance, report, query };
}

/**
 * The most concerts `ls` lists, or undefined for every one under `--all`.
 * @throws CliError, a usage error, for a bad `--limit` or one beside `--all`.
 */
function limitOf(values: Values): number | undefined {
	const limit = textOf(values, "limit");
	if (isSet(values, "all") && limit !== undefined)
		throw usageError(
			"--all and --limit cannot be used together",
			"Drop --limit to list every concert, or drop --all to list at most that many",
		);
	if (isSet(values, "all")) return undefined;
	return limit === undefined ? LIST_LIMIT : parseCount("--limit", limit);
}

/** What `ls --help` adds: the mark, and the fields of the report `ls <concert> <instance> --json` gives, as the hosts word them. */
async function reportHelp(args: readonly string[], deps: Deps) {
	const fields = deps.hosts.flatMap((h) =>
		Object.entries(h.text?.reportFields ?? {}),
	);
	if (!fields.length) return NOTED_HELP;
	const color = colorOf(deps, peek(COMMON, args)).out;
	const rows = fields.map(([field, what]) => [`  ${field}`, what]);
	return `${NOTED_HELP}\n\n${paint("bold", "Reports:", color)}\n  maestro ls <concert> <instance> --json | jq .report\n  maestro ls --report <field> --tour <tour> --json\n${table(rows, false, wrapping(columnsOf(deps)))}`;
}

export const ls: Command = {
	pages: true,
	usage: "ls [<concert> [<instance>]] [flags]",
	arguments: [
		[
			"<concert>",
			"A concert, as 'maestro ls' lists it; without it, the concerts are listed",
		],
		[
			"<instance>",
			"One of the concert's instances, as 'maestro ls <concert>' lists it, or a unique ending of its name; its row and notes alone, and with --json its contents in full",
		],
	],
	options: LS_OPTIONS,
	examples: [
		["Which concerts failed?", "maestro ls --status failed"],
		[
			"Every concert on the epic tour and the tours under it, such as epic.story",
			"maestro ls --tour epic",
		],
		["One concert's node instances", "maestro ls 7f3c2a"],
		["One instance's row and notes", "maestro ls 7f3c2a build"],
	],
	help: reportHelp,
	execute: (args, deps) =>
		withStore(
			{
				options: LS_OPTIONS,
				fix: "Flags are listed in 'maestro ls --help'",
				check: (values, positionals) =>
					lsChecked(values, positionals, deps.hosts),
			},
			args,
			deps,
			async (stored, { id, instance, report, query }) => {
				if (id !== undefined) return instancesOf(stored, id, instance);
				return report === undefined
					? listed(stored, query)
					: reportListed(stored, query, report);
			},
		),
};

/** `text`, the table of `rows` led by their short ids, each id's unique letters bold and the rest dim. */
function highlighted(
	short: ShortIds,
	rows: readonly { id: string }[],
	text: string,
): string {
	return text
		.split("\n")
		.map((line, i) => {
			const id = rows[i - 1]?.id;
			return id === undefined
				? line
				: short.label(id, true) + line.slice(short.label(id, false).length);
		})
		.join("\n");
}

/** The empty list: `[]` under `--json`, else what matched nothing and what to do about it on stderr. */
function none({ session: { deps }, json }: Stored, filtered: boolean) {
	if (json) deps.stdout(jsonOf([], deps));
	else if (filtered) {
		deps.stderr("no concerts match");
		deps.stderr("Drop a filter, or run 'maestro ls --all' for all");
	} else {
		deps.stderr("no concerts");
		deps.stderr("Perform one with 'maestro perform <pack>.<composition>'");
	}
	return EXIT.ok;
}

/** Whether `query` sets a filter beside its limit. */
const isFiltered = ({ limit: _, ...filter }: ConcertFilter) =>
	Object.values(filter).some((v) => v !== undefined);

/** The concerts `ls` lists for `query`, newest first, and whether the limit left older ones out. */
function concertsListed(store: Records, query: ConcertFilter) {
	// `query.limit` is undefined under `--all`, which fetches every match and cuts none.
	const { limit } = query;
	const fetched = store.concerts({
		...query,
		limit: limit === undefined ? undefined : limit + 1,
	});
	const concerts = limit === undefined ? fetched : fetched.slice(0, limit);
	return { concerts, older: fetched.length > concerts.length };
}

function listed(stored: Stored, query: ConcertFilter) {
	const { session, store, values, json } = stored;
	const color = colorOf(session.deps, values).out;
	const { limit } = query;
	const { concerts, older } = concertsListed(store, query);
	const marked = session.deps.terminal !== undefined;
	const columns = columnsOf(session.deps);
	if (concerts.length === 0) return none(stored, isFiltered(query));
	const short = shortIds(store.ids());
	const counts = noteCounts(stored, concerts);
	const rows = concerts.map((c) =>
		listRow(store, c, short.label(c.id, false), counts.get(c.id) ?? {}),
	);
	const text = fittedTable(
		[
			[
				"id",
				"status",
				"time",
				"title",
				"tour",
				"workspace",
				"composition",
				"tokens",
				"disk",
			],
			...rows.map((r) => [
				r.short,
				marked && Object.keys(r.notes).length
					? stateWord(r.status, color, `${r.status} ${NOTED_MARK}`)
					: stateWord(r.status, color),
				duration(r.elapsedMs),
				orAbsent(r.title, color),
				orAbsent(r.tour, color),
				orAbsent(r.workspace, color),
				`${r.pack}.${r.composition}`,
				tokenCell(r.tokens, color),
				r.diskUse === undefined ? absent(color) : formatBytes(r.diskUse),
			]),
		],
		color,
		// Each floor keeps the column's heading whole.
		giving(columns, [
			{ column: 3, floor: 5 },
			{ column: 4, floor: 4 },
			{ column: 5, floor: 9 },
			{ column: 6, floor: 11 },
		]),
		`Full values: ${fullListing(values, limit)}`,
	);
	const shown = color ? highlighted(short, rows, text) : text;
	const more =
		!json && session.deps.terminal && limit !== undefined && older
			? `\n${olderHint(values, limit, color)}`
			: "";
	session.deps.stdout(json ? jsonOf(rows, session.deps) : shown + more);
	return EXIT.ok;
}

/**
 * `ls` with the filters of `values` and `limit`, or `--all`, as JSON, led by `lead`'s words: the listing whose values a
 * cut table cut.
 */
function fullListing(
	values: Values,
	limit: number | undefined,
	lead = "",
): string {
	const bound = limit === undefined ? "--all" : `--limit ${limit}`;
	return `maestro ls${lead}${filterWords(values)} ${bound} --json`;
}

/** One entry of a report field of a concert's instance, as `ls --report` lists it. */
type ReportItem = {
	concert: string;
	node: string;
	instance: string;
	entry: unknown;
};

/** The entries of each current instance's report `field` in `concerts`, in concert, graph and report order. */
function reportItems(
	{ store, session }: Stored,
	concerts: readonly ConcertRecord[],
	field: string,
): ReportItem[] {
	return concerts.flatMap((concert) => {
		const hostText = hostTextOf(session.deps.hosts, concert.ir);
		return instancesInOrder(store, concert).flatMap((i) => {
			const report = i.stale
				? undefined
				: reportOf(i.enrichment, i.node, hostText);
			const value = report?.[field];
			if (value === undefined) return [];
			const entries = Array.isArray(value) ? value : [value];
			return entries.map((entry) => ({
				concert: concert.id,
				node: i.node,
				instance: i.name,
				entry,
			}));
		});
	});
}

/** `ls --report <field>`: each entry of `field` in the reports of the concerts `ls` lists for `query`. */
function reportListed(stored: Stored, query: ConcertFilter, field: string) {
	const { session, store, json } = stored;
	const { deps } = session;
	const { concerts, older } = concertsListed(store, query);
	const items = reportItems(stored, concerts, field);
	if (json) deps.stdout(jsonOf(items, deps));
	else if (items.length === 0) {
		deps.stderr(`no listed concert holds a '${field}' entry`);
		deps.stderr(widerRead(isFiltered(query), older));
	} else deps.stdout(reportTable(stored, items, field, query.limit));
	return EXIT.ok;
}

/** What to do when the listed concerts hold no entry: drop a filter, when one is set, or read the `older` concerts the limit left out. */
function widerRead(filtered: boolean, older: boolean): string {
	const ways = [
		...(filtered ? ["drop a filter"] : []),
		...(older ? ["add --all to read every concert"] : []),
	];
	const [first = "", ...rest] = ways;
	return ways.length === 0
		? "No recorded concert holds one yet"
		: `${first[0]?.toUpperCase()}${first.slice(1)}${rest.map((w) => `, or ${w}`).join("")}`;
}

/** The `ls --report` table: a row per item, its entry on one line, as compact JSON when it is no string. */
function reportTable(
	{ session, store, values }: Stored,
	items: readonly ReportItem[],
	field: string,
	limit: number | undefined,
): string {
	const color = colorOf(session.deps, values).out;
	const short = shortIds(store.ids());
	const rows = items.map((item) => ({ id: item.concert }));
	const text = fittedTable(
		[
			["concert", "instance", "entry"],
			...items.map(({ concert, instance, entry }) => [
				short.label(concert, false),
				instance,
				flat(typeof entry === "string" ? entry : JSON.stringify(entry)),
			]),
		],
		color,
		giving(columnsOf(session.deps), [{ column: 2, floor: 5 }]),
		`Full entries: ${fullListing(values, limit, ` --report ${shellArg(field)}`)}`,
	);
	return color ? highlighted(short, rows, text) : text;
}

/** The ` --<filter> <value>` words of the filters `values` sets. */
const filterWords = (values: Values) =>
	Object.keys(FILTER_OPTIONS)
		.flatMap((name) => {
			const value = textOf(values, name);
			return value === undefined ? [] : [` --${name} ${shellArg(value)}`];
		})
		.join("");

/** The hint after a list the limit cut: `ls` with the filters given and twice the limit. */
function olderHint(values: Values, limit: number, color: boolean) {
	return hintLine(
		`Older concerts: maestro ls${filterWords(values)} --limit ${limit * 2}`,
		color,
	);
}

/** One of a concert's instances, named as `ls <concert>` lists it. */
type Step = ReturnType<typeof instancesInOrder>[number];

/** The text hooks of the host of each node of a concert, by node id. */
type TextLookup = ReturnType<typeof hostTextOf>;

/** The keys of a step's row and of its detail document, and `toJSON`, which a host's fields never replace. */
const RESERVED_KEYS: ReadonlySet<string> = new Set([
	"name",
	"node",
	"expansion",
	"status",
	"stale",
	"startedAt",
	"settledAt",
	"elapsedMs",
	"tokens",
	"reason",
	"kind",
	"notes",
	"metrics",
	"report",
	"outputs",
	"inputs",
	"artifacts",
	// JSON serialization calls a `toJSON` function, which would replace the whole document.
	"toJSON",
]);

/** `fields` without the reserved keys and the keys of `held`. */
function unreserved<T>(
	fields: Readonly<Record<string, T>> | undefined,
	held: object = {},
): Record<string, T> {
	return Object.fromEntries(
		Object.entries(fields ?? {}).filter(
			([key]) => !RESERVED_KEYS.has(key) && !Object.hasOwn(held, key),
		),
	);
}

/**
 * A step's row in `ls <concert> --json`, which leads its `ls <concert> <instance> --json` document: `elapsedMs` is its
 * run time, up to now while it runs, and who ran it and its notes are left out when its host gives none.
 */
function stepRow(i: Step, ir: Ir, hostText: TextLookup) {
	const notes = i.stale ? {} : notesOf(i.enrichment, i.node, hostText);
	const elapsedMs =
		i.startedAt === undefined
			? undefined
			: elapsedOf({ startedAt: i.startedAt, settledAt: i.settledAt });
	const actorFields = unreserved(actorFieldsOf(i.enrichment, i.node, hostText));
	return {
		name: i.name,
		node: i.node,
		expansion: i.expansion,
		status: i.status,
		stale: i.stale,
		startedAt: i.startedAt,
		settledAt: i.settledAt,
		elapsedMs,
		tokens: tokensOf(i.metrics),
		reason: i.reason,
		...actorFields,
		kind: ir.nodes.find((n) => n.id === i.node)?.kind,
		notes: Object.keys(notes).length > 0 ? notes : undefined,
	};
}

/**
 * Instance `i` of concert `row` in full, each piece once: its row, metrics, report, typed values, inputs and artifacts,
 * each artifact as its path in the concert's artifact area, then what its host adds, each left out when it has none. A
 * stale instance leaves out its report, outputs and host details, which are an earlier attempt's.
 */
function stepDetail(row: ConcertRecord, i: Step, hostText: TextLookup) {
	const ports = row.ir.nodes.find((n) => n.id === i.node)?.in ?? {};
	const artifacts = portedArtifacts(row.ir, i).map(({ port, ref }) => ({
		port,
		path: ref.path,
	}));
	const stepRowOf = stepRow(i, row.ir, hostText);
	const details = i.stale
		? {}
		: unreserved(detailsOf(i.enrichment, i.node, hostText), stepRowOf);
	return {
		...stepRowOf,
		metrics: i.metrics,
		report: i.stale ? undefined : reportOf(i.enrichment, i.node, hostText),
		outputs: i.stale
			? undefined
			: valuesOf(row.ir, i.node, i.outputs, hostText),
		inputs: i.inputs && withArtifactPaths(ports, i.inputs),
		artifacts: artifacts.length > 0 ? artifacts : undefined,
		...details,
	};
}

/**
 * The nodes of `ir` no step names, once each in the watch view's layout order. `after` is the name of the instance row
 * or the id of the pending node the layout puts just before it, `null` when none comes first.
 */
function pendingOf(ir: Ir, steps: readonly Step[]) {
	const ran = new Set(steps.map((i) => i.node));
	const pending: { id: string; kind: string; after: string | null }[] = [];
	let before: string | null = null;
	for (const item of layout(ir, steps)) {
		if (item.type === "heading") continue;
		const { node } = item;
		if (item.instance) before = item.instance.name;
		// A node that ran in another round or expansion gives an empty row here; it is no pending node.
		else if (!ran.has(node.id) && !pending.some((p) => p.id === node.id)) {
			pending.push({ id: node.id, kind: node.kind, after: before });
			before = node.id;
		}
	}
	return pending;
}

/** Concert `row`'s `ls <concert> --json` document: its `ls --json` row, its metrics and a row per step and the `pending` nodes with none. */
function concertListing(
	stored: Stored,
	row: ConcertRecord,
	steps: readonly Step[],
	hostText: TextLookup,
) {
	const { store } = stored;
	const short = shortIds(store.ids()).label(row.id, false);
	const notes = noteCounts(stored, [row]).get(row.id) ?? {};
	const changeset = changesetPointer(store, row);
	return {
		...listRow(store, row, short, notes),
		changeset,
		metrics: store.metrics(row.id),
		instances: steps.map((i) => stepRow(i, row.ir, hostText)),
		pending: pendingOf(row.ir, steps),
	};
}

async function instancesOf(stored: Stored, prefix: string, which?: string) {
	const { session, store, values, json } = stored;
	const color = colorOf(session.deps, values).out;
	const row = concertOf(store, prefix);
	const hostText = hostTextOf(session.deps.hosts, row.ir);
	const every = instancesInOrder(store, row);
	const chosen =
		which === undefined
			? undefined
			: resolveInstanceName(
					which,
					every.map((i) => i.name),
					row.id,
				);
	if (json) {
		const step = every.find((i) => i.name === chosen);
		session.deps.stdout(
			jsonOf(
				step
					? stepDetail(row, step, hostText)
					: concertListing(stored, row, every, hostText),
				session.deps,
			),
		);
		return EXIT.ok;
	}
	const instances = every.filter(
		(i) => chosen === undefined || i.name === chosen,
	);
	const columns = columnsOf(session.deps);
	const short = shortIds(store.ids()).label(row.id, false);
	const text = fittedTable(
		[
			["instance", "status", "stale", "agent", "reason"],
			...instances.map((i) => [
				i.name,
				stateWord(i.status, color),
				staleCell(i),
				agentText(actorOf(i.enrichment, i.node, hostText), i.metrics),
				i.reason ?? "",
			]),
		],
		color,
		giving(columns, [
			{ column: 3, floor: 5 },
			{ column: 4, floor: 6 },
		]),
		`Full values: ${jsonAgain("ls", chosen === undefined ? [short] : [short, chosen])}`,
	);
	const noted = instances.map((i) => ({
		name: i.name,
		notes: stepRow(i, row.ir, hostText).notes ?? {},
	}));
	const command =
		chosen === undefined
			? `${jsonAgain("ls", [short])} | jq ${shellArg(".instances[].notes")}`
			: `${jsonAgain("ls", [short, chosen])} | jq .notes`;
	const notes = notesLines(noted, command, color, columns);
	session.deps.stdout([text, ...notes].join("\n"));
	return EXIT.ok;
}

const WAIT_OPTIONS = {
	...RECORDED,
	timeout: {
		type: "string",
		arg: "duration",
		desc: `Give up after this long, such as ${DURATION_EXAMPLE}, and exit ${EXIT.timeout}`,
	},
} as const satisfies Options;

/**
 * The concert to wait for, and the limit to wait for it, if any.
 * @throws CliError, a usage error, for other than one concert, or a bad `--timeout`.
 */
function waitChecked(values: Values, positionals: readonly string[]) {
	const timeout = textOf(values, "timeout");
	return {
		prefix: only(positionals, "concert", NAME_CONCERT),
		limit:
			timeout === undefined ? undefined : parseDuration("--timeout", timeout),
	};
}

/** Says on stderr which `held` approvals concert `row` holds at, and how to rule on them. */
function printHold(
	deps: Deps,
	store: Records,
	row: ConcertRecord,
	held: readonly ApprovalRequest[],
) {
	const short = shortIds(store.ids()).label(row.id, false);
	const graph = indexGraph(row.ir);
	const names = held.map((r) => graph.instanceName(r));
	const several = names.length > 1;
	const at = several
		? `${names.length} approvals: ${listedOf(names)}`
		: `approval '${names[0]}'`;
	const instance = several ? " --instance <name>" : "";
	deps.stderr(
		`concert ${short} holds at ${at}\nRule on ${several ? "each" : "it"} with 'maestro approval ${short} ok${instance}' or 'maestro approval ${short} reject "<reason>"${instance}'`,
	);
}

async function waited(
	{ session, store, values, json }: Stored,
	{ prefix, limit }: ReturnType<typeof waitChecked>,
) {
	const { deps } = session;
	const timeout = textOf(values, "timeout");
	const row = concertOf(store, prefix);
	const { id } = row;
	const outcome = await store.wait(id, limit, { atHold: true });
	const held = Array.isArray(outcome) ? outcome : [];
	const result = outcome && held.length === 0 ? store.result(id) : undefined;
	const { status } = resultDoc(id, result);
	if (json)
		deps.stdout(
			jsonOf(
				{
					...concertDoc(store, id, result, artifactsOf(session, id)),
					approvals: approvalDocs(store, held),
				},
				deps,
			),
		);
	else if (result)
		printClosing(deps, store, concertOf(store, id), result, {
			color: colorOf(deps, values),
			artifacts: artifactsOf(session, id),
			changes: await changesOf({ session, store }, id),
		});
	else if (held.length > 0) printHold(deps, store, row, held);
	else
		deps.stderr(
			`concert ${id} is still running after ${timeout}\nWait again, or stop it with 'maestro kill ${id}'`,
		);
	return held.length > 0 ? EXIT.held : exitOf(status);
}

export const wait: Command = {
	usage: "wait <concert> [flags]  (alias: wt)",
	arguments: [["<concert>", "A concert, as 'maestro ls' lists it"]],
	options: WAIT_OPTIONS,
	execute: (args, deps) =>
		withStore(
			{
				options: WAIT_OPTIONS,
				fix: "Flags are listed in 'maestro wait --help'",
				check: waitChecked,
			},
			args,
			deps,
			waited,
		),
};

/**
 * Settles concert `id` failed, as a reader does for a concert whose process exited, taking only maestro's processes as
 * live.
 */
function reap(session: Located, id: string) {
	const reader = openRecord(session.files.record, { alive: isMaestro });
	try {
		reader.find(id);
	} finally {
		reader.close();
	}
}

/** Signals the process performing a concert, which cancels it on SIGTERM. */
function signal(pid: number) {
	try {
		process.kill(pid, "SIGTERM");
	} catch {
		// The process is already gone, which the record shows on the next read.
	}
}

async function killed({ session, store, json }: Stored, prefix: string) {
	const { deps } = session;
	const { id, status, pid } = concertOf(store, prefix);
	if (status !== "running") {
		deps.stderr(`concert ${id} already settled ${status}`);
		if (json) deps.stdout(jsonOf(resultDoc(id, store.result(id)), deps));
		return EXIT.ok;
	}
	if (!isMaestro(pid)) {
		reap(session, id);
		throw new CliError(
			`the process ${pid} of concert ${id} is gone, and its pid now belongs to another program\nThe concert is marked failed: resume it with 'maestro resume ${id}', or prune it`,
		);
	}
	signal(pid);
	if (!(await store.wait(id, KILL_GRACE_MS, { atHold: false })))
		throw new CliError(
			`concert ${id} did not settle within ${KILL_GRACE_S}s of stopping process ${pid}\nCheck on it with 'maestro wait ${id} --timeout 1m'`,
		);
	if (json) deps.stdout(jsonOf(resultDoc(id, store.result(id)), deps));
	else deps.stderr(`concert ${id} stopped`);
	return EXIT.ok;
}

export const kill: Command = {
	usage: "kill <concert> [flags]  (alias: k)",
	arguments: [
		[
			"<concert>",
			"A running concert, as 'maestro ls' lists it; a settled one exits 0 and says so",
		],
	],
	options: RECORDED,
	execute: (args, deps) =>
		withStore(
			{
				options: RECORDED,
				fix: "Flags are listed in 'maestro kill --help'",
				check: (_values, positionals) =>
					only(positionals, "concert", NAME_CONCERT),
			},
			args,
			deps,
			killed,
		),
};

const TOUR_HELP = "Give set a slug and a concert, or clear a concert";

const TOUR_FIX =
	"Write maestro tour set <slug> <concert>..., or maestro tour clear <concert>...";

/** The tour to set, or `undefined` to clear, and the concerts to set it on. */
function tourAndConcerts(_values: Values, positionals: readonly string[]) {
	const [action, ...rest] = positionals;
	if (action !== "set" && action !== "clear")
		throw usageError(
			`expected set or clear, got ${action === undefined ? "nothing" : `'${action}'`}`,
			TOUR_FIX,
		);
	const [first, ...named] = rest;
	const ids = action === "clear" ? rest : named;
	if (ids.length === 0)
		throw new ArgumentError(
			`${action} needs ${action === "set" ? "a slug and " : ""}at least one concert`,
			TOUR_HELP,
		);
	return {
		slug:
			action === "clear" ? undefined : parseTour("the tour slug", first ?? ""),
		ids,
	};
}

async function toured(
	{ session: { deps }, store, json }: Stored,
	{ slug, ids: prefixes }: ReturnType<typeof tourAndConcerts>,
) {
	const ids = concertsOf(store, prefixes).map((c) => c.id);
	for (const id of ids) store.setTour(id, slug);
	if (json) deps.stdout(jsonOf({ tour: slug ?? null, concerts: ids }, deps));
	else deps.stderr(`${slug ?? "no tour"}: ${ids.join(" ")}`);
	return EXIT.ok;
}

export const tour: Command = {
	usage:
		"tour set <slug> <concert>... [flags]  (alias: t)\n       maestro tour clear <concert>... [flags]",
	arguments: [
		["<slug>", "The tour, such as epic or epic.story"],
		["<concert>", "A concert, as 'maestro ls' lists it"],
	],
	options: RECORDED,
	examples: [
		["Put two concerts on a tour", "maestro tour set epic.story 7f3c2a 9b1d04"],
		["Take a concert off its tour", "maestro tour clear 7f3c2a"],
	],
	execute: (args, deps) =>
		withStore(
			{
				options: RECORDED,
				fix: "Flags are listed in 'maestro tour --help'",
				check: tourAndConcerts,
			},
			args,
			deps,
			toured,
		),
};

const APPROVAL_OPTIONS = {
	...RECORDED,
	instance: {
		type: "string",
		arg: "id",
		desc: "Rule on this instance's approval, as 'maestro approval' lists it, when the concert holds at more than one",
	},
} as const satisfies Options;

const APPROVAL_FIX =
	"Write maestro approval <concert> ok, or maestro approval <concert> reject <reason>";

/** A ruling `approval` is asked to give: `ruling` on the open request of concert `prefix`, at `instance` when named. */
type Ruled = { prefix: string; ruling: Ruling; instance: string | undefined };

/**
 * The ruling `approval` is asked to give, or `undefined` to list the open approvals.
 * @throws ArgumentError for `--instance` without a concert, or a ruling not written as the usage says.
 */
function approvalChecked(
	values: Values,
	positionals: readonly string[],
): Ruled | undefined {
	const [prefix, word, ...rest] = positionals;
	const instance = textOf(values, "instance");
	if (prefix !== undefined)
		return { prefix, ruling: rulingOf(word, rest), instance };
	if (instance !== undefined)
		throw new ArgumentError(
			"takes --instance only after a concert",
			APPROVAL_FIX,
		);
	return undefined;
}

/**
 * The ruling `word` and the words after it give: `ok` alone, or `reject` and one non-empty reason.
 * @throws ArgumentError for anything else.
 */
function rulingOf(word: string | undefined, rest: readonly string[]): Ruling {
	if (word === "ok" && rest.length === 0) return { outcome: "ok" };
	if (word === "ok")
		throw new ArgumentError(
			`ok takes nothing after it, got '${rest[0]}'`,
			APPROVAL_FIX,
		);
	if (word !== "reject")
		throw new ArgumentError(
			`takes ok or reject after the concert, got ${word === undefined ? "nothing" : `'${word}'`}`,
			APPROVAL_FIX,
		);
	const reason = only(rest, "reason", APPROVAL_FIX, "reject");
	if (reason.trim() === "")
		throw new ArgumentError("reject needs a reason", APPROVAL_FIX);
	return { outcome: "rejected", reason };
}

/** How the open approvals are drawn: the short ids, color, terminal width, the time now and an artifact's path. */
type Drawing = {
	short: ShortIds;
	color: boolean;
	columns: number;
	now: number;
	pathOf: (concert: string) => (ref: ArtifactRef) => string;
};

/** What a request's prompt is indented by, and its inputs by. */
const PROMPT_INDENT = "  ";
const INPUT_INDENT = "    ";

/** `request`'s inputs on the ports of its node in `row`, each artifact as `pathOf` its ref. */
const inputsOf = (
	row: ConcertRecord,
	request: ApprovalRequest,
	pathOf?: (ref: ArtifactRef) => string,
) =>
	withArtifactPaths(
		row.ir.nodes.find((n) => n.id === request.node)?.in ?? {},
		request.inputs,
		pathOf,
	);

/**
 * The `[name, value]` input rows of `request` of concert `row`, a value cut to fit `columns` cells when above 0, and
 * whether one was. A value that holds an artifact is never cut: its path is what the operator copies.
 */
function inputRows(
	row: ConcertRecord,
	request: ApprovalRequest,
	{ color, columns, pathOf }: Drawing,
) {
	const shown = Object.entries(inputsOf(row, request, pathOf(row.id)));
	const width = Math.max(0, ...shown.map(([name]) => Bun.stringWidth(name)));
	const room = columns - INPUT_INDENT.length - width - "  ".length;
	let cut = false;
	const rows = shown.map(([name, value]) => {
		const text =
			typeof value === "string" ? flat(value) : JSON.stringify(value);
		const artifact = !Bun.deepEquals(value, request.inputs[name]);
		const fitted =
			columns > 0 && !artifact ? cutTo(text, Math.max(room, 1)) : text;
		cut ||= fitted !== text;
		return [`${INPUT_INDENT}${paint("dim", name, color)}`, fitted];
	});
	return { rows, cut };
}

/**
 * The block of `request` of concert `row`: its concert, instance and age, its prompt, then a line per input, and whether
 * an input's value was cut to the terminal.
 */
function requestBlock(
	row: ConcertRecord,
	request: ApprovalRequest,
	drawing: Drawing,
) {
	const { short, color, columns, now } = drawing;
	const head = [
		short.label(request.concert, color),
		indexGraph(row.ir).instanceName(request),
		`asked ${duration(now - request.askedAt, 0)} ago`,
	].join("  ");
	const room = columns - PROMPT_INDENT.length;
	const prompt = request.prompt
		.split("\n")
		.map(flat)
		.flatMap((line) => (room > 0 ? wrapText(line, room) : [line]))
		.map((line) => `${PROMPT_INDENT}${line}`.trimEnd());
	const { rows, cut } = inputRows(row, request, drawing);
	const lines = [head, ...prompt, ...(rows.length ? [table(rows)] : [])];
	return { text: lines.join("\n"), cut };
}

/** `requests` as `maestro approval --json` lists them. */
const approvalDocs = (store: Records, requests: readonly ApprovalRequest[]) =>
	requests.map((r) => {
		const row = concertOf(store, r.concert);
		return {
			...r,
			instance: indexGraph(row.ir).instanceName(r),
			inputs: inputsOf(row, r),
		};
	});

/** The open approvals of every concert, oldest first, as blocks or as one JSON list. */
function openListed({ session, store, values, json }: Stored) {
	const { deps } = session;
	const requests = store.openApprovals();
	const rowOf = (r: ApprovalRequest) => concertOf(store, r.concert);
	if (json) {
		deps.stdout(jsonOf(approvalDocs(store, requests), deps));
		return EXIT.ok;
	}
	if (requests.length === 0) {
		deps.stderr("no open approvals");
		return EXIT.ok;
	}
	const color = colorOf(deps, values).out;
	const drawing: Drawing = {
		short: shortIds(store.ids()),
		color,
		columns: columnsOf(deps),
		now: Date.now(),
		pathOf: (concert) => (ref) => {
			const path = join(artifactsOf(session, concert), ref.path);
			return deps.terminal ? tildeOf(path, deps.env.HOME) : path;
		},
	};
	const blocks = requests.map((r) => requestBlock(rowOf(r), r, drawing));
	const hint = blocks.some((b) => b.cut)
		? [hintLine(`Full values: ${jsonAgain("approval", [])}`, color)]
		: [];
	deps.stdout([blocks.map((b) => b.text).join("\n\n"), ...hint].join("\n"));
	return EXIT.ok;
}

/**
 * The open approval request of concert `row` to rule on, with its instance's name: the one at `instance` when named,
 * else its only one.
 * @throws CliError: a usage error for an `instance` the concert has no instance of, or for several requests and none
 * named, and a failure for none.
 */
function heldAt(store: Records, row: ConcertRecord, instance?: string) {
	const short = shortIds(store.ids()).label(row.id, false);
	const graph = indexGraph(row.ir);
	const named =
		instance === undefined
			? undefined
			: resolveInstanceName(
					instance,
					instancesInOrder(store, row).map((i) => i.name),
					short,
				);
	const held = store
		.openApprovals(row.id)
		.map((r) => ({ ...r, name: graph.instanceName(r) }))
		.filter((r) => named === undefined || r.name === named);
	const [request, ...more] = held;
	if (request === undefined)
		throw failure(
			`concert ${short} holds at no open approval${named === undefined ? "" : ` '${named}'`}`,
			"It may be ruled already. List the open approvals with 'maestro approval'",
		);
	if (more.length > 0)
		throw usageError(
			`concert ${short} holds at ${held.length} approvals: ${listedOf(held.map((r) => r.name))}`,
			"Name one with --instance",
		);
	return { request, short };
}

/**
 * Gives `ruling` on the open request of concert `prefix` (ADR 0021). A settled concert, or a request core refuses, is
 * refused in core's words; a concert that holds at no open request, in this command's.
 */
async function ruled(
	{ session: { deps }, store, values, json }: Stored,
	{ prefix, ruling, instance }: Ruled,
) {
	const row = concertOf(store, prefix);
	const settled = unrulable(row);
	if (settled) throw new CliError(settled.message);
	const { request, short } = heldAt(store, row, instance);
	try {
		store.rule(request, ruling);
	} catch (error) {
		// A kill, or another operator's ruling, can land between the read and this ruling.
		if (error instanceof Unrulable) throw new CliError(error.message);
		throw error;
	}
	const { concert, node, expansion, key, name } = request;
	if (json)
		deps.stdout(
			jsonOf(
				{ concert, node, expansion, instance: name, key, ...ruling },
				deps,
			),
		);
	else
		deps.stderr(
			`ruled ${stateWord(ruling.outcome, colorOf(deps, values).err)}: approval '${name}' of concert ${short}`,
		);
	return EXIT.ok;
}

export const approval: Command = {
	pages: (args) => splitFirst(APPROVAL_OPTIONS, args).first === undefined,
	usage:
		"approval [flags]  (alias: ap)\n       maestro approval <concert> ok [--instance <id>]\n       maestro approval <concert> reject <reason> [--instance <id>]",
	arguments: [
		[
			"<concert>",
			"A concert that holds at an approval, as 'maestro ls' lists it",
		],
		["ok", "Rule ok: the approval settles ok"],
		[
			"reject <reason>",
			"Rule rejected, saying why: the approval settles rejected with that reason",
		],
	],
	options: APPROVAL_OPTIONS,
	examples: [
		["Which approvals wait for a ruling?", "maestro approval"],
		["Let a held concert go on", "maestro approval 7f3c2a ok"],
		[
			"Reject one of two held approvals",
			'maestro approval 7f3c2a reject "notes miss #812" --instance go-eu',
		],
	],
	execute: (args, deps) =>
		withStore(
			{
				options: APPROVAL_OPTIONS,
				fix: "Flags are listed in 'maestro approval --help'",
				check: approvalChecked,
			},
			args,
			deps,
			async (stored, ask) =>
				ask === undefined ? openListed(stored) : ruled(stored, ask),
		),
};
