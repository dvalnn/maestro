import { readFileSync } from "node:fs";
import { basename, resolve } from "node:path";
import { stampHost } from "@maestro/core/compose";
import {
	type Composed,
	ConfigError,
	configDiagnostic,
	type KeyPath,
	type Layer,
	type LayerName,
	layered,
	offSchema,
	type Source,
	sourceOf,
	valueAt,
	valuesLayer,
} from "@maestro/core/config";
import type { Host } from "@maestro/core/host";
import { type Staged, stagedRef } from "@maestro/core/perform";
import {
	ARTIFACT_TYPES,
	artifactsAsRefs,
	CORE_TYPES,
	type Diagnostic,
	findMarked,
	isPlainObject,
	type JsonSchema,
	type Marked,
	messageOf,
	pointerSegments,
	replaceAt,
	schemaMarkers,
	type Validator,
	validator,
} from "@maestro/ir";
import type { ConfiguredParams, Described } from "@maestro/sdk/loader";
import { deferredKeys } from "./config";

const FLAG_PREFIX = "--";

export const flagName = (param: string) =>
	param
		.replaceAll("_", "-")
		.replace(/([a-z0-9])([A-Z])/g, "$1-$2")
		.toLowerCase();

export const flagOf = (param: string) => FLAG_PREFIX + flagName(param);

export const flagFor = (name: string) => FLAG_PREFIX + name;

export type ParamRequest = {
	/** The config layers beneath the flags, lowest first, the defaults among them. */
	layers: readonly Layer[];
	pack: string;
	compositions: readonly Described[];
	installed?: readonly { id: string; compositions: readonly Described[] }[];
	rootName: string;
	/** The root's example input set, which fills params no config file or flag gives (D-19). */
	example?: Readonly<Record<string, unknown>>;
	flags?: Readonly<Record<string, unknown>>;
	hosts: readonly Host[];
	/** The directory a file param's relative path from `source` resolves against. */
	base: (source: Source | undefined) => string;
	/** The directory a file param's relative path in the example set resolves against. */
	exampleDir: string;
	/** The root comes from a bare file, whose own params no config key can reach. */
	bare?: boolean;
	resumed?: Resumed;
	/** A required root param no layer or flag gives is left unset, not refused: a verb that builds nothing reads this. */
	lax?: boolean;
};

/** A resume takes no param flags. `copyOf` gives the concert's copy of a file param whose source, given by `from`, is gone. */
export type Resumed = {
	copyOf: (source: string, from: Source | undefined) => Uint8Array | undefined;
};

type Params = {
	/** The config with the flags on top and the example set filling the root params nothing else gives. */
	composed: Composed;
	/** The root's params as given, without their declared defaults, which its build fills in. */
	root: Record<string, unknown>;
	configured: ConfiguredParams;
	staged: Staged[];
};

type Reading = {
	ajv: Validator;
	config: Composed;
	hosts: readonly Host[];
	base: ParamRequest["base"];
	resumed: ParamRequest["resumed"];
	composition: Described;
	path: KeyPath;
	root: boolean;
	bare: boolean;
	examples: boolean;
	lax: boolean;
};

const naming = (r: Reading, name: string) =>
	r.root
		? `param '${name}' (${flagOf(name)}) of '${r.path.join(".")}'`
		: `config '${[...r.path, name].join(".")}'`;

const ANEW = "perform the composition as a new concert";

const fixing = (r: Reading, name: string) =>
	r.resumed
		? `Fix that, or ${ANEW}`
		: r.root
			? `Pass a valid ${flagOf(name)}, or fix '${[...r.path, name].join(".")}' in the config`
			: `Fix '${[...r.path, name].join(".")}' in the config`;

type Refused = { diagnostics: Diagnostic[] };
type Read = { value: unknown; staged: Staged[] } | Refused;
type Converted = { value: unknown; staged?: Staged } | Refused;
type Refuse = (message: string, hint: string) => Refused;

function typed(
	r: Reading,
	name: string,
	schema: JsonSchema,
	value: unknown,
): Read {
	const refuseAt =
		(source: Source | undefined): Refuse =>
		(message, hint) => ({
			diagnostics: [configDiagnostic("CFG.param", source, message, hint)],
		});
	const refuse = refuseAt(sourceOf(r.config, [...r.path, name]));
	let result = structuredClone(value);
	const staged: Staged[] = [];
	for (const marked of findMarked(schema, value)) {
		const read = ARTIFACT_TYPES.has(marked.type)
			? fileOf(r, name, marked, refuseAt)
			: hostValue(r, name, marked, refuse);
		if ("diagnostics" in read) return read;
		result = replaceAt(result, marked.pointer, read.value);
		if (read.staged) staged.push(read.staged);
	}
	return { value: result, staged };
}

// Covers the backslash and the control characters the IR's artifact path pattern refuses in a segment.
const UNSAFE_NAME = /[\\\p{Cc}]/u;

export function bytesOf(path: string): Uint8Array | undefined {
	try {
		return readFileSync(path);
	} catch {
		return undefined;
	}
}

function notJson(bytes: Uint8Array): string | undefined {
	try {
		JSON.parse(new TextDecoder().decode(bytes));
	} catch (error) {
		return messageOf(error);
	}
}

function fileOf(
	r: Reading,
	name: string,
	{ type, value, pointer }: Marked,
	refuseAt: (source: Source | undefined) => Refuse,
): Converted {
	const at = sourceOf(r.config, [...r.path, name, ...pointerSegments(pointer)]);
	const refuse = refuseAt(at);
	if (typeof value !== "string")
		return refuse(
			`${naming(r, name)} takes ${type}, the path of a file`,
			fixing(r, name),
		);
	const source = resolve(r.base(at), value);
	const named = `${naming(r, name)} names '${value}'`;
	if (UNSAFE_NAME.test(basename(source)))
		return refuse(
			`${named}, whose name holds a backslash or control character`,
			"Rename the file, then pass its new path",
		);
	const now = bytesOf(source);
	const bytes = now ?? r.resumed?.copyOf(source, at);
	if (bytes === undefined)
		return refuse(`${named}, which is not a readable file`, fixing(r, name));
	const unparsed = type === CORE_TYPES.jsonFile ? notJson(bytes) : undefined;
	if (unparsed !== undefined)
		return refuse(`${named}, which is not JSON: ${unparsed}`, fixing(r, name));
	const ref = stagedRef(basename(source), bytes);
	// The concert already holds the copy its bytes came from.
	return now
		? { value: ref, staged: { source, ref, origin: flagOf(name) } }
		: { value: ref };
}

function hostValue(
	r: Reading,
	name: string,
	marked: Marked,
	refuse: Refuse,
): Converted {
	const host = r.hosts.find((h) => h.types.includes(marked.type));
	if (!host?.param)
		return refuse(
			`${naming(r, name)} takes ${marked.type}, which no installed host reads`,
			`Install the host that owns '${marked.type}'`,
		);
	if (typeof marked.value !== "string")
		return refuse(
			`${naming(r, name)} must be text that host '${host.name}' reads as ${marked.type}`,
			fixing(r, name),
		);
	const read = host.param(marked.type, marked.value);
	if (!("diagnostics" in read)) return { value: read.value };
	const source = sourceOf(r.config, [...r.path, name]);
	return {
		diagnostics: read.diagnostics.map((d) =>
			stampHost(
				configDiagnostic(
					d.code,
					source,
					`${naming(r, name)}: ${d.message}`,
					d.hint,
				),
			),
		),
	};
}

function requiredHint(r: Reading, name: string): string {
	if (r.resumed)
		return r.bare
			? `Give it a default, or ${ANEW}`
			: `Pass -c ${[...r.path, name].join(".")}=<value>, or ${ANEW}`;
	const flag = flagOf(name);
	const ways = [`Pass ${flag}`];
	if (!r.bare) ways.push(`set '${[...r.path, name].join(".")}' in the config`);
	if (r.examples) ways.push("give it in the composition's example set");
	return ways.join(", or ");
}

function artifactError(
	r: Reading,
	name: string,
	given: boolean,
): Diagnostic | undefined {
	const schema = r.composition.params.properties[name] ?? true;
	const types = schemaMarkers(schema)
		.map((m) => m.type)
		.filter((t) => ARTIFACT_TYPES.has(t));
	const diagnostic = (message: string, hint: string) =>
		configDiagnostic(
			"CFG.param",
			sourceOf(r.config, [...r.path, name]),
			`${naming(r, name)} ${message}`,
			hint,
		);
	if (r.root && types.includes(CORE_TYPES.dir))
		return diagnostic(
			`takes ${CORE_TYPES.dir}, a directory, which a param cannot take`,
			`Declare '${name}' of '${r.path.join(".")}' as File, Markdown or JsonFile, which take a file's path`,
		);
	if (!r.root && given && types.length)
		return diagnostic(
			`takes ${types[0]}, a file, which only the root composition's params take`,
			`Remove it from the config, and feed the file to '${r.path.join(".")}' through a port of its use`,
		);
	return undefined;
}

function declarationErrors(
	r: Reading,
	name: string,
	given: boolean,
): Diagnostic[] {
	const refused = artifactError(r, name, given);
	if (refused) return [refused];
	if (
		r.root &&
		!r.lax &&
		!given &&
		r.composition.params.required.includes(name)
	)
		return [
			configDiagnostic(
				"CFG.required",
				{ layer: "flag" },
				`${naming(r, name)} is required`,
				requiredHint(r, name),
			),
		];
	return [];
}

function sectionAt(
	values: Readonly<Record<string, unknown>>,
	path: KeyPath,
): Readonly<Record<string, unknown>> {
	const section = valueAt(values, path);
	return isPlainObject(section) ? section : {};
}

function paramsOf(r: Reading): Read {
	const given = sectionAt(r.config.values, r.path);
	const values: Record<string, unknown> = {};
	const staged: Staged[] = [];
	const diagnostics: Diagnostic[] = [];
	for (const [name, schema] of Object.entries(
		r.composition.params.properties,
	)) {
		const has = Object.hasOwn(given, name);
		const stopped = declarationErrors(r, name, has);
		diagnostics.push(...stopped);
		if (stopped.length || !has) continue;
		const read = typed(r, name, schema, given[name]);
		if ("diagnostics" in read) {
			diagnostics.push(...read.diagnostics);
			continue;
		}
		const subject = r.root ? () => naming(r, name) : undefined;
		const placed = {
			config: r.config,
			path: [...r.path, name],
			hint: fixing(r, name),
			subject,
		};
		diagnostics.push(
			...offSchema(r.ajv, artifactsAsRefs(schema), read.value, placed),
		);
		values[name] = read.value;
		staged.push(...read.staged);
	}
	return diagnostics.length ? { diagnostics } : { value: values, staged };
}

function optionalParams(composition: Described | undefined): string[] {
	const { properties = {}, required = [] } = composition?.params ?? {};
	return Object.entries(properties)
		.filter(
			([name, schema]) =>
				!required.includes(name) &&
				!(isPlainObject(schema) && schema.default !== undefined),
		)
		.map(([name]) => name);
}

// Optional params only when `set` has none of the root's optional params (D-19).
function exampleFill(
	request: ParamRequest,
	set: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
	const optional = optionalParams(
		request.compositions.find((c) => c.name === request.rootName),
	);
	const optionalGiven = optional.some((name) => Object.hasOwn(set, name));
	return Object.fromEntries(
		Object.entries(request.example ?? {}).filter(
			([name]) =>
				!Object.hasOwn(set, name) &&
				!(optionalGiven && optional.includes(name)),
		),
	);
}

// The example set is no layer: it fills what the rest leave unset, and no merge tag acts on it.
// Declared defaults are left to the build. Only the root must hold every required param.
export function paramValues(request: ParamRequest): Params {
	const { pack, rootName } = request;
	const rooted = (
		layer: LayerName,
		values: Readonly<Record<string, unknown>>,
	) => valuesLayer({ [pack]: { [rootName]: values } }, { layer });
	const flagged = request.flags ? [rooted("flag", request.flags)] : [];
	const deferred = deferredKeys(request.hosts);
	const set = sectionAt(
		layered([...(request.bare ? [] : request.layers), ...flagged], deferred)
			.values,
		[pack, rootName],
	);
	const config = layered(
		[
			...(request.bare ? [] : request.layers),
			...flagged,
			rooted("example", exampleFill(request, set)),
		],
		deferred,
	);
	const ajv = validator();
	const reading = (
		merged: Composed,
		composition: Described,
		id: string,
		isRoot: boolean,
	): Reading => ({
		ajv,
		config: merged,
		hosts: request.hosts,
		base: (source) =>
			source?.layer === "example" ? request.exampleDir : request.base(source),
		resumed: request.resumed,
		composition,
		path: [id, composition.name],
		root: isRoot,
		bare: request.bare ?? false,
		examples: request.example !== undefined,
		lax: request.lax ?? false,
	});
	const others = layered(request.layers, deferred);
	const reads = [
		...request.compositions.map((c) => ({
			id: pack,
			read: paramsOf(reading(config, c, pack, c.name === rootName)),
			name: c.name,
		})),
		...(request.installed ?? [])
			.filter((p) => p.id !== pack)
			.flatMap((p) =>
				p.compositions.map((c) => ({
					id: p.id,
					read: paramsOf(reading(others, c, p.id, false)),
					name: c.name,
				})),
			),
	];
	const configured: Record<
		string,
		Record<string, Record<string, unknown>>
	> = {};
	const staged: Staged[] = [];
	const diagnostics: Diagnostic[] = [];
	for (const { id, name, read } of reads) {
		if ("diagnostics" in read) diagnostics.push(...read.diagnostics);
		else {
			configured[id] = {
				...configured[id],
				[name]: read.value as Record<string, unknown>,
			};
			staged.push(...read.staged);
		}
	}
	if (diagnostics.length) throw new ConfigError(diagnostics);
	return {
		composed: config,
		root: configured[pack]?.[rootName] ?? {},
		configured,
		staged,
	};
}
