import { realpath } from "node:fs/promises";
import { isBuiltin, SourceMap } from "node:module";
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
	PATTERN_RULE,
	type ParseResult,
	parseIr,
	type SourceLocation,
	TS_RUNTIME,
	validator,
	violations,
	type WorkerRef,
} from "@maestro/ir";
import type { BuildCode } from "@maestro/sdk";
import {
	bundlerMessage,
	type ConfiguredParams,
	type Described,
	GLUE_FILE,
	glue,
	requireOneFile,
	SDK_VERSION,
	STDLIB_HASH,
	STDLIB_MODULE,
} from "@maestro/sdk/loader";
import * as stdlib from "@maestro/sdk/stdlib";
import type { PackDir } from "./config";
import { Diagnosed, failure } from "./output";

/** The `codeHash` of the code a worker reference names as it is now (ADR 0008). */
export type CodeHash = (ref: WorkerRef) => Promise<string>;

export type Loader = { loadCode: LoadCode; codeHash: CodeHash };

export type Bundle = Loader & {
	pack: { id: string; version: string };
	dir: string;
	module: string;
	/** The text a bare file bundled to, whose hash is its `codeHash`; a pack bundle leaves it out. */
	text?: string;
	compositions: readonly Described[];
	/** A build diagnostic comes back as a failed parse. */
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
		id: {
			type: "string",
			pattern: irSchema.$defs.name.pattern,
			[PATTERN_RULE]:
				"a lowercase letter then lowercase letters, digits, `_` or `-`",
		},
		version: { type: "string", minLength: 1 },
		entry: { type: "string", minLength: 1 },
		sdk: { type: "string", minLength: 1 },
	},
};

type Manifest = {
	id: string;
	version: string;
	/** Relative to the pack's directory. */
	entry: string;
	sdk: string;
};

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
// A bare file's compositions have no manifest to declare a version.
const FILE_VERSION = "0.0.0";
const SDK_IMPORT = /^@maestro\/(sdk(\/host|\/loader)?|host-repo-sdk(\/yaml)?)$/;
const HOST_SDK = "@maestro/host-repo-sdk";
const YAML_SDK = "@maestro/host-repo-sdk/yaml";

// The SDK bundles `just release` embeds in the binary: the asset's name, and the path it stands at inside a bundle.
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

type Opened = { hash: string; load: () => Promise<Namespace> };

export const codeHashOf = (bytes: Uint8Array | string) =>
	HASH_PREFIX + sha256Hex(bytes);

// An export, or a function one object export down (`b.fn`).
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

// A `maestro:stdlib` reference resolves to the stdlib of the SDK the engine embeds; any other loads only when its
// module's current hash is the reference's `codeHash`.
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

// Empty unless the engine runs as the release binary.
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

const sdkPath = (specifier: string, embedded: Record<string, string>) => {
	const { path } =
		{
			[HOST_SDK]: EMBEDDED.hostSdk,
			[YAML_SDK]: EMBEDDED.yamlSdk,
		}[specifier] ?? EMBEDDED.sdk;
	return path in embedded ? path : Bun.resolveSync(specifier, import.meta.dir);
};

type Bundled = {
	text: string;
	/** The source map of `text`, as JSON. */
	map: string;
	inputs: Bun.BuildMetafile["inputs"];
};

// Bun ends a bundle that has an external source map with this comment, which would move the `codeHash` (ADR 0008).
const DEBUG_ID = /\n\/\/# debugId=\w+\n$/;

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
			sourcemap: "external",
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
		requireOneFile(out);
		const [output, map] = out.outputs;
		if (!output || !map || !out.metafile)
			throw new Error("the bundler wrote nothing");
		return {
			text: (await output.text()).replace(DEBUG_ID, ""),
			map: await map.text(),
			inputs: out.metafile.inputs,
		};
	} catch (error) {
		throw new Error(
			error instanceof AggregateError
				? bundlerMessage(error.errors)
				: messageOf(error),
		);
	}
}

const urlOf = (text: string) =>
	`data:text/javascript;base64,${Buffer.from(text).toString("base64")}`;

const imported = (text: string): Promise<Namespace> => import(urlOf(text));

// What a module's own code threw as it was imported, apart from a refusal before it ran.
class ModuleThrew extends Error {
	constructor(thrown: unknown) {
		super(messageOf(thrown), { cause: thrown });
	}
}

const namespaces = new Map<string, Promise<Namespace>>();

const outsideOf = (text: string): string[] =>
	new Bun.Transpiler({ loader: "ts" })
		.scanImports(text)
		.map((i) => i.path)
		.filter((path) => !isBuiltin(path) && path !== "@maestro/sdk");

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
		const known = namespaces.get(hash);
		if (known) return known;
		const text = new TextDecoder().decode(bytes);
		const outside = outsideOf(text);
		if (outside.length)
			throw new Error(
				`module '${module}' imports '${outside.join("', '")}', which its codeHash does not cover\nBundle it, e.g. through \`maestro compose --out\``,
			);
		const namespace = bundle(file, { [file]: text }).then((b) =>
			imported(b.text).catch((thrown) => {
				throw new ModuleThrew(thrown);
			}),
		);
		namespaces.set(hash, namespace);
		return namespace;
	};
	return { hash, load };
}

// It holds each module for its whole life, from the first open or from `held`, so a rewrite of the file does not
// reach it.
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

// Each property of a plain-object export is named `<export>.<property>`.
const entriesOf = (namespace: Namespace): [string, unknown][] =>
	Object.entries(namespace).flatMap(([name, value]) =>
		isPlainObject(value)
			? Object.entries(value).map(([key, inner]): [string, unknown] => [
					`${name}.${key}`,
					inner,
				])
			: [[name, value]],
	);

function namesOf(namespace: Namespace): Map<unknown, string[]> {
	const names = new Map<unknown, string[]>();
	for (const [name, value] of entriesOf(namespace))
		if (typeof value === "function")
			names.set(value, [...(names.get(value) ?? []), name]);
	return names;
}

// Read by shape, not class (ADR 0002). Its location is dropped unless it names an absolute file path, as a bundle's
// frames name the bundle itself.
function diagnosticOf(error: unknown): Diagnostic | undefined {
	const diagnostic = (error as { diagnostic?: unknown } | null)?.diagnostic;
	if (!isPlainObject(diagnostic) || typeof diagnostic.code !== "string")
		return undefined;
	const { source, ...rest } = diagnostic as Diagnostic;
	return source && isAbsolute(source.file) ? { ...rest, source } : rest;
}

const THREW: BuildCode = "BUILD.threw";

type Origin = {
	/** The file or pack whose code runs, as an error names it. */
	what: string;
	/** The hint when what was thrown gives none. */
	fix: string;
	locate?: (thrown: unknown) => SourceLocation | undefined;
};

function threw(
	{ what, fix, locate }: Origin,
	doing: string,
	thrown: unknown,
): Diagnostic {
	const diagnostic = diagnosticOf(thrown);
	if (diagnostic) return diagnostic;
	const text = messageOf(thrown) || String(thrown);
	const [first, ...more] = text.split("\n");
	return {
		code: THREW,
		severity: "error",
		message: `${what}: ${doing}: ${first}`,
		hint: more.join("\n") || fix,
		source: locate?.(thrown),
	};
}

// Whether `name` reaches into a relative module's namespace, whose export name holds a `%` (ADR 0008).
const inModule = (name: string) => name.split(".")[0]?.includes("%");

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

function bundleOf(
	origin: Origin,
	from: { pack: Bundle["pack"]; dir: string; module: string; hash: string },
	namespace: Namespace,
	loader: Loader,
): Bundle {
	const { what } = origin;
	if (!isEntry(namespace))
		throw failure(
			`${what}: its entry exports no describe() and build()`,
			"Rebuild it so its entry is the SDK's glue",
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
		throw failure(
			`${what}: ${off.join("; ")}`,
			"Rebuild it with a maestro SDK",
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
				if (!diagnostic) throw error;
				const own =
					diagnostic.code === THREW
						? threw(
								origin,
								`the build of '${name}' threw`,
								(error as Error).cause,
							)
						: diagnostic;
				return { ok: false, diagnostics: [own] };
			}
			return parseIr(JSON.parse(String(built)));
		},
	};
}

const removal = (pack: PackDir, root: string) =>
	pack.listedBy === undefined
		? `remove ${root}`
		: `remove '${pack.dir}' from packs in ${pack.listedBy}`;

// Undefined when it has none on its schema, which opening the pack reports.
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
		throw failure(
			`cannot read ${file}: ${messageOf(error)}`,
			`Give the pack a JSON manifest, or ${remove}`,
		);
	}
	const off = violations(validator(), MANIFEST_SCHEMA, value, (segments) =>
		["manifest", ...segments].join("."),
	);
	if (off.length)
		throw failure(`${file}: ${off.join("; ")}`, "Fix the manifest");
	return value as Manifest;
}

const PRERELEASE = /^(\d+\.\d+\.\d+)-/;
const NAMED_PRERELEASE = /(\d+\.\d+\.\d+)-[0-9A-Za-z.-]+/g;

// A prerelease stands for its release, unless `range` names a prerelease of that release, where the exact version
// decides.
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
		throw failure(
			`pack '${manifest.id}' at ${dir} needs SDK ${manifest.sdk}, and this maestro has ${sdk}`,
			`Rebuild the pack against SDK ${sdk}, or ${remove}`,
		);
}

async function entryOf(manifest: Manifest, dir: string): Promise<string> {
	const entry = await realpath(resolve(dir, manifest.entry)).catch(() => {
		throw failure(
			`pack '${manifest.id}' at ${dir} has no entry file '${manifest.entry}'`,
			`Build the pack, or fix 'entry' in its ${MANIFEST}`,
		);
	});
	if (!entry.startsWith(dir + sep))
		throw failure(
			`pack '${manifest.id}' at ${dir} has entry '${manifest.entry}' outside its directory`,
			"Point 'entry' at its bundle inside the pack",
		);
	return entry;
}

// Worker references' `codeHash` is the entry's, as `moduleLoader` hashes it: the whole bundle (ADR 0008).
export async function openPack(
	listed: PackDir,
	sdk = SDK_VERSION,
): Promise<Bundle> {
	const { dir } = listed;
	const root = await realpath(dir).catch(() => {
		throw failure(
			`pack directory '${dir}' does not exist`,
			"Fix its path in packs",
		);
	});
	const remove = removal(listed, root);
	const manifest = await manifestOf(root, remove);
	checkSdk(manifest, sdk, root, remove);
	const entry = await entryOf(manifest, root);
	const module = relative(root, entry);
	const what = `pack '${manifest.id}' at ${root}`;
	const loading = `cannot load its entry '${manifest.entry}'`;
	const origin = { what, fix: `Fix and rebuild the pack, or ${remove}` };
	let entryModule: Opened;
	let namespace: Namespace;
	try {
		entryModule = await openModule(root, module);
		namespace = await entryModule.load();
	} catch (error) {
		if (error instanceof ModuleThrew)
			throw new Diagnosed([threw(origin, loading, error.cause)]);
		throw failure(
			`${what}: ${loading}: ${messageOf(error)}`,
			`Rebuild the pack, or ${remove}`,
		);
	}
	const pack = { id: manifest.id, version: manifest.version };
	const bundle = bundleOf(
		origin,
		{ pack, dir: root, module, hash: entryModule.hash },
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

const SCRIPT = /\.[cm]?[jt]sx?$/;

const isRelative = (specifier = "") => /^\.\.?\//.test(specifier);

// `real` is the real path of `file`'s directory, since the bundler names modules by their real paths.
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

// A pack's build passes no `modules`, so its entry exports what `file` does.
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

type BareBundle = {
	text: string;
	map: string;
	/** The real paths of the bare file and the relative script modules it reaches. */
	authored: ReadonlySet<string>;
};

// Each relative script module is glued in so a code node can run a function only such a module exports
// (ADR 0008).
async function bareBundle(file: string): Promise<BareBundle> {
	const plain = await glued(file);
	const real = await realpath(dirname(file));
	const modules = relativeModules(file, real, plain.inputs);
	const { text, map } =
		modules.length === 0 ? plain : await glued(file, modules);
	const authored = new Set([
		await realpath(file),
		...modules.map((module) => resolve(real, module)),
	]);
	return { text, map, authored };
}

export const bundled = async (file: string): Promise<string> =>
	(await bareBundle(file)).text;

const FRAME_END = /:(\d+):(\d+)\)?$/;

// A frame of the bundle names its whole `data:` URL.
const positionsIn = (stack: string, url: string) =>
	stack
		.split("\n")
		.filter((frame) => frame.includes(url))
		.flatMap((frame) => {
			const [, line, column] = FRAME_END.exec(frame) ?? [];
			return line && column ? [[Number(line), Number(column)] as const] : [];
		});

// The innermost frame of the author's own code.
function authorLine(
	{ text, map, authored }: BareBundle,
	thrown: unknown,
): SourceLocation | undefined {
	if (!(thrown instanceof Error)) return undefined;
	const sources = new SourceMap(JSON.parse(map));
	for (const [line, column] of positionsIn(thrown.stack ?? "", urlOf(text))) {
		// `findEntry` counts lines and columns from 0, a stack from 1.
		const entry = sources.findEntry(line - 1, column - 1);
		if (!("originalSource" in entry)) continue;
		const file = resolve(entry.originalSource);
		if (authored.has(file))
			return {
				file,
				line: entry.originalLine + 1,
				column: entry.originalColumn + 1,
			};
	}
}

// Its compositions take the file's name, less its extension, as their pack id.
export async function openFile(file: string): Promise<Bundle> {
	const path = resolve(file);
	const module = basename(path);
	const id = basename(path, extname(path));
	const bare = await bareBundle(path);
	const { text } = bare;
	const hash = codeHashOf(text);
	const origin: Origin = {
		what: `composition file ${path}`,
		fix: "Fix the file",
		locate: (thrown) => authorLine(bare, thrown),
	};
	let namespace: Namespace;
	try {
		namespace = await imported(text);
	} catch (error) {
		throw new Diagnosed([threw(origin, "cannot load it", error)]);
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
			origin,
			{ pack, dir: dirname(path), module, hash },
			namespace,
			loader,
		),
		text,
	};
}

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

export const rewriteModules = (ir: Ir, from: string, to: string): Ir =>
	mapWorkers(ir, (ref) =>
		ref.module === STDLIB_MODULE
			? ref
			: { ...ref, module: relative(to, resolve(from, ref.module)) },
	);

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
