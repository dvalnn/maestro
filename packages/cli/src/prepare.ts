import { existsSync } from "node:fs";
import { mkdir, stat } from "node:fs/promises";
import { basename, dirname, extname, join, resolve } from "node:path";
import { closest } from "@maestro/core";
import {
	type ComposeInput,
	type ComposeResult,
	compose,
} from "@maestro/core/compose";
import {
	CORE_CONFIG,
	type Composed,
	type Source,
	valueAt,
} from "@maestro/core/config";
import type { ConcertRecord, Staged } from "@maestro/core/perform";
import {
	type Diagnostic,
	type Ir,
	irSchema,
	isPlainObject,
	mapWorkers,
	messageOf,
	type Plan,
	parseIr,
} from "@maestro/ir";
import { type Described, STDLIB_MODULE } from "@maestro/sdk/loader";
import {
	COMMON,
	colorOf,
	columnsOf,
	type Deps,
	type Options,
	type Parsed,
	parse,
	peek,
	type Values,
	warn,
} from "./command";
import { baseOf, CLI_CONFIG, presetsSetting, RETENTION } from "./config";
import { flagValues, paramFlags, paramsBlock } from "./flags";
import {
	type Bundle,
	claimsOf,
	codeHashOf,
	type Loader,
	moduleLoader,
	openFile,
	openPack,
	packIdOf,
	rewriteModules,
	withCurrentHashes,
} from "./loader";
import {
	ArgumentError,
	CliError,
	Diagnosed,
	failure,
	usageError,
} from "./output";
import { bytesOf, paramValues, type Resumed } from "./params";
import {
	openSession,
	overridesOf,
	type RecordedSession,
	type Session,
} from "./session";

export type Prepared = {
	ir: Ir;
	loader: Loader;
	moduleDir: string;
	config: Composed;
	claims: ComposeInput["packs"];
	file?: string;
	text?: string;
	values: Values;
	mergedParams?: Readonly<Record<string, unknown>>;
	/** Absent for a built IR, whose files are not known. */
	staged?: readonly Staged[];
};

export const COMPOSE_FLAGS = {
	concert: {
		type: "string",
		arg: "id",
		desc: "Pre-flight the graph this concert was performed from, in place of a composition",
	},
	out: {
		type: "string",
		arg: "file",
		desc: "Save the IR to this file, with its code beside it",
	},
	plan: { type: "boolean", desc: "Print the plan in full" },
	graph: { type: "boolean", desc: "Print the graph as a Mermaid flowchart" },
	flow: {
		type: "boolean",
		desc: "Draw the authored flow in place of every data path, and set --graph (experimental)",
	},
} as const satisfies Options;

export const PERFORM_FLAGS = {
	tour: {
		type: "string",
		arg: "slug",
		desc: "Put the concert on this tour (default: MAESTRO_TOUR)",
	},
	title: { type: "string", arg: "text", desc: "Give the concert a title" },
	detach: {
		type: "boolean",
		desc: "Run the concert in the background: print its id once it starts, then exit",
	},
} as const satisfies Options;

export const ENCORE_FLAGS = {
	on: {
		type: "string",
		arg: "base|result",
		desc: "Start from the current commit without the earlier change, or from the earlier code on its old base (default: the earlier change on the current commit)",
	},
} as const satisfies Options;

// No param may take one of these flags, whichever command reads the composition, so it is valid for all or none.
const RESERVED: Options = {
	...COMMON,
	...COMPOSE_FLAGS,
	...PERFORM_FLAGS,
	...ENCORE_FLAGS,
};

export type Reading = {
	verb: string;
	options: Options;
	examples: boolean;
	recorded?: Readonly<Record<string, unknown>>;
	resumed?: Resumed;
	replacing?: RecordedSession["replacing"];
};

const FILE = /\.(?:ts|js)$/;
const PACK_ID = new RegExp(irSchema.$defs.name.pattern);
const IR_FILE = /\.json$/;
const BUNDLE_SUFFIX = ".bundle.js";

async function installed({ config }: Session): Promise<Bundle[]> {
	const { packs } = config;
	const ids = await Promise.all(packs.map(({ dir }) => packIdOf(dir)));
	// Before a pack is opened, which would hide this under a fault that a rebuild fixes.
	const reserved = packs[ids.indexOf(RETENTION)];
	// The path stays whole, as the message is also the `error` of a `--json` document.
	if (reserved)
		throw failure(
			`the pack at ${reserved.dir} has the id '${RETENTION}', which is kept for the retention rule`,
			"Rename that pack",
		);
	return Promise.all(packs.map((pack) => openPack(pack)));
}

const namesOf = (compositions: readonly Described[]) =>
	compositions.map((c) => c.name).join(", ");

const unknownName = (
	what: string,
	name: string,
	names: readonly string[],
	fix: string,
) => {
	const near = closest(name, names);
	return usageError(what, near === undefined ? fix : `Did you mean '${near}'?`);
};

export function chosen(
	bundle: Bundle,
	what: string,
	name: string | undefined,
): Described {
	const { compositions } = bundle;
	const found =
		name === undefined
			? compositions.length === 1
				? compositions[0]
				: undefined
			: compositions.find((c) => c.name === name);
	if (found) return found;
	if (name !== undefined)
		throw unknownName(
			`${what} has no composition '${name}'`,
			name,
			compositions.map((c) => c.name),
			`Name one of: ${namesOf(compositions)}`,
		);
	throw failure(
		`${what} exports ${compositions.length} compositions, not one`,
		compositions.length
			? `Move all but one of ${namesOf(compositions)} to another file`
			: "Export a composition from it",
	);
}

function split(target: string): [string, string] {
	const dot = target.indexOf(".");
	if (dot < 1 || dot === target.length - 1)
		throw usageError(
			`'${target}' is neither a file nor <pack>.<composition>`,
			`Name a .ts, .js or .json file, or a composition of an installed pack as <pack>.<composition>`,
		);
	return [target.slice(0, dot), target.slice(dot + 1)];
}

export function installedPack(
	packs: readonly Bundle[],
	id: string,
	packsDir: string,
): Bundle {
	const found = packs.find((p) => p.pack.id === id);
	if (found) return found;
	const ids = packs.map((p) => p.pack.id);
	throw unknownName(
		`no pack '${id}' is installed`,
		id,
		ids,
		`Extract it into ${packsDir}, or list its directory under packs in the config${ids.length ? `; installed: ${ids.join(", ")}` : ""}`,
	);
}

async function requireFile(session: Session, target: string) {
	if (!(await Bun.file(resolve(session.deps.cwd, target)).exists()))
		throw usageError(`no such file: ${target}`, "Check the path");
}

const isBool = (word: string) => word === "true" || word === "false";

function leftOverFix({ switchBefore }: Parsed, word: string): string {
	// A background run reads `--no-detach` where the operator typed `--detach`, so neither form is named.
	if (!switchBefore || switchBefore.name === "detach" || !isBool(word))
		return "Drop it, or quote a flag's value that holds spaces";
	const { name, on } = switchBefore;
	const form = on === (word === "true") ? `--${name}` : `--no-${name}`;
	return `A yes-or-no flag takes no value: pass ${form} alone`;
}

function refuseLeftOver(reading: Reading, parsed: Parsed): void {
	const [word] = parsed.positionals;
	if (word === undefined) return;
	if (reading.recorded)
		throw usageError(
			`encore takes a concert and its guidance, and nothing after them, got '${word}'`,
			"Quote the guidance as one argument",
		);
	throw usageError(
		`${reading.verb} takes one composition and its flags, and no other word, got '${word}'`,
		leftOverFix(parsed, word),
	);
}

async function loadIr(
	session: Session,
	reading: Reading,
	target: string,
	args: readonly string[],
): Promise<Prepared> {
	const file = resolve(session.deps.cwd, target);
	const value: unknown = await Bun.file(file)
		.json()
		.catch((error) => {
			throw failure(
				`${target} is not JSON: ${messageOf(error)}`,
				"Fix the file, or compose it again from its composition",
			);
		});
	const parsed = parseIr(value);
	if (!parsed.ok) throw new Diagnosed(parsed.diagnostics);
	const read = parse(
		reading.options,
		args,
		"An IR file is already built and takes no param flags: drop them",
	);
	refuseLeftOver(reading, read);
	return {
		ir: parsed.ir,
		loader: moduleLoader(dirname(file)),
		moduleDir: dirname(file),
		config: session.config.composed,
		claims: claimsOf(await installed(session)),
		values: read.values,
	};
}

function paramsOf(
	session: Session,
	reading: Reading,
	bundle: Bundle,
	composition: Described,
	args: readonly string[],
	packs: readonly Bundle[],
	bare: boolean,
	lax = false,
) {
	const label = `${bundle.pack.id}.${composition.name}`;
	const flags = paramFlags(composition, RESERVED, label);
	const parsed = parse(
		{ ...reading.options, ...flags.options },
		args,
		`Flags are ${reading.verb}'s and the params of '${label}', in kebab-case`,
	);
	refuseLeftOver(reading, parsed);
	const { values } = parsed;
	const typed = flagValues(composition, flags, values, session.deps.cwd);
	const given = { ...reading.recorded, ...typed };
	const replacing = reading.replacing?.(typed) ?? [];
	const params = paramValues({
		layers: [...session.config.layers, ...replacing],
		pack: bundle.pack.id,
		compositions: bundle.compositions,
		installed: packs.map((p) => ({
			id: p.pack.id,
			compositions: p.compositions,
		})),
		rootName: composition.name,
		example: reading.examples ? composition.examples[0] : undefined,
		flags: given,
		hosts: session.deps.hosts,
		base: (source) => baseOf(session.deps.cwd, source),
		exampleDir: bundle.dir,
		resumed: reading.resumed,
		bare,
		lax,
	});
	return { values, given, params };
}

const BUILD_ARGUMENT_CODES = new Set(["CFG.param", "CFG.schema"]);

// A build's own refusal of its params carries no layer of its own.
const asArgument = (d: Diagnostic): Diagnostic =>
	d.layer === undefined &&
	d.source === undefined &&
	BUILD_ARGUMENT_CODES.has(d.code)
		? { ...d, layer: "flag" }
		: d;

async function build(
	session: Session,
	reading: Reading,
	bundle: Bundle,
	composition: Described,
	args: readonly string[],
	packs: readonly Bundle[],
	bare = false,
): Promise<Omit<Prepared, "claims">> {
	const { values, given, params } = paramsOf(
		session,
		reading,
		bundle,
		composition,
		args,
		packs,
		bare,
	);
	const built = bundle.build(composition.name, params.root, params.configured);
	if (!built.ok) throw new Diagnosed(built.diagnostics.map(asArgument));
	return {
		ir: built.ir,
		loader: bundle,
		moduleDir: bundle.dir,
		config: params.composed,
		values,
		mergedParams: given,
		staged: params.staged,
	};
}

function fileBundle(
	session: Session,
	packs: readonly Bundle[],
	target: string,
): Promise<Bundle> {
	const file = resolve(session.deps.cwd, target);
	const id = basename(file, extname(file));
	if (!PACK_ID.test(id))
		throw failure(
			`composition file ${target} is named '${id}', which is not a pack id`,
			"Rename it in lower case, starting with a letter, then letters, digits, '_' or '-'",
		);
	const taken = packs.find((p) => p.pack.id === id);
	if (taken)
		throw failure(
			`composition file ${target} is named '${id}', the id of the pack at ${taken.dir}`,
			"Rename the file",
		);
	return openFile(file);
}

type Located = {
	packs: Bundle[];
	bundle: Bundle;
	composition: Described;
	file?: string;
	text?: string;
};

export async function located(
	session: Session,
	target: string,
): Promise<Located> {
	if (FILE.test(target)) {
		await requireFile(session, target);
		const packs = await installed(session);
		const bundle = await fileBundle(session, packs, target);
		const file = resolve(session.deps.cwd, target);
		return {
			packs,
			bundle,
			composition: chosen(bundle, target, undefined),
			file,
			text: bundle.text,
		};
	}
	const [id, name] = split(target);
	const packs = await installed(session);
	const bundle = installedPack(packs, id, session.config.packsDir);
	return { packs, bundle, composition: chosen(bundle, `pack '${id}'`, name) };
}

export async function compositionHelp(
	args: readonly string[],
	deps: Deps,
): Promise<string | undefined> {
	const [target] = args;
	if (target === undefined || target.startsWith("-") || IR_FILE.test(target))
		return undefined;
	const session = await openSession(deps, overridesOf(peek(COMMON, args)));
	const { composition } = await located(session, target);
	return paramsBlock(
		composition,
		colorOf(deps, peek(COMMON, args)).out,
		columnsOf(deps),
	);
}

export async function prepare(
	session: Session,
	reading: Reading,
	args: readonly string[],
): Promise<Prepared> {
	const [target, ...rest] = args;
	if (target === undefined || target.startsWith("-"))
		throw new ArgumentError(
			"needs a composition",
			"Name a file or <pack>.<composition>, before its flags",
		);
	if (IR_FILE.test(target)) {
		await requireFile(session, target);
		return loadIr(session, reading, target, rest);
	}
	const { packs, bundle, composition, file, text } = await located(
		session,
		target,
	);
	const built = await build(
		session,
		reading,
		bundle,
		composition,
		rest,
		packs,
		file !== undefined,
	);
	const claims = claimsOf(packs);
	// A bare file's stem claims no config, so it composes under the config as loaded.
	return file === undefined
		? { ...built, claims }
		: { ...built, config: session.config.composed, claims, file, text };
}

export type Configured = { config: Composed; unset: string[] };

export async function configured(
	session: Session,
	reading: Reading,
	args: readonly string[],
): Promise<Configured> {
	const [target] = args;
	if (target === undefined || target.startsWith("-") || IR_FILE.test(target))
		return {
			config: (await prepare(session, reading, args)).config,
			unset: [],
		};
	const { packs, bundle, composition, file } = await located(session, target);
	const { params } = paramsOf(
		session,
		reading,
		bundle,
		composition,
		args.slice(1),
		packs,
		file !== undefined,
		true,
	);
	const key = [bundle.pack.id, composition.name];
	const given = valueAt(params.composed.values, key);
	return {
		config: file === undefined ? params.composed : session.config.composed,
		unset: composition.params.required
			.filter((name) => !isPlainObject(given) || !Object.hasOwn(given, name))
			.map((name) => [...key, name].join(".")),
	};
}

function outsidePaths(value: unknown): string[] {
	if (Array.isArray(value)) return value.flatMap(outsidePaths);
	if (!isPlainObject(value)) return [];
	const { path, contentHash, producer } = value;
	if (typeof path === "string" && typeof contentHash === "string")
		return producer === undefined ? [path] : [];
	return Object.values(value).flatMap(outsidePaths);
}

// Each value a node holds in the IR itself, under the input it feeds.
function plainValues(node: Ir["nodes"][number]): [string, unknown][] {
	const literals = Object.entries(node.literals ?? {});
	return "items" in node && node.items
		? [...literals, ["items", node.items]]
		: literals;
}

/** Refuses an IR that feeds a node a file a param staged when composed; only performing its composition stages it. */
export function requireNoParamFiles(ir: Ir, target: string): void {
	for (const node of ir.nodes)
		for (const [port, value] of plainValues(node)) {
			const [path] = outsidePaths(value);
			if (path !== undefined)
				throw usageError(
					`${target} feeds input '${port}' of node '${node.id}' the file param '${basename(path)}', which an IR file cannot stage`,
					"Perform the composition file instead, passing the file to its param",
				);
		}
}

export async function compared(
	session: Session,
	{ ir, loader, config, claims }: Prepared,
): Promise<ComposeResult> {
	const result = await compose({
		ir,
		config,
		roots: session.config.roots,
		core: { ...CORE_CONFIG, ...CLI_CONFIG },
		packs: claims,
		hosts: session.deps.hosts,
		loadCode: loader.loadCode,
		caps: session.config.core.caps,
	});
	return result.ok
		? result
		: {
				...result,
				diagnostics: await withPresetFixes(session, result.diagnostics),
			};
}

export async function preflight(
	session: Session,
	prepared: Prepared,
): Promise<Plan> {
	const result = await compared(session, prepared);
	if (!result.ok) throw new Diagnosed(result.diagnostics);
	return result.plan;
}

const flagsOf = (presets: readonly string[]) =>
	presets.map((p) => `--preset ${p}`).join(" or ");

const fillersOf = (session: Session, unset: Diagnostic["unset"]) =>
	presetsSetting(session.config, session.deps.hosts, unset ?? []);

export async function presetHint(
	session: Session,
	unset: Diagnostic["unset"],
): Promise<string | undefined> {
	const presets = await fillersOf(session, unset);
	return presets.length ? `Pass ${flagsOf(presets)}` : undefined;
}

// When several diagnostics left settings out and some preset sets them all, those go last with the hint naming the
// presets; otherwise each is given the presets that set its own.
async function withPresetFixes(
	session: Session,
	diagnostics: readonly Diagnostic[],
): Promise<Diagnostic[]> {
	const gaps = diagnostics.filter((d) => d.unset);
	const all =
		gaps.length > 1
			? await fillersOf(
					session,
					gaps.flatMap((d) => d.unset ?? []),
				)
			: [];
	if (all.length) {
		const rest = diagnostics.filter((d) => !d.unset);
		const closing = `Pass ${flagsOf(all)}, which ${all.length > 1 ? "each set" : "sets"} all of these`;
		return [...rest, ...gaps.map((d) => ({ ...d, hint: closing }))];
	}
	return Promise.all(
		diagnostics.map(async (d) => {
			const hint = d.unset && (await presetHint(session, d.unset));
			return hint ? { ...d, hint } : d;
		}),
	);
}

export type Saving = Pick<Prepared, "ir" | "moduleDir" | "file" | "text">;

export async function persist(
	{ file, text, ir, moduleDir }: Saving,
	dir: string,
	name: string,
): Promise<Ir> {
	const where = resolve(dir);
	if (file === undefined || text === undefined)
		return rewriteModules(ir, moduleDir, where);
	const codeHash = codeHashOf(text);
	await mkdir(where, { recursive: true });
	await Bun.write(join(where, name), text);
	return mapWorkers(ir, (ref) =>
		ref.module === STDLIB_MODULE ? ref : { ...ref, module: name, codeHash },
	);
}

export const bundleName = (out: string) =>
	`${basename(out, extname(out))}${BUNDLE_SUFFIX}`;

async function requireCode({ id, moduleDir, file }: ConcertRecord) {
	const path = file === undefined ? moduleDir : join(moduleDir, file);
	if (await stat(path).catch(() => undefined)) return;
	throw new CliError(
		`the code of concert ${id} was in ${path}, which is gone\nRestore it, or perform its composition as a new concert`,
	);
}

/** What a resume of `concert` performs: its composition as it is now, or its recorded graph where it came from an IR file. */
export async function resumable(
	session: RecordedSession,
	concert: ConcertRecord,
	values: Values,
	artifacts: string,
): Promise<Prepared> {
	const { moduleDir } = concert;
	const { params, inForce } = session;
	if (params === undefined) {
		await requireCode(concert);
		const loader = moduleLoader(moduleDir);
		return {
			ir: await withCurrentHashes(concert.ir, loader.codeHash),
			loader,
			moduleDir,
			config: session.config.composed,
			claims: claimsOf(await installed(session)),
			values,
		};
	}
	// A pack may have moved, but one its config lists must be where it says.
	if (
		concert.file !== undefined ||
		session.config.packs.some((p) => p.dir === moduleDir)
	)
		await requireCode(concert);
	const reading = {
		verb: "resume",
		options: {},
		examples: false,
		recorded: params,
		resumed: {
			copyOf: (source: string, from: Source | undefined) => {
				// The concert has not run with a path this command's own `-c` gives.
				if (from?.flag && from.concert === undefined) return undefined;
				const copy = recordedCopy(concert.ir, source, artifacts, inForce);
				if (copy)
					warn(
						session.deps,
						values,
						`'${source}' is gone, so the resume uses the concert's copy of it`,
					);
				return copy;
			},
		},
	};
	const prepared = await prepare(session, reading, [targetOf(concert)]);
	return { ...prepared, values };
}

/** The composition a concert was performed from, as `perform` takes it. */
export const targetOf = ({
	pack,
	composition,
	moduleDir,
	file,
}: ConcertRecord) =>
	file === undefined ? `${pack}.${composition}` : join(moduleDir, file);

// Found by name, as the record keeps no source path. So nothing else `inForce` may have that name.
function recordedCopy(
	{ nodes }: Ir,
	source: string,
	artifacts: string,
	inForce: unknown,
): Uint8Array | undefined {
	const named = (path: string) => basename(path) === basename(source);
	const copies = new Set(
		nodes
			.flatMap(plainValues)
			.flatMap(([, value]) => outsidePaths(value))
			.filter(named),
	);
	const [path] = copies;
	return path !== undefined &&
		copies.size === 1 &&
		textsIn(inForce).filter(named).length === 1 &&
		!existsSync(source)
		? bytesOf(join(artifacts, path))
		: undefined;
}

function textsIn(value: unknown): string[] {
	if (typeof value === "string") return [value];
	return typeof value === "object" && value !== null
		? Object.values(value).flatMap(textsIn)
		: [];
}
