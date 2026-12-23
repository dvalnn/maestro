import { basename, dirname, extname, join, resolve } from "node:path";
import { tildeOf } from "@maestro/core";
import { recordedPlan } from "@maestro/core/compose";
import {
	type Composed,
	type ConcertLimits,
	layered,
	valueAt,
	valuesLayer,
} from "@maestro/core/config";
import type { Roots } from "@maestro/core/host";
import type { ConcertRecord } from "@maestro/core/perform";
import {
	canonicalJson,
	type Diagnostic,
	type Plan,
	shareSchemas,
} from "@maestro/ir";
import { flow, listing, render, summary } from "@maestro/render-text";
import { shortIds } from "@maestro/render-text/live";
import {
	COMMON,
	type Command,
	colorOf,
	columnsOf,
	type Deps,
	isSet,
	parse,
	peek,
	RECORDED,
	splitFirst,
	textOf,
	type Values,
	without,
} from "./command";
import { deferredKeys, shownRoots } from "./config";
import { agentLines, agentsOf } from "./hosts";
import { bundled } from "./loader";
import {
	ArgumentError,
	CliError,
	Diagnosed,
	diagnosedExit,
	EXIT,
	fittedTable,
	giving,
	jsonAgain,
	jsonOf,
	NAME_CONCERT,
	paint,
	renderDiagnostics,
} from "./output";
import {
	bundleName,
	COMPOSE_FLAGS,
	compared,
	compositionHelp,
	configured,
	persist,
	prepare,
	type Reading,
	type Saving,
} from "./prepare";
import {
	composeProblem,
	concertOf,
	openRecorded,
	openSession,
	overridesOf,
	unreadError,
	withLocated,
} from "./session";

const COMPOSE_OPTIONS = { ...COMMON, ...COMPOSE_FLAGS } as const;
// `compose --concert` reads the concert's recorded config, so it takes no `--preset` or `-c` (ADR 0019).
const CONCERT_OPTIONS = without(COMPOSE_OPTIONS, "preset", "config");

const formFlags = (args: readonly string[]) => peek(COMPOSE_OPTIONS, args);

async function prepared(reading: Reading, args: readonly string[], deps: Deps) {
	const session = await openSession(deps, overridesOf(peek(COMMON, args)));
	return { session, prepared: await prepare(session, reading, args) };
}

const compositionRefused = (composition: string) =>
	new ArgumentError(
		`--concert takes no composition, got '${composition}'`,
		"Drop the composition, or drop --concert",
	);

const DEFAULTS = "maestro's built-in defaults";

type Shown = { deps: Deps; values: Values; config: Composed; roots: Roots };

async function savingOf(row: ConcertRecord): Promise<Saving> {
	const { ir, moduleDir, file } = row;
	if (file === undefined) return { ir, moduleDir };
	const path = join(moduleDir, file);
	return { ir, moduleDir, file: path, text: await bundled(path) };
}

// Falls back to built-in defaults, saying why on stderr, when the snapshot does not read or compose.
// Loads no composition code (ADR 0019).
async function showConcert(
	args: readonly string[],
	prefix: string | undefined,
	deps: Deps,
): Promise<number> {
	const [first] = args;
	if (first !== undefined && !first.startsWith("-"))
		throw compositionRefused(first);
	if (prefix === undefined || prefix.startsWith("-"))
		throw new ArgumentError("--concert needs a concert", NAME_CONCERT);
	const { values, positionals } = parse(
		CONCERT_OPTIONS,
		args,
		"See 'maestro compose --help'; 'maestro encore <id> <guidance>' improves a concert's result, with new params if you give any",
	);
	if (positionals[0] !== undefined) throw compositionRefused(positionals[0]);
	return withLocated(deps, async (located, store) => {
		const row = concertOf(store, prefix);
		const opened = openRecorded(located, store, row);
		if (opened.kind === "predates") throw unreadError(opened);
		const { composed, workspace } = opened;
		const roots = await shownRoots(composed, deps.env, workspace);
		const shown = { deps, values, config: composed, roots };
		if (opened.kind === "unreadable")
			deps.stderr(`${opened.problem}, so its agents show under ${DEFAULTS}`);
		else if (opened.kind === "does-not-compose") {
			const label = shortIds(store.ids()).label(row.id, false);
			deps.stderr(
				`concert ${label}'s config snapshot does not compose under the installed hosts, so its agents show under ${DEFAULTS}:`,
			);
			printDiagnostics(shown, opened.error.diagnostics);
		}
		return planShown(shown, recordedPlan(row.ir, deps.hosts), () =>
			savingOf(row),
		);
	});
}

async function save(saving: Saving, out: string) {
	const file = resolve(out);
	const ir = await persist(saving, dirname(file), bundleName(file));
	await Bun.write(file, `${canonicalJson(shareSchemas(ir))}\n`);
}

const agentsIn = ({ deps, roots, config }: Shown, plan: Plan) =>
	agentsOf(deps.hosts, roots, config, plan);

async function planText(shown: Shown, plan: Plan): Promise<string> {
	const agents = await agentsIn(shown, plan);
	const text = listing(plan, colorOf(shown.deps, shown.values).out);
	return agents.length ? `${text}\n${agentLines(agents)}` : text;
}

async function print(shown: Shown, plan: Plan): Promise<void> {
	const { deps, values } = shown;
	const full = isSet(values, "plan");
	const graph = isSet(values, "graph") || isSet(values, "flow");
	if (full || !graph)
		deps.stdout(
			full
				? await planText(shown, plan)
				: summary(plan, colorOf(deps, values).out),
		);
	if (graph) deps.stdout(isSet(values, "flow") ? flow(plan) : render(plan));
}

function printDiagnostics(
	{ deps, values }: Shown,
	diagnostics: readonly Diagnostic[],
): void {
	const { err } = colorOf(deps, values);
	for (const line of renderDiagnostics(diagnostics, err)) deps.stderr(line);
}

// A `data` edge inside one fan-out gets `per: "item"`.
function inputsOf(
	edges: Plan["ir"]["edges"],
	node: string,
	sameScope: (a: string, b: string) => boolean,
) {
	const seen = new Set<string>();
	const inputs: { node: string; kind: string; per?: "item" }[] = [];
	for (const edge of edges) {
		const key = `${edge.kind}\0${edge.from.node}`;
		if (edge.to.node !== node || seen.has(key)) continue;
		seen.add(key);
		const per = edge.kind === "data" && sameScope(edge.from.node, node);
		inputs.push({
			node: edge.from.node,
			kind: edge.kind,
			...(per && { per: "item" as const }),
		});
	}
	return inputs;
}

function leanPlan(plan: Plan, agents: unknown) {
	const { bounds, expansion, diagnostics, ir } = plan;
	const fanOuts = ir.nodes
		.filter(({ kind }) => kind === "parMap" || kind === "map")
		.map(({ id }) => `${id}/`);
	const sameScope = (a: string, b: string) =>
		fanOuts.some((group) => a.startsWith(group) && b.startsWith(group));
	const nodes = ir.nodes.map(({ id, kind }) => ({
		id,
		kind,
		inputs: inputsOf(ir.edges, id, sameScope),
	}));
	return {
		ok: true,
		plan: { bounds, expansion, diagnostics, nodes },
		agents,
	};
}

async function planShown(
	shown: Shown,
	plan: Plan,
	saving: () => Promise<Saving>,
): Promise<number> {
	const { deps, values } = shown;
	const out = textOf(values, "out");
	if (out) await save(await saving(), out);
	if (isSet(values, "json")) {
		const agents = await agentsIn(shown, plan);
		deps.stdout(
			jsonOf(
				isSet(values, "plan")
					? leanPlan(plan, agents)
					: { ok: true, plan: { ...plan, ir: shareSchemas(plan.ir) }, agents },
				deps,
			),
		);
		return EXIT.ok;
	}
	await print(shown, plan);
	printDiagnostics(shown, plan.diagnostics);
	if (out) deps.stderr(`wrote ${out}`);
	return EXIT.ok;
}

async function composeFile(
	args: readonly string[],
	deps: Deps,
): Promise<number> {
	const { session, prepared: target } = await prepared(
		{ verb: "compose", options: COMPOSE_OPTIONS, examples: true },
		args,
		deps,
	);
	const shown = {
		deps,
		values: target.values,
		config: target.config,
		roots: session.config.roots,
	};
	const result = await compared(session, target);
	if (result.ok) return planShown(shown, result.plan, async () => target);
	if (isSet(target.values, "json") || !result.plan)
		throw new Diagnosed(result.diagnostics);
	await print(shown, result.plan);
	printDiagnostics(shown, result.diagnostics);
	return diagnosedExit(result.diagnostics);
}

export const compose: Command = {
	pages: (args) => !textOf(peek(COMPOSE_OPTIONS, args), "out"),
	usage:
		"compose <composition> [flags]  (alias: c)\n       maestro compose --concert <id> [flags]",
	arguments: [
		[
			"<composition>",
			"A .ts, .js or .json file, or <pack>.<composition> as 'maestro repertoire' lists it",
		],
	],
	examples: [
		[
			"Pre-flight a pack's composition",
			'maestro compose classics.build_then_repair --request "Add a --verbose flag"',
		],
		[
			"Show the plan a concert was performed from",
			"maestro compose --concert 7f3c2a --plan",
		],
	],
	options: COMPOSE_OPTIONS,
	formOptions: (args) =>
		formFlags(args).concert === undefined ? COMPOSE_OPTIONS : CONCERT_OPTIONS,
	help: compositionHelp,
	async execute(args, deps) {
		const flags = formFlags(args);
		return flags.concert === undefined
			? composeFile(args, deps)
			: showConcert(args, textOf(flags, "concert"), deps);
	},
};

type ConfigRow = {
	key: string;
	value: unknown;
	layer: string;
	file?: string;
	line?: number;
	flag?: string;
};

function rowsOf({ values, sources }: Composed): ConfigRow[] {
	return sources
		.filter(({ path }) => !Array.isArray(valueAt(values, path.slice(0, -1))))
		.map(({ path, source }) => ({
			key: path.join("."),
			value: valueAt(values, path),
			layer: source.layer,
			...(source.file !== undefined && { file: source.file }),
			...(source.line !== undefined && { line: source.line }),
			...(source.flag !== undefined && { flag: source.flag.name }),
		}));
}

// A preset shows by its own name, such as `preset risky`.
const layerOf = ({ layer, file }: { layer: string; file?: string }) =>
	layer === "preset" && file
		? `preset ${basename(file, extname(file))}`
		: layer;

// A composition is a file or `<pack>.<composition>`.
const isConcertName = (target: string | undefined): target is string =>
	target !== undefined && /^[\w-]+$/.test(target);

const configTarget = (args: readonly string[]) =>
	splitFirst(COMMON, args).first;

// `moduleDir` is the directory its modules load from, `file` a bare file's name in it.
type Invocation = {
	presets: readonly string[];
	flags: readonly string[];
	limits?: ConcertLimits;
	params: Readonly<Record<string, unknown>>;
	moduleDir?: string;
	file?: string;
};

const CONFIG_VALUE_FLOOR = 12;

function printConfig(
	deps: Deps,
	again: string,
	json: boolean,
	color: boolean,
	rows: readonly ConfigRow[],
	invocation: Invocation | undefined,
): number {
	if (json) {
		deps.stdout(jsonOf({ values: rows, ...invocation }, deps));
		return EXIT.ok;
	}
	const dim = (text: string) => paint("dim", text, color);
	const home = deps.terminal ? deps.env.HOME : undefined;
	const body = rows.map((r) => [
		r.key,
		dim(layerOf(r)),
		r.layer === "unset" ? "unset" : JSON.stringify(r.value),
		dim(r.file ? `${tildeOf(r.file, home)}:${r.line}` : (r.flag ?? "")),
	]);
	const header = deps.terminal ? [["key", "source", "value", "from"]] : [];
	deps.stdout(
		fittedTable(
			[...header, ...body],
			color && header.length > 0,
			// A flag's text, which a long `-c` makes wide, gives way only after the value.
			giving(columnsOf(deps), [
				{ column: 2, floor: CONFIG_VALUE_FLOOR },
				{ column: 3, floor: CONFIG_VALUE_FLOOR },
			]),
			`Full values: ${again}`,
		),
	);
	return EXIT.ok;
}

function withParams(
	composed: Composed,
	{ pack, composition, params = {}, file }: ConcertRecord,
	deps: Deps,
): Composed {
	// A bare file's params are not shown by `config <file>` either, and its pack key could shadow a config key.
	if (file !== undefined || !Object.keys(params).length) return composed;
	const given = valuesLayer(
		{ [pack]: { [composition]: params } },
		{ layer: "flag" },
	);
	return layered([...composed.layers, given], deferredKeys(deps.hosts));
}

async function configOfConcert(
	args: readonly string[],
	prefix: string,
	deps: Deps,
): Promise<number> {
	const { values, positionals } = parse(
		RECORDED,
		args,
		"See 'maestro config --help'; a concert's config is the one it was performed under",
	);
	if (positionals.length > 1)
		throw new ArgumentError(
			`config takes one concert, got '${positionals.slice(1).join(" ")}'`,
			"See 'maestro config --help'",
		);
	return withLocated(deps, async (located, store) => {
		const row = concertOf(store, prefix);
		const opened = openRecorded(located, store, row);
		if (opened.kind === "predates" || opened.kind === "unreadable")
			throw unreadError(opened);
		if (opened.kind === "does-not-compose")
			throw new CliError(
				`${composeProblem(shortIds(store.ids()).label(row.id, false), opened.error)}\nPerform its composition anew with 'maestro perform'`,
			);
		const composed = withParams(opened.composed, row, deps);
		return printConfig(
			deps,
			jsonAgain("config", args),
			isSet(values, "json"),
			colorOf(deps, values).out,
			rowsOf(composed),
			{
				presets: row.presets ?? [],
				flags: row.config ?? [],
				limits: row.limits,
				params: row.params ?? {},
				moduleDir: row.moduleDir || undefined,
				file: row.file,
			},
		);
	});
}

export const config: Command = {
	pages: true,
	usage: "config <composition|concert> [flags]  (alias: cfg)",
	arguments: [
		[
			"<composition>",
			"A .ts, .js or .json file, or <pack>.<composition> as 'maestro repertoire' lists it",
		],
		[
			"<concert>",
			"A concert id or unique prefix, as 'maestro ls' lists it: the config it was performed under, read from its record alone, so no --preset or -c. Each value shows its layer, and its file and line or its -c flag, as for a composition. The params it was given for a pack's composition show as values too, with the layer that set them; a bare file's are left out. --json is {values}, plus presets and flags, each as typed in order, limits with timeout in milliseconds, left out when the concert had none, params as given, and moduleDir and file, where its composition loads from. A snapshot that is missing, unreadable or no longer composes exits 1",
		],
	],
	examples: [
		[
			"Where does each key of the config come from?",
			'maestro config classics.build_then_repair --request "Add a --verbose flag"',
		],
		[
			"See a -c override take the top layer",
			'maestro config classics.build_then_repair --request "Add a --verbose flag" -c target.repo=../app',
		],
		[
			"The config a concert was performed under, with its presets, flags and limits",
			"maestro config 7f3c2a --json",
		],
	],
	options: COMMON,
	formOptions: (args) =>
		isConcertName(configTarget(args)) ? RECORDED : COMMON,
	async execute(args, deps) {
		const target = configTarget(args);
		if (isConcertName(target)) return configOfConcert(args, target, deps);
		const early = peek(COMMON, args);
		const session = await openSession(deps, overridesOf(early));
		const { config: composed, unset } = await configured(
			session,
			{ verb: "config", options: COMMON, examples: false },
			args,
		);
		const rows: ConfigRow[] = [
			...rowsOf(composed),
			...unset.map((key) => ({ key, value: null, layer: "unset" })),
		];
		return printConfig(
			deps,
			jsonAgain("config", args),
			isSet(early, "json"),
			colorOf(deps, early).out,
			rows,
			undefined,
		);
	},
};
