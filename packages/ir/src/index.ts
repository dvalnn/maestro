import type { ErrorObject } from "ajv";
import irSchema from "../ir.schema.json";
import { checkGraph, IR_VERSION, type IrDiagnostic, irError } from "./graph";
import { type IrDocument, resolveSchemas } from "./shared-schemas";
import type { ParseResult } from "./types";
import { validator } from "./validator";
import { versionParts } from "./version";

export {
	fillPrompt,
	holdsArtifact,
	parseOptions,
	placeholdersOf,
	showsInputs,
} from "./approval";
export { type ArtifactRef, artifactRefSchema } from "./artifact-ref";
export { canonicalJson, isPlainObject } from "./canonical-json";
export {
	type CodeContext,
	type Context,
	type Facts,
	type Rejection,
	reject,
	TS_RUNTIME,
} from "./code-function";
export {
	DURATION_EXAMPLE,
	durationMs,
	durationText,
	MAX_TIMEOUT,
	MS_PER_UNIT,
	timeoutProblem,
} from "./duration";
export type {
	ConcertEvent,
	Enrichment,
	EventBody,
	HostEvent,
	NodeInstance,
} from "./events";
export {
	firstDuplicate,
	formatExpansion,
	formatInstance,
	itemKey,
	parseExpansion,
	parseInstance,
	withoutKeys,
} from "./expansion";
export {
	boundOf,
	collects,
	FOLD_STATE,
	type GraphIndex,
	IMPLICIT_OUT,
	IR_VERSION,
	indexGraph,
	isGroup,
	LOOP_STATE,
	mapWorkers,
	outputValue,
	STDLIB_MODULE,
	tolerates,
	upstreamIn,
} from "./graph";
export {
	ARTIFACT_TYPES,
	artifactsAsRefs,
	CORE_TYPES,
	escapeSegment,
	findMarked,
	MAESTRO_TYPE,
	type Marked,
	pointerSegments,
	registerMaestroType,
	replaceAt,
	schemaMarkers,
	unreachableMarkers,
} from "./maestro-type";
export {
	OUTCOMES,
	type Outcome,
	type Settled,
	SKIP_CAUSES,
	type SkipCause,
	settledSchema,
	worstOutcome,
} from "./outcome";
export type { Expansion, Plan, PlanBounds } from "./plan";
export { type SharedIr, shareSchemas } from "./shared-schemas";
export type * from "./types";
export {
	messageOf,
	PATTERN_RULE,
	type Validator,
	validator,
	violations,
} from "./validator";
export { readsFrom } from "./version";
// The published IR JSON Schema (draft 2020-12). Also at packages/ir/ir.schema.json.
export { irSchema };

// Ajv keeps what it compiled by schema object, so only the first call compiles.
const shapeValidator = () => validator().compile(irSchema);

const { major: MAJOR, minor: MINOR } = versionParts(IR_VERSION) as {
	major: number;
	minor: number;
};

// Each token metric's weight, as its price relative to fresh input, from the providers' prices.
// A `tokens_*` metric not named here counts 0, so a new kind needs a weight on purpose.
const TOKEN_WEIGHTS: ReadonlyMap<string, number> = new Map([
	["tokens_in", 1],
	["tokens_out", 5],
	["tokens_cache_write", 1.25],
	["tokens_cache_read", 0.1],
	// A subset of tokens_out, which already counts it.
	["tokens_reasoning", 0],
]);

export const tokensOf = (metrics: Readonly<Record<string, number>>) =>
	Math.round(
		Object.entries(metrics).reduce(
			(sum, [name, value]) => sum + (TOKEN_WEIGHTS.get(name) ?? 0) * value,
			0,
		),
	);

const THOUSAND = 1_000;
const MILLION = 1_000_000;

export function compact(n: number): string {
	if (n < THOUSAND) return String(n);
	const thousands = (n / THOUSAND).toFixed(1);
	return Number(thousands) < THOUSAND
		? `${thousands}k`
		: `${(n / MILLION).toFixed(1)}M`;
}

// Checked before the shape, so IR of another major gets this error and not a pile of schema errors.
function checkVersion(value: unknown): IrDiagnostic | undefined {
	const v = (value as { irVersion?: unknown } | null)?.irVersion;
	const parts = typeof v === "string" ? versionParts(v) : undefined;
	const fail = (message: string, hint: string): IrDiagnostic => ({
		code: "IR.version",
		severity: "error",
		path: "/irVersion",
		message,
		hint,
	});
	if (!parts) {
		return fail(
			`irVersion must be a "<major>.<minor>" string, got ${JSON.stringify(v)}`,
			`Declare "irVersion": "${IR_VERSION}" at the top level of the IR`,
		);
	}
	const { major, minor } = parts;
	if (major !== MAJOR) {
		return fail(
			`IR version ${v} has major version ${major}, and this reader supports major version ${MAJOR} only`,
			`Re-emit the IR with an emitter that targets IR ${MAJOR}.x, or use a maestro that reads IR ${major}.x`,
		);
	}
	if (minor > MINOR) {
		return fail(
			`IR version ${v} is newer than this maestro reads (${IR_VERSION}). It was emitted by a newer SDK, for example one bundled in a pack`,
			`Upgrade maestro to a version that reads IR ${v}, or re-emit the IR with an SDK that targets IR ${IR_VERSION}`,
		);
	}
}

/**
 * Validates an already JSON-parsed value as IR. Never throws on bad input. The IR it gives holds every port schema
 * inline and no `schemas` table, whichever form the value has.
 */
export function parseIr(value: unknown): ParseResult<IrDiagnostic> {
	const versionError = checkVersion(value);
	if (versionError) return { ok: false, diagnostics: [versionError] };
	const validateShape = shapeValidator();
	if (!validateShape(value))
		return {
			ok: false,
			diagnostics: shapeDiagnostics(value, validateShape.errors ?? []),
		};
	const resolved = resolveSchemas(value as IrDocument);
	if (!resolved.ok) return resolved;
	const diagnostics = checkGraph(resolved.ir);
	return diagnostics.length
		? { ok: false, diagnostics }
		: { ok: true, ir: resolved.ir };
}

const quote = (v: unknown) => JSON.stringify(v);

// Plain-words rewrites of Ajv messages, keyed by Ajv keyword. Other keywords keep Ajv's message.
const SHAPE_MESSAGES: Record<string, (p: ErrorObject["params"]) => string> = {
	enum: (p) => `must be one of ${p.allowedValues.map(quote).join(", ")}`,
	const: (p) => `must be ${quote(p.allowedValue)}`,
	oneOf: () => "must match exactly one of the allowed shapes",
	anyOf: () => "must match at least one of the allowed shapes",
	additionalProperties: (p) =>
		`has unexpected property '${p.additionalProperty}'`,
	unevaluatedProperties: (p) =>
		`has unexpected property '${p.unevaluatedProperty}'`,
	required: (p) => `is missing required property '${p.missingProperty}'`,
	pattern: (p) => `must match the pattern '${p.pattern}'`,
	type: (p) => `must be of type ${[p.type].flat().join(" or ")}`,
	// The schema's only false subschemas are its version gates.
	"false schema": () =>
		"is not in the declared irVersion: a later IR minor added it",
};

type Hint = (p: ErrorObject["params"], path: string) => string;

const removeExtra: Hint = (p, path) =>
	`Remove '${p.additionalProperty ?? p.unevaluatedProperty}' from ${path}, or correct its spelling`;

const SHAPE_HINTS: Record<string, Hint> = {
	enum: (p, path) =>
		`Set ${path} to one of ${p.allowedValues.map(quote).join(", ")}`,
	const: (p, path) => `Set ${path} to ${quote(p.allowedValue)}`,
	additionalProperties: removeExtra,
	unevaluatedProperties: removeExtra,
	required: (p, path) => `Add '${p.missingProperty}' to ${path}`,
	pattern: (p, path) => `Change ${path} to match '${p.pattern}'`,
	type: (p, path) => `Set ${path} to a ${[p.type].flat().join(" or ")}`,
	"false schema": (_, path) =>
		`Declare a newer irVersion, up to "${IR_VERSION}", or remove ${path}`,
};

const schemaHint = (path: string) =>
	`Change ${path} to match ir.schema.json, which packages/ir/README.md describes`;

function shapeDiagnostics(
	value: unknown,
	found: readonly ErrorObject[],
): IrDiagnostic[] {
	// An "if" or "propertyNames" error only repeats the more precise error of the schema it applies.
	const errors = found.filter(
		(e) => e.keyword !== "if" && e.keyword !== "propertyNames",
	);
	const isExtra = (e: (typeof errors)[number]) =>
		e.keyword === "unevaluatedProperties" ||
		e.keyword === "additionalProperties";
	// A failed branch drops the properties it evaluated, so an extra-property error is dropped when another error sits on
	// its path, and an unevaluatedProperties error when any error sits beneath it. It shows on the next parse.
	const paths = errors.map((e) => e.instancePath);
	const otherPaths = errors
		.filter((e) => !isExtra(e))
		.map((e) => e.instancePath);
	const isUntrusted = (e: (typeof errors)[number]) =>
		otherPaths.includes(e.instancePath) ||
		(e.keyword === "unevaluatedProperties" &&
			paths.some((p) => p.startsWith(`${e.instancePath}/`)));
	const messages = new Set<string>();
	const diagnostics: IrDiagnostic[] = [];
	for (const e of errors) {
		if (isExtra(e) && isUntrusted(e)) continue;
		const message =
			SHAPE_MESSAGES[e.keyword]?.(e.params) ??
			e.message ??
			"violates the IR schema";
		const path = e.instancePath || "/";
		if (messages.has(path + message)) continue;
		messages.add(path + message);
		const hint = SHAPE_HINTS[e.keyword]?.(e.params, path) ?? schemaHint(path);
		diagnostics.push(irError(value, "IR.schema", path, message, hint));
	}
	return diagnostics;
}
