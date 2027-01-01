import { readdir, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { closest } from "@maestro/core";
import {
	type Composed,
	ConfigError,
	type CoreConfig,
	configDiagnostic,
	coreConfig,
	coreDefaults,
	type KeyPath,
	type Layer,
	type LayerName,
	layered,
	parseLayer,
	type Source,
	schemaErrors,
	sourceOf,
	splitLayer,
	textDiagnostic,
	valueAt,
	valuesLayer,
} from "@maestro/core/config";
import type { Host, Roots } from "@maestro/core/host";
import type { ConcertRecord, ConfigSnapshot } from "@maestro/core/perform";
import {
	isPlainObject,
	type JsonSchema,
	messageOf,
	validator,
} from "@maestro/ir";
import { packIdOf } from "./loader";
import { CliError } from "./output";
import { flagOf } from "./params";
import {
	LIMIT_NAMES,
	LIMITS,
	parseLimit,
	type Rule,
	ruleFrom,
} from "./retention";

const APP = "maestro";
const WORKSPACE_DIR = ".maestro";
const CONFIG_FILE = "config.yaml";
const PRESETS_DIR = "presets";
// A preset file found here is refused and named for moving.
const PROFILES_DIR = "profiles";
const PRESET_EXTENSION = ".yaml";
const HIDDEN = ".";
const DOTENV_FILE = ".env";

const PACKS = "packs";
const PACKS_DIR = "packs";

/** The machine setting that only the user config file holds. No concert records it (ADR 0030). */
export const RETENTION = "retention";

export const CLI_CONFIG: Readonly<Record<string, JsonSchema>> = {
	[PACKS]: { type: "array", items: { type: "string", minLength: 1 } },
};

// The key paths whose relative values are anchored to their config file, or to the workspace root.
const pathKeys = (hosts: readonly Host[]) => [
	...hosts.flatMap((h) => h.paths ?? []),
	[PACKS],
];

export const deferredKeys = (hosts: readonly Host[]) =>
	hosts.flatMap((h) => h.deferred ?? []);

export type Environment = Readonly<Record<string, string | undefined>>;

export type Overrides = {
	presets?: readonly string[];
	config?: readonly string[];
};

export type ConfigRequest = {
	cwd: string;
	env: Environment;
	hosts: readonly Host[];
	overrides?: Overrides;
};

/** `listedBy` is the config file or `-c` that lists it; absent when it was found in the packs directory. */
export type PackDir = { dir: string; listedBy?: string };

export type LoadedConfig = {
	/** Lowest first. */
	layers: readonly Layer[];
	composed: Composed;
	core: CoreConfig;
	packs: readonly PackDir[];
	/** `$XDG_DATA_HOME/maestro/packs`. */
	packsDir: string;
	workspace?: string;
	presets: readonly PresetDir[];
	/** The host roots: `.maestro` in the workspace, `$XDG_CONFIG_HOME/maestro`, and each pack's directory. */
	roots: Roots;
};

const isDirectory = async (path: string) =>
	(await stat(path).catch(() => undefined))?.isDirectory() ?? false;

async function workspaceOf(cwd: string): Promise<string | undefined> {
	for (let dir = resolve(cwd); ; dir = dirname(dir)) {
		if (await isDirectory(join(dir, WORKSPACE_DIR))) return dir;
		if (dirname(dir) === dir) return undefined;
	}
}

// The XDG spec says to ignore a relative path in these variables.
function xdg(env: Environment, variable: string, fallback: string): string {
	const set = env[variable];
	if (set && isAbsolute(set)) return set;
	return join(env.HOME || homedir(), fallback);
}

async function directoriesIn(root: string): Promise<PackDir[]> {
	const names = await readdir(root).catch((error: { code?: string }) => {
		if (error.code !== "ENOENT") throw error;
		return [];
	});
	const dirs = names
		.filter((name) => !name.startsWith(HIDDEN))
		.toSorted()
		.map((name) => join(root, name));
	const kept = await Promise.all(dirs.map(isDirectory));
	return dirs.filter((_, i) => kept[i]).map((dir) => ({ dir }));
}

async function packDirs(composed: Composed, root: string): Promise<PackDir[]> {
	const listed = (composed.values[PACKS] as string[]).map((dir, i) => {
		const source = sourceOf(composed, [PACKS, String(i)]);
		return { dir, listedBy: source?.file ?? source?.flag?.name };
	});
	const all = [...listed, ...(await directoriesIn(root))];
	const keys = await Promise.all(
		all.map(({ dir }) => realpath(dir).catch(() => resolve(dir))),
	);
	const once = all.filter((_, i) => keys.indexOf(keys[i] ?? "") === i);
	const ids = await Promise.all(once.map(({ dir }) => packIdOf(dir)));
	const listedIds = new Set(
		once.flatMap((p, i) => (p.listedBy !== undefined ? [ids[i]] : [])),
	);
	return once.filter((p, i) => {
		const id = ids[i];
		return p.listedBy !== undefined || id === undefined || !listedIds.has(id);
	});
}

async function packRoots(
	packs: readonly PackDir[],
): Promise<Record<string, string>> {
	const reals = await Promise.all(
		packs.map(({ dir }) => realpath(dir).catch(() => undefined)),
	);
	const ids = await Promise.all(reals.map((real) => real && packIdOf(real)));
	return Object.fromEntries(
		reals.flatMap((real, i) => {
			const id = ids[i];
			return real && id ? [[id, real]] : [];
		}),
	);
}

// Each variable `process.env` already holds is kept.
export function loadDotenv(env: Environment): void {
	const file = join(xdg(env, "XDG_CONFIG_HOME", ".config"), APP, DOTENV_FILE);
	try {
		process.loadEnvFile(file);
	} catch (error) {
		if ((error as { code?: string }).code === "ENOENT") return;
		throw new CliError(
			`cannot read ${file}: ${messageOf(error)}\nMake it readable, or remove it`,
		);
	}
}

async function fileLayer(
	file: string,
	layer: LayerName,
	paths: readonly KeyPath[],
	base?: string,
): Promise<Layer | undefined> {
	const found = Bun.file(file);
	if (!(await found.exists())) return undefined;
	return parseLayer(await found.text(), { file, base, layer, paths });
}

const CFG_PRESET = "CFG.preset";
const CFG_FLAG = "CFG.flag";
// The key no config sets: the data root is `$XDG_DATA_HOME/maestro` (ADR 0019).
const DATA_ROOT = "dataRoot";

const refused = (
	code: string,
	message: string,
	hint: string,
	source?: Source,
) => new ConfigError([configDiagnostic(code, source, message, hint)]);

function limitIn(config: Composed, key: string, value: unknown) {
	const source = sourceOf(config, [RETENTION, key]);
	const limit = LIMIT_NAMES.find((name) => name === key);
	if (!limit)
		throw refused(
			"CFG.unclaimed",
			`config key '${RETENTION}.${key}' is claimed by nothing: the retention rule takes ${LIMIT_NAMES.join(", ")}`,
			`Remove it, and rename any pack with the id '${RETENTION}'`,
			source,
		);
	const written = typeof value === (limit === "maxCount" ? "number" : "string");
	const parsed = written ? parseLimit(limit, String(value)) : undefined;
	if (parsed !== undefined) return [limit, parsed] as const;
	const { takes, example } = LIMITS[limit];
	throw refused(
		"CFG.schema",
		`config '${RETENTION}.${limit}' takes ${takes}, not '${value}'`,
		`Write it as ${example}`,
		source,
	);
}

// @throws ConfigError when the layer that holds the rule alone holds a bad one.
function ruleOf(own: Layer): Rule {
	const config = layered([own]);
	const value = config.values[RETENTION];
	const limits = isPlainObject(value) ? Object.entries(value) : [];
	const rule = ruleFrom(
		Object.fromEntries(limits.map((l) => limitIn(config, ...l))),
	);
	if (!rule)
		throw refused(
			"CFG.schema",
			`config '${RETENTION}' sets no limit`,
			`Set ${LIMIT_NAMES.join(", ")}, or remove '${RETENTION}'`,
			sourceOf(config, [RETENTION]),
		);
	return rule;
}

async function userFile(env: Environment, paths: readonly KeyPath[]) {
	const file = join(placesOf(env).userDir, CONFIG_FILE);
	const found = Bun.file(file);
	if (!(await found.exists())) return {};
	const text = await found.text();
	const { layer, own } = splitLayer(
		text,
		{ file, layer: "user", paths },
		RETENTION,
	);
	return { layer, rule: own && ruleOf(own) };
}

/**
 * The retention rule as the user config file holds it now.
 * @throws ConfigError when the file does not parse, or its rule is not valid.
 */
export const userRule = async (env: Environment): Promise<Rule | undefined> =>
	(await userFile(env, [])).rule;

type PresetDir = { dir: string; base: string; moveFrom?: string };

const lookedIn = (dirs: readonly PresetDir[]) =>
	dirs.map(({ dir }) => dir).join(" or ");

async function presetNames(dirs: readonly PresetDir[]): Promise<string[]> {
	const files = await Promise.all(
		dirs.map(({ dir }) => readdir(dir).catch(() => [])),
	);
	return files
		.flat()
		.filter((file) => file.endsWith(PRESET_EXTENSION))
		.map((file) => file.slice(0, -PRESET_EXTENSION.length));
}

async function presetLayer(
	name: string,
	dirs: readonly PresetDir[],
	paths: readonly KeyPath[],
): Promise<Layer> {
	const file = `${name}${PRESET_EXTENSION}`;
	const looked = lookedIn(dirs);
	if (basename(name) !== name)
		throw refused(
			CFG_PRESET,
			`--preset takes a name, not a path: '${name}'`,
			`Name a preset in ${looked}, without its ${PRESET_EXTENSION}`,
		);
	for (const { dir, base } of dirs) {
		const found = await fileLayer(join(dir, file), "preset", paths, base);
		if (found) return found;
	}
	const moved = await moveFix(file, dirs);
	throw refused(
		CFG_PRESET,
		`--preset ${name} names no file in ${looked}`,
		moved ?? (await unknownFix(name, dirs)),
	);
}

async function moveFix(
	file: string,
	dirs: readonly PresetDir[],
): Promise<string | undefined> {
	for (const { dir, moveFrom } of dirs) {
		const stale = moveFrom && join(moveFrom, file);
		if (stale && (await Bun.file(stale).exists()))
			return `Move ${stale} to ${dir}/`;
	}
	return undefined;
}

async function unknownFix(
	name: string,
	dirs: readonly PresetDir[],
): Promise<string> {
	const near = closest(name, await presetNames(dirs));
	return near
		? `Did you mean --preset ${near}?`
		: `Create ${name}${PRESET_EXTENSION} in ${lookedIn(dirs)}`;
}

export async function presetsSetting(
	config: Pick<LoadedConfig, "presets">,
	hosts: readonly Host[],
	unset: readonly (readonly KeyPath[])[],
): Promise<string[]> {
	const names = [...new Set(await presetNames(config.presets))].toSorted();
	const paths = pathKeys(hosts);
	const found: string[] = [];
	for (const name of names) {
		const layer = await presetLayer(name, config.presets, paths).catch(
			() => undefined,
		);
		if (!layer) continue;
		const { values } = layered([layer]);
		const sets = (path: KeyPath) => valueAt(values, path) != null;
		if (unset.every((alternatives) => alternatives.some(sets)))
			found.push(name);
	}
	return found;
}

// `<key>=<value>`, split at the first `=` outside double quotes.
const OVERRIDE = /^((?:"[^"]*"|[^"=])*)=(.*)$/s;
// One key of a key path: in double quotes, or up to the next `.`.
const KEY = /"([^"]*)"|([^".]+)/y;
const KEY_SEPARATOR = ".";
const INDENT = "  ";
// A flag value a shell reads as written, which is shown without quotes.
const SHELL_SAFE = /^[\w.=/:,@+-]*$/;

const typed = (arg: string) =>
	`-c ${SHELL_SAFE.test(arg) ? arg : `'${arg.replaceAll("'", "'\\''")}'`}`;

function keyPath(key: string): string[] | undefined {
	const path: string[] = [];
	for (let at = 0; ; at += KEY_SEPARATOR.length) {
		KEY.lastIndex = at;
		const match = KEY.exec(key);
		if (!match) return undefined;
		path.push(match[1] ?? match[2] ?? "");
		at = KEY.lastIndex;
		if (at === key.length) return path;
		if (!key.startsWith(KEY_SEPARATOR, at)) return undefined;
	}
}

function overrideLayer(
	arg: string,
	base: string,
	paths: readonly KeyPath[],
): Layer {
	const flag = typed(arg);
	const match = OVERRIDE.exec(arg);
	if (!match)
		throw refused(
			CFG_FLAG,
			`${flag} takes <key>=<value>`,
			"Write it as -c <key>=<value>, as in -c concurrency=4",
			{ layer: "flag" },
		);
	const [, key = "", value = ""] = match;
	const path = keyPath(key);
	if (!path)
		throw refused(
			CFG_FLAG,
			`${flag}: '${key}' is not a key path`,
			`Join keys with '.', and quote a key holding '.', as in -c 'target.checks."a.b"=x'`,
			{ layer: "flag" },
		);
	const nested = path
		.map((k, depth) => `${INDENT.repeat(depth)}${JSON.stringify(k)}:`)
		.join("\n");
	const indented = value.replaceAll("\n", `\n${INDENT.repeat(path.length)}`);
	return parseLayer(`${nested} ${indented}\n`, {
		flag: typed(arg),
		key,
		base,
		layer: "flag",
		paths,
	});
}

async function overrideLayers(
	{ presets = [], config = [] }: Overrides,
	presetDirs: readonly PresetDir[],
	base: string,
	paths: readonly KeyPath[],
): Promise<Layer[]> {
	const layers: Layer[] = [];
	for (const preset of presets)
		layers.push(await presetLayer(preset, presetDirs, paths));
	return [...layers, ...config.map((arg) => overrideLayer(arg, base, paths))];
}

/** `composed` with `value` at `key` over every layer, for a snapshot to keep: `by` names what set it. */
export const withValue = (
	{ layers }: Composed,
	hosts: readonly Host[],
	{ key, value, by }: { key: string; value: unknown; by: string },
) =>
	layered(
		[
			...layers,
			parseLayer(`${key}: !replace ${JSON.stringify(value)}\n`, {
				layer: "flag",
				flag: by,
				key,
				base: "/",
			}),
		],
		deferredKeys(hosts),
	);

export const baseOf = (cwd: string, source: Source | undefined): string =>
	source?.base ?? resolve(cwd);

/**
 * Relative paths in the user file or a user preset resolve against the user config directory; those in the workspace
 * file, a workspace preset or a `-c`, against the workspace root, else the cwd.
 */
export async function loadConfig({
	cwd,
	env,
	hosts,
	overrides = {},
}: ConfigRequest): Promise<LoadedConfig> {
	const workspace = await workspaceOf(cwd);
	const { userDir } = placesOf(env);
	const paths = pathKeys(hosts);
	const presetDirs = [
		...(workspace
			? [
					{
						dir: join(workspace, WORKSPACE_DIR, PRESETS_DIR),
						base: workspace,
						moveFrom: join(workspace, WORKSPACE_DIR, PROFILES_DIR),
					},
				]
			: []),
		{ dir: join(userDir, PRESETS_DIR), base: userDir },
	];
	const files = [
		(await userFile(env, paths)).layer,
		workspace &&
			(await fileLayer(
				join(workspace, WORKSPACE_DIR, CONFIG_FILE),
				"workspace",
				paths,
				workspace,
			)),
	];
	const found = [
		...files.filter((l): l is Layer => Boolean(l)),
		...(await overrideLayers(
			overrides,
			presetDirs,
			workspace ?? resolve(cwd),
			paths,
		)),
	];
	const name = workspace ? basename(workspace) : "";
	return composedOf(found, name, {
		env,
		hosts,
		workspace,
		presets: presetDirs,
	});
}

export function placesOf(env: Environment) {
	const dataRoot = join(xdg(env, "XDG_DATA_HOME", ".local/share"), APP);
	return {
		dataRoot,
		packsDir: join(dataRoot, PACKS_DIR),
		userDir: join(xdg(env, "XDG_CONFIG_HOME", ".config"), APP),
	};
}

const defaultLayers = (env: Environment, name: string): Layer[] => [
	coreDefaults(placesOf(env).dataRoot, name),
	valuesLayer({ [PACKS]: [] }, { layer: "default" }),
];

const misplacedKey = (
	layers: readonly Layer[],
	key: string,
	message: string,
	hint: string,
) =>
	layers.flatMap((layer) => {
		const set = layer.entries.get(key);
		return set
			? [textDiagnostic("CFG.unclaimed", set.source, message, hint)]
			: [];
	});

async function packsAndRoots(
	composed: Composed,
	env: Environment,
	workspace: string | undefined,
) {
	const { packsDir, userDir } = placesOf(env);
	const packs = await packDirs(composed, packsDir);
	const roots: Roots = {
		...(workspace && { workspace: join(workspace, WORKSPACE_DIR) }),
		user: userDir,
		packs: await packRoots(packs),
	};
	return { packs, packsDir, roots };
}

async function composedOf(
	layers: readonly Layer[],
	name: string,
	{
		env,
		hosts,
		workspace,
		presets,
	}: Pick<LoadedConfig, "workspace" | "presets"> & {
		env: Environment;
		hosts: readonly Host[];
	},
): Promise<LoadedConfig> {
	const misplaced = [
		...misplacedKey(
			layers,
			DATA_ROOT,
			`config key '${DATA_ROOT}' is claimed by nothing: the data root is $XDG_DATA_HOME/${APP}`,
			`Remove '${DATA_ROOT}' from the config, and set $XDG_DATA_HOME to move the data root`,
		),
		...misplacedKey(
			layers,
			RETENTION,
			`config key '${RETENTION}' governs the whole data root, so only the user config file holds it`,
			`Move '${RETENTION}' to ${join(placesOf(env).userDir, CONFIG_FILE)}`,
		),
	];
	if (misplaced.length) throw new ConfigError(misplaced);
	const all = [...defaultLayers(env, name), ...layers];
	const composed = layered(all, deferredKeys(hosts));
	const core = coreConfig(composed);
	const errors = schemaErrors(validator(), CLI_CONFIG, composed);
	if (errors.length) throw new ConfigError(errors);
	return {
		layers: all,
		composed,
		core,
		workspace,
		presets,
		...(await packsAndRoots(composed, env, workspace)),
	};
}

export type Recorded = {
	snapshot: ConfigSnapshot;
	/** The name of the workspace it was performed in, empty outside one. */
	workspaceName: string;
	/** Its short id, which a diagnostic on a value its snapshot set names. */
	label: string;
};

const snapshotLayers = ({ snapshot, label }: Recorded) =>
	snapshot.layers.map(({ text, from }) => {
		const source = {
			...from,
			concert: label,
			fix: {
				value: `Set that key, or !delete it, with -c on a resume or encore of concert ${label}, or perform its composition anew`,
				text: "Perform its composition anew with 'maestro perform'",
			},
		};
		const { layer } = splitLayer(text, source, RETENTION);
		return { ...layer, parsed: { text: layer.parsed?.text ?? text, from } };
	});

// The compositions the graph of a concert uses from the pack `retention`. An IR before 1.2 names no pack in a scope.
function retentionPackUses({ pack, composition, file, ir }: ConcertRecord) {
	const root = pack === RETENTION && file === undefined ? [composition] : [];
	const scoped = ir.scopes.flatMap((s) =>
		(s.pack ?? RETENTION) === RETENTION ? [s.composition] : [],
	);
	return [...root, ...scoped];
}

/**
 * Refuses a concert whose snapshot sets params of a pack named `retention`: that key is the retention rule's now, so
 * the concert would perform without them.
 */
export function requireNoRetentionPack(row: ConcertRecord) {
	const { snapshot } = row;
	if (!snapshot || snapshot === "unreadable") return;
	const uses = retentionPackUses(row);
	const setsParams = snapshot.layers.some(({ text, from }) => {
		const params = splitLayer(text, from, RETENTION).own?.entries.get(
			RETENTION,
		);
		return params?.kind === "map" && uses.some((n) => params.entries.has(n));
	});
	if (setsParams)
		throw new CliError(
			`concert ${row.id} ran with params of a pack named '${RETENTION}', a name now kept for the retention rule\nRename that pack, then perform its composition anew`,
		);
}

type Tagged =
	Layer | (Layer["entries"] extends ReadonlyMap<string, infer T> ? T : never);

// Whether `tree` names the key at `path` or one inside it, or deletes or replaces a mapping that holds it.
function sets(tree: Tagged, path: KeyPath, replaced = false): boolean {
	const [head, ...rest] = path;
	if (head === undefined || tree.kind !== "map") return true;
	const child = tree.entries.get(head);
	const under = replaced || tree.replace;
	return child ? sets(child, rest, under) : under;
}

type RootParams = Pick<
	ConcertRecord,
	"pack" | "composition" | "params" | "file"
>;

// The source of a snapshot layer that holds the value of a param's flag.
const paramFrom = (name: string, path: KeyPath, base: string) => ({
	layer: "flag" as const,
	flag: flagOf(name),
	key: path.join("."),
	base,
});

// The recorded params that a layer of `own` sets, each as the layer that keeps it beneath that `-c`.
function movedParams(
	{ pack, composition, params = {}, file }: RootParams,
	own: readonly Layer[],
	base: string,
) {
	// No config key reaches the params of a bare file.
	if (file !== undefined) return [];
	return Object.entries(params).flatMap(([name, value]) => {
		const path = [pack, composition, name];
		if (!own.some((layer) => sets(layer, path))) return [];
		const text = JSON.stringify({
			[pack]: { [composition]: { [name]: value } },
		});
		return [{ name, snapshot: { text, from: paramFrom(name, path, base) } }];
	});
}

// Mappings merge by key, so a typed one that met a `-c`, now or earlier, needs `!replace` to keep its value alone.
function replacingLayers(
	{ pack, composition, file }: RootParams,
	{ layers }: ConfigSnapshot,
	own: readonly Layer[],
	typed: Readonly<Record<string, unknown>>,
	base: string,
): Layer[] {
	if (file !== undefined) return [];
	return Object.entries(typed).flatMap(([name, value]) => {
		const path = [pack, composition, name];
		const from = paramFrom(name, path, base);
		const met =
			own.some((layer) => sets(layer, path)) ||
			layers.some(
				({ from: earlier }) => "flag" in earlier && earlier.flag === from.flag,
			);
		if (!met || !isPlainObject(value)) return [];
		const [p, c, n] = path.map((key) => JSON.stringify(key));
		const text = `{${p}: {${c}: {${n}: !replace ${JSON.stringify(value)}}}}`;
		return [parseLayer(text, from)];
	});
}

type RecordedRequest = Omit<ConfigRequest, "overrides"> & {
	recorded: Recorded;
	concert: RootParams;
	config?: readonly string[];
};

export type RecordedConfig = {
	config: LoadedConfig;
	/** The recorded params that stay above every `-c`, absent where the concert has none on record. */
	params?: Readonly<Record<string, unknown>>;
	/** The config and params the concert last ran with. */
	inForce: Readonly<Record<string, unknown>>;
	/** The layers that go above the config for the params typed as flags on an encore. */
	replacing: (typed: Readonly<Record<string, unknown>>) => Layer[];
};

// A `-c` resolves against the recorded workspace root, else `cwd`, as a perform's does.
// No config file is read and no preset found (ADR 0019).
export async function recordedConfig({
	cwd,
	env,
	hosts,
	recorded,
	concert,
	config = [],
}: RecordedRequest): Promise<RecordedConfig> {
	const paths = pathKeys(hosts);
	const base = recorded.snapshot.workspace ?? resolve(cwd);
	const own = config.map((arg) => overrideLayer(arg, base, paths));
	const moved = movedParams(concert, own, resolve(cwd));
	const { snapshot } = recorded;
	const beneath = snapshotLayers({
		...recorded,
		snapshot: {
			...snapshot,
			layers: [...snapshot.layers, ...moved.map((m) => m.snapshot)],
		},
	});
	const loaded = await composedOf(
		[...beneath, ...own],
		recorded.workspaceName,
		{ env, hosts, workspace: snapshot.workspace, presets: [] },
	);
	const names = new Set(moved.map((m) => m.name));
	const { pack, composition, params } = concert;
	const before = valuesLayer(
		{ [pack]: { [composition]: params ?? {} } },
		{ layer: "flag" },
	);
	return {
		config: loaded,
		params:
			params &&
			Object.fromEntries(
				Object.entries(params).filter(([name]) => !names.has(name)),
			),
		inForce: shownConfig(
			{ env, hosts },
			recorded.workspaceName,
			recorded,
			before,
		).values,
		replacing: (typed) =>
			replacingLayers(concert, snapshot, own, typed, resolve(cwd)),
	};
}

// Checked against nothing, so a reader can still open a concert whose snapshot current checks would refuse (ADR 0019).
export const shownConfig = (
	{ env, hosts }: Pick<ConfigRequest, "env" | "hosts">,
	name: string,
	recorded?: Recorded,
	...above: Layer[]
) =>
	layered(
		[
			...defaultLayers(env, name),
			...(recorded ? snapshotLayers(recorded) : []),
			...above,
		],
		deferredKeys(hosts),
	);

export async function shownRoots(
	composed: Composed,
	env: Environment,
	workspace: string | undefined,
): Promise<Roots> {
	const listed = composed.values[PACKS];
	const lists =
		Array.isArray(listed) && listed.every((p) => typeof p === "string");
	const { roots } = await packsAndRoots(
		lists
			? composed
			: { ...composed, values: { ...composed.values, [PACKS]: [] } },
		env,
		workspace,
	);
	return roots;
}
