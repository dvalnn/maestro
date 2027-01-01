import { constants } from "node:os";
import { join } from "node:path";
import { isTourSlug, TOUR_MAX_LENGTH, tildeOf } from "@maestro/core";
import { ConfigError } from "@maestro/core/config";
import type {
	ConcertRecord,
	ConcertResult,
	ConcertStatus,
	Records,
	Unencorable,
	Unresumable,
} from "@maestro/core/perform";
import {
	ARTIFACT_TYPES,
	type ArtifactRef,
	type Diagnostic,
	DURATION_EXAMPLE,
	durationMs,
	findMarked,
	type GraphIndex,
	type Ir,
	indexGraph,
	isPlainObject,
	type Ports,
	replaceAt,
	tokensOf,
	withoutKeys,
} from "@maestro/ir";
import { columns, widthsOf } from "@maestro/render-text";
import {
	type Changes,
	closingBlock,
	cutTo,
	hintLine,
	shellArg,
	shortIds,
	styled,
	type View,
	wrapText,
} from "@maestro/render-text/live";
import type { Colors, Deps, Look } from "./command";

const SIGNAL_EXIT_BASE = 128;

export const EXIT = {
	ok: 0,
	failed: 1,
	usage: 2,
	rejected: 3,
	held: 4,
	timeout: 124,
	hungUp: SIGNAL_EXIT_BASE + constants.signals.SIGHUP,
	interrupted: SIGNAL_EXIT_BASE + constants.signals.SIGINT,
	terminated: SIGNAL_EXIT_BASE + constants.signals.SIGTERM,
} as const;

export class CliError extends Error {
	override readonly name = "CliError";
	readonly exit: number;

	constructor(message: string, exit: number = EXIT.failed) {
		super(message);
		this.exit = exit;
	}
}

export const usageError = (what: string, fix: string) =>
	new CliError(`${what}\n${fix}`, EXIT.usage);

export const failure = (what: string, fix: string) =>
	new CliError(`${what}\n${fix}`, EXIT.failed);

export const NAME_CONCERT = "Name one as 'maestro ls' lists it";

/** `what` follows the command's name, such as `needs a concert`, and the command's usage line is printed after it. */
export class ArgumentError extends CliError {
	constructor(what: string, fix: string) {
		super(`${what}\n${fix}`, EXIT.usage);
	}
}

export class Diagnosed extends Error {
	override readonly name = "Diagnosed";
	readonly diagnostics: readonly Diagnostic[];

	constructor(diagnostics: readonly Diagnostic[]) {
		super(diagnostics.map((d) => d.message).join("\n"));
		this.diagnostics = diagnostics;
	}
}

export const diagnosticsOf = (
	error: unknown,
): readonly Diagnostic[] | undefined =>
	error instanceof Diagnosed || error instanceof ConfigError
		? error.diagnostics
		: undefined;

// A value a file, a preset or a recorded concert set is config, and so is one with no layer.
const isArgument = (d: Diagnostic) =>
	d.layer === "flag" && d.concert === undefined;

export const diagnosedExit = (diagnostics: readonly Diagnostic[]) =>
	diagnostics.some(isArgument) ? EXIT.usage : EXIT.failed;

const located = ({ source }: Diagnostic) =>
	source
		? `${source.file}:${source.line}${source.column === undefined ? "" : `:${source.column}`}: `
		: "";

export const paint = (
	style: Parameters<typeof styled>[0],
	text: string,
	color: boolean,
) => (color ? styled(style, text) : text);

export const absent = (color: boolean) => paint("dim", "-", color);

export const orAbsent = (text: string | undefined, color: boolean) =>
	text || absent(color);

const INDENT = "  ";

// `used` cells of the first line are taken by what the caller prints before `text`.
// A terminal advances a tab to its next stop, which `wrapText` counts as no cell. Written `\t`, it stays unlike a space.
export function hung(text: string, columns: number, used = 0): string {
	if (columns === 0) return text;
	const [first = "", ...later] = text.replaceAll("\t", "\\t").split("\n");
	const [head = ""] = wrapText(first, Math.max(1, columns - used));
	const rest = first.slice(head.length).replace(/^ +/, "");
	const room = Math.max(1, columns - INDENT.length);
	const more = [...(rest === "" ? [] : [rest]), ...later].flatMap((line) =>
		wrapText(line, room),
	);
	return [head, ...more.map((line) => `${INDENT}${line}`)].join("\n");
}

/**
 * `text` followed by `concerts`: short ids wrapped to a terminal, full ids on one line elsewhere. `ids` are the ids a
 * short id is unique among. With no concert, each line of `text` wraps on its own.
 */
export function concertsLine(
	text: string,
	concerts: readonly string[],
	ids: readonly string[],
	{ color, columns }: Look,
): string {
	if (concerts.length === 0)
		return text
			.split("\n")
			.map((line) => hung(line, columns))
			.join("\n");
	if (columns === 0) return `${text}: ${concerts.join(" ")}`;
	const short = shortIds(ids);
	const labels = new Map(
		concerts.map((id) => [short.label(id, false), short.label(id, color)]),
	);
	const line = hung(`${text}: ${[...labels.keys()].join(" ")}`, columns);
	// The color goes on after the wrap, which would count its codes as cells.
	return line.replace(/\S+/g, (word) => labels.get(word) ?? word);
}

const SEVERITY_STYLE = { error: "red", warning: "yellow" } as const;

// A terminal narrower than the severity word splits it, so each run of its letters is painted.
function painted(
	text: string,
	severity: keyof typeof SEVERITY_STYLE,
	color: boolean,
): string {
	let left: number = severity.length;
	return text.replace(/[a-z]+/g, (letters) => {
		if (left <= 0) return letters;
		left -= letters.length;
		return paint(SEVERITY_STYLE[severity], letters, color);
	});
}

// `location` is never broken. The color goes on after the wrap, so that it moves no break.
function headed(
	severity: keyof typeof SEVERITY_STYLE,
	message: string,
	{ color, columns }: Look,
	location = "",
): string {
	const label = `${severity}:`;
	const used = Bun.stringWidth(location);
	const below = columns > 0 && used > 0 && columns - used < label.length;
	const text = hung(
		`${label} ${message}`,
		columns,
		below ? INDENT.length : used,
	);
	const lead = below ? `${location.trimEnd()}\n${INDENT}` : location;
	return `${lead}${painted(text, severity, color)}`;
}

export function renderDiagnostic(d: Diagnostic, look: Look): string {
	const head = headed(
		d.severity === "warning" ? "warning" : "error",
		d.message,
		look,
		located(d),
	);
	return d.hint === ""
		? head
		: `${head}\n${INDENT}${paint("dim", d.hint.replaceAll("\n", `\n${INDENT}`), look.color)}`;
}

/** `diagnostics` rendered one each, a run of identical hints printed once, under the last of the run. */
export const renderDiagnostics = (
	diagnostics: readonly Diagnostic[],
	look: Look,
): string[] =>
	diagnostics.map((d, i) =>
		renderDiagnostic(
			d.hint === diagnostics[i + 1]?.hint ? { ...d, hint: "" } : d,
			look,
		),
	);

/** What a warning says beyond its message: `lines` are wrapped and indented under it, `hint` stays whole. */
export type WarningMore = { lines?: readonly string[]; hint?: string };

export function renderWarning(
	message: string,
	look: Look,
	{ lines = [], hint }: WarningMore = {},
): string {
	return [
		headed("warning", message, look),
		...lines.map(
			(line) => `${INDENT}${hung(line, look.columns, INDENT.length)}`,
		),
		...(hint === undefined ? [] : [`${INDENT}${hint}`]),
	].join("\n");
}

export function hinted(message: string, look: Look, usage?: string): string {
	const [what = "", fix, ...more] = message.split("\n");
	const head = headed("error", what, look);
	if (fix === undefined) return head;
	if (more.length > 0) return `${head}\n${[fix, ...more].join("\n")}`;
	const hint = `  ${paint("dim", fix, look.color)}`;
	return [head, usage, hint].filter((line) => line !== undefined).join("\n");
}

export function staleCell({ stale }: { stale?: boolean }): string {
	return stale ? "stale" : "";
}

type Give = readonly { column: number; floor: number }[];

type Fit = { columns: number; give: Give } | { columns: number; wrap: true };

// A fit that cuts columns, the only one that can leave a cell short of its value.
type Cut = Extract<Fit, { give: Give }>;

const COLUMN_GAP = "  ";

export const giving = (columns: number, give: Give): Cut | undefined =>
	columns > 0 ? { columns, give } : undefined;

export const wrapping = (columns: number): Fit | undefined =>
	columns > 0 ? { columns, wrap: true } : undefined;

export const prose = (text: string, columns: number): string =>
	columns > 0 ? wrapText(text, columns).join("\n") : text;

// A wide character is two cells. A narrow terminal wraps the text narrower rather than letting a line overrun it.
const MIN_WRAP = 2;

type Rows = readonly (readonly string[])[];

// The widest column that may shrink gives a cell at a time, so none reaches its floor while another stays much wider.
function shared(
	whole: readonly number[],
	columns: number,
	give: Give,
): number[] {
	const widths = [...whole];
	const gaps = COLUMN_GAP.length * Math.max(0, widths.length - 1);
	let excess = widths.reduce((sum, w) => sum + w, gaps) - columns;
	for (; excess > 0; excess--) {
		const [widest] = give
			.filter(({ column, floor }) => (widths[column] ?? 0) > floor)
			.map(({ column }) => column)
			.sort((a, b) => (widths[b] ?? 0) - (widths[a] ?? 0) || b - a);
		if (widest === undefined) break;
		widths[widest] = (widths[widest] ?? 0) - 1;
	}
	return widths;
}

function fitted(
	rows: Rows,
	{ columns, give }: Cut,
): { rows: Rows; cut: boolean } {
	const widths = shared(widthsOf(rows), columns, give);
	const cutRows = rows.map((row) =>
		row.map((cell, i) =>
			give.some((g) => g.column === i) ? cutTo(cell, widths[i] ?? 0) : cell,
		),
	);
	return {
		rows: cutRows,
		cut: cutRows.some((row, r) => row.some((cell, i) => cell !== rows[r]?.[i])),
	};
}

function linesOf(
	row: readonly string[],
	width: number,
	wrapAt: number,
): string[][] {
	if (wrapAt === 0 || row.length !== width) return [[...row]];
	const head = row.slice(0, -1);
	const [first = "", ...more] = (row.at(-1) ?? "")
		.split("\n")
		.flatMap((part) => wrapText(part, wrapAt));
	return [
		[...head, first],
		...more.map((text) => [...head.map(() => ""), text]),
	];
}

function wrapAtOf(widths: readonly number[], width: number, fit?: Fit): number {
	if (fit === undefined || !("wrap" in fit)) return 0;
	const leading = widths
		.slice(0, width - 1)
		.reduce((sum, w) => sum + w + COLUMN_GAP.length, 0);
	return Math.max(MIN_WRAP, fit.columns - leading);
}

export function table(rows: Rows, bold = false, fit?: Fit): string {
	return laidOut(rows, bold, fit).text;
}

export function laidOut(
	rows: Rows,
	bold = false,
	fit?: Fit,
): { text: string; cut: boolean } {
	const { rows: cells, cut } =
		fit && "give" in fit ? fitted(rows, fit) : { rows, cut: false };
	const widths = widthsOf(cells);
	const width = Math.max(0, ...cells.map((row) => row.length));
	const wrapAt = wrapAtOf(widths, width, fit);
	const lines = cells.flatMap((row, r) =>
		linesOf(row, width, wrapAt).map((line) =>
			bold && r === 0 ? line.map((cell) => paint("bold", cell, true)) : line,
		),
	);
	const text = columns(lines).join("\n");
	return { text, cut };
}

// The hint is a command to run, so it is never cut.
export function fittedTable(
	rows: Rows,
	bold: boolean,
	fit: Cut | undefined,
	hint: string,
): string {
	const { text, cut } = laidOut(rows, bold, fit);
	return cut ? `${text}\n${hintLine(hint, bold)}` : text;
}

// `--json` goes before a `--` that ends the flags.
export function jsonAgain(verb: string, args: readonly string[]): string {
	const end = args.indexOf("--");
	const flags = end < 0 ? args : args.slice(0, end);
	const rest = end < 0 ? [] : args.slice(end);
	const kept = flags.filter(
		(a) => !["--json", "--color", "--no-color"].includes(a),
	);
	return `maestro ${verb} ${[...kept, "--json", ...rest].map(shellArg).join(" ")}`;
}

export const BYTE_UNITS = ["B", "KiB", "MiB", "GiB", "TiB"];
export const BYTES_PER_UNIT = 1024;

export function formatBytes(bytes: number): string {
	let value = bytes;
	let unit = 0;
	while (value >= BYTES_PER_UNIT && unit < BYTE_UNITS.length - 1) {
		value /= BYTES_PER_UNIT;
		unit++;
	}
	const shown = unit === 0 ? String(value) : value.toFixed(1);
	return `${shown} ${BYTE_UNITS[unit]}`;
}

/** `ms` since the epoch as `2026-12-24 15:40` in the local time zone. */
export const localTime = (ms: number): string =>
	// Swedish is the locale that writes a date in ISO order.
	new Date(ms).toLocaleString("sv-SE", {
		dateStyle: "short",
		timeStyle: "short",
	});

export function parseDuration(flag: string, text: string): number {
	const ms = durationMs(text);
	if (ms === undefined)
		throw usageError(
			`${flag} takes a positive whole number and one unit, not '${text}'`,
			`Write it as ${DURATION_EXAMPLE}`,
		);
	return ms;
}

type DiffPart = "mail" | "header" | "hunk";

const HUNK_STYLES: Readonly<Record<string, Parameters<typeof paint>[0]>> = {
	"@": "cyan",
	"+": "green",
	"-": "red",
};

const MAIL_START = /^From [0-9a-f]{40} /;

// File headers run from a `diff` line, or from `--- ` in the mail part, to the first `@@`.
// A `git format-patch` mail start returns to the mail part.
const partAt = (part: DiffPart, line: string): DiffPart => {
	if (MAIL_START.test(line)) return "mail";
	if (line.startsWith("diff ") || (part === "mail" && line.startsWith("--- ")))
		return "header";
	return part === "header" && line.startsWith("@@") ? "hunk" : part;
};

// Text before the first `diff` or `--- ` line, such as a patch's mail header, is left as it is.
export function diffColored(text: string): string {
	let part: DiffPart = "mail";
	return text
		.split("\n")
		.map((line) => {
			part = partAt(part, line);
			const style = part === "header" ? "bold" : HUNK_STYLES[line[0] ?? ""];
			return style && part !== "mail" ? paint(style, line, true) : line;
		})
		.join("\n");
}

export const jsonOf = (value: unknown, { terminal }: Deps) =>
	JSON.stringify(value, null, terminal ? 2 : undefined);

/** The exit code of a concert with `status`: `running` is a wait that gave up. */
export const exitOf = (status: ConcertStatus) =>
	({
		ok: EXIT.ok,
		rejected: EXIT.rejected,
		failed: EXIT.failed,
		running: EXIT.timeout,
	})[status];

export const reasonOf = (result: ConcertResult | undefined) =>
	result && "reason" in result ? result.reason : undefined;

export const UNFRAMED = { columns: 0, rows: 0, tokens: 0, unique: 0 };

export const viewOf = (
	store: Records,
	row: ConcertRecord,
	color: boolean,
	{ unique, tokens, ...size } = UNFRAMED,
): View => ({
	concert: {
		id: row.id,
		label: `${row.pack}.${row.composition}`,
		title: row.title,
		status: row.status,
		unique,
		startedAt: row.startedAt,
		times: store.times(row.id),
	},
	tokens,
	now: Date.now(),
	color,
	...size,
});

type Closing = { color: Colors; artifacts?: string; changes?: Changes };

export function printClosing(
	deps: Deps,
	store: Records,
	row: ConcertRecord,
	result: ConcertResult,
	{ color, artifacts, changes }: Closing,
) {
	const { terminal, stderrTerminal } = deps;
	const short = shortIds(store.ids());
	const view = viewOf(store, row, color.err, {
		rows: 0,
		columns: stderrTerminal?.().columns ?? 0,
		tokens: tokensOf(store.metrics(row.id)),
		unique: short.unique(row.id),
	});
	const at = atOf(indexGraph(row.ir), result);
	const id = short.label(row.id, false);
	const area =
		terminal && artifacts !== undefined
			? tildeOf(artifacts, deps.env.HOME)
			: artifacts;
	const block = closingBlock(
		view,
		area === undefined
			? undefined
			: {
					at,
					reason: reasonOf(result),
					outputs: outputRows(row.ir, area, result),
					summary: terminal && {
						columns: terminal().columns,
						changes,
						// The step a concert ended at holds its report; an ok one's steps are listed.
						hint:
							at === undefined
								? `Details: maestro ls ${id} --json`
								: `Details: maestro ls ${id} ${shellArg(at)} --json`,
						cutHint: `Full outputs: maestro wait ${id} --json | jq .outputs`,
					},
				},
		color.out,
	);
	deps.stderr(block.head);
	if (block.outputs !== undefined) deps.stdout(block.outputs);
}

const atOf = (graph: GraphIndex, result: ConcertResult) =>
	result.outcome === "ok" ||
	result.node === undefined ||
	result.expansion === undefined
		? undefined
		: graph.instanceName({
				node: result.node,
				expansion: result.expansion,
			});

export const elapsedOf = ({
	settledAt,
	startedAt,
}: {
	startedAt: number;
	settledAt?: number;
}) => (settledAt ?? Date.now()) - startedAt;

export const spendOf = (store: Records, id: string) => {
	const metrics = store.metrics(id);
	return { metrics, tokens: tokensOf(metrics) };
};

export const resultDoc = (
	id: string,
	result: ConcertResult | undefined,
): {
	id: string;
	status: ConcertStatus;
	resultNode?: string;
	resultExpansion?: string;
	reason?: string;
	outputs?: Record<string, unknown>;
} => ({
	id,
	status: result?.outcome ?? "running",
	resultNode: result?.node,
	resultExpansion: result?.expansion,
	reason: reasonOf(result),
	outputs: result?.outputs,
});

export const concertDoc = (
	store: Records,
	id: string,
	result: ConcertResult | undefined,
	artifacts: string,
) => ({ ...resultDoc(id, result), ...spendOf(store, id), artifacts });

const isArtifactRef = (value: unknown): value is ArtifactRef =>
	isPlainObject(value) && typeof value.path === "string";

function outputRows(
	ir: Ir,
	artifacts: string,
	result: ConcertResult,
): [port: string, value: unknown, whole: boolean][] {
	const outputs = result.outputs ?? {};
	const ports = ir.nodes.find((n) => n.id === result.node)?.out ?? {};
	const whole = new Set(
		portArtifacts(ports, outputs)
			.filter(({ pointer }) => pointer === "")
			.map(({ port }) => port),
	);
	const shown = withArtifactPaths(ports, outputs, (ref) =>
		join(artifacts, ref.path),
	);
	return Object.entries(shown).map(([port, value]) => [
		port,
		value,
		whole.has(port),
	]);
}

export const artifactRefs = (
	ir: Ir,
	node: string | undefined,
	outputs: Readonly<Record<string, unknown>>,
) => portArtifacts(ir.nodes.find((n) => n.id === node)?.out ?? {}, outputs);

export function withArtifactPaths(
	ports: Ports,
	values: Readonly<Record<string, unknown>>,
	pathOf: (ref: ArtifactRef) => string = (ref) => ref.path,
): Record<string, unknown> {
	const shown = structuredClone({ ...values });
	for (const { port, pointer, ref } of portArtifacts(ports, values))
		shown[port] = replaceAt(shown[port], pointer, pathOf(ref));
	return shown;
}

function portArtifacts(
	ports: Ports,
	values: Readonly<Record<string, unknown>>,
): { port: string; pointer: string; ref: ArtifactRef }[] {
	return Object.entries(values).flatMap(([port, value]) =>
		findMarked(ports[port] ?? {}, value).flatMap(
			({ type, pointer, value: ref }) =>
				ARTIFACT_TYPES.has(type) && isArtifactRef(ref)
					? [{ port, pointer, ref }]
					: [],
		),
	);
}

export const stillRunning = (id: string, pid: number) =>
	new CliError(
		`concert ${id} is still running in process ${pid}\nWait for it with 'maestro wait ${id}', or stop it with 'maestro kill ${id}'`,
	);

export const resumeRefused = ({ concert }: Unresumable) =>
	concert.status === "running"
		? stillRunning(concert.id, concert.pid)
		: new CliError(
				`concert ${concert.id} finished ok, so it has nothing to resume\nImprove its result with 'maestro encore ${concert.id} "<guidance>"', or perform its composition anew with 'maestro perform <composition>'`,
			);

export const encoreRefused = ({ concert, message }: Unencorable): CliError =>
	concert.act === "running"
		? stillRunning(concert.id, concert.pid)
		: new CliError(message);

export function parseTour(source: string, text: string): string {
	if (!isTourSlug(text))
		throw usageError(
			`${source} takes a slug of at most ${TOUR_MAX_LENGTH} characters, not '${text}'`,
			"Write it as lower-case words joined by hyphens, in non-empty segments joined by dots, such as release-2.build-3",
		);
	return text;
}

export const STATUSES: readonly ConcertStatus[] = [
	"running",
	"ok",
	"failed",
	"rejected",
];

export function statusOf(text: string | undefined): ConcertStatus | undefined {
	if (text === undefined) return undefined;
	const status = STATUSES.find((s) => s === text);
	if (!status)
		throw usageError(
			`--status takes one of ${STATUSES.join(", ")}, not '${text}'`,
			"Pick one of those",
		);
	return status;
}

export function compositionOf(text: string | undefined) {
	if (text === undefined) return {};
	const dot = text.indexOf(".");
	if (dot < 1 || dot === text.length - 1)
		throw usageError(
			`--composition takes <pack>.<composition>, not '${text}'`,
			"Write it as greet.hello",
		);
	return { pack: text.slice(0, dot), composition: text.slice(dot + 1) };
}

const LISTED = 5;

export function listedOf(names: readonly string[]): string {
	const more = names.length - LISTED;
	return `${names.slice(0, LISTED).join(", ")}${more > 0 ? ` and ${more} more` : ""}`;
}

// Whether `name` ends in the `/`-separated segments of `text`, each equal to its segment with or without its keys.
function endsIn(name: string, text: string): boolean {
	const own = name.split("/");
	const given = text.split("/");
	const start = own.length - given.length;
	return (
		start >= 0 &&
		given.every((segment, i) => {
			const at = own[start + i] ?? "";
			return segment === at || segment === withoutKeys(at);
		})
	);
}

// Such as `build` for `loop[0]/build`.
export function resolveInstanceName(
	text: string,
	names: Iterable<string>,
	concert: string,
): string {
	const all = new Set(names);
	if (all.has(text)) return text;
	const matching = [...all].filter((name) => endsIn(name, text)).sort();
	if (matching.length > 1)
		throw usageError(
			`'${text}' ends ${matching.length} instances: ${listedOf(matching)}`,
			"Name one of them in full",
		);
	if (matching[0] === undefined)
		throw usageError(
			`no instance '${text}' in concert ${concert}`,
			`List them with 'maestro ls ${concert}'`,
		);
	return matching[0];
}

const WHOLE_NUMBER = /^[1-9]\d*$/;

export function parseCount(flag: string, text: string): number {
	if (!WHOLE_NUMBER.test(text))
		throw usageError(
			`${flag} takes a positive whole number, not '${text}'`,
			"Write it as 20",
		);
	return Number(text);
}
