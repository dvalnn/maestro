import Ajv2020, {
	type ErrorObject,
	type ValidateFunction,
} from "ajv/dist/2020";
import { pointerSegments, registerMaestroType } from "./maestro-type";
import type { JsonSchema } from "./types";

export const messageOf = (error: unknown) =>
	error instanceof Error ? error.message : String(error);

export type Validator = Ajv2020;

/** The annotation beside a `pattern` that says its rule in words, as the rest of "must be …". */
export const PATTERN_RULE = "x-maestro-rule";

// The one schema validator of the process, as each instance compiles the meta-schema anew. It registers no schema by
// `$id`, so two with one `$id` do not clash. `format` is an annotation only: neither compose nor perform validates it.
let shared: Validator | undefined;

/** Built at the first call, never at import: compiling is slow, and each pack bundles a copy of this module. */
export function validator(): Validator {
	shared ??= registerMaestroType(
		new Ajv2020({
			allErrors: true,
			// An error then carries its schema, where the rule of a pattern sits.
			verbose: true,
			strictTypes: false,
			strictTuples: false,
			validateFormats: false,
			addUsedSchema: false,
			// Each validator is called a few times, so optimizing its code never pays back.
			code: { optimize: false },
		}).addKeyword({ keyword: PATTERN_RULE, schemaType: "string" }),
	);
	return shared;
}

function ruleOf({ keyword, parentSchema }: ErrorObject) {
	const rule = keyword === "pattern" && parentSchema?.[PATTERN_RULE];
	return rule ? `must be ${rule}` : undefined;
}

function refusedKey({ parentSchema }: ErrorObject) {
	const rule = parentSchema?.propertyNames?.[PATTERN_RULE];
	return `is not an allowed name${rule ? `: it must be ${rule}` : ""}`;
}

function typeOf(value: unknown) {
	if (value === null) return "null";
	return Array.isArray(value) ? "array" : typeof value;
}

function wantedTypes({ keyword, params, data }: ErrorObject): string[] {
	if (keyword === "type") return [params.type].flat();
	if (keyword !== "const") return [];
	const wanted = typeOf(params.allowedValue);
	return wanted === typeOf(data) ? [] : [wanted];
}

const orList = new Intl.ListFormat("en-GB", { type: "disjunction" });

// `errors` are those of the shapes, which Ajv lists right before the `summary` of their `anyOf`.
function anyOfErrors(summary: ErrorObject, errors: ErrorObject[]) {
	// A `type` error from beside the `anyOf`, at the same path, cannot be told apart and counts as a shape's.
	const mistyped = errors.filter(
		(e) => e.instancePath === summary.instancePath && wantedTypes(e).length > 0,
	);
	if (mistyped.length === 0) return [...errors, summary];
	// Ajv still checks an `enum` beside a failed `type`, so a mistyped shape can give more than its `type` error.
	const written = errors.filter(
		(e) =>
			e.instancePath !== summary.instancePath ||
			!mistyped.some((m) => m.parentSchema === e.parentSchema),
	);
	if (written.length > 0) return written;
	const type = [...new Set(mistyped.flatMap(wantedTypes))];
	const message = `must be ${orList.format(type)}`;
	return [{ ...summary, keyword: "type", params: { type }, message }];
}

// An "if" error only repeats the more precise error of the branch it applies, and an error inside `propertyNames` that
// of the refused key.
const isEcho = (e: ErrorObject) =>
	e.propertyName !== undefined || e.keyword === "if";

function reported(errors: ErrorObject[]): ErrorObject[] {
	const kept: ErrorObject[] = [];
	for (const e of errors) {
		if (isEcho(e)) continue;
		if (e.keyword !== "anyOf") {
			kept.push(e);
			continue;
		}
		const outside = kept.findLastIndex(
			({ instancePath: path }) =>
				path !== e.instancePath && !path.startsWith(`${e.instancePath}/`),
		);
		kept.push(...anyOfErrors(e, kept.splice(outside + 1)));
	}
	return kept;
}

/**
 * One message per mistake: a refused key is named by its own path, and a failed `anyOf` by the shapes of the value's type.
 * `ajv` comes from `validator()`.
 */
export function violations(
	ajv: Validator,
	schema: JsonSchema,
	data: unknown,
	subject: (segments: string[]) => string,
): string[] {
	let validate: ValidateFunction;
	try {
		validate = ajv.compile(schema);
	} catch (error) {
		return [
			`${subject([])} has a schema that does not compile: ${messageOf(error)}`,
		];
	}
	if (validate(data)) return [];
	return reported(validate.errors ?? []).map((e) => {
		const segments = pointerSegments(e.instancePath);
		const { additionalProperty: extra, propertyName: key } = e.params;
		if (typeof key === "string")
			return `${subject([...segments, key])} ${refusedKey(e)}`;
		const detail = typeof extra === "string" ? ` ('${extra}')` : "";
		return `${subject(segments)} ${ruleOf(e) ?? e.message}${detail}`;
	});
}
