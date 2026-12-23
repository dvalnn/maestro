import { type Dirent, statSync } from "node:fs";
import { readdir, readFile, readlink, realpath, stat } from "node:fs/promises";
import {
	basename,
	dirname,
	extname,
	isAbsolute,
	join,
	relative,
	sep,
} from "node:path";
import { closest, sha256Hex, walk } from "@maestro/core";
import {
	type Composed,
	ConfigError,
	configDiagnostic,
	type KeyPath,
	type Layer,
	layered,
	layeredOver,
	offSchema,
	parseLayer,
	type Source,
	sourceOf,
} from "@maestro/core/config";
import type { HostSetup, Roots } from "@maestro/core/host";
import {
	canonicalJson,
	type Diagnostic,
	durationMs,
	durationText,
	irSchema,
	isPlainObject,
	type JsonSchema,
	PATTERN_RULE,
	timeoutProblem,
	validator,
} from "@maestro/ir";
import {
	type AgentEnvironment,
	type ContextAt,
	type ContextPolicy,
	type Runtime,
	STUB,
} from "../harness/index";

export const PROFILES = "profiles";
export const SEATS = "seats";
const PROFILES_DIR = "profiles";
const PROFILE_FILE = "profile.yaml";
const CODE = "HOST.profile";

const SEGMENT = irSchema.$defs.name.pattern.slice(1, -1);
export const PROFILE_NAME = new RegExp(`^${SEGMENT}(?:/${SEGMENT})?$`);
export const PROFILE_NAME_RULE =
	"a profile name, as <name> or <owner>/<name>, each a lowercase letter then lowercase letters, digits, `_` or `-`";
export const IDENTIFIER_RULE =
	"a name of letters, digits and `_` that does not start with a digit";
// Its entry applies to every profile its layer does not name, beneath the named entries.
const ANY_PROFILE = "*";
// The key `seats` rebinds a seat by (ADR 0013).
const SEAT_KEY = new RegExp(`^${SEGMENT}/${SEGMENT}/${SEGMENT}$`);
const OWNER_SEPARATOR = "/";
const ATTACHMENT_DIR = "/in";

/** Relative to the profile's directory in its file. `*` matches any one key. */
export const PROFILE_PATHS: readonly KeyPath[] = [
	["instructions"],
	["attachments", "*", "path"],
	["harnessExtras"],
];
const EXTRAS = "harnessExtras";
const REFUSED: Record<string, { why: string; fix: (where: string) => string }> =
	{
		mcp: {
			why: "is reserved, not yet supported",
			fix: (where) => `Drop ${where}`,
		},
		skills: {
			why: "is no longer a profile field",
			fix: (where) =>
				`Drop ${where}, and write its guidance into 'instructions'`,
		},
	};
const READ_ONLY = "readOnly";
const REQUIRED_RUNTIME = ["harness", "model"] as const;

const TEXT = { type: "string", minLength: 1 } as const;
const COUNT = { type: "integer", minimum: 1 } as const;
const PERCENT = /^([1-9][0-9]?)%$/;

const fieldProperties = (required: {
	attachment: readonly string[];
	context: readonly string[];
}): Record<string, JsonSchema> => ({
	runtime: {
		type: "object",
		additionalProperties: false,
		properties: { harness: TEXT, model: TEXT, thinking: TEXT },
	},
	instructions: {
		type: ["string", "array"],
		minLength: 1,
		minItems: 1,
		items: TEXT,
	},
	harnessExtras: TEXT,
	attachments: {
		type: "object",
		propertyNames: {
			pattern: irSchema.$defs.portName.pattern,
			[PATTERN_RULE]: IDENTIFIER_RULE,
		},
		additionalProperties: {
			type: "object",
			required: required.attachment,
			additionalProperties: false,
			properties: { path: TEXT, hint: TEXT },
		},
	},
	context: {
		type: "object",
		required: required.context,
		additionalProperties: false,
		properties: {
			strategy: { enum: ["handoff", "compact"] },
			at: {
				type: ["integer", "string"],
				minimum: 1,
				pattern: PERCENT.source,
				[PATTERN_RULE]:
					"a whole number of tokens, or a percentage from `1%` to `99%`",
			},
			max: COUNT,
		},
	},
	readOnly: {
		type: "array",
		items: {
			type: "string",
			pattern: "^/",
			[PATTERN_RULE]: "an absolute path",
		},
	},
	limits: {
		type: "object",
		additionalProperties: false,
		properties: { timeout: TEXT, tokens: COUNT },
	},
});

const FIELDS_LEFT_TO_REFUSAL: Record<string, JsonSchema> = Object.fromEntries(
	Object.keys(REFUSED).map((k) => [k, {}]),
);

const configFieldsSchema = (): JsonSchema => ({
	type: "object",
	additionalProperties: false,
	properties: {
		...fieldProperties({ attachment: [], context: [] }),
		...FIELDS_LEFT_TO_REFUSAL,
	},
});

const resolvedFieldsSchema = (): JsonSchema => ({
	type: "object",
	additionalProperties: false,
	properties: fieldProperties({
		attachment: ["path", "hint"],
		context: ["strategy", "at"],
	}),
});

export const PROFILES_CONFIG: JsonSchema = {
	type: "object",
	propertyNames: {
		pattern: `^(?:\\${ANY_PROFILE}|${PROFILE_NAME.source.slice(1, -1)})$`,
		[PATTERN_RULE]: `\`${ANY_PROFILE}\`, or ${PROFILE_NAME_RULE}`,
	},
	additionalProperties: configFieldsSchema(),
};

const RESOLVED_SCHEMA = resolvedFieldsSchema();

export const SEATS_CONFIG: JsonSchema = {
	type: "object",
	propertyNames: {
		pattern: SEAT_KEY.source,
		[PATTERN_RULE]: "a seat key, as `<pack>/<composition id>/<seat>`",
	},
	additionalProperties: {
		type: "string",
		pattern: PROFILE_NAME.source,
		[PATTERN_RULE]: PROFILE_NAME_RULE,
	},
};

/** A file or directory an agent reads, and the hint that says when it should. `path` is absolute. */
export type ProfileAttachment = { path: string; hint: string };

/** Every path is absolute. */
export type ProfileFields = {
	runtime: Runtime;
	instructions?: string[];
	/** The directory the harness adapter copies into the config dir it owns for the session (GLOSSARY: Harness extras). */
	harnessExtras?: string;
	attachments: Record<string, ProfileAttachment>;
	/** Host paths bound read-only, set in config only. */
	readOnly: string[];
	/** `timeout` in milliseconds. */
	limits: { timeout?: number; tokens?: number };
	context?: ContextPolicy<ContextAt>;
};

export type Profile = {
	name: string;
	dir: string;
	/** The directories under the name that `dir` shadows, highest root first. */
	shadows: string[];
	fields: ProfileFields;
	/** Where each field came from, at its key path from the profile down. */
	sources: Composed["sources"];
	/** `sha256:<hex>` of each regular file under `dir`, by its path relative to `dir`. */
	files: Record<string, string>;
};

/** `name` with its source's extension appended when `source` is a file that has one. */
export function mountedName(name: string, source: string): string {
	const ext = extname(source);
	const dir = statSync(source, { throwIfNoEntry: false })?.isDirectory();
	return ext && !dir ? `${name}${ext}` : name;
}

export const attachmentPath = (name: string) => `${ATTACHMENT_DIR}/${name}`;

export const isProfileName = (name: string) => PROFILE_NAME.test(name);

const isProfile = async (dir: string) =>
	(await stat(join(dir, PROFILE_FILE)).catch(() => undefined))?.isFile() ??
	false;

const unowned = (roots: Roots) =>
	[roots.workspace, roots.user]
		.filter((r): r is string => r !== undefined)
		.map((r) => join(r, PROFILES_DIR));

function packDir(roots: Roots, id: string) {
	const bundle = Object.hasOwn(roots.packs, id) ? roots.packs[id] : undefined;
	return bundle === undefined ? undefined : join(bundle, PROFILES_DIR);
}

// Highest root first.
function candidates(name: string, roots: Roots): string[] {
	const [owner = "", own] = name.split(OWNER_SEPARATOR);
	if (own === undefined) return unowned(roots).map((r) => join(r, owner));
	const pack = packDir(roots, owner);
	return [
		...unowned(roots).map((r) => join(r, owner, own)),
		...(pack === undefined ? [] : [join(pack, own)]),
	];
}

/** The first root holding `name` wins whole; the lower ones it shadows are listed. */
export async function findProfile(
	name: string,
	roots: Roots,
): Promise<{ dir: string; shadows: string[] } | undefined> {
	if (!isProfileName(name)) return undefined;
	const dirs = candidates(name, roots);
	const held = await Promise.all(dirs.map(isProfile));
	const [dir, ...shadows] = dirs.filter((_, i) => held[i]);
	return dir === undefined ? undefined : { dir, shadows };
}

export type ProfileRoot = "workspace" | "user" | "pack";

export function profileRoot(dir: string, roots: Roots): ProfileRoot {
	const holds = (root: string) =>
		dir.startsWith(join(root, PROFILES_DIR) + sep);
	if (roots.workspace !== undefined && holds(roots.workspace))
		return "workspace";
	return holds(roots.user) ? "user" : "pack";
}

const entries = (dir: string) => readdir(dir).catch((): string[] => []);

async function profilesAmong(root: string, names: string[]): Promise<string[]> {
	const held = await Promise.all(names.map((n) => isProfile(join(root, n))));
	return names.filter((_, i) => held[i]);
}

export async function heldNames(roots: Roots): Promise<string[]> {
	const inUnowned = async (root: string) => {
		const tops = await entries(root);
		const nested = await Promise.all(
			tops.map(async (t) =>
				(await entries(join(root, t))).map((n) => `${t}/${n}`),
			),
		);
		return profilesAmong(root, [...tops, ...nested.flat()]);
	};
	const inPacks = Object.entries(roots.packs).map(async ([id, bundle]) => {
		const root = join(bundle, PROFILES_DIR);
		return (await profilesAmong(root, await entries(root))).map(
			(n) => `${id}/${n}`,
		);
	});
	const all = await Promise.all([...unowned(roots).map(inUnowned), ...inPacks]);
	return [...new Set(all.flat())].filter(isProfileName).toSorted();
}

// The fix for profile `name`, which no root holds, then `otherwise`. The first that applies:
// - a name of `held` near it;
// - for a pack's name, the pack to install or update;
// - where to create it.
function missingFix(
	name: string,
	roots: Roots,
	held: readonly string[],
	otherwise: string,
) {
	const near = closest(name, held);
	if (near !== undefined) return `Did you mean '${near}'?`;
	const [pack = "", own] = name.split(OWNER_SEPARATOR);
	if (own !== undefined)
		return Object.hasOwn(roots.packs, pack)
			? `Update pack '${pack}' to a version with profile '${own}', or ${otherwise}`
			: `Install pack '${pack}', or ${otherwise}`;
	const [first] = candidates(name, roots);
	return first === undefined
		? otherwise
		: `Create ${join(first, PROFILE_FILE)}, or ${otherwise}`;
}

const refusal = (source: Source | undefined, message: string, fix: string) =>
	configDiagnostic(CODE, source, message, fix);

export type Binding = { profile: string; source?: ValueSource };

export type SeatOwner = { pack: string; composition: string };

export const seatKey = (owner: SeatOwner, seat: string) =>
	`${owner.pack}/${owner.composition}/${seat}`;

export function seatBinding(
	setup: Pick<HostSetup, "config" | "sources">,
	owner: SeatOwner,
	seat: { seat: string; profile: string },
): Binding {
	const key = seatKey(owner, seat.seat);
	const seats = setup.config[SEATS];
	const bound =
		isPlainObject(seats) && Object.hasOwn(seats, key) ? seats[key] : undefined;
	if (typeof bound !== "string") return { profile: seat.profile };
	const source = sourceOf(setup, [SEATS, key]);
	return { profile: bound, ...(source && { source: valueSource(source) }) };
}

export async function untunable(setup: HostSetup): Promise<Diagnostic[]> {
	const tuned = setup.config[PROFILES];
	const names = isPlainObject(tuned)
		? Object.keys(tuned).filter((n) => n !== ANY_PROFILE)
		: [];
	const found = await Promise.all(
		names.map((n) => findProfile(n, setup.roots)),
	);
	const missing = names.filter((_, i) => !found[i]);
	if (!missing.length) return [];
	const held = await heldNames(setup.roots);
	return missing.map((n) =>
		refusal(
			sourceOf(setup, [PROFILES, n]),
			`config '${PROFILES}.${n}' tunes profile '${n}', which no profile root holds`,
			missingFix(n, setup.roots, held, `drop '${PROFILES}.${n}'`),
		),
	);
}

function refusedKey(name: string, file: string, key: string) {
	const refused = REFUSED[key];
	if (refused)
		return [
			`profile ${name}: ${key} ${refused.why}`,
			refused.fix(`'${key}' from ${file}`),
		] as const;
	if (key === READ_ONLY)
		return [
			`profile ${name}: ${READ_ONLY} binds host paths, which a profile file holds none of`,
			`Drop '${READ_ONLY}' from ${file}, and set it in config under '${PROFILES}.${name}.${READ_ONLY}'`,
		] as const;
	return undefined;
}

async function fileLayer(name: string, dir: string): Promise<Layer> {
	const file = join(dir, PROFILE_FILE);
	const text = await readFile(file, "utf8").catch((error: unknown) => {
		const why = error instanceof Error && "code" in error ? error.code : error;
		throw new ConfigError([
			refusal(
				undefined,
				`profile ${name}: ${file} cannot be read (${String(why)})`,
				`Make ${file} readable`,
			),
		]);
	});
	const layer = parseLayer(text, {
		file,
		layer: "directory",
		paths: PROFILE_PATHS,
	});
	const refused = [...layer.entries].flatMap(([key, tree]) => {
		const [message, fix] = refusedKey(name, file, key) ?? [];
		return message && fix ? [refusal(tree.source, message, fix)] : [];
	});
	if (refused.length) throw new ConfigError(refused);
	return layer;
}

function pathsIn(
	values: Readonly<Record<string, unknown>>,
): [KeyPath, string][] {
	const { instructions, attachments } = values;
	const found: [KeyPath, unknown][] = [
		...[instructions]
			.flat()
			.map((i): [KeyPath, unknown] => [["instructions"], i]),
		[[EXTRAS], values[EXTRAS]],
	];
	if (isPlainObject(attachments))
		for (const [key, value] of Object.entries(attachments))
			if (isPlainObject(value))
				found.push([["attachments", key, "path"], value.path]);
	return found.filter((f): f is [KeyPath, string] => typeof f[1] === "string");
}

// The directory holding the profile bounds the paths its file may name.
const namespaceOf = (dir: string) => dirname(dir);

async function pathProblem(
	name: string,
	dir: string,
	key: KeyPath,
	real: string | undefined,
): Promise<readonly [string, string] | undefined> {
	const space = namespaceOf(dir);
	if (real === undefined)
		return ["which does not exist", `Create it in ${space}`];
	const own = await realpath(dir);
	const root = await realpath(space);
	if (real === own)
		return [
			"which is the profile directory itself",
			`Point it at a file or directory inside ${space}`,
		];
	if (real === root)
		return [
			"which is the namespace directory itself",
			`Point it at a file or directory inside ${space}`,
		];
	if (!real.startsWith(root + sep))
		return [
			`which is outside the namespace directory ${space}`,
			`Keep it inside ${space}, or set it in config under '${PROFILES}.${name}.${key.join(".")}'`,
		];
	if (key[0] === "instructions" && !(await stat(real)).isFile())
		return ["which is not a file", `Point it at a file inside ${space}`];
	if (key[0] === EXTRAS && !(await stat(real)).isDirectory())
		return [
			"which is not a directory",
			`Point it at a directory inside ${space}`,
		];
	return undefined;
}

async function pathErrors(
	name: string,
	dir: string,
	layer: Layer,
): Promise<Diagnostic[]> {
	const file = layered([layer]);
	const checked = pathsIn(file.values).map(async ([key, path]) => {
		const real = await realpath(path).catch(() => undefined);
		const [problem, fix] = (await pathProblem(name, dir, key, real)) ?? [];
		if (problem === undefined || fix === undefined) return [];
		const at = `profile ${name}: '${key.join(".")}' is ${relative(dir, path) || "."}`;
		return [refusal(sourceOf(file, key), `${at}, ${problem}`, fix)];
	});
	return (await Promise.all(checked)).flat();
}

async function sharedPaths(name: string, dir: string): Promise<string[]> {
	try {
		const layer = await fileLayer(name, dir);
		const own = await realpath(dir);
		const found = await Promise.all(
			pathsIn(layered([layer]).values).map(async ([key, path]) => {
				const real = await realpath(path).catch(() => undefined);
				if (await pathProblem(name, dir, key, real)) throw new Error("refused");
				return real?.startsWith(own + sep) ? [] : [real as string];
			}),
		);
		return found.flat().toSorted();
	} catch {
		return [];
	}
}

async function winningExtras(
	name: string,
	dir: string,
	layers: readonly Layer[],
): Promise<string | undefined> {
	try {
		const merged = layeredOver(
			{ layers: layers.flatMap((l) => wildcardBeneathNamed(name, l)) },
			[PROFILES, name],
			await fileLayer(name, dir),
		);
		const path = merged.values[EXTRAS];
		if (typeof path !== "string") return undefined;
		const real = await realpath(path);
		const space = await realpath(namespaceOf(dir));
		const inside = real.startsWith(space + sep);
		return inside && (await stat(real)).isDirectory() ? real : undefined;
	} catch {
		return undefined;
	}
}

async function sharedHashes(paths: string[]): Promise<Record<string, string>> {
	const hashed = await Promise.all(
		paths.map(async (path) =>
			(await stat(path)).isDirectory()
				? Object.entries(await fileHashes(path)).map(
						([n, h]) => [join(path, n), h] as [string, string],
					)
				: (await stat(path)).isFile()
					? ([[path, `sha256:${sha256Hex(await readFile(path))}`]] as [
							string,
							string,
						][])
					: [],
		),
	);
	return Object.fromEntries(hashed.flat());
}

type Merged = Omit<Composed, "layers">;

function timeoutErrors(name: string, merged: Merged): Diagnostic[] {
	const timeout = (merged.values.limits as { timeout?: unknown } | undefined)
		?.timeout;
	if (typeof timeout !== "string") return [];
	const found = timeoutProblem(timeout);
	if (!found) return [];
	return [
		refusal(
			sourceOf(merged, ["limits", "timeout"]),
			`profile ${name}: limits.timeout '${timeout}' ${found.problem}`,
			found.fix,
		),
	];
}

function refusedErrors(name: string, merged: Merged): Diagnostic[] {
	return Object.entries(REFUSED)
		.filter(([k]) => Object.hasOwn(merged.values, k))
		.map(([k, { why, fix }]) => {
			const source = sourceOf(merged, [k]);
			const from = source?.file === undefined ? "" : ` from ${source.file}`;
			return refusal(
				source,
				`profile ${name}: ${k} ${why}`,
				fix(`'${PROFILES}.${name}.${k}'${from}`),
			);
		});
}

// The model is not required on the stub, which runs no model.
const unsetFields = (runtime: Partial<Runtime>) =>
	REQUIRED_RUNTIME.filter(
		(f) =>
			runtime[f] === undefined && !(f === "model" && runtime.harness === STUB),
	);

export const unsetKeys = (
	name: string,
	fields: readonly string[],
): KeyPath[][] =>
	fields.map((f) => [
		[PROFILES, name, "runtime", f],
		[PROFILES, ANY_PROFILE, "runtime", f],
	]);

function fieldErrors(
	name: string,
	merged: Merged,
	tolerateUnset: boolean,
): Diagnostic[] {
	const refused = refusedErrors(name, merged);
	if (refused.length) return refused;
	const off = offSchema(validator(), RESOLVED_SCHEMA, merged.values, {
		config: merged,
		path: [],
		hint: "Fix it where it is set",
		subject: (p) => `profile ${name}${p.length ? `: '${p.join(".")}'` : ""}`,
	});
	if (off.length) return off;
	const runtime = (merged.values.runtime ?? {}) as Partial<Runtime>;
	const missing = tolerateUnset ? [] : unsetFields(runtime);
	const unset = missing.length
		? [
				{
					...refusal(
						undefined,
						`profile ${name}: no ${missing.join(" or ")}`,
						`Set ${missing.map((f) => `${PROFILES}.${name}.runtime.${f}`).join(" and ")}`,
					),
					unset: unsetKeys(name, missing),
				},
			]
		: [];
	return [
		...unset,
		...timeoutErrors(name, merged),
		...contextErrors(name, merged),
	];
}

type WrittenContext = Omit<ContextPolicy, "at" | "max"> & {
	at: number | string;
	max?: number;
};

type Written = Omit<
	ProfileFields,
	"runtime" | "limits" | "context" | "instructions"
> & {
	instructions?: string | string[];
	runtime: Omit<Runtime, "model"> & { model?: string };
	limits?: { timeout?: string; tokens?: number };
	context?: WrittenContext;
};

const writtenOf = (values: Readonly<Record<string, unknown>>) =>
	values as Written;

function contextErrors(name: string, merged: Merged): Diagnostic[] {
	const { context } = writtenOf(merged.values);
	if (context?.strategy !== "handoff" || context.max !== undefined) return [];
	return [
		refusal(
			sourceOf(merged, ["context", "strategy"]),
			`profile ${name}: context.max is required for strategy handoff`,
			`Set ${PROFILES}.${name}.context.max, the most handoffs the agent may make`,
		),
	];
}

const contextAt = (at: number | string): ContextAt =>
	typeof at === "number"
		? { tokens: at }
		: { percent: Number(PERCENT.exec(at)?.[1]) };

function contextOf({
	strategy,
	at,
	max,
}: WrittenContext): ContextPolicy<ContextAt> {
	if (strategy === "compact")
		return { strategy, at: contextAt(at), ...(max !== undefined && { max }) };
	if (max === undefined)
		throw new Error("context.max is required for strategy handoff");
	return { strategy, at: contextAt(at), max };
}

function restOf(
	values: Readonly<Record<string, unknown>>,
): Omit<ProfileFields, "runtime"> {
	const {
		instructions,
		harnessExtras,
		attachments,
		readOnly,
		limits,
		context,
	} = writtenOf(values);
	const { timeout, tokens } = limits ?? {};
	return {
		...(instructions !== undefined && { instructions: [instructions].flat() }),
		...(harnessExtras !== undefined && { harnessExtras }),
		attachments: attachments ?? {},
		readOnly: readOnly ?? [],
		limits: {
			...(timeout !== undefined && { timeout: durationMs(timeout) }),
			...(tokens !== undefined && { tokens }),
		},
		...(context && { context: contextOf(context) }),
	};
}

const pathsOf = async (dir: string, kind: (e: Dirent) => boolean) =>
	(await walk(dir))
		.filter(kind)
		.map((e) => relative(dir, join(e.parentPath, e.name)))
		.toSorted();

async function fileHashes(dir: string): Promise<Record<string, string>> {
	const files = await pathsOf(dir, (e) => e.isFile());
	const hashed = await Promise.all(
		files.map(async (n) => [
			n,
			`sha256:${sha256Hex(await readFile(join(dir, n)))}`,
		]),
	);
	return Object.fromEntries(hashed);
}

async function linksOf(dir: string): Promise<[string, string][]> {
	const links = await pathsOf(dir, (e) => e.isSymbolicLink());
	return Promise.all(
		links.map(
			async (n): Promise<[string, string]> => [n, await readlink(join(dir, n))],
		),
	);
}

const within = (root: string, path: string) =>
	path === root || path.startsWith(root + sep);

async function linkedDir(root: string, entry: string) {
	const real = await realpath(entry).catch(() => undefined);
	if (real === undefined || !within(root, real)) return undefined;
	return (await stat(real)).isDirectory() ? real : undefined;
}

async function nextDir(root: string, dir: string, e: Dirent) {
	const entry = join(dir, e.name);
	if (e.isSymbolicLink()) return linkedDir(root, entry);
	return e.isDirectory() ? entry : undefined;
}

// The links whose real target is a directory already on the walk that reaches them.
async function cyclicLinks(root: string): Promise<Set<string>> {
	const cyclic = new Set<string>();
	const walk = async (dir: string, path: readonly string[]) => {
		for (const e of await readdir(dir, { withFileTypes: true })) {
			const next = await nextDir(root, dir, e);
			if (next === undefined) continue;
			if (path.includes(next)) cyclic.add(relative(root, join(dir, e.name)));
			else await walk(next, [...path, next]);
		}
	};
	await walk(root, [root]);
	return cyclic;
}

async function linkProblem(
	root: string,
	link: string,
	cyclic: ReadonlySet<string>,
): Promise<string | undefined> {
	if (isAbsolute(await readlink(link))) return "is absolute";
	const real = await realpath(link).catch((e: unknown) =>
		e instanceof Error && "code" in e && e.code === "ELOOP" ? "loop" : "",
	);
	if (real === "loop") return "is cyclic";
	if (real === "") return "points at nothing";
	if (
		cyclic.has(
			relative(root, join(await realpath(dirname(link)), basename(link))),
		)
	)
		return "is cyclic";
	if (!real.startsWith(root + sep)) return "resolves outside the directory";
	return undefined;
}

async function extrasErrors(
	name: string,
	merged: Merged,
): Promise<Diagnostic[]> {
	const path = merged.values[EXTRAS];
	if (typeof path !== "string") return [];
	const source = sourceOf(merged, [EXTRAS]);
	const found = await stat(path).catch(() => undefined);
	if (!found?.isDirectory()) {
		const problem = found ? "is not a directory" : "does not exist";
		return [
			refusal(
				source,
				`profile ${name}: '${EXTRAS}' is ${path}, which ${problem}`,
				"Point it at a directory",
			),
		];
	}
	const root = await realpath(path);
	const links = await linksOf(path);
	const cyclic = await cyclicLinks(root);
	const problems = await Promise.all(
		links.map(([link]) => linkProblem(root, join(path, link), cyclic)),
	);
	return links.flatMap(([link], i) => {
		const problem = problems[i];
		return problem === undefined
			? []
			: [
					refusal(
						source,
						`profile ${name}: ${EXTRAS} link ${link} ${problem}`,
						`Make ${link} a relative link to an entry inside ${path}, so the directory is self-contained`,
					),
				];
	});
}

// The profile's own file had its paths checked already; this covers what config sets or appends.
async function instructionsErrors(
	name: string,
	merged: Merged,
): Promise<Diagnostic[]> {
	const paths = [merged.values.instructions].flat();
	const key = `profiles.${name}.instructions`;
	const errors: Diagnostic[] = [];
	for (const [i, path] of paths.entries()) {
		if (typeof path !== "string") continue;
		const source = sourceOf(merged, ["instructions", String(i)]);
		const found = await stat(path).catch(() => undefined);
		if (found?.isFile()) continue;
		errors.push(
			refusal(
				source,
				`${key}: ${path} ${found ? "is not a file" : "does not exist"}`,
				"Point it at an existing file",
			),
		);
	}
	return errors;
}

/**
 * Covers every winning profile's files; with `layers`, also the winning extras directory's files and link texts, when
 * it sits inside the namespace directory.
 */
export async function profilesDigest(
	roots: Roots,
	layers: readonly Layer[] = [],
): Promise<string> {
	const names = await heldNames(roots);
	const held = await Promise.all(
		names.map(async (name) => {
			const found = await findProfile(name, roots);
			if (!found) return [name, null];
			const shared = await sharedPaths(name, found.dir);
			const extras = await winningExtras(name, found.dir, layers);
			return [
				name,
				{
					files: await fileHashes(found.dir),
					shared: await sharedHashes(shared),
					...(extras && {
						extras: {
							files: await fileHashes(extras),
							links: Object.fromEntries(await linksOf(extras)),
						},
					}),
				},
			];
		}),
	);
	return `sha256:${sha256Hex(canonicalJson(Object.fromEntries(held)))}`;
}

type ConfigEntry =
	Layer["entries"] extends ReadonlyMap<string, infer T> ? T : never;
type ProfilesEntry = Extract<ConfigEntry, { kind: "map" }>;

const withProfiles = (layer: Layer, profiles: ProfilesEntry): Layer => ({
	...layer,
	entries: new Map([...layer.entries, [PROFILES, profiles]]),
});

const onlyWildcardAs = (
	name: string,
	profiles: ProfilesEntry,
	wildcard: ConfigEntry,
): ProfilesEntry => ({ ...profiles, entries: new Map([[name, wildcard]]) });

const withoutReplace = (profiles: ProfilesEntry): ProfilesEntry => ({
	...profiles,
	replace: false,
});

function wildcardBeneathNamed(name: string, layer: Layer): Layer[] {
	const profiles = layer.entries.get(PROFILES);
	if (profiles?.kind !== "map") return [layer];
	const wildcard = profiles.entries.get(ANY_PROFILE);
	if (wildcard === undefined) return [layer];
	return [
		withProfiles(layer, onlyWildcardAs(name, profiles, wildcard)),
		withProfiles(layer, withoutReplace(profiles)),
	];
}

export type Unsettled = Omit<Profile, "fields"> & {
	fields: Omit<ProfileFields, "runtime"> & { runtime: Partial<Runtime> };
};

export const unsetOf = (profile: Unsettled) =>
	unsetFields(profile.fields.runtime);

export const isSettled = (profile: Unsettled): profile is Profile =>
	unsetOf(profile).length === 0;

/**
 * Layers the config layers of `setup` over the profile file at `profiles.<name>`, each layer's `profiles."*"` beneath
 * its named entry (ADR 0013).
 * @throws ConfigError for every fault in the profile or its config.
 */
export async function resolveProfile(
	name: string,
	setup: Pick<HostSetup, "layers" | "roots">,
): Promise<Profile> {
	const profile = await resolve(name, setup, false);
	if (!isSettled(profile))
		throw new Error(`profile ${name} left its runtime unset`);
	return profile;
}

export const resolveUnsettled = (
	name: string,
	setup: Pick<HostSetup, "layers" | "roots">,
): Promise<Unsettled> => resolve(name, setup, true);

async function resolve(
	name: string,
	setup: Pick<HostSetup, "layers" | "roots">,
	tolerateUnset: boolean,
): Promise<Unsettled> {
	const { roots } = setup;
	if (!isProfileName(name))
		throw new ConfigError([
			refusal(
				undefined,
				`'${name}' is not a profile name`,
				"Name a profile bare or as <pack id>/<name>, in lowercase letters, digits, '-' and '_'",
			),
		]);
	const found = await findProfile(name, roots);
	if (!found)
		throw new ConfigError([
			refusal(
				undefined,
				`profile ${name} is in no profile root`,
				missingFix(name, roots, await heldNames(roots), "name another profile"),
			),
		]);
	const layer = await fileLayer(name, found.dir);
	const wrong = await pathErrors(name, found.dir, layer);
	if (wrong.length) throw new ConfigError(wrong);
	const merged = layeredOver(
		{ layers: setup.layers.flatMap((l) => wildcardBeneathNamed(name, l)) },
		[PROFILES, name],
		layer,
	);
	const errors = fieldErrors(name, merged, tolerateUnset);
	if (errors.length) throw new ConfigError(errors);
	const extras = await extrasErrors(name, merged);
	if (extras.length) throw new ConfigError(extras);
	const instructions = await instructionsErrors(name, merged);
	if (instructions.length) throw new ConfigError(instructions);
	const runtime = (merged.values.runtime ?? {}) as Partial<Runtime>;
	return {
		name,
		...found,
		fields: {
			// The stub runs no model, so one left unset reads as the stub's own.
			runtime: {
				...runtime,
				...(runtime.harness === STUB && { model: runtime.model ?? STUB }),
			},
			...restOf(merged.values),
		},
		sources: merged.sources,
		files: await fileHashes(found.dir),
	};
}

export type ValueSource = Pick<Source, "layer" | "file" | "line"> & {
	flag?: string;
};

export type Inspection = {
	name: string;
	root: ProfileRoot;
	dir: string;
	shadows: string[];
	runtime: Partial<Runtime>;
	instructions?: string[];
	harnessExtras?: string;
	attachments: Record<string, ProfileAttachment & { agent: string }>;
	readOnly: string[];
	limits: { timeout?: string; tokens?: number };
	context?: {
		strategy: ContextPolicy["strategy"];
		at: number | string;
		max?: number;
	};
	sources: Record<string, ValueSource>;
	environment: { declared: AgentEnvironment | null };
};

const LAYER_WORDS: Partial<Record<Source["layer"], string>> = {
	user: "user config",
	workspace: "workspace config",
	flag: "-c",
};

export function sourceWords(source: ValueSource): string | undefined {
	const { layer, file } = source;
	if (layer === "preset" && file !== undefined)
		return `preset ${basename(file, extname(file))}`;
	return LAYER_WORDS[layer];
}

const valueSource = ({ layer, file, line, flag }: Source): ValueSource => ({
	layer,
	file,
	line,
	flag: flag?.name,
});

const inside = (root: string | undefined, path: string) =>
	root !== undefined && path.startsWith(root + sep);

/** `path` relative to `base` when inside it, else to the workspace root of `roots` when inside that, else unchanged. */
export function readablePath(
	path: string,
	base: string | undefined,
	roots: Roots,
): string {
	const workspace = roots.workspace && dirname(roots.workspace);
	const root = [base, workspace].find((r) => inside(r, path));
	return root === undefined ? path : relative(root, path);
}

export function inspectProfile(
	profile: Unsettled,
	roots: Roots,
	declared: ReadonlyMap<string, AgentEnvironment>,
): Inspection {
	const {
		runtime,
		instructions,
		harnessExtras,
		attachments,
		readOnly,
		limits,
		context,
	} = profile.fields;
	const { timeout, tokens } = limits;
	return {
		name: profile.name,
		root: profileRoot(profile.dir, roots),
		dir: profile.dir,
		shadows: profile.shadows,
		runtime,
		...(instructions !== undefined && { instructions }),
		...(harnessExtras !== undefined && { harnessExtras }),
		attachments: Object.fromEntries(
			Object.entries(attachments).map(([name, a]) => [
				name,
				{ ...a, agent: attachmentPath(mountedName(name, a.path)) },
			]),
		),
		readOnly,
		limits: {
			...(timeout !== undefined && { timeout: durationText(timeout) }),
			...(tokens !== undefined && { tokens }),
		},
		...(context !== undefined && {
			context: {
				...context,
				at:
					"tokens" in context.at ? context.at.tokens : `${context.at.percent}%`,
			},
		}),
		sources: Object.fromEntries(
			profile.sources.map(({ path, source }) => [
				path.join("."),
				valueSource(source),
			]),
		),
		environment: { declared: declared.get(runtime.harness ?? "") ?? null },
	};
}
