import { join } from "node:path";
import { tildeOf } from "@maestro/core";
import {
	type ApprovalRequest,
	type ConcertFilter,
	type ConcertRecord,
	hostTextOf,
	noteCounts,
	notesOf,
	type Records,
	RefusedAnswer,
	type Ruling,
	readable,
	type TextLookup,
	type TracedStep,
	traceOf,
	type Unreadable,
	Unrulable,
	unrulable,
} from "@maestro/core/perform";
import {
	type AnswerType,
	type ArtifactRef,
	compact,
	DURATION_EXAMPLE,
	type Ir,
	indexGraph,
	isGroup,
	MS_PER_UNIT,
	placeholdersOf,
	showsInputs,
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
	timeCell,
	wrapText,
} from "@maestro/render-text/live";
import { portedArtifacts } from "./artifact";
import { changesetPointer, changesOf, keptLines, keptOf } from "./changeset";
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
	stderrLook,
	textOf,
	type Values,
	warn,
} from "./command";
import { guidanceOf } from "./encore";
import {
	type Activity,
	activityOf,
	actorFieldsOf,
	actorOf,
	detailLinesOf,
	detailsOf,
	reportOf,
	valuesOf,
} from "./host-text";
import {
	ArgumentError,
	absent,
	CliError,
	concertDoc,
	concertsLine,
	EXIT,
	elapsedOf,
	exitOf,
	failure,
	fittedTable,
	formatBytes,
	giving,
	hung,
	jsonAgain,
	jsonOf,
	laidOut,
	listedOf,
	localTime,
	NAME_CONCERT,
	orAbsent,
	paint,
	parseCount,
	parseDuration,
	parseTour,
	printClosing,
	prose,
	resolveInstanceName,
	resultDoc,
	STATUSES,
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
	openRecorded,
	readInOrder,
	type Stored,
	setupsOf,
	withStore,
} from "./session";
import { stoppable } from "./signals";

const LIST_LIMIT = 20;
// A cut may reach a heading: at this width a row with waits still fits 80 columns.
const LISTED_FLOOR = 4;
const KILL_GRACE_S = 10;
const KILL_GRACE_MS = KILL_GRACE_S * MS_PER_UNIT.s;

// `ls` reads the record alone, so it takes no `--preset` or `-c` (ADR 0019).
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
	trace: {
		type: "boolean",
		desc: "The steps the result of <concert> rests on, each with its class: checked, claimed or ruled",
	},
} as const satisfies Options;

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
		keep,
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
		keep,
	};
};

// Every read of the record first settles a concert whose process it finds gone.
const isLive = ({ status }: ConcertRecord) => status === "running";

const listRow = (
	store: Stored["store"],
	concert: ConcertRecord,
	short: string,
	notes: Record<string, number>,
	held: ApprovalRequest | undefined,
	{ elapsedMs, split }: ReturnType<Records["times"]>,
) => ({
	...rowColumns(concert),
	elapsedMs,
	...split,
	short,
	held: held
		? {
				instance: indexGraph(concert.ir).instanceName(held),
				prompt: held.prompt,
				askedAt: held.askedAt,
				live: isLive(concert),
			}
		: null,
	tokens: tokensOf(store.metrics(concert.id)),
	notes,
	reason: concert.reason ?? null,
	// An ok concert keeps its result node in the record, but has no verdict to name it for.
	resultNode:
		concert.reason === undefined ? null : (concert.resultNode ?? null),
});

const tokenCell = (tokens: number, color: boolean) =>
	tokens > 0 ? compact(tokens) : absent(color);

const diskCell = (diskUse: number | undefined, color: boolean) =>
	diskUse === undefined ? absent(color) : formatBytes(diskUse);

const NOTED_MARK = "•";

const NOTED_HELP = `${NOTED_MARK} after a status: its instances left notes ('maestro ls <concert>' shows them)`;

type Noted = { name: string; notes: Record<string, string[]> };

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

// Warns once of each concert a listing cannot read.
function unreadWarner({ session: { deps }, values }: Stored): Unreadable {
	const warned = new Set<string>();
	return ({ concert, message }) => {
		if (warned.has(concert)) return;
		warned.add(concert);
		const [what = "", fix] = message.split("\n");
		warn(deps, values, what, { hint: fix });
	};
}

// Counted here for a concert the record holds no counts of, such as one still running or whose process died.
function notesCounted(
	{ store, session }: Stored,
	concerts: readonly ConcertRecord[],
	unreadable?: Unreadable,
): Map<string, Record<string, number>> {
	const uncounted = concerts.filter((c) => c.notes === undefined);
	const enriched = Map.groupBy(
		store.enrichments(uncounted.map((c) => c.id)),
		(i) => i.concert,
	);
	const counted = (c: ConcertRecord) =>
		noteCounts(session.deps.hosts, c.ir, enriched.get(c.id) ?? []);
	return new Map(
		concerts.map((c) => [
			c.id,
			c.notes ?? readable(() => counted(c), unreadable) ?? {},
		]),
	);
}

const reportFieldsOf = (hosts: Deps["hosts"]) => [
	...new Set(hosts.flatMap((h) => Object.keys(h.text?.reportFields ?? {}))),
];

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

function lsChecked(
	values: Values,
	positionals: readonly string[],
	hosts: Deps["hosts"],
) {
	const [id, instance, ...rest] = positionals;
	const trace = isSet(values, "trace");
	if (trace) checkTrace(values, positionals);
	if (rest.length > 0)
		throw new ArgumentError(
			`takes at most a concert and an instance, got ${positionals.length}`,
			"Name one concert, and one of its instances, or none to list the concerts",
		);
	if (id === undefined && instance !== undefined)
		throw new ArgumentError("takes an instance after a concert", NAME_CONCERT);
	const report = reportFieldOf(values, id, hosts);
	const query = { ...filterOf(values), limit: limitOf(values, "concert") };
	return { id, instance, report, query, trace };
}

const LISTING_FLAGS = ["limit", "all", ...Object.keys(FILTER_OPTIONS)];

function checkTrace(values: Values, positionals: readonly string[]) {
	if (positionals.length !== 1)
		throw usageError(
			`--trace traces one whole concert, got ${positionals.length === 0 ? "none" : shellArg(positionals.join(" "))}`,
			"Use 'maestro ls <concert> --trace'",
		);
	const flag = LISTING_FLAGS.find((name) => values[name] !== undefined);
	if (flag !== undefined)
		throw usageError(
			`--trace and --${flag} cannot be used together`,
			`Drop --${flag} to trace the concert, or drop --trace`,
		);
}

function limitOf(
	values: Values,
	listed: "concert" | "tour",
): number | undefined {
	const limit = textOf(values, "limit");
	if (isSet(values, "all") && limit !== undefined)
		throw usageError(
			"--all and --limit cannot be used together",
			`Drop --limit to list every ${listed}, or drop --all to list at most that many`,
		);
	if (isSet(values, "all")) return undefined;
	return limit === undefined ? LIST_LIMIT : parseCount("--limit", limit);
}

const TRACE_HELP = [
	[
		"checked",
		"A tool made it. A check that exited 0 proves only that its command did",
	],
	[
		"claimed",
		"An agent said it, or it rests on a claim. Every literal in the graph is claimed, so this can mean only a param, a constant, or a code or assert step that a resume kept",
	],
	["ruled", "An operator decided it, or it rests on a ruling and on no claim"],
] as const;

function traceHelp(color: boolean, columns: number): string {
	const rows = TRACE_HELP.map(([basis, what]) => [`  ${basis}`, what]);
	return [
		paint("bold", "Classes of --trace:", color),
		table(rows, false, wrapping(columns)),
		prose(
			"A class covers its own step, not the concert: the last row can read claimed below one that reads ruled.",
			columns,
		),
	].join("\n");
}

async function lsHelp(args: readonly string[], deps: Deps) {
	const fields = deps.hosts.flatMap((h) =>
		Object.entries(h.text?.reportFields ?? {}),
	);
	const color = colorOf(deps, peek(COMMON, args)).out;
	const columns = columnsOf(deps);
	const always = `${NOTED_HELP}\n\n${traceHelp(color, columns)}`;
	if (!fields.length) return always;
	const rows = fields.map(([field, what]) => [`  ${field}`, what]);
	return `${always}\n\n${paint("bold", "Reports:", color)}\n  maestro ls <concert> <instance> --json | jq .report\n  maestro ls --report <field> --tour <tour> --json\n${table(rows, false, wrapping(columns))}`;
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
			"One of the concert's instances, as 'maestro ls <concert>' lists it, or a unique ending of its name; its row, its activity while it runs and its notes alone, and with --json its contents in full",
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
		[
			"One instance's row, activity while it runs and notes",
			"maestro ls 7f3c2a build",
		],
		["On whose word does its result stand?", "maestro ls 7f3c2a --trace"],
	],
	help: lsHelp,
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
			async (stored, { id, instance, report, query, trace }) => {
				if (id !== undefined && trace) return traced(stored, id);
				if (id !== undefined) return instancesOf(stored, id, instance);
				return report === undefined
					? listed(stored, query)
					: reportListed(stored, query, report);
			},
		),
};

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

const isFiltered = ({ limit: _, ...filter }: ConcertFilter) =>
	Object.values(filter).some((v) => v !== undefined);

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
	const unreadable = unreadWarner(stored);
	const counts = notesCounted(stored, concerts, unreadable);
	const requests = store.openApprovals(undefined, unreadable);
	// Oldest first, as `openApprovals` gives them.
	const heldBy = (c: ConcertRecord) => requests.find((r) => r.concert === c.id);
	const listing = concerts.map((c) => {
		const times = store.times(c.id, unreadable);
		const label = short.label(c.id, false);
		const notes = counts.get(c.id) ?? {};
		const row = listRow(store, c, label, notes, heldBy(c), times);
		return { row, time: timeCell(times) };
	});
	const rows = listing.map(({ row }) => row);
	const waits = listing.some(({ time }) => time.waited !== "");
	const header = [
		"id",
		"status",
		"time",
		...(waits ? ["waited"] : []),
		"title",
		"tour",
		"workspace",
		"composition",
		"tokens",
		"disk",
	];
	const shrinking = ["title", "tour", "workspace", "composition"].map(
		(name) => ({ column: header.indexOf(name), floor: LISTED_FLOOR }),
	);
	const text = fittedTable(
		[
			header,
			...listing.map(({ row: r, time }) => [
				r.short,
				marked && Object.keys(r.notes).length
					? stateWord(r.status, color, `${r.status} ${NOTED_MARK}`)
					: stateWord(r.status, color),
				time.first,
				...(waits ? [time.waited] : []),
				orAbsent(r.title, color),
				orAbsent(r.tour, color),
				orAbsent(r.workspace, color),
				`${r.pack}.${r.composition}`,
				tokenCell(r.tokens, color),
				diskCell(r.diskUse, color),
			]),
		],
		color,
		giving(columns, shrinking),
		`Full values: ${fullListing(values, limit)}`,
	);
	const shown = color ? highlighted(short, rows, text) : text;
	const more =
		!json && session.deps.terminal && limit !== undefined && older
			? `\n${olderHint(values, limit, color)}`
			: "";
	if (json) {
		session.deps.stdout(jsonOf(rows, session.deps));
		return EXIT.ok;
	}
	const drawing = { short, color, columns, now: Date.now() };
	const heads = concerts.flatMap((c) => {
		const request = heldBy(c);
		return request ? requestHead(c, request, drawing) : [];
	});
	const held = heads.length
		? ["", paint("bold", "Held", color), ...heads, ...rulingHint(marked, color)]
		: [];
	session.deps.stdout([shown + more, ...held].join("\n"));
	return EXIT.ok;
}

const rulingHint = (marked: boolean, color: boolean) =>
	marked ? [hintLine("Every open approval: maestro approval", color)] : [];

function fullListing(
	values: Values,
	limit: number | undefined,
	lead = "",
): string {
	const bound = limit === undefined ? "--all" : `--limit ${limit}`;
	return `maestro ls${lead}${filterWords(values)} ${bound} --json`;
}

type ReportItem = {
	concert: string;
	node: string;
	instance: string;
	entry: unknown;
};

function reportItems(
	stored: Stored,
	concerts: readonly ConcertRecord[],
	field: string,
): ReportItem[] {
	const { store, session } = stored;
	const unreadable = unreadWarner(stored);
	const itemsOf = (concert: ConcertRecord) => {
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
	};
	return concerts.flatMap(
		(concert) => readable(() => itemsOf(concert), unreadable) ?? [],
	);
}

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

const filterWords = (values: Values) =>
	Object.keys(FILTER_OPTIONS)
		.flatMap((name) => {
			const value = textOf(values, name);
			return value === undefined ? [] : [` --${name} ${shellArg(value)}`];
		})
		.join("");

function olderHint(values: Values, limit: number, color: boolean) {
	return hintLine(
		`Older concerts: maestro ls${filterWords(values)} --limit ${limit * 2}`,
		color,
	);
}

type Step = ReturnType<typeof instancesInOrder>[number] & {
	/** Set while it runs. */
	activity?: Activity;
};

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
	"limits",
	"last",
	"repeats",
	"basis",
	"answer",
	// JSON serialization calls a `toJSON` function, which would replace the whole document.
	"toJSON",
]);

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

function stepRow(i: Step, ir: Ir, hostText: TextLookup) {
	const notes = i.stale ? {} : notesOf(i.enrichment, i.node, hostText);
	const elapsedMs =
		i.startedAt === undefined
			? undefined
			: elapsedOf({ startedAt: i.startedAt, settledAt: i.settledAt });
	const { activity } = i;
	const ownFields = unreserved(
		activity ? activity.fields : actorFieldsOf(i.enrichment, i.node, hostText),
	);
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
		limits: activity?.limits,
		last: activity?.recent.at(-1),
		repeats: activity?.repeats,
		reason: i.reason,
		...ownFields,
		kind: ir.nodes.find((n) => n.id === i.node)?.kind,
		notes: Object.keys(notes).length > 0 ? notes : undefined,
	};
}

// A stale instance leaves out its report, outputs and host details, which are an earlier attempt's.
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

// `after` is the name of the instance row or the id of the pending node the layout puts just before it, `null` when
// none comes first.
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

function concertListing(
	stored: Stored,
	row: ConcertRecord,
	steps: readonly Step[],
	hostText: TextLookup,
) {
	const { store } = stored;
	const short = shortIds(store.ids()).label(row.id, false);
	const notes = notesCounted(stored, [row]).get(row.id) ?? {};
	const changeset = changesetPointer(store, row);
	const [held] = store.openApprovals(row.id);
	return {
		...listRow(store, row, short, notes, held, store.times(row.id)),
		changeset,
		metrics: store.metrics(row.id),
		instances: steps.map((i) => stepRow(i, row.ir, hostText)),
		pending: pendingOf(row.ir, steps),
	};
}

function listedText(
	table: ReturnType<typeof laidOut>,
	step: Step | undefined,
	hostText: TextLookup,
	color: boolean,
	columns: number,
	hint: string,
): string {
	const details =
		step === undefined || step.stale
			? {}
			: detailLinesOf(step.enrichment, step.node, hostText);
	const rows = Object.entries(details).map(([label, value]) => [
		paint("dim", label, color),
		flat(value),
	]);
	const block = laidOut(
		rows,
		false,
		giving(columns, [{ column: 1, floor: 5 }]),
	);
	return [
		table.text,
		...(rows.length > 0 ? ["", block.text] : []),
		...(table.cut || block.cut ? [hintLine(hint, color)] : []),
	].join("\n");
}

async function instancesOf(stored: Stored, prefix: string, which?: string) {
	const { session, store, values, json } = stored;
	const color = colorOf(session.deps, values).out;
	const row = concertOf(store, prefix);
	const hostText = hostTextOf(session.deps.hosts, row.ir);
	const read = readInOrder(store, row);
	const chosen =
		which === undefined
			? undefined
			: resolveInstanceName(
					which,
					read.instances.map((i) => i.name),
					row.id,
				);
	const { result: every, stopped } = await stoppable(
		["SIGINT", "SIGTERM", "SIGHUP"],
		(signal) => withActivity(stored, row, read, chosen, signal),
	);
	if (stopped !== undefined) return stopped;
	const step = every.find((i) => i.name === chosen);
	if (json) {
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
	const table = laidOut(
		[
			["instance", "status", "stale", "agent", "reason"],
			...instances.map((i) => [
				i.name,
				stateWord(i.status, color),
				staleCell(i),
				agentText(
					i.activity?.agent ?? actorOf(i.enrichment, i.node, hostText),
					i.metrics,
				),
				i.reason ?? "",
			]),
		],
		color,
		giving(columns, [
			{ column: 3, floor: 5 },
			{ column: 4, floor: 6 },
		]),
	);
	const text = listedText(
		table,
		step,
		hostText,
		color,
		columns,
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
	session.deps.stdout(
		[
			text,
			...(chosen === undefined
				? concertLines(stored, row, short, color, columns)
				: []),
			...runningLines(row, instances, short, color, columns),
			...notes,
		].join("\n"),
	);
	return EXIT.ok;
}

// What an operator ruled on the approval `step` is of.
function ruledOn(step: TracedStep, ir: Ir): { answer?: unknown; text: string } {
	const isApproval =
		ir.nodes.find((n) => n.id === step.node)?.kind === "approval";
	if (!isApproval) return { text: "" };
	if (step.status === "rejected") return { text: step.reason ?? "" };
	const answer = step.outputs?.answer;
	return { answer, text: typeof answer === "string" ? answer : "" };
}

function untraceable({ status }: ConcertRecord, short: string) {
	const why =
		status === "running"
			? `concert ${short} is still running, so it has no result to trace`
			: `concert ${short} ended at no step, so it has no result to trace`;
	return failure(why, `See its steps with 'maestro ls ${short}'`);
}

function traced({ session, store, values, json }: Stored, prefix: string) {
	const { deps } = session;
	const { id } = concertOf(store, prefix);
	const { concert, attempt, result } = store.snapshot(id);
	const { ir, status } = concert;
	const short = shortIds(store.ids()).label(id, false);
	const trace = traceOf(attempt, result, deps.hosts);
	if (!trace) throw untraceable(concert, short);
	const graph = indexGraph(ir);
	const hostText = hostTextOf(deps.hosts, ir);
	const steps = trace.steps.map((step) => ({
		...step,
		name: graph.instanceName(step),
		ruling: ruledOn(step, ir),
	}));
	if (json) {
		const rows = steps.map((step) => ({
			...stepRow(step, ir, hostText),
			basis: step.basis,
			answer: step.ruling.answer,
		}));
		deps.stdout(jsonOf({ id, status, steps: rows }, deps));
		return EXIT.ok;
	}
	if (trace.kept)
		warn(
			deps,
			values,
			"a resume kept steps of this trace, and an edit may have changed what they read. Each kept code or assert step counts as claimed",
		);
	const color = colorOf(deps, values).out;
	const text = fittedTable(
		[
			["instance", "status", "class", "ruling"],
			...steps.map(({ name, status, basis, ruling }) => [
				name,
				stateWord(status, color),
				basis,
				flat(ruling.text),
			]),
		],
		color,
		giving(columnsOf(deps), [{ column: 3, floor: 6 }]),
		`Full values: ${jsonAgain("ls", [short, "--trace"])}`,
	);
	deps.stdout(text);
	return EXIT.ok;
}

async function withActivity(
	{ session, store }: Stored,
	row: ConcertRecord,
	{ instances, events }: ReturnType<typeof readInOrder>,
	chosen: string | undefined,
	signal: AbortSignal,
): Promise<Step[]> {
	const runs = (i: Step) =>
		i.status === "running" && (chosen === undefined || i.name === chosen);
	if (!instances.some(runs)) return instances;
	const { hosts } = session.deps;
	const asked = {
		concert: row.id,
		events,
		hosts,
		hostText: hostTextOf(hosts, row.ir),
		setupOf: await setupsOf(session, openRecorded(session, store, row)),
		signal,
	};
	return Promise.all(
		instances.map(async (i) => {
			if (!runs(i)) return i;
			const activity = await activityOf(i, asked);
			return { ...i, metrics: activity.usage, activity };
		}),
	);
}

const ofLimit = (value: string, limit: string | undefined) =>
	limit === undefined ? value : `${value} of ${limit}`;

function spentText({ metrics }: Step, { tokens }: Activity["limits"]) {
	const spent = tokensOf(metrics);
	if (spent === 0 && tokens === undefined) return [];
	return [
		`${ofLimit(compact(spent), tokens === undefined ? undefined : compact(tokens))} tok`,
	];
}

function activityBlock(i: Step, activity: Activity) {
	const now = Date.now();
	const { limits, repeats, lines, recent } = activity;
	const time = duration(now - (i.startedAt ?? now));
	const head = [
		flat(i.name),
		ofLimit(
			time,
			limits.timeoutMs === undefined ? undefined : duration(limits.timeoutMs),
		),
		...spentText(i, limits),
	].join("  ");
	const said = [
		...lines,
		...(repeats ? [`repeated ${repeats.count} times  ${repeats.text}`] : []),
	];
	return {
		head,
		said: said.map((line) => `${PROMPT_INDENT}${flat(line)}`),
		events: recent.map(({ at, kind, text }) => [
			`${PROMPT_INDENT}${duration(now - at, 0)} ago`,
			kind,
			text,
		]),
	};
}

function runningLines(
	{ ir }: ConcertRecord,
	instances: readonly Step[],
	short: string,
	color: boolean,
	columns: number,
): string[] {
	const groups = new Set(ir.nodes.filter(isGroup).map((n) => n.id));
	const blocks = instances.flatMap((i) =>
		i.activity && !groups.has(i.node) ? [activityBlock(i, i.activity)] : [],
	);
	if (blocks.length === 0) return [];
	let cut = false;
	const fit = (line: string) => {
		const kept = columns > 0 ? cutTo(line, columns) : line;
		cut ||= kept !== line;
		return kept;
	};
	const lines = blocks.flatMap(({ head, said, events }) => {
		const laid = laidOut(
			events,
			false,
			giving(columns, [{ column: 2, floor: 5 }]),
		);
		cut ||= laid.cut;
		return [head, ...said.map(fit), ...laid.text.split("\n")];
	});
	return [
		"",
		paint("bold", "Running", color),
		...lines,
		...(cut
			? [hintLine(`Full events: maestro watch ${short} --events`, color)]
			: []),
	];
}

const askedLine = (words: string, color: boolean, columns: number) => {
	const line = `Encore asked: ${flat(words)}`;
	return hintLine(columns === 0 ? line : cutTo(line, columns), color);
};

function concertLines(
	{ session, store }: Stored,
	row: ConcertRecord,
	short: string,
	color: boolean,
	columns: number,
): string[] {
	const asked =
		row.encoreOf === undefined
			? undefined
			: guidanceOf(openRecorded(session, store, row).composed).at(-1);
	const mark = `Marked to keep. Clear the mark: maestro keep --clear ${short}`;
	return [
		...(asked === undefined ? [] : [askedLine(asked, color, columns)]),
		...(row.keep ? [hintLine(mark, color)] : []),
	];
}

const WAIT_OPTIONS = {
	...RECORDED,
	timeout: {
		type: "string",
		arg: "duration",
		desc: `Give up after this long, such as ${DURATION_EXAMPLE}, and exit ${EXIT.timeout}`,
	},
} as const satisfies Options;

function waitChecked(values: Values, positionals: readonly string[]) {
	const timeout = textOf(values, "timeout");
	return {
		prefix: only(positionals, "concert", NAME_CONCERT),
		limit:
			timeout === undefined ? undefined : parseDuration("--timeout", timeout),
	};
}

// Every part is quoted for the shell and the flag comes first, so a printed command can be pasted.
const rulingCommand = (
	short: string,
	name: string,
	word: "ok" | "reject",
	given = "",
) => {
	// After a space, a name that starts with a dash would read as a flag.
	const flag = `--instance${name.startsWith("-") ? "=" : " "}${shellArg(name)}`;
	return `maestro approval ${short} ${word} ${flag}${given && ` ${given}`}`;
};

const ANY_ANSWER = '-- "<answer>"';
const ANY_REASON = '-- "<reason>"';

const optionArg = (option: string) =>
	`${option.startsWith("-") ? "-- " : ""}${shellArg(option)}`;

function answerLines(short: string, name: string, type: AnswerType): string[] {
	const answers =
		type.kind === "text" ? [ANY_ANSWER] : type.options.map(optionArg);
	return [
		`Answer '${name}' with ${type.kind === "text" ? "a text" : "one of"}:`,
		...answers.map((a) => `  ${rulingCommand(short, name, "ok", a)}`),
		"Or reject it, saying why:",
		`  ${rulingCommand(short, name, "reject", ANY_REASON)}`,
	];
}

function plainLines(short: string, plain: number, held: number): string[] {
	if (plain === 0) return [];
	const alike = held > 1 ? "each" : "it";
	const instance = held > 1 ? " --instance <name>" : "";
	return [
		`Rule on ${plain === held ? alike : "any other"} with 'maestro approval ${short} ok${instance}' or 'maestro approval ${short} reject "<reason>"${instance}'`,
	];
}

function printHold(
	deps: Deps,
	store: Records,
	row: ConcertRecord,
	held: readonly ApprovalRequest[],
) {
	const short = shortIds(store.ids()).label(row.id, false);
	const graph = indexGraph(row.ir);
	const names = held.map((r) => graph.instanceName(r));
	const at =
		names.length > 1
			? `${names.length} approvals: ${names.join(", ")}`
			: `approval '${names[0]}'`;
	const typed = held.flatMap((r) =>
		r.answerType
			? [answerLines(short, graph.instanceName(r), r.answerType)]
			: [],
	);
	const lines = [
		hung(
			`concert ${short} holds at ${at}`,
			deps.stderrTerminal?.().columns ?? 0,
		),
		...typed.flat(),
		...plainLines(short, held.length - typed.length, held.length),
	];
	deps.stderr(lines.join("\n"));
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
					approvals: held.map((r) => approvalDoc(row, r)),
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

// The process performing a concert cancels it on SIGTERM.
function signal(pid: number) {
	try {
		process.kill(pid, "SIGTERM");
	} catch {
		// The process is already gone, which the record shows on the next read.
	}
}

// The open approvals come first, so a ruling is offered before the resume that the kept lines end on.
function printLeft(
	{ session: { deps }, store, values }: Stored,
	row: ConcertRecord,
	kept: Awaited<ReturnType<typeof keptOf>>,
	short: string,
) {
	const held = store.openApprovals(row.id);
	if (held.length > 0) printHold(deps, store, row, held);
	const { err } = colorOf(deps, values);
	for (const line of keptLines(kept, short)) deps.stderr(hintLine(line, err));
}

type Ended = ReturnType<Records["stopping"]>["as"];

function printEnd(
	{ session: { deps }, json }: Stored,
	{ id, status, pid }: ConcertRecord,
	ended: Ended,
) {
	if (ended === "unseen")
		deps.stderr(
			`concert ${id} settled ${status}, but its process ${pid} got no signal and may still run, as this maestro cannot identify it\nEnd that process where it runs before you resume the concert`,
		);
	// A concert can still settle ok between the read and the signal, and then nothing was stopped.
	else if (ended === "none" || status === "ok")
		deps.stderr(`concert ${id} already settled ${status}`);
	else if (!json) deps.stderr(`concert ${id} stopped`);
}

async function printKept(stored: Stored, id: string, ended: Ended) {
	const { session, store, json } = stored;
	const { deps } = session;
	const row = concertOf(store, id);
	const short = shortIds(store.ids()).label(id, false);
	const kept = await keptOf({ session, store }, row, short);
	printEnd(stored, row, ended);
	if (json)
		deps.stdout(jsonOf({ ...resultDoc(id, store.result(id)), kept }, deps));
	else if (row.status !== "ok") printLeft(stored, row, kept, short);
	return EXIT.ok;
}

async function killed(stored: Stored, prefix: string) {
	const { store } = stored;
	const { id } = concertOf(store, prefix);
	const stopping = store.stopping(id, isMaestro);
	if (stopping.as !== "signal") return printKept(stored, id, stopping.as);
	const { pid } = stopping;
	signal(pid);
	if (!(await store.wait(id, KILL_GRACE_MS, { atHold: false })))
		throw new CliError(
			`concert ${id} did not settle within ${KILL_GRACE_S}s of stopping process ${pid}\nCheck on it with 'maestro wait ${id} --timeout 1m'`,
		);
	return printKept(stored, id, "signal");
}

export const kill: Command = {
	usage: "kill <concert> [flags]  (alias: k)",
	arguments: [
		[
			"<concert>",
			"A running concert, as 'maestro ls' lists it; a settled one exits 0 and says so. Its open approvals still take a ruling",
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

const TOUR_OPTIONS = {
	...RECORDED,
	tour: FILTER_OPTIONS.tour,
	limit: LS_OPTIONS.limit,
	all: { type: "boolean", desc: "Show every tour, newest first" },
} as const satisfies Options;

const TOUR_HELP = "Give set a slug and a concert, or clear a concert";

const TOUR_FIX =
	"Write maestro tour to list the tours, maestro tour set <slug> <concert>..., or maestro tour clear <concert>...";

const isTourChange = (word: string | undefined): word is "set" | "clear" =>
	word === "set" || word === "clear";

type TourAsk =
	| { action: "list"; query: ConcertFilter }
	| { action: "set"; slug: string; ids: readonly string[] }
	| { action: "clear"; ids: readonly string[] };

function tourChecked(values: Values, positionals: readonly string[]): TourAsk {
	const [action, ...rest] = positionals;
	if (action === undefined)
		return {
			action: "list",
			query: { ...filterOf(values), limit: limitOf(values, "tour") },
		};
	if (!isTourChange(action))
		throw usageError(`expected set or clear, got '${action}'`, TOUR_FIX);
	const refused = ["tour", "limit", "all"].find(
		(flag) => values[flag] !== undefined,
	);
	if (refused !== undefined)
		throw usageError(
			`tour ${action} takes no --${refused}`,
			`Drop --${refused}; only the list that a bare 'maestro tour' prints takes it`,
		);
	return tourChange(action, rest);
}

function tourChange(action: "set" | "clear", rest: readonly string[]): TourAsk {
	const [first, ...named] = rest;
	const ids = action === "clear" ? rest : named;
	if (ids.length === 0)
		throw new ArgumentError(
			`${action} needs ${action === "set" ? "a slug and " : ""}at least one concert`,
			TOUR_HELP,
		);
	return action === "clear"
		? { action, ids }
		: { action, slug: parseTour("the tour slug", first ?? ""), ids };
}

async function toured(
	{ session: { deps }, store, values, json }: Stored,
	slug: string | undefined,
	prefixes: readonly string[],
) {
	const ids = concertsOf(store, prefixes).map((c) => c.id);
	for (const id of ids) store.setTour(id, slug);
	if (json) deps.stdout(jsonOf({ tour: slug ?? null, concerts: ids }, deps));
	else
		deps.stderr(
			concertsLine(
				slug ?? "no tour",
				ids,
				store.ids(),
				stderrLook(deps, values),
			),
		);
	return EXIT.ok;
}

const sumOf = (values: readonly number[]) =>
	values.reduce((sum, value) => sum + value, 0);

function statusCounts(concerts: readonly ConcertRecord[]) {
	const counts = STATUSES.map(
		(status) =>
			[status, concerts.filter((c) => c.status === status).length] as const,
	);
	return Object.fromEntries(counts.filter(([, count]) => count > 0));
}

function tourRow(
	store: Records,
	slug: string,
	concerts: readonly ConcertRecord[],
	unreadable: Unreadable,
) {
	const times = concerts.map((c) => store.times(c.id, unreadable));
	const splits = times.flatMap(({ split }) => split ?? []);
	const sizes = concerts.flatMap(({ diskUse }) => diskUse ?? []);
	const spent = concerts.map((c) => tokensOf(store.metrics(c.id)));
	const newestAt = Math.max(...concerts.map((c) => c.startedAt));
	const elapsedMs = sumOf(times.map((t) => t.elapsedMs));
	const heldMs = sumOf(splits.map((s) => s.heldMs));
	const stoppedMs = sumOf(splits.map((s) => s.stoppedMs));
	return {
		tour: slug,
		statuses: statusCounts(concerts),
		newestAt,
		elapsedMs,
		heldMs,
		stoppedMs,
		tokens: sumOf(spent),
		diskUse: sizes.length > 0 ? sumOf(sizes) : undefined,
	};
}

// The record gives the newest concert first, so a tour's place is that of its newest concert.
function toursListed(stored: Stored, { limit, ...filter }: ConcertFilter) {
	const { store } = stored;
	const unreadable = unreadWarner(stored);
	// The limit counts tours, so the record must give every concert.
	const grouped = Map.groupBy(store.concerts(filter), (c) => c.tour);
	const tours = [...grouped].flatMap(([slug, concerts]) =>
		slug === undefined ? [] : [{ slug, concerts }],
	);
	const rows = tours
		.slice(0, limit)
		.map(({ slug, concerts }) => tourRow(store, slug, concerts, unreadable));
	return { rows, older: tours.length > rows.length };
}

const TOUR_HEADER = ["tour", "concerts", "newest", "time", "tokens", "disk"];

const TOUR_SHRINKING = ["newest", "time", "tokens", "disk"].map((name) => ({
	column: TOUR_HEADER.indexOf(name),
	floor: LISTED_FLOOR,
}));

const tourCells = (row: ReturnType<typeof tourRow>, color: boolean) => [
	row.tour,
	Object.entries(row.statuses)
		.map(([status, count]) => `${count} ${stateWord(status, color)}`)
		.join(", "),
	localTime(row.newestAt),
	duration(row.elapsedMs - row.heldMs - row.stoppedMs),
	tokenCell(row.tokens, color),
	diskCell(row.diskUse, color),
];

function tourHints(
	values: Values,
	limit: number | undefined,
	older: boolean,
	color: boolean,
) {
	const more =
		older && limit !== undefined
			? [
					hintLine(
						`Older tours: maestro tour${filterWords(values)} --limit ${limit * 2}`,
						color,
					),
				]
			: [];
	return [
		...more,
		hintLine("Concerts of a tour: maestro ls --tour <slug>", color),
	];
}

function noTour(deps: Deps, values: Values, filtered: boolean) {
	if (filtered) {
		deps.stderr(`no tour matches${filterWords(values)}`);
		deps.stderr("List every tour with 'maestro tour'");
	} else {
		deps.stderr("no concert is on a tour");
		deps.stderr("Put one on a tour with 'maestro tour set <slug> <concert>'");
	}
	return EXIT.ok;
}

function tourList(stored: Stored, query: ConcertFilter) {
	const {
		session: { deps },
		values,
		json,
	} = stored;
	const { limit } = query;
	const { rows, older } = toursListed(stored, query);
	if (json) {
		deps.stdout(jsonOf(rows, deps));
		return EXIT.ok;
	}
	if (rows.length === 0) return noTour(deps, values, isFiltered(query));
	const color = colorOf(deps, values).out;
	const bound = limit === undefined ? "--all" : `--limit ${limit}`;
	const text = fittedTable(
		[TOUR_HEADER, ...rows.map((row) => tourCells(row, color))],
		color,
		giving(columnsOf(deps), TOUR_SHRINKING),
		`Full values: maestro tour${filterWords(values)} ${bound} --json`,
	);
	const hints = deps.terminal ? tourHints(values, limit, older, color) : [];
	deps.stdout([text, ...hints].join("\n"));
	return EXIT.ok;
}

export const tour: Command = {
	pages: (args) => splitFirst(TOUR_OPTIONS, args).first === undefined,
	usage:
		"tour [flags]  (alias: t)\n       maestro tour set <slug> <concert>... [flags]\n       maestro tour clear <concert>... [flags]",
	arguments: [
		["<slug>", "The tour, such as epic or epic.story"],
		["<concert>", "A concert, as 'maestro ls' lists it"],
	],
	options: TOUR_OPTIONS,
	formOptions: (args) =>
		isTourChange(splitFirst(TOUR_OPTIONS, args).first)
			? RECORDED
			: TOUR_OPTIONS,
	examples: [
		["Which tours are there?", "maestro tour"],
		["Put two concerts on a tour", "maestro tour set epic.story 7f3c2a 9b1d04"],
		["Take a concert off its tour", "maestro tour clear 7f3c2a"],
	],
	execute: (args, deps) =>
		withStore(
			{
				options: TOUR_OPTIONS,
				fix: "Flags are listed in 'maestro tour --help'",
				check: tourChecked,
			},
			args,
			deps,
			async (stored, ask) => {
				if (ask.action === "list") return tourList(stored, ask.query);
				const slug = ask.action === "set" ? ask.slug : undefined;
				return toured(stored, slug, ask.ids);
			},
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
	"Write maestro approval <concert> ok, with the answer after it where the approval takes one, or maestro approval <concert> reject <reason>";

type Ruled = { prefix: string; ruling: Ruling; instance: string | undefined };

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

function okOf([answer, extra]: readonly string[]): Ruling {
	if (extra !== undefined)
		throw new ArgumentError(
			`ok takes one answer, got '${extra}' after it`,
			APPROVAL_FIX,
		);
	return answer === undefined ? { outcome: "ok" } : { outcome: "ok", answer };
}

function rulingOf(word: string | undefined, rest: readonly string[]): Ruling {
	if (word === "ok") return okOf(rest);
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

type Drawing = {
	short: ShortIds;
	color: boolean;
	columns: number;
	now: number;
	pathOf: (concert: string) => (ref: ArtifactRef) => string;
};

const PROMPT_INDENT = "  ";
const INPUT_INDENT = "    ";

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

// Read from the author's prompt, as the filled one can hold braces from a value.
function shownInPrompt({ ir }: ConcertRecord, { node }: ApprovalRequest) {
	const asked = ir.nodes.find((n) => n.id === node);
	return asked?.kind === "approval" && showsInputs(ir.irVersion, asked.prompt)
		? placeholdersOf(asked.prompt)
		: [];
}

// A value that holds an artifact is never cut: its path is what the operator copies.
function inputRows(
	row: ConcertRecord,
	request: ApprovalRequest,
	{ color, columns, pathOf }: Drawing,
) {
	const inPrompt = shownInPrompt(row, request);
	const shown = Object.entries(inputsOf(row, request, pathOf(row.id))).filter(
		([name]) => !inPrompt.includes(name),
	);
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

// Never cut: the operator types one of them.
function answerBlock(type: AnswerType | undefined, color: boolean): string[] {
	if (type === undefined) return [];
	const label = (text: string) => PROMPT_INDENT + paint("dim", text, color);
	return type.kind === "text"
		? [label("Answer with a text")]
		: [
				label("Answer with one of"),
				...type.options.map((o) => INPUT_INDENT + o),
			];
}

function requestHead(
	row: ConcertRecord,
	request: ApprovalRequest,
	{ short, color, columns, now }: Omit<Drawing, "pathOf">,
): string[] {
	const head = [
		short.label(request.concert, color),
		indexGraph(row.ir).instanceName(request),
		`asked ${duration(now - request.askedAt, 0)} ago`,
		...(isLive(row) ? [] : ["no process"]),
	].join("  ");
	const room = columns - PROMPT_INDENT.length;
	const prompt = request.prompt
		.split("\n")
		.map(flat)
		.flatMap((line) => (room > 0 ? wrapText(line, room) : [line]))
		.map((line) => `${PROMPT_INDENT}${line}`.trimEnd());
	return [head, ...prompt];
}

function requestBlock(
	row: ConcertRecord,
	request: ApprovalRequest,
	drawing: Drawing,
) {
	const { rows, cut } = inputRows(row, request, drawing);
	const lines = [
		...requestHead(row, request, drawing),
		...(rows.length ? [table(rows)] : []),
		...answerBlock(request.answerType, drawing.color),
	];
	return { text: lines.join("\n"), cut };
}

const approvalDoc = (row: ConcertRecord, request: ApprovalRequest) => ({
	...request,
	instance: indexGraph(row.ir).instanceName(request),
	inputs: inputsOf(row, request),
});

function openListed(stored: Stored) {
	const { session, store, values, json } = stored;
	const { deps } = session;
	const requests = store.openApprovals(undefined, unreadWarner(stored));
	const rowOf = (r: ApprovalRequest) => concertOf(store, r.concert);
	if (json) {
		const docs = requests.map((r) => {
			const row = rowOf(r);
			return { ...approvalDoc(row, r), live: isLive(row) };
		});
		deps.stdout(jsonOf(docs, deps));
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

// On one line: U+2028 and U+2029 break it too. JSON.stringify leaves them, DEL and the C1 controls as they are.
const escaped = (text: string) =>
	text.replace(/[\p{Cc}\u2028\u2029]/gu, (c) =>
		c < "\x7f"
			? JSON.stringify(c).slice(1, -1)
			: `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`,
	);

function ruledAs(ruling: Ruling): string {
	const [field, given] =
		ruling.outcome === "ok"
			? ["answer", ruling.answer]
			: ["reason", ruling.reason];
	return given === undefined
		? ruling.outcome
		: `${ruling.outcome} with the ${field} '${escaped(given)}'`;
}

// Why `concert` takes no ruling: an earlier one on the instance `named`, or no open approval.
function notOpen(
	store: Records,
	row: ConcertRecord,
	short: string,
	named: string | undefined,
): CliError {
	const resume = `Go on from what it has with 'maestro resume ${short}'`;
	const list = "List the open approvals with 'maestro approval'";
	const found = instancesInOrder(store, row).find((i) => i.name === named);
	const ruling = found && store.ruling(row.id, found);
	if (ruling)
		return failure(
			`approval '${named}' of concert ${short} is ruled already: ${ruledAs(ruling)}`,
			isLive(row) ? list : resume,
		);
	return failure(
		`concert ${short} holds at no open approval${named === undefined ? "" : ` '${named}'`}`,
		isLive(row)
			? `It may be ruled already, or not reached yet. ${list}`
			: resume,
	);
}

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
	if (request === undefined) throw notOpen(store, row, short, named);
	if (more.length > 0)
		throw usageError(
			`concert ${short} holds at ${held.length} approvals: ${listedOf(held.map((r) => r.name))}`,
			"Name one with --instance",
		);
	return { request, short };
}

// Returns whether a process reads the ruling.
function storeRuling(
	store: Records,
	short: string,
	request: ReturnType<typeof heldAt>["request"],
	ruling: Ruling,
): boolean {
	try {
		return store.rule(request, ruling);
	} catch (error) {
		// A resume, or another operator's ruling, can land between the read and this ruling.
		if (error instanceof Unrulable) throw new CliError(error.message);
		if (error instanceof RefusedAnswer)
			throw usageError(
				error.message,
				`Rule on it with: ${rulingCommand(short, request.name, "ok", error.answerType && ANY_ANSWER)}`,
			);
		throw error;
	}
}

// An ok concert, or a request core refuses, is refused in core's words; a concert that holds at no open request,
// in this command's (ADR 0021).
async function ruled(
	{ session: { deps }, store, values, json }: Stored,
	{ prefix, ruling, instance }: Ruled,
) {
	const row = concertOf(store, prefix);
	const settled = unrulable(row);
	if (settled) throw new CliError(settled.message);
	const { request, short } = heldAt(store, row, instance);
	const live = storeRuling(store, short, request, ruling);
	const { concert, node, expansion, key, name } = request;
	if (json)
		deps.stdout(
			jsonOf(
				{ concert, node, expansion, instance: name, key, ...ruling, live },
				deps,
			),
		);
	else {
		const { err } = colorOf(deps, values);
		deps.stderr(
			`ruled ${stateWord(ruling.outcome, err)}: approval '${name}' of concert ${short}`,
		);
		if (!live)
			deps.stderr(
				hintLine(`Go on from the ruling: maestro resume ${short}`, err),
			);
	}
	return EXIT.ok;
}

export const approval: Command = {
	pages: (args) => splitFirst(APPROVAL_OPTIONS, args).first === undefined,
	usage:
		"approval [flags]  (alias: ap)\n       maestro approval <concert> ok [<answer>] [--instance <id>]\n       maestro approval <concert> reject <reason> [--instance <id>]",
	arguments: [
		[
			"<concert>",
			"A concert that holds at an approval, as 'maestro ls' lists it. When no process runs it, the ruling waits for 'maestro resume'",
		],
		[
			"ok [<answer>]",
			"Rule ok: the approval settles ok. One that asks for an answer takes a text, or one of the options it lists; put '--' before an answer that starts with a dash",
		],
		[
			"reject <reason>",
			"Rule rejected, saying why: the approval settles rejected with that reason",
		],
	],
	options: APPROVAL_OPTIONS,
	examples: [
		["Which approvals wait for a ruling?", "maestro approval"],
		["Let a held concert go on", "maestro approval 7f3c2a ok"],
		["Answer an approval that asks for one", "maestro approval 7f3c2a ok bold"],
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
