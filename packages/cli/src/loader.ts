import { realpath } from "node:fs/promises";
import { isBuiltin } from "node:module";
import {
	basename,
	dirname,
	extname,
	isAbsolute,
	join,
	relative,
	resolve,
	sep,
} from "node:path";
import { sha256Hex } from "@maestro/core";
import type { CodeEntry, KeyFunction, LoadCode } from "@maestro/core/node";
import {
	type Diagnostic,
	type Ir,
	irSchema,
	isPlainObject,
	type JsonSchema,
	mapWorkers,
	messageOf,
	type ParseResult,
	parseIr,
	TS_RUNTIME,
	validator,
	violations,
	type WorkerRef,
} from "@maestro/ir";
import {
	bundlerMessage,
	type ConfiguredParams,
	type Described,
	GLUE_FILE,
	glue,
	SDK_VERSION,
	STDLIB_HASH,
	STDLIB_MODULE,
} from "@maestro/sdk/loader";
import * as stdlib from "@maestro/sdk/stdlib";
import type { PackDir } from "./config";
import { Diagnosed, failure } from "./output";

/** The `codeHash` of the code a worker reference names as it is now (ADR 0008). */
export type CodeHash = (ref: WorkerRef) => Promise<string>;

/** Resolves a worker reference to its function, and to its code's current `codeHash` (ADR 0008). */
export type Loader = { loadCode: LoadCode; codeHash: CodeHash };

/** A loaded pack bundle or bare composition file: its compositions, and how to build them. */
export type Bundle = Loader & {
	pack: { id: string; version: string };
	/** The directory each worker reference's `module` is relative to. */
	dir: string;
	/** The bundle's own `module`. */
	module: string;
	/** The text a bare file bundled to, whose hash is its `codeHash`; a pack bundle leaves it out. */
	text?: string;
	compositions: readonly Described[];
	/**
	 * Builds the composition `name` through the bundle's own SDK, with `params` for the root and `configured` for each
	 * subcomposition. A build diagnostic comes back as a failed parse.
	 */
	build(
		name: string,
		params: Readonly<Record<string, unknown>>,
		configured?: ConfiguredParams,
	): ParseResult;
};

const MANIFEST = "maestro-pack.json";

const MANIFEST_SCHEMA: JsonSchema = {
	type: "object",
	required: ["id", "version", "entry", "sdk"],
	additionalProperties: false,
	properties: {
		id: { type: "string", pattern: irSchema.$defs.name.pattern },
		version: { type: "string", minLength: 1 },
		entry: { type: "string", minLength: 1 },
		sdk: { type: "string", minLength: 1 },
	},
};

type Manifest = {
	id: string;
	version: string;
	/** The bundle file, relative to the pack's directory. */
	entry: string;
	/** A semver range on the SDK. */
	sdk: string;
};

/** What a bundle's `describe()` must return. */
const DESCRIBED_SCHEMA: JsonSchema = {
	type: "array",
	items: {
		type: "object",
		required: ["name", "params", "examples"],
		properties: {
			name: { type: "string" },
			doc: { type: "string" },
			pack: { type: "string" },
			params: {
				type: "object",
				required: ["properties", "required"],
				properties: {
					properties: { type: "object" },
					required: { type: "array", items: { type: "string" } },
				},
			},
			examples: { type: "array", items: { type: "object" } },
		},
	},
};

const HASH_PREFIX = "sha256:";
/** The `version` of a bare file's compositions, which have no manifest to declare one. */
const FILE_VERSION = "0.0.0";
const SDK_IMPORT = /^@maestro\/(sdk(\/host|\/loader)?|host-repo-sdk(\/yaml)?)$/;
const HOST_SDK = "@maestro/host-repo-sdk";
const YAML_SDK = "@maestro/host-repo-sdk/yaml";

/** The SDK bundles `just release` embeds in the binary: the asset's name, and the path it stands at inside a bundle. */
const EMBEDDED = {
	sdk: { asset: "embedded-sdk.js", path: "/maestro-embedded/sdk.js" },
	hostSdk: {
		asset: "embedded-host-repo-sdk.js",
		path: "/maestro-embedded/host-repo-sdk.js",
	},
	yamlSdk: {
		asset: "embedded-host-repo-sdk-yaml.js",
		path: "/maestro-embedded/host-repo-sdk-yaml.js",
	},
};

type Namespace = Readonly<Record<string, unknown>>;

/** A module's current `codeHash`, and its namespace, imported on demand. */
type Opened = { hash: string; load: () => Promise<Namespace> };

/** The `codeHash` of a module's `bytes` (ADR 0008). */
export const codeHashOf = (bytes: Uint8Array | string) =>
	HASH_PREFIX + sha256Hex(bytes);

/** The function `ref.export` names in `namespace`: an export, or a function one object export down (`b.fn`). */
function exported(
	namespace: Namespace,
	ref: WorkerRef,
	what: string,
): CodeEntry | KeyFunction {
	const [head = "", tail, ...rest] = ref.export.split(".");
	const outer = Object.hasOwn(namespace, head) ? namespace[head] : undefined;
	const fn =
		tail === undefined
			? outer
			: isPlainObject(outer) && Object.hasOwn(outer, tail)
				? outer[tail]
				: undefined;
	if (rest.length > 0 || typeof fn !== "function")
		throw new Error(`${what} has no exported function '${ref.export}'`);
	return fn as CodeEntry | KeyFunction;
}

/**
 * A loader over `open`. A `maestro:stdlib` reference resolves to the stdlib of the SDK the engine embeds; any other
 * loads only when its module's current hash is the reference's `codeHash`.
 */
function loaderOver(open: (module: string) => Promise<Opened>): Loader {
	return {
		codeHash: async (ref) =>
			ref.module === STDLIB_MODULE
				? STDLIB_HASH
				: (await open(ref.module)).hash,
		loadCode: async (ref) => {
			if (ref.module === STDLIB_MODULE)
				return exported(stdlib, ref, "maestro's stdlib");
			const { hash, load } = await open(ref.module);
			if (hash !== ref.codeHash)
				throw new Error(
					`module '${ref.module}' has codeHash ${hash}, not the ${ref.codeHash} the IR names\nRebuild the pack, or recompute the IR's codeHash`,
				);
			return exported(await load(), ref, `module '${ref.module}'`);
		},
	};
}

/** The embedded SDK bundles by their path inside a bundle: empty unless the engine runs as the release binary. */
let embeddedRead: Promise<Record<string, string>> | undefined;
const embeddedSdks = () => {
	embeddedRead ??= readEmbedded();
	return embeddedRead;
};

async function readEmbedded(): Promise<Record<string, string>> {
	const found = await Promise.all(
		Object.values(EMBEDDED).flatMap(({ asset, path }) =>
			Bun.embeddedFiles
				.filter((file) => (file as File).name === asset)
				.map(
					async (file): Promise<[string, string]> => [path, await file.text()],
				),
		),
	);
	return Object.fromEntries(found);
}

/** Where the engine's own copy of the SDK import `specifier` is: embedded in the binary when it is, else on disk. */
const sdkPath = (specifier: string, embedded: Record<string, string>) => {
	const { path } =
		{
			[HOST_SDK]: EMBEDDED.hostSdk,
			[YAML_SDK]: EMBEDDED.yamlSdk,
		}[specifier] ?? EMBEDDED.sdk;
	return path in embedded ? path : Bun.resolveSync(specifier, import.meta.dir);
};

/** A bundle's text, and the source files it took in, keyed by their path relative to the working directory. */
type Bundled = { text: string; inputs: Bun.BuildMetafile["inputs"] };

/**
 * `entry` bundled in memory, `files` standing over the disk, its SDK imports the engine's own.
 * @throws Error when it does not bundle.
 */
async function bundle(
	entry: string,
	files: Record<string, string>,
): Promise<Bundled> {
	try {
		const embedded = await embeddedSdks();
		const out = await Bun.build({
			entrypoints: [entry],
			files: { ...files, ...embedded },
			target: "bun",
			format: "esm",
			metafile: true,
			// Without whitespace, Bun writes each source path as a comment, and the hash would follow the cwd.
			minify: { whitespace: true },
			plugins: [
				{
					name: "maestro-sdk",
					setup: (b) => {
						b.onResolve({ filter: SDK_IMPORT }, ({ path }) => ({
							path: sdkPath(path, embedded),
						}));
					},
				},
			],
		});
		const [output] = out.outputs;
		if (!output || !out.metafile) throw new Error("the bundler wrote nothing");
		return { text: await output.text(), inputs: out.metafile.inputs };
	} catch (error) {
		throw new Error(
			error instanceof AggregateError
				? bundlerMessage(error.errors)
				: messageOf(error),
		);
	}
}

const imported = (text: string): Promise<Namespace> =>
	import(`data:text/javascript;base64,${Buffer.from(text).toString("base64")}`);

/** Each module's namespace by `codeHash`, so the same bytes bundle once. */
const namespaces = new Map<string, Promise<Namespace>>();

/** What the module source `text` imports beyond the builtins and the SDK. */
const outsideOf = (text: string): string[] =>
	new Bun.Transpiler({ loader: "ts" })
		.scanImports(text)
		.map((i) => i.path)
		.filter((path) => !isBuiltin(path) && path !== "@maestro/sdk");

/**
 * The module file `module`, relative to `dir`: its `codeHash`, `sha256:` and the hex SHA-256 of its bytes, and a load
 * of those same bytes.
 * @throws Error when the file is missing.
 */
async function openModule(dir: string, module: string): Promise<Opened> {
	const file = resolve(dir, module);
	const bytes = await Bun.file(file)
		.bytes()
		.catch((error: { code?: string }) => {
			if (error.code !== "ENOENT") throw error;
			throw new Error(
				`module ${file} not found\nRestore it, or fix the module the IR names`,
			);
		});
	const hash = codeHashOf(bytes);
	const load = async () => {
		const text = new TextDecoder().decode(bytes);
		const outside = outsideOf(text);
		if (outside.length)
			throw new Error(
				`module '${module}' imports '${outside.join("', '")}', which its codeHash does not cover\nBundle it, e.g. through \`maestro compose --out\``,
			);
		const namespace =
			namespaces.get(hash) ??
			bundle(file, { [file]: text }).then((b) => imported(b.text));
		namespaces.set(hash, namespace);
		return namespace;
	};
	return { hash, load };
}

/**
 * The loader of worker references whose `module` is a file relative to `dir`, as in an IR file or a pack. It holds each
 * module for its whole life, from the first open or from `held`, so a rewrite of the file does not reach it.
 */
export const moduleLoader = (
	dir: string,
	held: Record<string, Opened> = {},
): Loader => {
	const opened = new Map<string, Promise<Opened>>(
		Object.entries(held).map(([module, open]) => [
			module,
			Promise.resolve(open),
		]),
	);
	return loaderOver((module) => {
		const known = opened.get(module);
		if (known) return known;
		const open = openModule(dir, module);
		opened.set(module, open);
		open.catch(() => opened.delete(module));
		return open;
	});
};

/** Each export of `namespace` by name, and each property of a plain-object export by `<export>.<property>`. */
const entriesOf = (namespace: Namespace): [string, unknown][] =>
	Object.entries(namespace).flatMap(([name, value]) =>
		isPlainObject(value)
			? Object.entries(value).map(([key, inner]): [string, unknown] => [
					`${name}.${key}`,
					inner,
				])
			: [[name, value]],
	);

/** Every function among `namespace`'s exports and one level down, with each of its names. */
function namesOf(namespace: Namespace): Map<unknown, string[]> {
	const names = new Map<unknown, string[]>();
	for (const [name, value] of entriesOf(namespace))
		if (typeof value === "function")
			names.set(value, [...(names.get(value) ?? []), name]);
	return names;
}

/**
 * The `diagnostic` a build error from any SDK copy carries, read by shape, not class (ADR 0002). Its location is
 * dropped unless it names an absolute file path, as a bundle's frames name the bundle itself.
 */
function diagnosticOf(error: unknown): Diagnostic | undefined {
	const diagnostic = (error as { diagnostic?: unknown } | null)?.diagnostic;
	if (!isPlainObject(diagnostic) || typeof diagnostic.code !== "string")
		return undefined;
	const { source, ...rest } = diagnostic as Diagnostic;
	return source && isAbsolute(source.file) ? { ...rest, source } : rest;
}

/** The error for a module whose import threw `error`: the build diagnostic it carries, else `message`. */
const importFailure = (error: unknown, message: string): Error => {
	const diagnostic = diagnosticOf(error);
	return diagnostic ? new Diagnosed([diagnostic]) : new Error(message);
};

/** Whether `name` reaches into a relative module's namespace, whose export name holds a `%` (ADR 0008). */
const inModule = (name: string) => name.split(".")[0]?.includes("%");

/**
 * The name a worker reference gives function `fn`, among its `names` in a bundle: the entry's own name, else the
 * first in sorted order of a relative module's names.
 * @throws Error when the entry exports `fn` under two names.
 */
function exportNameOf(
	fn: unknown,
	names: readonly string[],
): string | undefined {
	const own = names.filter((name) => !inModule(name)).toSorted();
	if (own.length > 1)
		throw new Error(
			`function '${(fn as { name?: string }).name}' is exported under two names, '${own.join("' and '")}'`,
		);
	return own[0] ?? names.toSorted()[0];
}

type Entry = {
	describe: () => unknown;
	build: (name: string, params: unknown, context: unknown) => unknown;
};

const isEntry = (namespace: Namespace): boolean =>
	typeof namespace.describe === "function" &&
	typeof namespace.build === "function";

/**
 * A bundle over `namespace`, whose functions live in `module` and hash to `hash`.
 * @throws Error naming `what` when the bundle's entry lacks `describe()` and `build()`, or its `describe()` is off
 * shape.
 */
function bundleOf(
	what: string,
	from: { pack: Bundle["pack"]; dir: string; module: string; hash: string },
	namespace: Namespace,
	loader: Loader,
): Bundle {
	if (!isEntry(namespace))
		throw new Error(
			`${what}: its entry exports no describe() and build()\nRebuild it so its entry is the SDK's glue`,
		);
	const entry = namespace as unknown as Entry;
	const compositions = entry.describe();
	const off = violations(
		validator(),
		DESCRIBED_SCHEMA,
		compositions,
		(segments) => ["describe()", ...segments].join("."),
	);
	if (off.length)
		throw new Error(
			`${what}: ${off.join("; ")}\nRebuild it with a maestro SDK`,
		);
	const names = namesOf(namespace);
	const resolveCode = (fn: unknown): WorkerRef | undefined => {
		const name = exportNameOf(fn, names.get(fn) ?? []);
		return name === undefined
			? undefined
			: {
					runtime: TS_RUNTIME,
					module: from.module,
					export: name,
					codeHash: from.hash,
				};
	};
	return {
		...loader,
		pack: from.pack,
		dir: from.dir,
		module: from.module,
		compositions: compositions as Described[],
		build(name, params, configured = {}) {
			const context = { pack: from.pack, resolveCode, params: configured };
			let built: unknown;
			try {
				built = entry.build(name, params, context);
			} catch (error) {
				const diagnostic = diagnosticOf(error);
				if (diagnostic) return { ok: false, diagnostics: [diagnostic] };
				throw error;
			}
			return parseIr(JSON.parse(String(built)));
		},
	};
}

/** How to take the pack in `root`, found as `pack`, out of the installed packs. */
const removal = (pack: PackDir, root: string) =>
	pack.listedBy === undefined
		? `remove ${root}`
		: `remove '${pack.dir}' from packs in ${pack.listedBy}`;

/** The id the manifest in `dir` names; undefined when it has none on its schema, which opening the pack reports. */
export const packIdOf = (dir: string): Promise<string | undefined> =>
	manifestOf(dir, "").then(
		({ id }) => id,
		() => undefined,
	);

async function manifestOf(dir: string, remove: string): Promise<Manifest> {
	const file = join(dir, MANIFEST);
	let value: unknown;
	try {
		value = await Bun.file(file).json();
	} catch (error) {
		throw new Error(
			`cannot read ${file}: ${messageOf(error)}\nGive the pack a JSON manifest, or ${remove}`,
		);
	}
	const off = violations(validator(), MANIFEST_SCHEMA, value, (segments) =>
		["manifest", ...segments].join("."),
	);
	if (off.length)
		throw new Error(`${file}: ${off.join("; ")}\nFix the manifest`);
	return value as Manifest;
}

const PRERELEASE = /^(\d+\.\d+\.\d+)-/;
const NAMED_PRERELEASE = /(\d+\.\d+\.\d+)-[0-9A-Za-z.-]+/g;

/**
 * Whether `range` admits SDK `version`. A prerelease stands for its release, unless `range` names a prerelease of
 * that release, where the exact version decides.
 */
function admits(range: string, version: string): boolean {
	if (Bun.semver.satisfies(version, range)) return true;
	const release = PRERELEASE.exec(version)?.[1];
	if (release === undefined) return false;
	const named = [...range.matchAll(NAMED_PRERELEASE)].map((match) => match[1]);
	return !named.includes(release) && Bun.semver.satisfies(release, range);
}

function checkSdk(
	manifest: Manifest,
	sdk: string,
	dir: string,
	remove: string,
) {
	if (!admits(manifest.sdk, sdk))
		throw new Error(
			`pack '${manifest.id}' at ${dir} needs SDK ${manifest.sdk}, and this maestro has ${sdk}\nRebuild the pack against SDK ${sdk}, or ${remove}`,
		);
}

/** The pack's entry file. @throws Error when it resolves outside the pack's directory. */
async function entryOf(manifest: Manifest, dir: string): Promise<string> {
	const entry = await realpath(resolve(dir, manifest.entry)).catch(() => {
		throw new Error(
			`pack '${manifest.id}' at ${dir} has no entry file '${manifest.entry}'\nBuild the pack, or fix 'entry' in its ${MANIFEST}`,
		);
	});
	if (!entry.startsWith(dir + sep))
		throw new Error(
			`pack '${manifest.id}' at ${dir} has entry '${manifest.entry}' outside its directory\nPoint 'entry' at its bundle inside the pack`,
		);
	return entry;
}

/**
 * Loads the pack in directory `listed.dir`, listed by `listed.listedBy` or found in the packs directory: its manifest,
 * its SDK range checked against `sdk`, and its entry. Worker references name the entry relative to the pack's
 * directory, and their `codeHash` is the entry's, as `moduleLoader` hashes it: the whole bundle (ADR 0008).
 * @throws Error for a missing directory or manifest, a manifest off its schema, a version out of range, an entry
 * outside the pack, or one that does not import, each naming the pack. CliError when a composition declares another
 * pack than the manifest's. Diagnosed when importing the entry raises a build
 * diagnostic. Each error's fix names how to remove the pack: from the file or `-c` that lists it, else its directory.
 */
export async function openPack(
	listed: PackDir,
	sdk = SDK_VERSION,
): Promise<Bundle> {
	const { dir } = listed;
	const root = await realpath(dir).catch(() => {
		throw new Error(
			`pack directory '${dir}' does not exist\nFix its path in packs`,
		);
	});
	const remove = removal(listed, root);
	const manifest = await manifestOf(root, remove);
	checkSdk(manifest, sdk, root, remove);
	const entry = await entryOf(manifest, root);
	const module = relative(root, entry);
	const entryModule = await openModule(root, module);
	const { hash, load } = entryModule;
	const what = `pack '${manifest.id}' at ${root}`;
	let namespace: Namespace;
	try {
		namespace = await load();
	} catch (error) {
		throw importFailure(
			error,
			`${what}: cannot load its entry '${manifest.entry}': ${messageOf(error)}\nRebuild the pack, or ${remove}`,
		);
	}
	const pack = { id: manifest.id, version: manifest.version };
	const bundle = bundleOf(
		what,
		{ pack, dir: root, module, hash },
		namespace,
		moduleLoader(root, { [module]: entryModule }),
	);
	const stray = bundle.compositions.find(
		(c) => c.pack !== undefined && c.pack !== pack.id,
	);
	if (stray)
		throw failure(
			`${what}: composition '${stray.name}' declares pack '${stray.pack}'`,
			`Drop its export, or set its pack to '${pack.id}'`,
		);
	return bundle;
}

/** The extension of a script module, which can export a code node's function. */
const SCRIPT = /\.[cm]?[jt]sx?$/;

/** Whether the import specifier `specifier` is relative. */
const isRelative = (specifier = "") => /^\.\.?\//.test(specifier);

/**
 * The script modules the bundle of composition file `file` took in through relative imports from it, `inputs` being the
 * bundle's: each by its `/`-separated path relative to `real`, the real path of `file`'s directory, since the bundler
 * names modules by their real paths. Sorted, `file` left out.
 */
function relativeModules(
	file: string,
	real: string,
	inputs: Bun.BuildMetafile["inputs"],
): string[] {
	const dir = dirname(file);
	const glue = Object.keys(inputs).find(
		(key) => resolve(key) === join(dir, GLUE_FILE),
	);
	const root = inputs[glue ?? ""]?.imports.find(
		(i) => i.original === `./${basename(file)}`,
	)?.path;
	const reached = new Set(root === undefined ? [] : [root]);
	for (const key of reached)
		for (const { path, original, external } of inputs[key]?.imports ?? [])
			if (!external && isRelative(original)) reached.add(path);
	return [...reached]
		.filter((key) => key !== root && SCRIPT.test(key))
		.map((key) => relative(real, resolve(key)).split(sep).join("/"))
		.toSorted();
}

/**
 * The composition file `file` bundled in memory behind the SDK's glue, which also exports the namespace of each of
 * `modules`, its SDK imports the engine's own. A pack's build passes no `modules`, so its entry exports what `file` does.
 * @throws CliError with the failure exit when it does not bundle.
 */
export async function glued(
	file: string,
	modules: readonly string[] = [],
): Promise<Bundled> {
	const entry = join(dirname(file), GLUE_FILE);
	const source = glue(`./${basename(file)}`, modules);
	try {
		return await bundle(entry, { [entry]: source });
	} catch (error) {
		throw failure(
			`cannot bundle ${file}: ${messageOf(error)}`,
			"Fix the file or its imports",
		);
	}
}

/**
 * The bundle of the bare composition file `file`: glued with each relative script module it bundles, so a code node
 * can run a function only such a module exports (ADR 0008).
 * @throws CliError with the failure exit when it does not bundle.
 */
export async function bundled(file: string): Promise<string> {
	const plain = await glued(file);
	const real = await realpath(dirname(file));
	const modules = relativeModules(file, real, plain.inputs);
	if (modules.length === 0) return plain.text;
	return (await glued(file, modules)).text;
}

/**
 * Loads a bare composition file: its own entry, bundled in memory so `codeHash` covers it, its imports and its SDK.
 * Worker references name the file relative to its directory, and their `codeHash` is `sha256:` and the hex SHA-256 of
 * the bundle. Its compositions take the file's name, less its extension, as their pack id.
 * @throws Error when the file does not bundle or import, and Diagnosed when importing it raises a build diagnostic.
 */
export async function openFile(file: string): Promise<Bundle> {
	const path = resolve(file);
	const module = basename(path);
	const id = basename(path, extname(path));
	const text = await bundled(path);
	const hash = codeHashOf(text);
	const what = `composition file ${path}`;
	let namespace: Namespace;
	try {
		namespace = await imported(text);
	} catch (error) {
		throw importFailure(
			error,
			`${what}: cannot load it: ${messageOf(error)}\nFix the file`,
		);
	}
	const loader = loaderOver(async (m) => {
		if (m !== module)
			throw new Error(
				`module '${m}' is not ${module}, the file this loader bundles`,
			);
		return { hash, load: async () => namespace };
	});
	const pack = { id, version: FILE_VERSION };
	return {
		...bundleOf(
			what,
			{ pack, dir: dirname(path), module, hash },
			namespace,
			loader,
		),
		text,
	};
}

/** `ir` with the `codeHash` of each code node and each key function replaced by its current one. */
export async function withCurrentHashes(
	ir: Ir,
	codeHash: CodeHash,
): Promise<Ir> {
	const refs: WorkerRef[] = [];
	mapWorkers(ir, (ref) => {
		refs.push(ref);
		return ref;
	});
	const hashes = new Map<WorkerRef, string>();
	for (const ref of refs) hashes.set(ref, await codeHash(ref));
	return mapWorkers(ir, (ref) => ({
		...ref,
		codeHash: hashes.get(ref) ?? ref.codeHash,
	}));
}

/** `ir` with each worker reference's `module` moved from relative to `from` to relative to `to`. */
export const rewriteModules = (ir: Ir, from: string, to: string): Ir =>
	mapWorkers(ir, (ref) =>
		ref.module === STDLIB_MODULE
			? ref
			: { ...ref, module: relative(to, resolve(from, ref.module)) },
	);

/**
 * The config each bundle claims: its pack id, then its compositions' names, then each one's param names.
 * @throws Error when two bundles share a pack id.
 */
export function claimsOf(
	bundles: readonly Bundle[],
): Record<string, Record<string, string[]>> {
	const claims: Record<string, Record<string, string[]>> = {};
	const dirs = new Map<string, string>();
	for (const { pack, dir, compositions } of bundles) {
		const other = dirs.get(pack.id);
		if (other !== undefined)
			throw new Error(
				`pack id '${pack.id}' is taken twice, by ${other} and by ${dir}\nRemove one of them: its directory, or its entry under packs`,
			);
		dirs.set(pack.id, dir);
		claims[pack.id] = Object.fromEntries(
			compositions.map((c) => [c.name, Object.keys(c.params.properties)]),
		);
	}
	return claims;
}
